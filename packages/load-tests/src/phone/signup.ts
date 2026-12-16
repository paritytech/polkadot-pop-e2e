// The sign-up job: each bot of this machine opens the app in its own truapi-host at a tap time in the
// game's registration and taps Register as a person would (signup-ghost.ts).
import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Histogram } from "../histogram.js";
import { waitForGame } from "../join.js";
import { hostMnemonic } from "../keys.js";
import { shardBots, type Shard } from "../host.js";
import { bump } from "../stats.js";
import { APP_NETWORKS, connectPeople, type Target } from "../target.js";
import { iso, sleepUntil, withTimeout } from "../time.js";
import type { SignUpGhostPlan, SignUpGhostResult } from "./signup-outcome.js";

export interface SignUpOptions {
  target: Target;
  /** The lite bots' seed and first bot index: bot `firstBot + offset` is host `firstBot + offset` of `seed`. */
  seed: string;
  firstBot: number;
  players: number;
  shard: Shard;
  /** Taps spread uniformly over `windowMs`, ending `marginMs` before the game's registration ends. */
  windowMs: number;
  marginMs: number;
  /** Hosts running at once on this machine; a bot whose tap time finds every slot taken starts late. */
  concurrency: number;
  /** The game playing at this chain time, else the closest one scheduled. */
  gameAt: number | undefined;
  registrationWaitMs: number;
  productId: string;
  binary: string;
  /** `--stack <location>` or `--network <key>`: the stack the hosts run against. */
  stackArgs: string[];
  runId: string;
  outDir: string;
}

/** Counts of one machine's sign-ups that sum across machines (stats.ts `addCounts`). */
export interface SignUpCounts {
  outcomes: Record<string, number>;
  /** From the tap to the end of the sign-up. */
  durationMs: Histogram;
  seatPaths: Record<string, number>;
  errors: Record<string, number>;
}

/** A machine's `signup.n<players>.shard<i>.json`, which the summary job merges with the other machines'. */
export interface SignUpShardResult {
  layer: "signup";
  target: string;
  players: number;
  shard: Shard;
  signUp: SignUpCounts;
}

export interface SignUpRun {
  result: SignUpShardResult;
  gameIndex: number;
  registrationEnds: number;
  window: { start: number; end: number };
  /** From the host's start to the tap. */
  openToTapMs: Histogram;
  /** Bots that started over `LATE_START_MS` after their tap time, every host slot being taken. */
  lateStarts: number;
  concurrency: number;
}

const SCRIPT = resolve(import.meta.dirname, "signup-ghost.ts");
/** The app checkout `app/prepare.sh` makes, as `appModule` reads it. */
const APP_ROOT = process.env.APP_ROOT ?? resolve(import.meta.dirname, "../../.app");
/** How long a sign-up may go on past the registration's end: the app's 45 s after the wire, then finality. */
const AFTER_CLOSE_MS = 90_000;
/** The bind's 120 s deadline (individuality-sign-up free-seat.ts) and a margin. */
const SEAT_WAIT_MS = 150_000;
const EXIT_GRACE_MS = 30_000;
const LATE_START_MS = 5_000;
/** The earliest a tap goes out after the plan: a host's start and the app's first reads. */
const START_LEAD_MS = 10_000;

/** The time a machine's sign-ups take once the game is in registration: the tap window `windowMs`, ending `marginMs` before the registration's end. */
export const signUpLeadMs = ({ windowMs, marginMs }: { windowMs: number; marginMs: number }) => START_LEAD_MS + windowMs + marginMs;
/**
 * The tap window `windowMs` long, ending `marginMs` before `registrationEnds` (ms). Fails when it starts
 * before `now`: a game is in Registration from its creation on, which can be as late as the pallet's
 * registration phase before its end.
 */
export function signUpWindow(registrationEnds: number, now: number, { windowMs, marginMs }: { windowMs: number; marginMs: number }): { start: number; end: number } {
  const end = registrationEnds - marginMs;
  if (end - windowMs < now) {
    throw new Error(
      `a ${windowMs / 60_000} min sign-up window ending ${marginMs / 1000} s before the registration's end (${iso(registrationEnds / 1000)}) doesn't fit in the ${Math.max(0, Math.round((registrationEnds - now) / 1000))} s of it left`,
    );
  }
  return { start: end - windowMs, end };
}

/** One tap time per bot, uniform over `window`, from `random` in [0, 1). */
export function planTaps(count: number, window: { start: number; end: number }, random: () => number = Math.random): number[] {
  return Array.from({ length: count }, () => window.start + random() * (window.end - window.start));
}

/** The counts of `results`, a bot without a result counted as failed with its exit reason. */
export function tallySignUps(results: Array<SignUpGhostResult | { exit: string }>): SignUpCounts {
  const counts: SignUpCounts = { outcomes: {}, durationMs: new Histogram(), seatPaths: {}, errors: {} };
  for (const result of results) {
    if ("exit" in result) {
      bump(counts.outcomes, "failed");
      bump(counts.errors, result.exit);
      continue;
    }
    bump(counts.outcomes, result.outcome);
    bump(counts.seatPaths, result.seatPath);
    if (result.errorClass) bump(counts.errors, result.errorClass);
    if (result.durations.signUp !== undefined) counts.durationMs.add(result.durations.signUp);
  }
  return counts;
}

const seconds = (ms: number | null) => (ms === null ? "–" : `${(ms / 1000).toFixed(1)} s`);
const listCounts = (counts: Record<string, number>) =>
  Object.entries(counts)
    .sort(([, left], [, right]) => right - left)
    .map(([key, count]) => `${key} ${count}`)
    .join(", ") || "none";
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 19);

export function signUpMarkdown(run: SignUpRun): string {
  const { result, window } = run;
  const signUp = result.signUp;
  const bots = Object.values(signUp.outcomes).reduce((sum, count) => sum + count, 0);
  const tap = signUp.durationMs.summary();
  const open = run.openToTapMs.summary();
  return [
    `### Sign-up · machine ${result.shard.index} of ${result.shard.count}`,
    "",
    `- ${bots} of ${result.players} bots on ${result.target}, one truapi-host each, up to ${run.concurrency} at once, tapping over ${clock(window.start)}–${clock(window.end)} UTC; game ${run.gameIndex}'s registration ends ${iso(run.registrationEnds / 1000)}`,
    `- outcomes: ${listCounts(signUp.outcomes)}`,
    `- seat at the tap: ${listCounts(signUp.seatPaths)}`,
    `- tap to end p50 / p95 / max: ${[tap.p50, tap.p95, tap.max].map(seconds).join(" / ")} over ${tap.count} taps`,
    `- app open to tap p50 / p95 / max: ${[open.p50, open.p95, open.max].map(seconds).join(" / ")}`,
    `- errors: ${listCounts(signUp.errors)}`,
    ...(run.lateStarts > 0 ? [`- ${run.lateStarts} bots started over ${LATE_START_MS / 1000} s after their tap time, every host slot taken`] : []),
  ].join("\n");
}

/** Signs this machine's bots up to the run's game, each from its own host at its tap time, and writes the shard result. */
export async function runSignUps(options: SignUpOptions): Promise<SignUpRun> {
  const { target, shard } = options;
  if (!existsSync(join(APP_ROOT, "apps/jollity-app/lib/game-source.ts"))) throw new Error(`no app checkout at ${APP_ROOT}: run packages/load-tests/app/prepare.sh`);
  const offsets = shardBots(options.players, shard);
  if (offsets.length === 0) throw new Error(`machine ${shard.index} has no bots: ${options.players} bots for ${shard.count} machines`);

  const { client, engine } = connectPeople(target);
  const calendar = await (async () => {
    const game = await waitForGame(engine, options.gameAt, options.marginMs + START_LEAD_MS, options.registrationWaitMs);
    return { game, chainNow: await withTimeout(engine.now(), 30_000, "chain time read") };
  })().finally(() => client.destroy());
  const { game } = calendar;
  const registrationEnds = Date.now() + (game.registration_ends - calendar.chainNow) * 1000;
  const window = signUpWindow(registrationEnds, Date.now() + START_LEAD_MS, options);
  const endAt = registrationEnds + AFTER_CLOSE_MS;
  const taps = planTaps(offsets.length, window)
    .map((tapAt, position) => ({ tapAt, bot: options.firstBot + offsets[position] }))
    .sort((left, right) => left.tapAt - right.tapAt);
  console.log(`[signup] ${taps.length} bots tap for game ${game.index} over ${clock(window.start)}–${clock(window.end)} UTC; registration ends ${iso(registrationEnds / 1000)}`);

  const workDir = resolve(options.outDir, "signup");
  const planDir = join(tmpdir(), "pop-e2e-load", options.runId, "signup");
  await Promise.all([mkdir(workDir, { recursive: true }), mkdir(planDir, { recursive: true })]);
  const running = new Set<Promise<void>>();
  const outcomes: Array<Promise<SignUpGhostResult | { exit: string }>> = [];
  let lateStarts = 0;
  for (const { tapAt, bot } of taps) {
    await sleepUntil(tapAt);
    while (running.size >= options.concurrency) await Promise.race(running);
    if (Date.now() - tapAt > LATE_START_MS) lateStarts += 1;
    const outcome = startBot(options, bot, { seatWaitMs: SEAT_WAIT_MS, endAt, workDir, planDir });
    const slot = outcome.then(() => void running.delete(slot));
    running.add(slot);
    outcomes.push(outcome);
  }
  const results = await Promise.all(outcomes);
  const openToTapMs = new Histogram();
  for (const result of results) {
    if ("exit" in result || result.durations.seat === undefined) continue;
    openToTapMs.add((result.durations.open ?? 0) + result.durations.seat);
  }
  const result: SignUpShardResult = { layer: "signup", target: target.label, players: options.players, shard, signUp: tallySignUps(results) };
  await writeFile(join(options.outDir, `signup.n${options.players}.shard${shard.index}.json`), JSON.stringify(result));
  return { result, gameIndex: game.index, registrationEnds, window, openToTapMs, lateStarts, concurrency: options.concurrency };
}

/** Bot `bot`'s host running signup-ghost.ts, resolving to its result once it exits or is killed at `endAt` and a grace. */
async function startBot(
  options: SignUpOptions,
  bot: number,
  run: { seatWaitMs: number; endAt: number; workDir: string; planDir: string },
): Promise<SignUpGhostResult | { exit: string }> {
  const name = `bot${bot}`;
  const resultPath = join(run.workDir, `${name}.result.json`);
  const planPath = join(run.planDir, `${name}.plan.json`);
  await writeFile(planPath, JSON.stringify({ bot, seatWaitMs: run.seatWaitMs, endAt: run.endAt, resultPath } satisfies SignUpGhostPlan));
  const log = createWriteStream(join(run.workDir, `${name}.log`));
  const child = spawn(options.binary, ["signing-host", ...options.stackArgs, "--product-id", options.productId, "--auto-accept", "--script", SCRIPT], {
    env: {
      ...process.env,
      TRUAPI_HOST_NO_UPDATE: "1",
      TRUAPI_HOST_BASE_PATH: join(run.planDir, name),
      HOST_CLI_SIGNER_MNEMONIC: hostMnemonic(options.seed, bot),
      NEXT_PUBLIC_NETWORK_NAME: APP_NETWORKS[options.target.network],
      APP_ROOT,
      SIGNUP_PLAN: planPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Both streams share one file, so neither may end it: stderr can still write after stdout ended.
  child.stdout!.pipe(log, { end: false });
  child.stderr!.pipe(log, { end: false });
  child.once("close", () => log.end());
  const timer = setTimeout(() => child.kill("SIGKILL"), Math.max(0, run.endAt + EXIT_GRACE_MS - Date.now()));
  const exit = await new Promise<string | null>((done) => {
    child.once("error", (error) => done(`spawn: ${error.message}`));
    child.once("exit", (code, signal) => done(code === 0 ? null : signal ? `signal ${signal}` : `exit ${code}`));
  }).finally(() => clearTimeout(timer));
  const result = await readFile(resultPath, "utf8").then((text) => JSON.parse(text) as SignUpGhostResult, () => undefined);
  return result ?? { exit: exit ?? "no result" };
}
