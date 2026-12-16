// Runs inside `truapi-host signing-host --script` as one phone: the app opens on home and its person
// taps Register once, as app/page.tsx draws and handles the tap. The plan is at `SIGNUP_PLAN`.
import { readFileSync, writeFileSync } from "node:fs";
import { sleep, withTimeout } from "../time.js";
import { appModule, openApp, type ChainHealthResult, type GameStatus } from "./app.js";
import { errorClassOf, outcomeOfPhase, type SignUpGhostPlan, type SignUpGhostResult, type SignUpOutcome } from "./signup-outcome.js";

/** `ChainHealthCardState` of lib/chain-health.ts, as far as the home page reads it. */
interface ChainHealthCard {
  lost: boolean;
  reason?: string;
}

interface ChainHealthModule {
  acceptChainHealthResult(result: ChainHealthResult): boolean;
  reduceChainHealthCard(state: ChainHealthCard, result: ChainHealthResult): ChainHealthCard;
  armChainLostRecheck(options: {
    probe: () => Promise<ChainHealthResult | undefined>;
    hidden: () => boolean;
    onVisibility: (listener: () => void) => () => void;
  }): () => void;
}

/** `homeScreen` of lib/home-screen.ts, for a page past its gates. */
interface HomeScreenModule {
  homeScreen(
    input: { view: { status: GameStatus; gate: null; platform: "other" }; restart?: { reason: string; consecutiveLost: number }; reconnecting: boolean },
    now: number,
  ): { kind: string; signup?: string };
}

interface RegisterButtonModule {
  registerButton(phase?: string): { shown: boolean };
}

interface LogStoreModule {
  addDevLogSink(sink: (entry: { level: string; tag: string; message: string; dataText(): string | undefined }) => void): () => void;
}

/** The longest an app open, from `getGameSource` to its first status, may take. */
const OPEN_MS = 60_000;
/** The app's work after a registration: draw tickets, the reminder and the booking cancel (lib/game-source.ts `recordSignUp`). */
const AFTER_REGISTRATION_MS = 10_000;

const plan = JSON.parse(readFileSync(process.env.SIGNUP_PLAN!, "utf8")) as SignUpGhostPlan;
const startTime = Date.now();
const result: SignUpGhostResult = { outcome: "failed", seatPath: "unread", durations: {} };

function finish(outcome: SignUpOutcome, error?: unknown): never {
  result.outcome = outcome;
  if (error !== undefined) {
    result.errorClass = errorClassOf(error);
    result.error = error instanceof Error ? error.message : String(error);
  }
  writeFileSync(plan.resultPath, JSON.stringify(result));
  console.log(`[signup] bot ${plan.bot}: ${outcome}${result.errorClass ? ` (${result.errorClass})` : ""} ${JSON.stringify(result.durations)}`);
  process.exit(0);
}

const [chainHealth, { homeScreen }, { registerButton }, { addDevLogSink }] = await Promise.all([
  appModule<ChainHealthModule>("lib/chain-health"),
  appModule<HomeScreenModule>("lib/home-screen"),
  appModule<RegisterButtonModule>("lib/registration/register-button"),
  appModule<LogStoreModule>("lib/debug/log-store"),
]);
// The app's debug sheet, into this bot's log.
addDevLogSink((entry) => console.log(`[app ${entry.level}] ${entry.tag}: ${entry.message} ${entry.dataText() ?? ""}`));

const source = await withTimeout(openApp(), OPEN_MS, "app open").catch((error: unknown) => finish("failed", error));

let status: GameStatus = { kind: "loading" };
let card: ChainHealthCard = { lost: false };
let consecutiveLost = 0;
const wakers = new Set<() => void>();
const wake = () => wakers.forEach((waker) => waker());

/** True once `ready()` holds, checked on every status and chain card change; false at `until`. */
function waitFor(ready: () => boolean, until: number): Promise<boolean> {
  if (ready()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (value: boolean) => {
      clearTimeout(timer);
      wakers.delete(check);
      resolve(value);
    };
    const check = () => ready() && done(true);
    const timer = setTimeout(() => done(false), Math.max(0, until - Date.now()));
    wakers.add(check);
  });
}

source.watchStatus((next) => {
  status = next;
  wake();
});

// The home page's chain card: `probe("open")` on mount, re-checks while the card is lost (lib/use-chain-health-card.ts:300-501).
let stopRecheck: (() => void) | undefined;
async function probe(where: "open" | "recheck"): Promise<ChainHealthResult | undefined> {
  const health = await source.probeChainHealth?.(where);
  if (!health || !chainHealth.acceptChainHealthResult(health)) return health;
  if (health.consecutiveLost !== undefined) consecutiveLost = health.consecutiveLost;
  card = chainHealth.reduceChainHealthCard(card, health);
  if (card.lost && !stopRecheck) {
    stopRecheck = chainHealth.armChainLostRecheck({ probe: () => probe("recheck"), hidden: () => false, onVisibility: () => () => {} });
  } else if (!card.lost && stopRecheck) {
    stopRecheck();
    stopRecheck = undefined;
  }
  wake();
  return health;
}
void probe("open").catch(() => undefined);

const screen = () =>
  homeScreen(
    {
      view: { status, gate: null, platform: "other" },
      restart: card.lost ? { reason: card.reason ?? "chain-lost", consecutiveLost } : undefined,
      reconnecting: false,
    },
    source.nowSeconds(),
  );

if (!(await waitFor(() => status.kind !== "loading", startTime + OPEN_MS))) finish("failed", new Error(`status still loading after ${OPEN_MS / 1000} s`));
result.durations.open = Date.now() - startTime;
// A registration seen at the best block shows as scheduled until a finalized read has it (lib/game-source.ts `pendingRegistration`).
await waitFor(() => status.kind === "registration" || status.registered === true, startTime + OPEN_MS);
if (status.registered) finish("already-registered");
if (status.kind !== "registration") finish("not-open", new Error(`home shows ${status.kind} after ${OPEN_MS / 1000} s`));

// The person taps the Register button as app/page.tsx:309-385 draws it, once the seat the app prepares in the
// background is ready or its route known; a seat still unready at `seatWaitMs` gets the tap all the same.
const signUpOver = () => status.kind !== "registration" || status.registered === true;
const seatKnown = () => status.seat !== undefined && (status.seat.ready || status.seat.path !== "free");
const tapReady = (seatWait: boolean) => {
  const shown = screen();
  if (shown.kind === "unfunded") return true;
  return shown.kind === "register" && registerButton(shown.signup).shown && (!seatWait || seatKnown());
};
await waitFor(() => tapReady(true) || signUpOver(), Math.min(startTime + plan.seatWaitMs, plan.endAt));
await waitFor(() => tapReady(false) || signUpOver(), plan.endAt);
result.seatPath = status.seat?.path ?? "unread";
if (status.registered) finish("already-registered");
if (status.kind !== "registration") finish(card.lost ? "chain-lost" : "closed");
if (!tapReady(false)) finish(card.lost ? "chain-lost" : "timeout", new Error(`no Register button by the end: screen ${screen().kind}, signup ${status.signup ?? "idle"}`));
// The unfunded screen draws no Register button: the person sees "Top up to play" (app/page.tsx:309-340).
if (screen().kind === "unfunded") finish("unfunded");

const tapTime = Date.now();
result.durations.seat = tapTime - startTime - result.durations.open;
// The tap as app/page.tsx:246-260 handles it; the source's own retries run inside `register`.
let rejection: { error: unknown } | undefined;
source.register!().catch((error: unknown) => {
  rejection = { error };
  wake();
});
// "Registered" shows from the broadcast; the phase reads "idle" again once the app's attempt loop is over
// (individuality-sign-up signup-retry.ts `done`).
const attemptOver = () => {
  const phase = status.signup ?? "idle";
  return status.kind !== "registration" || (status.registered === true && phase === "idle") || outcomeOfPhase(phase) !== undefined;
};
const over = await waitFor(() => rejection !== undefined || attemptOver(), plan.endAt);
result.durations.signUp = Date.now() - tapTime;
if (rejection) finish((rejection.error as Error).name === "SeatUnfundedError" ? "unfunded" : "failed", rejection.error);
if (!over) {
  // Leaving home stops a sign-up still retrying (app/page.tsx:268).
  source.cancelRegister?.();
  finish("timeout", new Error(`sign-up unfinished at the end: signup ${status.signup ?? "idle"}`));
}
if (status.registered) {
  await sleep(Math.min(AFTER_REGISTRATION_MS, Math.max(0, plan.endAt - Date.now())));
  finish("registered");
}
finish(outcomeOfPhase(status.signup ?? "idle") ?? "closed");
