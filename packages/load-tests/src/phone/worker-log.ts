// Runs briefly as a script on a phone's host, started by the worker ghost (worker-ghost.ts): writes
// what the worker left in the product's host storage, read with the app's own reader, to
// `WORKER_LOG_OUT`.
import { writeFileSync } from "node:fs";
import { appModule, type WorkerEvidence } from "./app.js";

const { readWorkerEvidence } = await appModule<{ readWorkerEvidence(): Promise<WorkerEvidence | null> }>("lib/debug/worker-evidence");
writeFileSync(process.env.WORKER_LOG_OUT!, JSON.stringify(await readWorkerEvidence()));
