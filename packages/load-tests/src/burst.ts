import { monitorEventLoopDelay } from "node:perf_hooks";
import type { PolkadotClient, Transaction } from "polkadot-api";
import { getTxCreator, getVerifyMultiSignatureTxCreator } from "polkadot-api/tx-creator";
import type { CommonSignerTxCreator } from "@polkadot-api/signers-common";
import type { DispatchResult } from "@individuality/people-chain";
import { toHex } from "@polkadot-api/utils";
import { PEOPLE_CLAIM_EXTENSIONS } from "@pop-e2e/chain-tests/src/lib/people-claim.js";
import { readBlockContents } from "./block-contents.js";
import { Histogram, type QuantileSummary } from "./histogram.js";
import type { Keypair } from "./keys.js";
import { RpcConnection } from "./rpc.js";
import { bump, total } from "./stats.js";
import { retry } from "./time.js";
import type { AssetHubApi, PeopleApi } from "./target.js";

/** A chain a burst goes to: its events and timestamp are read for each block a transaction lands in. */
type BurstApi = PeopleApi | AssetHubApi;

export interface BurstEntry {
  creator: CommonSignerTxCreator;
  tx: Transaction;
  /** The chain's next nonce of the signer when undefined. */
  nonce?: number;
}

/** `keypair` as a plain signer: the account's signature in the extrinsic's signature field. */
export function accountSigner(keypair: Keypair): CommonSignerTxCreator {
  return getTxCreator(keypair.publicKey, "Sr25519", (input) => keypair.sign(input));
}

/** `keypair` as a phone's host signs on People: the account's signature in `VerifyMultiSignature`. */
export function hostSigner(keypair: Keypair): CommonSignerTxCreator {
  // Typed with one more optional argument, `extensionVersion`, than the common creator the SDK wraps.
  return getVerifyMultiSignatureTxCreator(keypair.publicKey, "Sr25519", (input) => keypair.sign(input)) as unknown as CommonSignerTxCreator;
}

interface BurstCounts {
  submitted: number;
  ok: number;
  /** Rejections by the RPC or pool, and dispatch errors, by error. */
  failures: Record<string, number>;
  /** Connections the burst couldn't open after every attempt, by error; it sent over the others. */
  connectFailures: Record<string, number>;
  /** Succeeded in a block whose timestamp is at most the burst's deadline. */
  inTime: number;
  firstBlock: number | null;
  lastBlock: number | null;
  durationMs: number;
}

export interface Burst extends BurstCounts {
  inclusionMs: Histogram;
}

export interface BurstSummary extends BurstCounts {
  inclusionMs: QuantileSummary;
}

interface BlockView {
  number: number;
  timestamp: number;
  /** "ok", the dispatch error of the extrinsic `hex`, or undefined when the block lacks it. */
  outcome(hex: string): string | undefined;
}

const TX_TIMEOUT_MS = 300_000;

export function describeError(error: unknown): string {
  const parts: string[] = [];
  let value = error as { type?: string; value?: unknown } | undefined;
  while (value && typeof value === "object" && typeof value.type === "string") {
    parts.push(value.type);
    value = value.value as typeof value;
  }
  return parts.length > 0 ? parts.join(".") : JSON.stringify(error);
}

/** A block's outcome per extrinsic, read once however many transactions it contains. */
function createBlockReader(api: BurstApi, client: PolkadotClient): (hash: string) => Promise<BlockView> {
  const cache = new Map<string, Promise<BlockView>>();
  const read = async (hash: string): Promise<BlockView> => {
    // After the contents, whose reads wait until papi follows the block.
    const { body, events, timestamp } = await readBlockContents(client, api, hash);
    const header = await client.getBlockHeader(hash);
    const extrinsics = body.map((extrinsic) => toHex(extrinsic));
    return {
      number: header.number,
      timestamp,
      outcome(hex) {
        const index = extrinsics.indexOf(hex);
        if (index < 0) return undefined;
        const own = events.filter((record) => record.phase.type === "ApplyExtrinsic" && record.phase.value === index);
        const failed = own.find((record) => record.event.type === "System" && record.event.value.type === "ExtrinsicFailed");
        return failed ? describeError((failed.event.value.value as { dispatch_error: unknown }).dispatch_error) : "ok";
      },
    };
  };
  return (hash) => cache.get(hash) ?? cache.set(hash, read(hash)).get(hash)!;
}

/**
 * `entry` as a signed extrinsic in hex. Immortal: a run signs thousands up front, which can take
 * longer than a mortal transaction stays valid; the nonce still makes each one single-use.
 */
export async function signEntry({ creator, tx, nonce }: BurstEntry): Promise<string> {
  const options = { ...(nonce !== undefined && { nonce }), mortality: { mortal: false }, customSignedExtensions: PEOPLE_CLAIM_EXTENSIONS };
  return toHex(await tx.create(creator, options as never));
}

/**
 * Submits one signed extrinsic; undefined once it is in a best block and, when the run reads
 * blocks, succeeded there; else the failure the burst counts it under, such as `timeout`, a pool
 * status, the node's refusal or the dispatch error.
 */
export type Submit = (hex: string) => Promise<string | undefined>;

/** A `Submit` failure that is a dispatch error, such as `Module.NftClaims.AlreadyClaimed`. */
const DISPATCH_ERROR = /^[A-Z][A-Za-z0-9]*(\.[A-Za-z0-9()]+)*$/;

/** Whether a `Submit` failure is a dispatch error: the transaction ran in its block and failed there. */
export const isDispatchError = (failure: string) => DISPATCH_ERROR.test(failure);

/** The pool's nonce refusal behind a `Submit` failure, by the node's words for `Stale` and `Future`. */
export function nonceRefusal(failure: string): "Stale" | "Future" | undefined {
  if (failure.includes("Transaction is outdated")) return "Stale";
  if (failure.includes("Transaction will be valid in the future")) return "Future";
  return undefined;
}

/**
 * A `Submit` outcome as the app's `submitToBestBlock` resolves it: a dispatch error by its last
 * name, a nonce refusal as `Stale` or `Future`, and a watch that ended before the outcome was
 * known, or a call that never reached the node, with `landingUnknown`.
 */
export function dispatchResultOf(failure: string | undefined): DispatchResult {
  if (failure === undefined) return { ok: true };
  const nonce = nonceRefusal(failure);
  if (nonce) return { ok: false, error: nonce };
  if (isDispatchError(failure)) return { ok: false, error: failure.split(".").at(-1)! };
  if (failure.startsWith("submit: RPC error") || failure === "pool: invalid") return { ok: false, error: failure };
  return { ok: false, error: failure, landingUnknown: true };
}

/** A sender's transactions, each sent through `submit` when the sender decides, such as once the previous one is in a block. */
export type Lane = (submit: Submit) => Promise<void>;

/**
 * Submits every signed extrinsic at once over `connections` fresh connections to `urls` with
 * `author_submitAndWatchExtrinsic`, and resolves when each is in a best block, rejected or
 * timed out. `deadline` maps the chain time the burst starts at to the latest in-time block
 * timestamp.
 */
export function submitBurst(
  signed: string[],
  api: BurstApi,
  client: PolkadotClient,
  urls: string[],
  connectionCount: number,
  deadline: (chainStart: number) => number,
): Promise<Burst> {
  const lanes = signed.map((hex): Lane => async (submit) => void (await submit(hex)));
  return submitLanes(lanes, api, client, urls, connectionCount, deadline);
}

/** How `submitLanes` reports its progress. */
export interface LaneOptions {
  /** Logs the counts, the event loop's longest delay and the heap under this label every 30 s while the lanes run. */
  progress?: string;
}

/**
 * Runs every lane at once, as `submitBurst` does with one transaction per lane, and counts all
 * their transactions: one succeeds once it executed without a dispatch error in its block.
 */
export async function submitLanes(
  lanes: Lane[],
  api: BurstApi,
  client: PolkadotClient,
  urls: string[],
  connectionCount: number,
  deadline: (chainStart: number) => number,
  { progress }: LaneOptions = {},
): Promise<Burst> {
  const burst: Burst = { submitted: 0, ok: 0, failures: {}, connectFailures: {}, inclusionMs: new Histogram(), inTime: 0, firstBlock: null, lastBlock: null, durationMs: 0 };
  const { connections, failures: connectFailures } = await openConnections(urls, connectionCount, (url) => RpcConnection.open(url, 15_000));
  burst.connectFailures = connectFailures;
  const readBlock = createBlockReader(api, client);
  const latest = deadline(Number(await api.query.Timestamp.Now.getValue({ at: "best" })));
  const start = Date.now();
  let position = 0;
  const submit: Submit = (hex) =>
    new Promise<string | undefined>((resolve) => {
      const connection = connections[position++ % connections.length];
      const submittedAt = Date.now();
      let id: string | undefined;
      let finished = false;
      const finish = (failure?: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (id) void connection.unsubscribe("author_unwatchExtrinsic", id, 10_000).catch(() => {});
        if (failure) bump(burst.failures, failure);
        resolve(failure);
      };
      const timer = setTimeout(() => finish("timeout"), TX_TIMEOUT_MS);
      const included = async (hash: string) => {
        burst.inclusionMs.add(Date.now() - submittedAt);
        const block = await readBlock(hash);
        burst.firstBlock = Math.min(burst.firstBlock ?? Infinity, block.number);
        burst.lastBlock = Math.max(burst.lastBlock ?? 0, block.number);
        const outcome = block.outcome(hex);
        if (outcome !== "ok") return finish(outcome ?? "not in its block");
        burst.ok++;
        if (block.timestamp <= latest) burst.inTime++;
        finish();
      };
      burst.submitted++;
      connection
        .subscribe("author_submitAndWatchExtrinsic", [hex], 30_000, {
          onNotification(status) {
            if (status === "dropped" || status === "invalid") return finish(`pool: ${status}`);
            if (typeof status !== "object" || status === null) return;
            const [kind, value] = Object.entries(status)[0] ?? [];
            if (kind === "usurped" || kind === "finalityTimeout") finish(`pool: ${kind}`);
            else if (kind === "inBlock") included(value as string).catch((error: Error) => finish(`block read: ${error.message}`));
          },
          onEnd: (reason) => finish(`watch: ${reason}`),
        })
        .then((subscription) => {
          id = subscription;
          if (finished) void connection.unsubscribe("author_unwatchExtrinsic", subscription, 10_000).catch(() => {});
        })
        .catch((error: Error) => finish(`submit: ${error.message}`));
    });
  const loopDelay = progress ? monitorEventLoopDelay() : undefined;
  loopDelay?.enable();
  const progressTimer = loopDelay
    ? setInterval(() => {
        const heapMb = Math.round(process.memoryUsage().heapUsed / 1e6);
        console.log(
          `[${progress}] ${burst.submitted} sent, ${burst.ok} in a block, ${total(burst.failures)} failed ${JSON.stringify(burst.failures)}; event loop delay max ${Math.round(loopDelay.max / 1e6)} ms, heap ${heapMb} MB`,
        );
        loopDelay.reset();
      }, 30_000)
    : undefined;
  // A lane that throws, such as on a read after a failed transaction, sends nothing more.
  await Promise.all(lanes.map((lane) => lane(submit).catch((error: Error) => bump(burst.failures, `stopped: ${error.message}`))));
  clearInterval(progressTimer);
  loopDelay?.disable();
  burst.durationMs = Date.now() - start;
  for (const connection of connections) connection.close();
  return burst;
}

/** Attempts per connection a burst opens, `CONNECT_PAUSE_MS` apart. */
const CONNECT_ATTEMPTS = 3;
const CONNECT_PAUSE_MS = 1_000;

/**
 * `count` connections spread over `urls`, each opened with up to `CONNECT_ATTEMPTS` attempts, and
 * the ones that didn't open, by their last error. Fails only when none opened.
 */
export async function openConnections<Connection>(
  urls: string[],
  count: number,
  open: (url: string) => Promise<Connection>,
  pauseMs = CONNECT_PAUSE_MS,
): Promise<{ connections: Connection[]; failures: Record<string, number> }> {
  const settled = await Promise.allSettled(Array.from({ length: count }, (_, i) => retry(CONNECT_ATTEMPTS, pauseMs, () => open(urls[i % urls.length]))));
  const connections: Connection[] = [];
  const failures: Record<string, number> = {};
  for (const result of settled) {
    if (result.status === "fulfilled") connections.push(result.value);
    else bump(failures, (result.reason as Error).message);
  }
  if (connections.length === 0) throw new Error(`no connection of ${count} opened: ${Object.keys(failures).join("; ")}`);
  if (connections.length < count) console.warn(`[burst] ${connections.length} of ${count} connections opened ${JSON.stringify(failures)}`);
  return { connections, failures };
}

export function summarizeBurst(burst: Burst): BurstSummary {
  return { ...burst, inclusionMs: burst.inclusionMs.summary() };
}
