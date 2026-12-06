/**
 * A `StatementTransport` for product-sdk's `StatementStoreClient` outside a
 * host. The client builds the statement (topics, channel, expiry, data); this
 * does the host's part, signing with the attested account's statement key and
 * submitting over the People chain RPC.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { fromHex, toHex } from "@polkadot-api/utils";
import { getWsProvider } from "polkadot-api/ws";
import {
  createLazyClient,
  createPapiStatementStoreAdapter,
  createSr25519Prover,
  deriveSr25519PublicKey,
  signWithSr25519Secret,
} from "@novasamatech/statement-store";
import type {
  StatementSignerWithKey,
  StatementTransport,
} from "@parity/product-sdk-statement-store";

type JsonRpcProvider = Parameters<typeof createLazyClient>[0];

/**
 * Wraps `provider` and resolves `settled()` once no statement_* request is
 * waiting for its answer, or after `timeoutMs`.
 */
function trackStatementRequests(provider: JsonRpcProvider) {
  const waiting = new Set<unknown>();
  const onSettled = new Set<() => void>();
  const tracked: JsonRpcProvider = (onMessage) => {
    const connection = provider((message) => {
      const answered = "id" in message && waiting.delete(message.id);
      // Delivered first: an answer to a subscribe the caller already left makes
      // polkadot-api send its unsubscribe from inside this call.
      onMessage(message);
      if (answered && waiting.size === 0) for (const resolve of onSettled) resolve();
    });
    return {
      send(message) {
        if ("id" in message && message.method.startsWith("statement_")) waiting.add(message.id);
        connection.send(message);
      },
      disconnect: () => connection.disconnect(),
    };
  };
  const settled = (timeoutMs: number): Promise<void> =>
    new Promise((resolve) => {
      if (waiting.size === 0) return resolve();
      const done = () => {
        onSettled.delete(done);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      onSettled.add(done);
    });
  return { tracked, settled };
}

/** `sp_statement_store::statement_allowance_key` without the account id. */
const ALLOWANCE_KEY_PREFIX = toHex(new TextEncoder().encode(":statement_allowance:"));

/**
 * Whether a stored `sp_statement_store::StatementAllowance` (`max_count` then `max_size`, both
 * u32 LE) admits a statement; the store rejects every statement while either is 0.
 */
function isUsableAllowance(allowance: string | null): boolean {
  if (allowance == null) return false;
  const bytes = fromHex(allowance);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(0, true) > 0 && view.getUint32(4, true) > 0;
}

export function createNodeStatementTransport(
  peopleWs: string,
  statementSecret: Uint8Array,
): {
  transport: StatementTransport;
  signer: StatementSignerWithKey;
  waitForAllowance: (timeoutMs: number) => Promise<void>;
} {
  const requests = trackStatementRequests(getWsProvider(peopleWs));
  const lazyClient = createLazyClient(requests.tracked);
  const adapter = createPapiStatementStoreAdapter(lazyClient);
  const prover = createSr25519Prover(statementSecret);
  const publicKey = deriveSr25519PublicKey(statementSecret);

  /**
   * Resolves once the signer has a statement allowance that is not depleted in the best state of
   * the node this transport submits to, the state the node checks a statement against; rejects
   * after `timeoutMs`. A registration reported `InBlock` can be in a non-best block, e.g. during a
   * parachain reorg at a relay session change, or on another node behind the same RPC URL.
   */
  async function waitForAllowance(timeoutMs: number): Promise<void> {
    const request = lazyClient.getRequestFn();
    const key = ALLOWANCE_KEY_PREFIX + toHex(publicKey).slice(2);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const allowance = await request("state_getStorage", [key]);
      if (isUsableAllowance(allowance)) return;
      if (Date.now() > deadline) {
        throw new Error(
          `the statement allowance of ${toHex(publicKey)} isn't usable at the node's best block after ${timeoutMs} ms (stored: ${allowance ?? "none"})`,
        );
      }
      await sleep(1_000);
    }
  }

  const transport: StatementTransport = {
    subscribe(filter, onStatements) {
      const hostFilter =
        filter === "any"
          ? { matchAny: [] }
          : "matchAll" in filter
            ? { matchAll: filter.matchAll.map(fromHex) }
            : { matchAny: filter.matchAny.map(fromHex) };
      const stop = adapter.subscribeStatements(hostFilter, (page) =>
        onStatements(page.statements as Parameters<typeof onStatements>[0]),
      );
      return { unsubscribe: stop };
    },
    async signAndSubmit({ proof: _unsigned, ...statement }) {
      // The prover encodes every key present, so unset optional fields must be absent.
      const fields = Object.fromEntries(Object.entries(statement).filter(([, v]) => v !== undefined));
      const signed = await prover.generateMessageProof(fields);
      if (signed.isErr()) throw signed.error;
      const submitted = await adapter.submitStatement(signed.value);
      if (submitted.isErr()) throw submitted.error;
    },
    destroy() {
      // polkadot-api sends the unsubscribe without handling its rejection, so
      // destroying the client before the node answers fails the test run.
      void requests.settled(30_000).then(() => lazyClient.disconnect());
    },
  };

  const signer: StatementSignerWithKey = {
    publicKey,
    sign: (message) => signWithSr25519Secret(statementSecret, message),
  };
  return { transport, signer, waitForAllowance };
}
