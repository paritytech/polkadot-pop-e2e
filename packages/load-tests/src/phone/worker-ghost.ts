// Runs inside `truapi-host signing-host --execution-kind worker --script`: a phone's deployed Jollity
// worker, which starts the app as a second script on the same host (game-ghost.ts), so both reach the
// host's one storage as on a phone, and leaves at the plan's `workerLeaveAt` with what it did.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PhonePlan } from "../host.js";
import { bump } from "../stats.js";
import { sleepUntil, withTimeout } from "../time.js";
import { WORKER_BUNDLE, type WorkerEvidence } from "./app.js";
import { countChatTranscript, countWorkerConsole, countWorkerLog, freshLogLines, masked, WORKER_LOG_READ_MS, WorkerStats } from "./worker.js";

const plan = JSON.parse(readFileSync(process.env.PHONE_PLAN!, "utf8")) as PhonePlan;
const stats = new WorkerStats();
stats.bots = 1;

/**
 * Starts `script` as truapi-host starts one (truapi-host-cli script_runner.rs `bun_command`), through
 * the host's runner, this process's entry, so the host serves it a connection of its own.
 */
function startScript(script: string, env: Record<string, string> = {}): { child: ChildProcess; exit: Promise<number> } {
  const runner = process.argv[1];
  const child = spawn(process.execPath, ["--config=/dev/null", "--no-env-file", "--no-macros", "--install=fallback", "run", runner], {
    cwd: dirname(runner),
    env: { ...process.env, ...env, TRUAPI_SCRIPT: resolve(import.meta.dirname, script) },
    stdio: "inherit",
  });
  const exit = new Promise<number>((done) => {
    child.once("error", () => done(1));
    child.once("exit", (code) => done(code ?? 1));
  });
  return { child, exit };
}

const app = startScript("game-ghost.ts");

for (const level of ["log", "warn", "error"] as const) {
  const write = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    countWorkerConsole(stats, level, args);
    write(...args);
  };
}
// A worker's failure ends only its own context on a phone, never the app's host.
process.on("unhandledRejection", (reason) => bump(stats.errors, `unhandled: ${masked(String((reason as Error)?.message ?? reason))}`));
process.on("uncaughtException", (error) => bump(stats.errors, `uncaught: ${masked(error.message)}`));

const loading = performance.now();
try {
  // Built at run time for the run's network (`buildWorker`), outside the workspace's modules.
  await import(pathToFileURL(WORKER_BUNDLE).href);
  bump(stats.loads, "loaded");
  stats.loadMs.add(performance.now() - loading);
} catch (error) {
  bump(stats.loads, masked((error as Error).message ?? String(error)));
}

const seen = new Set<string>();
const logOut = `${process.env.PHONE_PLAN}.worker-log.json`;
/**
 * Counts the worker's log lines not counted yet; the log keeps only its last lines, so it is read
 * when the app leaves and again at the end. A script of its own reads it: a second copy of the host
 * SDK in this process stalls the worker's calls to the host.
 */
async function readLog(): Promise<void> {
  rmSync(logOut, { force: true });
  const reader = startScript("worker-log.ts", { WORKER_LOG_OUT: logOut });
  try {
    const code = await withTimeout(reader.exit, WORKER_LOG_READ_MS, "worker log read");
    if (code !== 0) throw new Error(`the reader exited with ${code}`);
    const evidence = JSON.parse(readFileSync(logOut, "utf8")) as WorkerEvidence | null;
    if (!evidence) return bump(stats.errors, "worker log unread");
    const { fresh, gap } = freshLogLines(seen, evidence.log);
    if (gap) stats.logGap = 1;
    for (const { time, kind, text } of fresh) console.log(`[worker log] ${new Date(time).toISOString()} ${kind} ${text}`);
    countWorkerLog(stats, fresh);
    stats.notifications = evidence.notifications?.idCount ?? 0;
  } catch (error) {
    reader.child.kill("SIGKILL");
    bump(stats.errors, `worker log unread: ${masked((error as Error).message)}`);
  }
}

const appCode = await app.exit;
await readLog();
await sleepUntil(plan.workerLeaveAt);
await readLog();
if (!stats.turnPass.stored) bump(stats.turnPass, "none");
try {
  countChatTranscript(stats, readFileSync(process.env.TRUAPI_CHAT_LOG!, "utf8"));
} catch (error) {
  bump(stats.errors, `chat transcript unread: ${masked((error as Error).message)}`);
}
writeFileSync(plan.workerResultPath, JSON.stringify(stats));
// The host's exit is the app's: the worker's own failures are in its result.
process.exit(appCode);
