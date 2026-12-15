// The deployed Jollity app's own lib, run inside a bot's truapi-host as on a phone. `app/prepare.sh`
// checks it out at the commit the workspace pins the app packages to; `APP_ROOT` names that checkout.
// The types below are the subset of the app's that the bots use, from apps/jollity-app/lib.
import { resolve } from "node:path";

const APP_ROOT = process.env.APP_ROOT ?? resolve(import.meta.dirname, "../../.app");

/** A module of the app's lib, such as `lib/draw/draw-load`, loaded from the checkout. */
export function appModule<T>(path: string): Promise<T> {
  return import(resolve(APP_ROOT, "apps/jollity-app", `${path}.ts`)) as Promise<T>;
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

/** The app's game source for this host's player, as the app's pages open it (`getGameSource`). */
export async function openApp(): Promise<GameSource> {
  const { getGameSource } = await appModule<{ getGameSource(): Promise<GameSource | null> }>("lib/game-source");
  const source = await getGameSource();
  if (!source) throw new Error("the app found no host to run in");
  return source;
}
