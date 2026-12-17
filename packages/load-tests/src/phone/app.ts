// The deployed Jollity app's own lib, run inside a bot's truapi-host as on a phone. `app/prepare.sh`
// checks it out at the commit the workspace pins the app packages to; `APP_ROOT` points to that checkout.
// The types below are the subset of the app's that the bots use, from apps/jollity-app/lib.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { APP_EXPORTS, APP_PACKAGE_EXPORTS, missingExports, type AppModulePath, type AppPackage } from "./app-exports.js";

/** The app checkout: `APP_ROOT`, else the one `app/prepare.sh` makes. */
export const APP_ROOT = process.env.APP_ROOT ?? resolve(import.meta.dirname, "../../.app");
const APP_DIR = resolve(APP_ROOT, "apps/jollity-app");

/** Fails unless the app checkout is there, before any bot starts. */
export function requireAppCheckout(): void {
  if (!existsSync(resolve(APP_DIR, "lib/game-source.ts"))) throw new Error(`no app checkout at ${APP_ROOT}: run packages/load-tests/app/prepare.sh`);
}

/** The Jollity worker's bundle, which `buildWorker` writes and each phone's host runs beside the app. */
export const WORKER_BUNDLE = resolve(APP_ROOT, "apps/jollity-worker/dist/index.js");

/**
 * Builds the worker's bundle for the app's network `networkName` and product `productId` as the
 * app's deploy does (individuality-apps deploy.yml, "Build the chat worker"), less its Sentry DSNs.
 */
export async function buildWorker(networkName: string, productId: string): Promise<void> {
  await promisify(execFile)("npm", ["run", "build:chat"], { cwd: APP_ROOT, env: { ...process.env, NEXT_PUBLIC_NETWORK_NAME: networkName, PRODUCT_DOTNS: productId } });
}

function checked<T>(loaded: Record<string, unknown>, expected: readonly string[], name: string): T {
  const missing = missingExports(loaded, expected);
  if (missing.length > 0) throw new Error(`the app's ${name} exports no ${missing.join(", ")}`);
  return loaded as T;
}

/** A module of the app's lib, such as `lib/draw/draw-load`, loaded from the checkout. */
export async function appModule<T>(path: AppModulePath): Promise<T> {
  return checked<T>(await import(resolve(APP_DIR, `${path}.ts`)), APP_EXPORTS[path], path);
}

/** A package as the app's lib loads it: from the app's own node_modules, the copy whose module state (such as truapi's client) the app uses. */
export async function appPackage<T>(name: AppPackage): Promise<T> {
  return checked<T>(await import(pathToFileURL(packageEntry(name, APP_DIR)).href), APP_PACKAGE_EXPORTS[name], name);
}

/** The ESM entry of package `name` as node resolves it from `from`: the nearest node_modules up the tree, then its `exports` import. */
function packageEntry(name: string, from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    const root = resolve(dir, "node_modules", name);
    if (existsSync(resolve(root, "package.json"))) {
      const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { exports?: { ".": { import: string } }; main?: string };
      return resolve(root, manifest.exports?.["."].import ?? manifest.main ?? "index.js");
    }
    if (dirname(dir) === dir) throw new Error(`the app at ${APP_ROOT} has no ${name}: run packages/load-tests/app/prepare.sh`);
  }
}

/** `ChainHealthWhere` of lib/chain-health.ts. */
export type ChainHealthWhere = "open" | "registered" | "waiting" | "handover" | "confirm" | "signup" | "recheck";

/** `ChainHealthResult` of lib/chain-health.ts. */
export type ChainHealthResult =
  | { outcome: "healthy"; latencyMs: number; order?: number; consecutiveLost?: number }
  | { outcome: "declined"; latencyMs: number; error: string; order?: number; consecutiveLost?: number }
  | { outcome: "host-chain-lost" | "unknown"; latencyMs: number; errorClass: string; error: string; order?: number; consecutiveLost?: number };

/** `ReportStatus` of lib/report-missed.ts. */
export interface ReportStatus {
  gameIndex: number | undefined;
  gameDate?: number;
  closed: boolean;
  report: "sent" | "not-sent" | "unknown" | "gone";
}

/** The fields of `GameStatus` (lib/game-source.ts) the bots act on; the app's has more. */
export interface GameStatus {
  kind: string;
  gameAt?: number;
  closesAt?: number;
  registered?: boolean;
  offerRegister?: boolean;
  seat?: { path: string; ready: boolean };
  signup?: string;
}

/** `GameSource` of lib/game-source.ts, the app's doorway to the chain and the host, as far as the bots use it. */
export interface GameSource {
  kind: "host" | "ws";
  player?: string;
  register?: () => Promise<void>;
  cancelRegister?: () => void;
  nowSeconds: () => number;
  watchStatus: (callback: (status: GameStatus) => void) => () => void;
  gameView: () => Promise<unknown>;
  drawSchedule: (expectedGameAt?: number) => Promise<{ gameIndex: number; gameAt: number; scheduled: number } | null>;
  reportStatus: (gameIndex?: number) => Promise<ReportStatus>;
  submitReport?: (fullReport: unknown[][], signal?: AbortSignal) => Promise<void>;
  probeChainHealth?: (where: ChainHealthWhere, context?: unknown) => Promise<ChainHealthResult>;
  claimPrize?: (gameIndex: number, airdropIndex: number) => Promise<void>;
  prizeDrawView: (options?: { player?: string; gameIndex?: number }) => Promise<unknown[] | null>;
  collectablesView: (options?: { gameIndex?: number; signal?: AbortSignal; afterSettle?: boolean }) => Promise<unknown>;
  gameSettled: (gameIndex: number, signal?: AbortSignal) => Promise<void>;
  attendanceApplied?: (gameIndex: number) => Promise<void>;
}

/** `WorkerEvidence` of lib/debug/worker-evidence.ts: what the worker left in the product's host storage, as the app's debug export reads it. */
export interface WorkerEvidence {
  log: Array<{ time: number; kind: "info" | "success" | "error"; text: string }>;
  notifications: { gamePlayTime: number; registered: boolean; idCount: number; complete: boolean; retryAt: number | null } | null;
}

/** The app's game source for this host's player, as the app's pages open it (`getGameSource`). */
export async function openApp(): Promise<GameSource> {
  const { getGameSource } = await appModule<{ getGameSource(): Promise<GameSource | null> }>("lib/game-source");
  const source = await getGameSource();
  if (!source) throw new Error("the app found no host to run in");
  return source;
}
