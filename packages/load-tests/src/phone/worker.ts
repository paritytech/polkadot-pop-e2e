// What a phone's Jollity worker did, read from what the worker leaves behind: its log in host
// storage (apps/jollity-worker/src/state.ts `workerLog`, read with the app's own reader), its
// console lines and the chat messages the CLI host recorded (`TRUAPI_CHAT_LOG`).
import { Histogram } from "../histogram.js";
import { addCounts, bump } from "../stats.js";
import type { WorkerEvidence } from "./app.js";

/** What a machine's workers did, summed over their bots with `add`. */
export class WorkerStats {
  /** Bots whose worker ran. */
  bots = 0;
  /** How the worker bundle loaded: `loaded`, or the error; and how long the import took. */
  loads: Record<string, number> = {};
  loadMs = new Histogram();
  /** NFT credit claims (src/mint.ts): `landed`, `already claimed`, `failed: <error>` per failed send, `gave up`, `allowance: <answer>` and `waits: <why>`. */
  mints: Record<string, number> = {};
  /** Prize claims the worker sent from the chat (src/claim.ts): `claimed from the chat`, or how they failed. */
  prizeClaims: Record<string, number> = {};
  /** Won prizes the worker's poll saw claimed on chain, by whoever claimed them, the app's automatic claim included. */
  seenClaimedOnChain = 0;
  /** Chat messages the worker posted, by type (`jollity.gamecard`, `jollity.intro`) or `text`, and the bots and rooms it registered. */
  chat: Record<string, number> = {};
  /** TURN passes the worker stored for the app (`stored`), and bots whose worker stored none (`none`): the app's own pass was still fresh, or the fetch failed, which the worker reports to its telemetry alone. */
  turnPass: Record<string, number> = {};
  /** The chain poll: its heartbeats (one every 4th poll), game reads that started failing, and ticks that threw. */
  poll: Record<string, number> = {};
  /** Notifications the worker had booked when it left. */
  notifications = 0;
  /** Other errors the worker logged, by message with numbers masked. */
  errors: Record<string, number> = {};
  /** Bots whose worker log may have lost lines before they were read: it keeps only its last lines. */
  logGap = 0;
  /** Phones whose worker wrote no result: counted by the runner. */
  missing = 0;

  /** Adds the counts of `other`, a `WorkerStats` or its JSON. */
  add(other: WorkerStats): void {
    addCounts(this, other);
  }
}

/** `LogEntry` of apps/jollity-worker/src/state.ts. */
export type WorkerLogEntry = WorkerEvidence["log"][number];

/** The worker keeps its last 100 log lines (state.ts `LOG_MAX`). */
const WORKER_LOG_MAX = 100;

/** How long a read of the worker's log may take. */
export const WORKER_LOG_READ_MS = 30_000;

/** A message as a count key: numbers masked, so lines differing only in a game, block or path fall together. */
export const masked = (text: string) => text.replace(/\d+/g, "N").slice(0, 100);

const LOG_LINES: Array<[RegExp, (stats: WorkerStats, match: RegExpMatchArray) => void]> = [
  [/^Minted the collectible of game \d+/, (stats) => bump(stats.mints, "landed")],
  [/^The collectible of game \d+ was already claimed/, (stats) => bump(stats.mints, "already claimed")],
  [/^Minting gives up on the collectible/, (stats) => bump(stats.mints, "gave up")],
  [/^Minting failed: (.*)/s, (stats, [, reason]) => bump(stats.mints, `failed: ${masked(reason)}`)],
  [/^Minting waits: (.*?)\.?$/s, (stats, [, why]) => bump(stats.mints, `waits: ${why}`)],
  [/^Minting asked the host for the PGAS allowance: (.*)/s, (stats, [, answer]) => bump(stats.mints, `allowance: ${masked(answer)}`)],
  [/^The prize of game \d+ was claimed from the chat\./, (stats) => bump(stats.prizeClaims, "claimed from the chat")],
  [/^The prize of game \d+ was claimed\./, (stats) => stats.seenClaimedOnChain++],
  [/^The claim of the prize of game \d+ ended (\S+)/, (stats, [, failure]) => bump(stats.prizeClaims, failure.replace(/:$/, ""))],
  [/^TURN pass kept for/, (stats) => bump(stats.turnPass, "stored")],
  [/^heartbeat #/, (stats) => bump(stats.poll, "heartbeat")],
];

/** Counts the worker's log lines into `stats`: the ones above by what they say, other errors by message. */
export function countWorkerLog(stats: WorkerStats, entries: readonly WorkerLogEntry[]): void {
  for (const { kind, text } of entries) {
    const line = LOG_LINES.find(([pattern]) => pattern.test(text));
    if (line) line[1](stats, text.match(line[0])!);
    else if (kind === "error") bump(stats.errors, masked(text));
  }
}

const logKey = ({ time, text }: WorkerLogEntry) => `${time} ${text}`;

/**
 * The lines of `log` not in `seen`, which it adds them to, and whether lines may be lost before
 * this read: the log keeps only its last lines, so a first read finding it full, or a later read
 * whose oldest line is new, may have missed some.
 */
export function freshLogLines(seen: Set<string>, log: readonly WorkerLogEntry[]): { fresh: WorkerLogEntry[]; gap: boolean } {
  const gap = seen.size === 0 ? log.length >= WORKER_LOG_MAX : log.length > 0 && !seen.has(logKey(log[0]));
  const fresh = log.filter((entry) => !seen.has(logKey(entry)));
  for (const entry of fresh) seen.add(logKey(entry));
  return { fresh, gap };
}

/** The worker's console tag (src/index.ts `TAG`), which its sub-tags extend, as `[jollity-chat:daily-dollar]`. */
const CONSOLE_TAG = "[jollity-chat";

/** Counts one of the worker's console lines into `stats`, given its arguments; lines without the worker's tag are not its own. */
export function countWorkerConsole(stats: WorkerStats, level: "log" | "warn" | "error", args: readonly unknown[]): void {
  if (typeof args[0] !== "string" || !args[0].startsWith(CONSOLE_TAG)) return;
  const text = typeof args[1] === "string" ? args[1] : "";
  if (text === "the game read failed") bump(stats.poll, "game read failed");
  else if (text === "tick failed") bump(stats.poll, "tick failed");
  else if (level !== "log") bump(stats.errors, `${args[0]} ${masked(text)}`);
}

/** Counts the chat transcript the CLI host wrote (`TRUAPI_CHAT_LOG`, one JSON object per line) into `stats`. */
export function countChatTranscript(stats: WorkerStats, transcript: string): void {
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as { kind?: string; variant?: string; payload?: string };
    if (entry.kind !== "message") {
      bump(stats.chat, entry.kind ?? "unknown");
      continue;
    }
    if (entry.variant !== "Custom") {
      bump(stats.chat, (entry.variant ?? "unknown").toLowerCase());
      continue;
    }
    // SCALE: the content's variant byte, then its type, such as `jollity.gamecard`, as a string
    // whose length fits the compact's one-byte mode (`length << 2`), then its data.
    const payload = Buffer.from(entry.payload ?? "", "hex");
    bump(stats.chat, (payload[1] & 3) === 0 ? payload.subarray(2, 2 + (payload[1] >> 2)).toString("latin1") : "custom");
  }
}
