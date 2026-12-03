/**
 * On-demand fixture for tests that need an attested lite-person.
 *
 * Tests opt in by calling `await ensureAttested()` from their `beforeAll`.
 * The first call within a vitest run attests a fresh account with truapi-host
 * and caches it to `.test-credentials.json`;
 * subsequent calls — from this test file OR any other in the same run —
 * read that file and return the cached account. Tests that don't need
 * an attested account never touch the DUB at all by simply not importing
 * this module.
 *
 * Vitest loads each test file in its own module context, so the
 * in-memory cache doesn't carry across files; the on-disk file is the
 * authoritative reuse signal. CI guarantees freshness by deleting the
 * file before each run (`rm -f .test-credentials.json && pnpm test`);
 * local dev gets the same single-account benefit across iterative
 * `pnpm test` invocations until the file is manually cleared.
 */
import { writeFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateMnemonic, mnemonicToEntropy } from "@polkadot-labs/hdkd-helpers";
import { getNetworkConfig } from "../config/networks.js";
import { assertPinnedVersion, attest, networkSuffix } from "./truapi-host.js";
import { personKey } from "./truapi-identity.js";
import { SEARCH_TIMEOUT_MS } from "./attestation-budget.js";
import type { AttestedCredentials } from "./credentials.js";

const CREDENTIALS_PATH = resolve(import.meta.dirname, "../../.test-credentials.json");

const SEARCH_POLL_INTERVAL_MS = 5_000;

function credentialsFor(mnemonic: string, suffix: string, username: string): AttestedCredentials {
  const entropy = mnemonicToEntropy(mnemonic);
  const key = personKey({ entropy, networkSuffix: suffix });
  return { attested: true, mnemonic, networkSuffix: suffix, address: key.address, publicKey: key.publicKey, entropy, username };
}

function parseAttested(path: string): AttestedCredentials | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    // Credentials from another network (a fork included), or under another TLD, are not reused.
    if (!raw.mnemonic || raw.network !== getNetworkConfig().name || raw.networkSuffix !== networkSuffix()) {
      return null;
    }
    return credentialsFor(raw.mnemonic, raw.networkSuffix, raw.username);
  } catch {
    return null;
  }
}

let inflight: Promise<AttestedCredentials> | null = null;
// Permanent failure marker. vitest's poolOptions=singleFork keeps module
// state across test files within one run, so once the first ensureAttested
// call has determined DUB is broken, every subsequent caller (in any later
// test file's beforeAll) can fail-fast off this rather than re-paying the
// attestation AND surfacing as a misleading "PGAS/Statement/Storage
// failed" signal. The cascaded failure carries an explicit prefix so the
// matrix-message renderer can group it under the DUB health line instead of
// listing it as an independent failure.
let cachedFailure: Error | null = null;
const DUB_CASCADE_PREFIX =
  "[dub-cascade] Device uniqueness backend attestation already failed earlier in this run — see the device uniqueness backend health probe for the real signal";

/**
 * Capability check: does the active network advertise a device uniqueness backend
 * we can attest against? Use this in `describe.skipIf` / `it.skipIf` to
 * skip attestation-dependent tests cleanly on networks where DUB isn't
 * deployed yet — same pattern as `features.pgas` for Revive-paid tests.
 *
 * Treat DUB presence as a capability, not a hard requirement: a missing DUB
 * is a known-network-state, not a test failure. Tests that bypass this
 * gate and call `ensureAttested()` directly will still throw a loud error
 * (see below) so the omission shows up as a fixable bug, not a silent skip.
 */
export function needsAttestation(): boolean {
  return getNetworkConfig().deviceUniquenessBackend !== null;
}

export function ensureAttested(): Promise<AttestedCredentials> {
  if (cachedFailure) return Promise.reject(cachedFailure);
  if (inflight) return inflight;
  inflight = doEnsureAttested().catch((err) => {
    inflight = null;
    // Tag the error so downstream consumers (and the report renderer) can
    // distinguish "DUB is broken" from "the test of PGAS/Statement/etc. is
    // broken". The first failure carries the original attested-fixture
    // message; later callers see a short cascade marker.
    if (err instanceof Error && err.message.includes("[attested-fixture]")) {
      cachedFailure = new Error(`${DUB_CASCADE_PREFIX}\n\nFirst failure was:\n${err.message}`);
    } else {
      cachedFailure = err instanceof Error ? err : new Error(String(err));
    }
    throw err;
  });
  return inflight;
}

async function doEnsureAttested(): Promise<AttestedCredentials> {
  const cached = parseAttested(CREDENTIALS_PATH);

  if (cached) {
    console.log(
      `[attested-fixture] Reusing ${cached.address} (${cached.username}) from .test-credentials.json`,
    );
    return cached;
  }

  const network = getNetworkConfig();
  if (!network.deviceUniquenessBackend) {
    // Reaching this branch means a test forgot to gate itself with
    // `needsAttestation()` / `describe.skipIf(!needsAttestation())`. Loud
    // throw is the desired behavior — the gate is the contract.
    throw new Error(
      `[attested-fixture] Network ${network.name} doesn't have a deviceUniquenessBackend. ` +
        "Gate attestation-dependent tests with `describe.skipIf(!needsAttestation())` " +
        "or `it.skipIf(!needsAttestation())`.",
    );
  }

  console.log(`[attested-fixture] Network: ${network.name}`);
  console.log(`[attested-fixture] Device uniqueness backend: ${network.deviceUniquenessBackend}`);

  await assertPinnedVersion();

  const mnemonic = generateMnemonic(128);
  const usernameBase = `etest${randomLetters(8)}`;
  const start = Date.now();
  const identity = await attest(mnemonic, usernameBase).catch((err: Error) => {
    // A missing preset or unreadable CLI output is the suite's fault, not the backend's.
    if (err.message.includes("[truapi-host-setup]")) throw err;
    // attest's last step waits for the People ring builder, which is not the backend's fault.
    if (err.message.includes("did not appear in any personhood ring")) {
      throw new Error(`Ring inclusion timed out: ${err.message}`);
    }
    throw new Error(`[attested-fixture] ${err.message}`);
  });
  console.log(
    `[attested-fixture] truapi-host attested ${identity.address} as ${identity.liteUsername} ` +
      `(${Date.now() - start}ms)`,
  );

  const persisted = credentialsFor(mnemonic, networkSuffix(), identity.liteUsername);
  // The tests sign and prove with keys derived locally; they must own the attested account.
  if (persisted.address !== identity.address) {
    throw new Error(
      `[truapi-identity] truapi-host attested ${identity.address} but truapi-identity.ts derives ` +
        `${persisted.address}: the derivation is out of step with the pinned truapi-host`,
    );
  }

  await waitForSearchable(network.deviceUniquenessBackend, identity.liteUsername);

  writeFileSync(
    CREDENTIALS_PATH,
    JSON.stringify({
      network: network.name,
      networkSuffix: persisted.networkSuffix,
      mnemonic,
      username: persisted.username,
    }),
  );

  return persisted;
}

function randomLetters(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => String.fromCharCode(97 + (b % 26))).join("");
}

/**
 * GET /api/v1/usernames/search?prefix= — DUB's username indexer projection, which hosts
 * use to find people by username.
 */
async function searchUsername(backendUrl: string, username: string): Promise<boolean> {
  const res = await fetch(
    `${backendUrl}/api/v1/usernames/search?prefix=${encodeURIComponent(username)}`,
    { signal: AbortSignal.timeout(8_000) },
  );
  if (!res.ok) return false;
  const body = (await res.json()) as { usernames?: Array<{ username: string }> };
  return !!body.usernames?.some((u) => u.username === username);
}

/**
 * Returns once the backend's username search lists `username`, which hosts read
 * apart from the chain. Throws after `SEARCH_TIMEOUT_MS`.
 */
async function waitForSearchable(backendUrl: string, username: string): Promise<void> {
  const start = Date.now();
  let polls = 0;
  while (Date.now() - start < SEARCH_TIMEOUT_MS) {
    polls++;
    try {
      if (await searchUsername(backendUrl, username)) {
        console.log(`[attested-fixture] searchable in ${Date.now() - start}ms`);
        return;
      }
    } catch (e: any) {
      console.log(`[attested-fixture] search poll error: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, SEARCH_POLL_INTERVAL_MS));
  }
  throw new Error(
    `[attested-fixture] ${username} never reached the backend's search within ` +
      `${SEARCH_TIMEOUT_MS / 1000}s (${polls} polls) — check the backend's indexer log`,
  );
}
