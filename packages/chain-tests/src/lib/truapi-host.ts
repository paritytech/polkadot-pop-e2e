/**
 * The host side of the tests, run through the truapi-host CLI so the gate
 * exercises the same truapi core hosts ship: attestation, the statement
 * allowance and PGAS claims, Honour votes and clears, and the personhood product's alias. The CLI
 * runs against the stack the tests read: the `STACK` descriptor when set, such as a gate fork's,
 * else the network's built-in one.
 */
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { HonourAction } from "@parity/truapi";
import { PERSONHOOD_PRODUCT_NAME } from "@parity/product-sdk-individuality";
import { fromHex, toHex } from "polkadot-api/utils";
import { getNetworkConfig, networkKey, truapiHostStackArgs } from "../config/networks.js";
import { ATTEST_TIMEOUT_MS } from "./attestation-budget.js";

const run = promisify(execFile);

const PINNED_VERSION: string = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf-8"),
).devDependencies["@parity/truapi"];

const binary = () => process.env.TRUAPI_HOST_BIN ?? "truapi-host";

/** The dotNS TLD truapi derives the person's identities under on this network. */
export const networkSuffix = () => getNetworkConfig().tld;

let pinnedCheck: Promise<void> | undefined;

/**
 * Fails, with the `[truapi-host-setup]` marker, unless the truapi-host the tests
 * run is the release package.json pins as `@parity/truapi`. Checked once per run.
 */
export function assertPinnedVersion(): Promise<void> {
  pinnedCheck ??= (async () => {
    const bin = binary();
    let version: string;
    try {
      const { stdout } = await run(bin, ["--version"], { env: { ...process.env, TRUAPI_HOST_NO_UPDATE: "1" } });
      version = stdout.trim();
    } catch (err: any) {
      throw new Error(`[truapi-host-setup] cannot run ${bin}: ${err.message}`);
    }
    if (version !== `truapi-host ${PINNED_VERSION}`) {
      throw new Error(`[truapi-host-setup] ${bin} is ${version}, but package.json pins @parity/truapi ${PINNED_VERSION}`);
    }
  })();
  return pinnedCheck;
}

async function truapiHost(mnemonic: string, args: string[], timeoutMs: number): Promise<string> {
  await assertPinnedVersion();
  if (!getNetworkConfig().features.identity) {
    throw new Error(`[truapi-host-setup] truapi-host doesn't have a CLI preset for network ${networkKey()}`);
  }
  const bin = binary();
  try {
    const { stdout } = await run(bin, [...args, ...truapiHostStackArgs()], {
      env: { ...process.env, HOST_CLI_SIGNER_MNEMONIC: mnemonic, TRUAPI_HOST_NO_UPDATE: "1" },
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (err: any) {
    const output = [err.stdout, err.stderr].filter(Boolean).join("\n").trim();
    const killed = err.killed ? ` (killed after ${timeoutMs / 1000}s)` : "";
    throw new Error(`[truapi-host] ${args[0]} failed${killed}: ${output || err.message}`);
  }
}

export interface AttestedIdentity {
  address: string;
  liteUsername: string;
}

/** Attests `mnemonic`'s identity and waits until it is a ring member. */
export async function attest(mnemonic: string, usernameBase: string): Promise<AttestedIdentity> {
  // Above attest's own worst case, so its error arrives before the kill does.
  const stdout = await truapiHost(mnemonic, ["attest", "--username", usernameBase], ATTEST_TIMEOUT_MS);
  let identity: Partial<AttestedIdentity> = {};
  try {
    identity = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  } catch {}
  if (!identity.address || !identity.liteUsername) {
    throw new Error(`[truapi-host-setup] attest printed no identity: ${stdout.trim()}`);
  }
  return identity as AttestedIdentity;
}

/** Registers `target` for a statement-store allowance from the person's ring membership. */
export async function claimStatementAllowance(mnemonic: string, target: Uint8Array): Promise<string> {
  return truapiHost(mnemonic, ["alloc-check", "--target", toHex(target), "--submit"], 240_000);
}

// Asset Hub imports People's ring revisions over XCM, which can outlast pgas-check's own wait.
const RING_REVISION_LAG = /Asset Hub (pruned|has not imported) ring/;
const PGAS_ATTEMPTS = 3;

/**
 * Claims the day's PGAS allowance, credited to `target`. Retries while Asset Hub
 * lags People's ring, and fails with the CLI's error once `deadline` passes.
 */
export async function claimPgas(mnemonic: string, target: Uint8Array, deadline: number): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("[truapi-host] pgas-check: no time left before the deadline");
    try {
      return await truapiHost(mnemonic, ["pgas-check", "--target", toHex(target), "--submit"], remaining);
    } catch (err) {
      if (attempt === PGAS_ATTEMPTS || !RING_REVISION_LAG.test((err as Error).message)) throw err;
      console.log(`[truapi-host] pgas-check: Asset Hub behind People's ring, retrying (${attempt}/${PGAS_ATTEMPTS})`);
    }
  }
}

/** The People (full person) ring member key truapi derives from `mnemonic`. */
export async function peopleMemberKey(mnemonic: string): Promise<Uint8Array> {
  const stdout = await truapiHost(mnemonic, ["alloc-check"], 120_000);
  const key = stdout.match(/^People member=(0x[0-9a-f]{64})\b/m)?.[1];
  if (!key) throw new Error(`[truapi-host-setup] alloc-check printed no People member key: ${stdout.trim()}`);
  return fromHex(key);
}

export interface HonourRequest {
  tag: string;
  action: HonourAction;
}

/** What the host reported for one request of `sendHonourRequests`. */
export interface HonourOutcome {
  tag: string;
  /** `honour.vote`'s or `honour.clear`'s error; absent when the host took the request. */
  error?: unknown;
  /** The first status that shows a block or an end: `InBlock`, `Done`, `Failed` or `None`. */
  status?: { tag: string; value?: unknown };
}

const HONOUR_SCRIPT = fileURLToPath(new URL("../../host-scripts/honour.js", import.meta.url));

// Approved, so a host rejection such as `NotEligible` is the request's `error`.
const HONOUR_SHEETS: ReadonlySet<string> = new Set(["cast Honour vote", "clear Honour vote", "acknowledge Honour notice"]);

/**
 * Sends `requests` on tag subjects as `mnemonic`'s person, through the host's `honour.vote` and
 * `honour.clear`, and returns each request's outcome once its status shows a block or an end.
 * Fails when the script fails or prints fewer outcomes than requests.
 */
export async function sendHonourRequests(
  mnemonic: string,
  requests: HonourRequest[],
  timeoutMs: number,
): Promise<HonourOutcome[]> {
  const output = await runScriptInTerminal(
    mnemonic,
    HONOUR_SCRIPT,
    { HONOUR_REQUESTS: JSON.stringify(requests) },
    HONOUR_SHEETS,
    timeoutMs,
  );
  const outcomes = output
    .split("\n")
    .filter((line) => line.startsWith('{"honourRequest":'))
    .map((line) => {
      // host-scripts/honour.js prints one outcome per line in this shape.
      const entry: { honourRequest: HonourOutcome } = JSON.parse(line);
      return entry.honourRequest;
    });
  if (outcomes.length !== requests.length) {
    throw new Error(`[truapi-host] the Honour script reported ${outcomes.length} of ${requests.length} requests:\n${output}`);
  }
  return outcomes;
}

export type PersonAliasStep = "bind" | "unset";

/** What one step of `runPersonAliasStep` did on chain. */
export interface PersonAliasOutcome {
  /** The personhood product's account 0, which the alias is bound to. */
  address: string;
  /** The best block that included the transaction. */
  block: number;
  /** The dispatch error; absent when the call succeeded. */
  error?: string;
}

const PERSON_ALIAS_SCRIPT = fileURLToPath(new URL("../../host-scripts/person-alias.js", import.meta.url));

const PERSON_ALIAS_SHEETS: ReadonlySet<string> = new Set(["create account proof", "create transaction"]);

/**
 * Runs a step of the personhood product's Resources alias as `mnemonic`'s person, on the People
 * chain with genesis `peopleGenesis`: `bind` binds the product's account 0 to the alias, and
 * `unset` sends `People.unset_alias_account` as the alias from that account. Fails when the script
 * fails or reports no outcome.
 */
export async function runPersonAliasStep(
  mnemonic: string,
  step: PersonAliasStep,
  peopleGenesis: string,
  timeoutMs: number,
): Promise<PersonAliasOutcome> {
  const output = await runScriptInTerminal(
    mnemonic,
    PERSON_ALIAS_SCRIPT,
    { PERSON_ALIAS_STEP: step, PEOPLE_GENESIS: peopleGenesis },
    PERSON_ALIAS_SHEETS,
    timeoutMs,
    `${PERSONHOOD_PRODUCT_NAME}.${networkSuffix()}`,
  );
  const line = output.split("\n").find((entry) => entry.startsWith('{"personAlias":'));
  if (!line) throw new Error(`[truapi-host] the person alias script reported no outcome:\n${output}`);
  // host-scripts/person-alias.js prints its outcome in this shape.
  const entry: { personAlias: PersonAliasOutcome } = JSON.parse(line);
  return entry.personAlias;
}

const ANSI_ESCAPE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const SHEET = /── confirm: (.+?) ──[\s\S]*?\[y\] Approve/g;

/**
 * Runs a product `script` in a signing host, as `productId` when set, and answers each
 * confirmation sheet: Approve when its action is in `approvalActions`, else Reject. Returns the
 * host's output.
 *
 * The host takes an Honour sheet's answer only from a terminal, so the CLI runs in one. Each run
 * starts from empty host state, so a vote an earlier run left without a final status doesn't
 * hold up a clear of it as `InProgress`.
 */
async function runScriptInTerminal(
  mnemonic: string,
  script: string,
  env: Record<string, string>,
  approvalActions: ReadonlySet<string>,
  timeoutMs: number,
  productId?: string,
): Promise<string> {
  await assertPinnedVersion();
  const productArgs = productId ? ["--product-id", productId] : [];
  const [terminal, terminalArgs] = inTerminal([
    binary(),
    "signing-host",
    "--script",
    script,
    ...productArgs,
    ...truapiHostStackArgs(),
  ]);
  const basePath = mkdtempSync(join(tmpdir(), "truapi-host-state-"));
  const child = spawn(terminal, terminalArgs, {
    env: {
      ...process.env,
      ...env,
      HOST_CLI_SIGNER_MNEMONIC: mnemonic,
      TRUAPI_HOST_BASE_PATH: basePath,
      TRUAPI_HOST_NO_UPDATE: "1",
      // How the host submits and follows the transaction, in the output a failure reports.
      RUST_LOG: "info,truapi::durable=debug,truapi::runtime::honour=debug",
    },
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let raw = "";
  const text = () => raw.replace(ANSI_ESCAPE, "").replaceAll("\r", "");
  let sheetCount = 0;
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const finish = (code: number | null) => {
        clearTimeout(timer);
        child.kill("SIGTERM");
        resolve(code);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`[truapi-host] signing-host --script killed after ${timeoutMs / 1000}s:\n${text()}`));
      }, timeoutMs);
      child.stdout.on("data", (chunk: string) => {
        raw += chunk;
        const output = text();
        for (const [, action = ""] of [...output.matchAll(SHEET)].slice(sheetCount)) {
          child.stdin.write(approvalActions.has(action) ? "y\r" : "n\r");
          sheetCount++;
        }
        // The host prints these as it exits, but a terminal wrapper can outlive it.
        if (output.includes("✓ Script finished")) finish(0);
        else if (output.includes("Script failed")) finish(1);
      });
      child.stderr.on("data", (chunk: string) => (raw += chunk));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`[truapi-host-setup] cannot run ${terminal} for a terminal: ${err.message}`));
      });
      child.on("close", finish);
    });
    if (exitCode !== 0) throw new Error(`[truapi-host] signing-host --script exited with ${exitCode}:\n${text()}`);
    return text();
  } finally {
    rmSync(basePath, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * `command` run in a new terminal: util-linux `script` on Linux, Python's `pty` on macOS, whose
 * `script` rejects a stdin that is not a terminal.
 */
function inTerminal(command: string[]): [string, string[]] {
  if (process.platform === "darwin") {
    return ["python3", ["-c", "import pty, sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)", ...command]];
  }
  const shellCommand = command.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");
  return ["script", ["--quiet", "--return", "--flush", "--command", shellCommand, "/dev/null"]];
}
