// The phones job: each bot of this machine is a phone whose truapi-host runs the deployed app from
// its alarm through the game, its report and the payoff (phone/game-ghost.ts), and the Jollity
// worker beside it (phone/worker-ghost.ts).
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { promisify } from "node:util";
import { joinAtMs } from "@individuality/sign-up/reminder";
import { CONNECTION_STAGE_DURATION, gameDuration } from "@jollity/game-chain/game";
import type { PalletGame } from "@jollity/protocol/src/engine";
import { hostMnemonic, hostPlayer } from "./keys.js";
import { emptyPayoffStats, type PayoffResult } from "./phone/payoff.js";
import { PhoneStats } from "./phone/stats.js";
import { WorkerStats } from "./phone/worker.js";
import { scrapeAll, type NodeMetrics } from "./prometheus.js";
import { addCounts, bump, SignallingStats } from "./stats.js";
import { APP_NETWORKS, type Target } from "./target.js";
import { sleepUntil } from "./time.js";
import { videoGroupOf, type RunIce, type VideoRun } from "./video/run.js";
import { VideoGroups, type VideoGroup } from "./video/stats.js";

export interface Shard {
  index: number;
  count: number;
}

/** What one phone plays: written by the runner, read by `phone/game-ghost.ts`. */
export interface PhonePlan {
  /** The app's product account, the namespace of its rooms' topics. */
  namespace: string;
  /** Every bot's account: deliveries count between them alone. */
  accounts: string[];
  window: { start: number; end: number };
  /** The game the bot is signed up to, in chain seconds; its alarm opens the app. */
  gameAt: number;
  leaveAt: number;
  resultPath: string;
  /** When the phone writes its result as it stands, if it hasn't finished: before the runner kills it. */
  resultBy: number;
  /** When the worker leaves, after the app: how long a phone's host keeps its worker is an assumption of the run (`runPhones`). */
  workerLeaveAt: number;
  /** Where the worker writes its `WorkerStats`. */
  workerResultPath: string;
  /** The run's ICE settings, and this bot's group of them. */
  video: { ice: RunIce; group: VideoGroup };
}

/** What a phone writes to `resultPath`. */
export interface PhoneResult {
  stats: SignallingStats;
  video: VideoGroups;
  phones: PhoneStats;
  payoff?: PayoffResult;
}

/** A phone's processes: its truapi-host, the worker's script the host runs (phone/worker-ghost.ts) and the app's script that one starts. */
export const PHONE_PARTS = ["host", "app", "worker"] as const;
export type PhonePart = (typeof PHONE_PARTS)[number];

/** CPU and memory of the truapi-host processes a machine started, per bot. */
export interface HostUsage {
  processes: number;
  /** Processes that exited with an error, by exit code or signal. */
  failures: Record<string, number>;
  /** A phone's processes together over the game. */
  cpuPercentPerBot: number;
  rssMbPerBot: number;
  /** The same by part of the phone. */
  parts: Record<PhonePart, { cpuPercentPerBot: number; rssMbPerBot: number }>;
}

/** A machine's `host.n<players>.shard<i>.json`, which the summary job merges with the other machines'. */
export interface PhonesShardResult {
  layer: "host";
  runId: string;
  players: number;
  shard: Shard;
  target: string;
  /** The room's life, from the connection stage's start until the game's play ends. */
  window: { start: number; end: number };
  /** How late this machine started after the alarm. */
  lateMs: number;
  stats: SignallingStats;
  clientLoopDelayMs: { p50: number; p99: number; max: number };
  /** Node metrics at the window's start and end, scraped by shard 0 only. */
  metrics?: { start: NodeMetrics; end: NodeMetrics };
  hosts: HostUsage;
  /** Phones that wrote no result, such as one whose host died. */
  missingResults: number;
  video: VideoGroups;
  phones: PhoneStats;
  payoff: PayoffResult;
  worker: WorkerStats;
}

export interface PhoneRun {
  runId: string;
  /** The lite bots' seed and first bot index: bot `firstBot + offset` is host `firstBot + offset` of `seed`. */
  seed: string;
  firstBot: number;
  players: number;
  shard: Shard;
  /** The game the bots are signed up to, as read from the chain. */
  game: PalletGame;
  /** How long each phone stays after the game's play for its report and payoff. */
  stayMs: number;
  target: Target;
  /** The app's product (`gameProductId`), whose account each bot signs with. */
  productId: string;
  binary: string;
  /** `--stack <location>` or `--network <key>`: the stack the hosts run against. */
  stackArgs: string[];
  outDir: string;
  video: VideoRun;
  /** How long each phone's worker runs after the app is put away. */
  workerStayMs: number;
}

const SCRIPT = resolve(import.meta.dirname, "phone/worker-ghost.ts");
/** After the leave, a phone still running writes its result as it stands, then is killed. */
const RESULT_GRACE_MS = 30_000;
const EXIT_GRACE_MS = 60_000;

/** The bot offsets of `count` bots that shard `shard` runs, dealt to shards in turn. */
export function shardBots(count: number, shard: Shard): number[] {
  const offsets = Array.from({ length: count }, (_, offset) => offset).filter((offset) => offset % shard.count === shard.index);
  if (offsets.length === 0) throw new Error(`machine ${shard.index} has no bots: ${count} bots for ${shard.count} machines`);
  return offsets;
}

export interface HostLaunch {
  binary: string;
  stackArgs: string[];
  productId: string;
  seed: string;
  network: Target["network"];
}

/** Starts bot `bot`'s `truapi-host signing-host --script <script>`, logging both streams to `logPath`; `exit` resolves to the failure, or null on exit 0. */
export function startHost(
  host: HostLaunch,
  bot: number,
  script: string,
  options: { basePath: string; logPath: string; env: Record<string, string>; executionKind?: "worker" },
): { child: ChildProcess; exit: Promise<string | null> } {
  const log = createWriteStream(options.logPath);
  const kind = options.executionKind ? ["--execution-kind", options.executionKind] : [];
  const child = spawn(host.binary, ["signing-host", ...host.stackArgs, "--product-id", host.productId, "--auto-accept", ...kind, "--script", script], {
    env: {
      ...process.env,
      TRUAPI_HOST_NO_UPDATE: "1",
      TRUAPI_HOST_BASE_PATH: options.basePath,
      HOST_CLI_SIGNER_MNEMONIC: hostMnemonic(host.seed, bot),
      // The app's network, from which its chain reads take the genesis fallback and TLD.
      NEXT_PUBLIC_NETWORK_NAME: APP_NETWORKS[host.network],
      ...options.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Both streams share one file, so neither may end it: stderr can still write after stdout ended.
  child.stdout!.pipe(log, { end: false });
  child.stderr!.pipe(log, { end: false });
  child.once("close", () => log.end());
  const exit = new Promise<string | null>((done) => {
    child.once("error", (error) => done(`spawn: ${error.message}`));
    child.once("exit", (code, signal) => done(code === 0 ? null : signal ? `signal ${signal}` : `exit ${code}`));
  });
  return { child, exit };
}

type ProcessTable = Map<number, { parent: number; cpuSeconds: number; rssKb: number }>;
type Usage = { cpuSeconds: number; rssKb: number };

/** CPU seconds and RSS of every process, keyed by pid, with each process's parent. */
async function readProcessTable(): Promise<ProcessTable> {
  const { stdout } = await promisify(execFile)("ps", ["-A", "-o", "pid=,ppid=,time=,rss="]);
  const table: ProcessTable = new Map();
  for (const line of stdout.trim().split("\n")) {
    const [pid, parent, time, rss] = line.trim().split(/\s+/);
    // `[DD-]HH:MM:SS` on Linux, `MM:SS.ss` on macOS.
    const [days, clock] = time.includes("-") ? time.split("-") : ["0", time];
    const cpuSeconds = clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400;
    table.set(Number(pid), { parent: Number(parent), cpuSeconds, rssKb: Number(rss) });
  }
  return table;
}

/** CPU seconds and RSS of the phone whose truapi-host is `root`, by part: a process's part is its depth below the host. */
function phoneUsage(table: ProcessTable, root: number): Record<PhonePart, Usage> {
  const usage = { host: { cpuSeconds: 0, rssKb: 0 }, worker: { cpuSeconds: 0, rssKb: 0 }, app: { cpuSeconds: 0, rssKb: 0 } };
  for (const [pid, entry] of table) {
    let ancestor: number | undefined = pid;
    let depth = 0;
    for (; ancestor && ancestor !== root; depth++) ancestor = table.get(ancestor)?.parent;
    if (ancestor !== root) continue;
    const part = usage[depth === 0 ? "host" : depth === 1 ? "worker" : "app"];
    part.cpuSeconds += entry.cpuSeconds;
    part.rssKb += entry.rssKb;
  }
  return usage;
}

/**
 * Plays this machine's share of the run's bots as phones, each in its own
 * `truapi-host signing-host --execution-kind worker --script phone/worker-ghost.ts` started when
 * its alarm rings, 60 s before the game, and writes the machine's result.
 */
export async function runPhones(run: PhoneRun): Promise<PhonesShardResult> {
  const { shard, target, video, game } = run;
  const owned = shardBots(run.players, shard);
  const accounts = Array.from({ length: run.players }, (_, offset) => hostPlayer(run.seed, run.productId, run.firstBot + offset).address);
  // The room opens with the connection stage (the app's handover, lib/joined.ts `handoverAt`) and
  // lasts until the game's play ends, on the chain's timing of the game.
  const timing = { gameDate: game.game_date, reportEnds: game.report_ends, rounds: game.rounds, maxGroupSize: game.max_group_size };
  const window = { start: (game.game_date - CONNECTION_STAGE_DURATION) * 1000, end: (game.game_date + gameDuration(timing)) * 1000 };
  // The CLI host's own alarm never rings, so the runner opens the app at the alarm's time.
  const alarmAt = joinAtMs(game.game_date);
  const leaveAt = window.end + run.stayMs;
  // When a phone's host runs the worker is the host's call (truapi host_logic/worker.rs starts one
  // on demand), so the run assumes it: from the app's open at the alarm until `workerStayMs` after
  // the app is put away, for its claims of the credits the app pocketed to land (README, Phones).
  const workerLeaveAt = leaveAt + run.workerStayMs;
  const lateMs = Math.max(0, Date.now() - alarmAt);
  if (lateMs > 1_000) console.warn(`[host] starting ${lateMs} ms after the alarm`);

  const workDir = resolve(run.outDir, "hosts", `n${run.players}`);
  // Plans contain the bots' TURN credentials, so they stay out of the uploaded results.
  const planDir = join(tmpdir(), "pop-e2e-load", run.runId, `n${run.players}`);
  await Promise.all([mkdir(workDir, { recursive: true }), mkdir(planDir, { recursive: true })]);
  const processes: Array<{ child: ChildProcess; exit: Promise<string | null> }> = [];
  const resultPaths: Array<{ phone: string; worker: string }> = [];
  const launch = async (offset: number) => {
    const bot = run.firstBot + offset;
    const name = `bot${bot}`;
    const resultPath = join(workDir, `${name}.result.json`);
    const workerResultPath = join(workDir, `${name}.worker.json`);
    const planPath = join(planDir, `${name}.plan.json`);
    const plan: PhonePlan = {
      namespace: run.productId,
      accounts,
      window,
      gameAt: game.game_date,
      leaveAt,
      resultPath,
      resultBy: leaveAt + RESULT_GRACE_MS,
      workerLeaveAt,
      workerResultPath,
      video: { ice: video.ice, group: videoGroupOf(offset, video.split) },
    };
    await writeFile(planPath, JSON.stringify(plan));
    resultPaths.push({ phone: resultPath, worker: workerResultPath });
    await sleepUntil(alarmAt);
    processes.push(
      startHost({ ...run, network: target.network }, bot, SCRIPT, {
        basePath: join(planDir, name),
        logPath: join(workDir, `${name}.log`),
        // The chat transcript carries the bot's icons, so it stays with the plans, out of the uploaded results.
        env: { PHONE_PLAN: planPath, TRUAPI_CHAT_LOG: join(planDir, `${name}.chat.jsonl`) },
        executionKind: "worker",
      }),
    );
  };
  const launches = Promise.all(owned.map(launch));

  const sample = async () => {
    const table = await readProcessTable();
    return processes.map(({ child }) => (child.pid !== undefined && table.has(child.pid) ? phoneUsage(table, child.pid) : undefined));
  };
  // The hosts run from their alarm, after the window opened.
  const sampledFrom = Math.max(window.start, alarmAt + 1_000);
  await sleepUntil(sampledFrom);
  const atWindowStart = await sample();
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  const metricsStart = shard.index === 0 ? await scrapeAll(target.metrics) : undefined;
  await sleepUntil(window.end);
  loopDelay.disable();
  const metricsEnd = shard.index === 0 ? await scrapeAll(target.metrics) : undefined;
  const atWindowEnd = await sample();

  await launches;
  const killAt = Math.max(leaveAt + RESULT_GRACE_MS, workerLeaveAt) + EXIT_GRACE_MS;
  const timer = setTimeout(() => processes.forEach(({ child }) => child.kill("SIGKILL")), Math.max(0, killAt - Date.now()));
  const failures: Record<string, number> = {};
  for (const failure of await Promise.all(processes.map(({ exit }) => exit))) if (failure) bump(failures, failure);
  clearTimeout(timer);

  const stats = new SignallingStats();
  const videoGroups = new VideoGroups();
  const phones = new PhoneStats();
  const payoff = emptyPayoffStats();
  const worker = new WorkerStats();
  let missingResults = 0;
  for (const path of resultPaths) {
    const workerResult = await readFile(path.worker, "utf8").then((text) => JSON.parse(text) as WorkerStats, () => undefined);
    if (workerResult) worker.add(workerResult);
    else worker.missing++;
    const result = await readFile(path.phone, "utf8").then((text) => JSON.parse(text) as PhoneResult, () => undefined);
    if (!result) {
      missingResults++;
      continue;
    }
    stats.add(result.stats);
    videoGroups.add(result.video);
    phones.add(result.phones);
    if (result.payoff) addCounts(payoff, result.payoff);
  }

  const used = { host: { cpuSeconds: 0, rssKb: 0 }, app: { cpuSeconds: 0, rssKb: 0 }, worker: { cpuSeconds: 0, rssKb: 0 } };
  let botsInSample = 0;
  atWindowEnd.forEach((end, position) => {
    const start = atWindowStart[position];
    if (!start || !end) return;
    for (const part of PHONE_PARTS) {
      used[part].cpuSeconds += end[part].cpuSeconds - start[part].cpuSeconds;
      used[part].rssKb += end[part].rssKb;
    }
    botsInSample++;
  });
  const seconds = (window.end - sampledFrom) / 1000;
  const perBot = ({ cpuSeconds, rssKb }: Usage) =>
    botsInSample > 0 ? { cpuPercentPerBot: (cpuSeconds / seconds / botsInSample) * 100, rssMbPerBot: rssKb / 1024 / botsInSample } : { cpuPercentPerBot: 0, rssMbPerBot: 0 };
  const whole = Object.values(used).reduce((sum, part) => ({ cpuSeconds: sum.cpuSeconds + part.cpuSeconds, rssKb: sum.rssKb + part.rssKb }));
  const result: PhonesShardResult = {
    layer: "host",
    runId: run.runId,
    players: run.players,
    shard,
    target: target.label,
    window,
    lateMs,
    stats,
    clientLoopDelayMs: { p50: loopDelay.percentile(50) / 1e6, p99: loopDelay.percentile(99) / 1e6, max: loopDelay.max / 1e6 },
    ...(metricsStart && metricsEnd && { metrics: { start: metricsStart, end: metricsEnd } }),
    hosts: {
      processes: processes.length,
      failures,
      ...perBot(whole),
      parts: { host: perBot(used.host), app: perBot(used.app), worker: perBot(used.worker) },
    },
    missingResults,
    video: videoGroups,
    phones,
    payoff,
    worker,
  };
  const file = join(run.outDir, `host.n${run.players}.shard${shard.index}.json`);
  await writeFile(file, JSON.stringify(result, null, 2));
  console.log(
    `[host] n=${run.players} shard ${shard.index}/${shard.count}: subscribed ${stats.subscribed}, accepted ${stats.acceptedInWindow}, delivered ${stats.deliveredInWindow}, latency p95 ${stats.latency.quantile(0.95)} ms -> ${file}`,
  );
  // A phone whose meter missed the app's statement store would read as lost signalling.
  if (phones.unmetered > 0) throw new Error(`${phones.unmetered} of ${phones.bots} phones counted no subscription on the app's statement store: the signalling counts are incomplete`);
  return result;
}
