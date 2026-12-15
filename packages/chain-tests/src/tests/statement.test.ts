import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { type PolkadotClient } from "polkadot-api";
import {
  createSr25519Secret,
  deriveSr25519PublicKey,
  NoAllowanceError,
} from "@novasamatech/statement-store";
import { StatementStoreClient, StatementSubmitError } from "@parity/product-sdk-statement-store";
import { createPeopleClient } from "../lib/client.js";
import type { AttestedCredentials } from "../lib/credentials.js";
import { claimStatementAllowance } from "../lib/truapi-host.js";
import { ensureAttested, needsAttestation } from "../lib/attested-fixture.js";
import { assertChainHealthy } from "../lib/chain-cascade.js";
import { createNodeStatementTransport } from "../lib/statement-transport.js";
import { getNetworkConfig, type NetworkConfig } from "../config/networks.js";

// Exceeds the ~15 s a pnv2 People reorg lasts at a relay session change.
const ALLOWANCE_TIMEOUT_MS = 60_000;

describe("Statement: People Chain + Device uniqueness backend", () => {
  let network: NetworkConfig;
  let client: PolkadotClient;
  let creds: AttestedCredentials;
  // Hosts sign statements with a per-product allowance key, not the person's key.
  let statementSecret: Uint8Array;
  const clients: StatementStoreClient[] = [];

  beforeAll(async () => {
    assertChainHealthy("people");

    network = getNetworkConfig();
    console.log(`[statement] Network: ${network.name}`);
    console.log(`[statement] People: ${network.people.ws}`);
    console.log(`[statement] Device uniqueness backend: ${network.deviceUniquenessBackend ?? "none"}`);

    const conn = createPeopleClient(network.people.ws);
    client = conn.client;

    if (network.deviceUniquenessBackend) {
      creds = await ensureAttested();
      statementSecret = createSr25519Secret(creds.entropy, "//allowance//statement-store//pop-e2e.dot");
      console.log(`[statement] Attested account: ${creds.address} (${creds.username})`);
    }
  });

  afterAll(() => {
    clients.forEach((c) => c.destroy());
    client?.destroy();
  });

  it("chain is producing finalized blocks", async () => {
    const block = await client.getFinalizedBlock();
    console.log(`[statement] Finalized block #${block.number} (${block.hash})`);

    expect(block.number).toBeGreaterThan(0);
    expect(block.hash).toBeTruthy();
  });

  it.skipIf(!needsAttestation())("device uniqueness backend is healthy", async () => {
    const start = Date.now();
    const res = await fetch(`${network.deviceUniquenessBackend}/healthcheck`, {
      signal: AbortSignal.timeout(10_000),
    });
    const elapsed = Date.now() - start;
    expect(res.ok).toBe(true);

    const body = (await res.json()) as { status: string; service: string };
    console.log(`[statement] Backend health: ${body.status} (${body.service}, ${elapsed}ms)`);
    expect(body.status).toBe("ok");
  });

  /**
   * A product-sdk client publishing as `secret`, with the transport a host would provide. With
   * `waitForAllowance`, it returns once the claimed allowance is usable on the node it publishes to.
   */
  async function connectClient(secret: Uint8Array, { waitForAllowance = false } = {}): Promise<StatementStoreClient> {
    const transport = createNodeStatementTransport(network.people.ws, secret);
    const client = new StatementStoreClient({ appName: `pop-e2e-${Date.now()}`, transport: transport.transport });
    await client.connect({ mode: "local", signer: transport.signer });
    clients.push(client);
    if (waitForAllowance) await transport.waitForAllowance(ALLOWANCE_TIMEOUT_MS);
    return client;
  }

  it.skipIf(!needsAttestation())(
    "claims a statement allowance for the product key",
    async () => {
      const output = await claimStatementAllowance(creds.mnemonic, deriveSr25519PublicKey(statementSecret));
      console.log(`[statement] truapi-host alloc-check:\n${output.trim()}`);
    },
    // Outlasts alloc-check's own 240 s timeout, so its error surfaces instead of vitest's.
    300_000,
  );

  it.skipIf(!needsAttestation())("Statement Store write succeeds with the product key", async () => {
    const statements = await connectClient(statementSecret, { waitForAllowance: true });
    const result = await statements.publish({ probe: Date.now() });
    if (!result.ok) throw result.error;
  });

  it.skipIf(!needsAttestation())(
    "Statement Store write + read roundtrip",
    async () => {
      const statements = await connectClient(statementSecret, { waitForAllowance: true });
      const marker = `pop-e2e-roundtrip-${Date.now()}`;
      const received = new Promise<void>((resolve) => {
        statements.subscribe<{ marker: string }>((s) => {
          if (s.data?.marker === marker) resolve();
        });
      });

      const result = await statements.publish({ marker });
      if (!result.ok) throw result.error;
      await received;
      console.log(`[statement] Roundtrip: data verified`);
    },
    ALLOWANCE_TIMEOUT_MS + 60_000,
  );

  it.skipIf(!needsAttestation())(
    "non-attested account is rejected by Statement Store",
    async () => {
      const entropy = new Uint8Array(32);
      crypto.getRandomValues(entropy);
      const statements = await connectClient(createSr25519Secret(entropy));

      const result = await statements.publish({ shouldBe: "rejected" });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeInstanceOf(StatementSubmitError);
        expect((result.error as StatementSubmitError).detail).toBeInstanceOf(NoAllowanceError);
      }
      console.log(`[statement] Non-PoP account correctly rejected with NoAllowanceError`);
    },
  );
});
