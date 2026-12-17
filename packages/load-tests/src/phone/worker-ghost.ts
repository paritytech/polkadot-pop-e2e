// Runs inside `truapi-host signing-host --execution-kind worker --script`: a phone's deployed Jollity
// worker, which starts the app as a second script on the same host (game-ghost.ts), so both reach the
// host's one storage as on a phone, and leaves at the plan's `workerLeaveAt` with what it did.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PhonePlan } from "../host.js";
import { bump } from "../stats.js";
import { sleepUntil, withTimeout } from "../time.js";
import { appModule, WORKER_BUNDLE, type WorkerEvidence } from "./app.js";
import { countChatTranscript, countWorkerConsole, countWorkerLog, WORKER_LOG_MAX, WorkerStats } from "./worker.js";

const plan = JSON.parse(readFileSync(process.env.PHONE_PLAN!, "utf8")) as PhonePlan;
const stats = new WorkerStats();
stats.bots = 1;
const LOG_READ_MS = 30_000;

// The app connects as truapi-host starts a script (truapi-host-cli script_runner.rs `bun_command`),
// through the host's runner, this process's entry, so the host serves it a connection of its own.
const runner = process.argv[1];
const app = spawn(process.execPath, ["--config=/dev/null", "--no-env-file", "--no-macros", "--install=fallback", "run", runner], {
  cwd: dirname(runner),
  env: { ...process.env, TRUAPI_SCRIPT: resolve(import.meta.dirname, "game-ghost.ts") },
  stdio: "inherit",
});
const appExit = new Promise<number>((done) => {
  app.once("error", () => done(1));
  app.once("exit", (code) => done(code ?? 1));
});

for (const level of ["log", "warn", "error"] as const) {
  const write = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    countWorkerConsole(stats, level, args);
    write(...args);
  };
}
// A worker's failure ends only its own context on a phone, never the app's host.
process.on("unhandledRejection", (reason) => bump(stats.errors, `unhandled: ${String((reason as Error)?.message ?? reason).slice(0, 100)}`));
process.on("uncaughtException", (error) => bump(stats.errors, `uncaught: ${error.message.slice(0, 100)}`));

const loading = performance.now();
try {
  // Built at run time for the run's network (`buildWorker`), outside the workspace's modules.
  await import(pathToFileURL(WORKER_BUNDLE).href);
  bump(stats.loads, "loaded");
  stats.loadMs.add(performance.now() - loading);
} catch (error) {
  bump(stats.loads, (error as Error).message?.slice(0, 120) ?? String(error));
}

const seen = new Set<string>();
/** Counts the worker's log lines not counted yet; the log keeps its last `WORKER_LOG_MAX` lines, so it is read when the app leaves and again at the end. */
async function readLog(): Promise<void> {
  try {
    const { readWorkerEvidence } = await appModule<{ readWorkerEvidence(): Promise<WorkerEvidence | null> }>("lib/debug/worker-evidence");
    const evidence = await withTimeout(readWorkerEvidence(), LOG_READ_MS, "worker log read");
    if (!evidence) return bump(stats.errors, "worker log unread");
    if (evidence.log.length >= WORKER_LOG_MAX) stats.logFull = 1;
    const fresh = evidence.log.filter(({ time, text }) => !seen.has(`${time} ${text}`));
    for (const { time, kind, text } of fresh) {
      seen.add(`${time} ${text}`);
      console.log(`[worker log] ${new Date(time).toISOString()} ${kind} ${text}`);
    }
    countWorkerLog(stats, fresh);
    stats.notifications = evidence.notifications?.idCount ?? 0;
  } catch (error) {
    bump(stats.errors, `worker log unread: ${(error as Error).message.slice(0, 100)}`);
  }
}

const appCode = await appExit;
await readLog();
await sleepUntil(plan.workerLeaveAt);
await readLog();
if (!stats.turnPass.stored) bump(stats.turnPass, "none");
try {
  countChatTranscript(stats, readFileSync(process.env.TRUAPI_CHAT_LOG!, "utf8"));
} catch (error) {
  bump(stats.errors, `chat transcript unread: ${(error as Error).message.slice(0, 100)}`);
}
writeFileSync(plan.workerResultPath, JSON.stringify(stats));
// The host's exit is the app's: the worker's own failures are in its result.
process.exit(appCode);
