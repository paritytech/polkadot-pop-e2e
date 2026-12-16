// A phone's report from its confirm stage on, as the app's game session files it: the auto-confirm
// countdown, the report the verdicts make, its attempts and retries, and the handover after the
// window. The decisions are the app's own (lib/report-outbox.ts, lib/report-retry.ts); the
// runner around them follows lib/game-session.ts:1961-2300.
import type { GameTimingInfo } from "@jollity/game-chain";
import { appModule, type GameSource, type ReportStatus } from "./app.js";
import type { LiveGameView, PlayerId, Vote } from "./live-game.js";
import type { PhoneStats } from "./stats.js";
import { bump } from "../stats.js";
import { sleep } from "../time.js";

type ReportVote = "Person" | "NotPerson";

/** `OutboxClock` of lib/report-outbox.ts. */
interface OutboxClock {
  monotonicMs: number;
  gameMs: number;
  latchMs: number;
  chainAnchored: boolean;
}

/** `OutboxInputs` of lib/report-outbox.ts. */
interface OutboxInputs {
  gameIndex: number | undefined;
  reportEndsMs: number | undefined;
  confirming: boolean;
  confirmReady: boolean;
  votesMissing: number;
  hasSubmitPath: boolean;
}

type OutboxCommand =
  | { kind: "confirm"; filedBy: "auto-confirm" | "tap" }
  | { kind: "submit"; report: ReportVote[][]; generation: number; attempt: number }
  | { kind: "schedule-retry"; delayMs: number; generation: number }
  | { kind: "terminal-failure"; detail: string; reason: "refused" | "timeout" }
  | { kind: "poll-handover"; delayMs: number }
  | { kind: "confirm-release" }
  | { kind: "save-votes"; entry: unknown }
  | { kind: string };

/** The fields of `OutboxState` the runner reads. */
export interface OutboxState {
  phase: string;
  generation: number;
  attempts: number;
}

export interface OutboxModule {
  emptyReportOutbox(): OutboxState;
  reportOutbox(state: OutboxState, event: { kind: string } & Record<string, unknown>): { state: OutboxState; commands: OutboxCommand[] };
}

interface RetryModule {
  REPORT_RETRY_MS: number;
  submitReportAttempt(
    source: { nowSeconds: () => number; reportStatus: GameSource["reportStatus"]; submitReport: NonNullable<GameSource["submitReport"]> },
    report: ReportVote[][],
    gameIndex: number,
    reportEnds: number,
  ): Promise<"sent" | "closed" | { kind: "chain-closed"; at: string }>;
}

interface RosterModule {
  buildReport(rounds: LiveGameView["seats"], mySeat: number[], verdictOf: (id: PlayerId) => Vote | undefined): ReportVote[][];
}

interface ReportDeps {
  outbox: OutboxModule;
  retry: RetryModule;
  roster: RosterModule;
  missed: { reportMissed(status: Pick<ReportStatus, "closed" | "report">): boolean };
  clock: { chainNowMs(): number | null };
  bridge: { markSeen(gameIndex: number, part: "report"): Promise<void> };
  votes: { clearVotes(): Promise<void> };
}

/** How a phone's report ended: landed, missed or gone with the window, or the phone left first. */
export type ReportEnd = "sent" | "missed" | "gone" | "left";

/** The app's report decisions, loaded from its lib. */
export async function loadReportDeps(): Promise<ReportDeps> {
  const [outbox, retry, roster, missed, clock, bridge, votes] = await Promise.all([
    appModule<OutboxModule>("lib/report-outbox"),
    appModule<RetryModule>("lib/report-retry"),
    appModule<RosterModule>("lib/game-roster"),
    appModule<ReportDeps["missed"]>("lib/report-missed"),
    appModule<ReportDeps["clock"]>("lib/chain-clock"),
    appModule<ReportDeps["bridge"]>("lib/worker-bridge"),
    appModule<ReportDeps["votes"]>("lib/game-votes"),
  ]);
  return { outbox, retry, roster, missed, clock, bridge, votes };
}

/** The live game's handover after the window closed without the report: lib/game-session.ts:2190-2222. */
const LIVE_POLL_MS = 2_500;
/** The auto-confirm engine's interval (game-session.ts:2296). */
const COUNTDOWN_TICK_MS = 100;

export interface ReportDesk {
  source: GameSource;
  view: LiveGameView;
  deps: ReportDeps;
  /** The outbox the session shares, holding the handover probe's lost host and the saved votes. */
  outbox: { state: OutboxState };
  /** The verdict per co-player the confirm tiles show, which the report files. */
  verdictOf: (id: PlayerId) => Vote | undefined;
  /** A handover probe found the host's chain lost: the first retry goes at once. */
  retryRush: () => boolean;
  /** The host was stuck and a signed report answers for it (game-session.ts:2075). */
  noteHealthy: () => Promise<void>;
  stats: PhoneStats;
  signal: AbortSignal;
}

/**
 * Files the report of a confirm stage that is open and settled, as a phone nobody touches does:
 * the auto-confirm fires 7 s after every verdict is in, or by the last call 3 s before
 * `report_ends`, and each failed attempt is retried while the window is open. Once the window
 * closed without the report, `reportStatus` says where the phone goes.
 */
export async function fileReport(desk: ReportDesk): Promise<ReportEnd> {
  const { source, view, deps, stats, signal } = desk;
  const { timing, gameIndex } = view;
  const outbox = desk.outbox;
  const dispatch = (event: { kind: string } & Record<string, unknown>) => {
    const reduced = deps.outbox.reportOutbox(outbox.state, event);
    outbox.state = reduced.state;
    return reduced.commands;
  };
  // sourceTime and outboxClock: the source's smooth game clock, on whole seconds without one.
  const outboxClock = (gameMs = deps.clock.chainNowMs() ?? Math.ceil(source.nowSeconds()) * 1000): OutboxClock => ({
    monotonicMs: performance.now(),
    gameMs,
    latchMs: Date.now(),
    chainAnchored: deps.clock.chainNowMs() !== null,
  });
  const inputs: OutboxInputs = {
    gameIndex,
    reportEndsMs: timing.reportEnds * 1000,
    confirming: true,
    confirmReady: true,
    votesMissing: 0,
    hasSubmitPath: Boolean(source.submitReport),
  };
  const windowOpen = (reportEnds: GameTimingInfo["reportEnds"]) => source.nowSeconds() < reportEnds;
  let confirmedAt = 0;

  const finish = async (end: ReportEnd): Promise<ReportEnd> => {
    bump(stats.report, end);
    if (end === "sent") {
      if (confirmedAt > 0) stats.reportMs.add(Date.now() - confirmedAt);
      bump(stats.reportAttempts, String(outbox.state.attempts));
      void deps.bridge.markSeen(gameIndex, "report");
      void deps.votes.clearVotes();
    }
    return end;
  };

  /** game-session.ts:2190-2222 */
  const handover = async (): Promise<ReportEnd> => {
    dispatch({ kind: "handover-started" });
    let pause = LIVE_POLL_MS;
    while (!signal.aborted) {
      const status = await source.reportStatus(gameIndex).catch(() => null);
      if (status?.report === "sent") {
        dispatch({ kind: "handover-result", result: "sent" });
        return finish("sent");
      }
      if (status && deps.missed.reportMissed(status)) {
        dispatch({ kind: "handover-result", result: "missed" });
        return finish("missed");
      }
      if (status?.closed && status.report === "gone") {
        dispatch({ kind: "handover-result", result: "gone" });
        return finish("gone");
      }
      const poll = dispatch({ kind: "handover-result", result: "pending" }).find((command) => command.kind === "poll-handover");
      const delay = poll && "delayMs" in poll ? poll.delayMs : pause;
      await sleep(delay);
      pause = Math.min(delay * 2, 10_000);
    }
    return finish("left");
  };

  /** One submission and its retries: game-session.ts:2040-2130. A terminal failure leaves for the handover. */
  const submitWithRetries = async (report: ReportVote[][], generation: number): Promise<"sent" | "failed" | "chain-closed"> => {
    for (;;) {
      if (signal.aborted) return "failed";
      const attemptStartedAt = performance.now();
      dispatch({ kind: "attempt-started", generation, monotonicMs: attemptStartedAt });
      let failure: { reason: "refused" | "timeout"; detail: string };
      try {
        const result = await deps.retry.submitReportAttempt(
          { nowSeconds: source.nowSeconds, reportStatus: source.reportStatus, submitReport: source.submitReport! },
          report,
          gameIndex,
          timing.reportEnds,
        );
        if (result === "sent") {
          dispatch({ kind: "attempt-result", generation, clock: outboxClock(), result: "sent" });
          await desk.noteHealthy();
          return "sent";
        }
        if (typeof result === "object") {
          dispatch({ kind: "attempt-result", generation, clock: outboxClock(), result: "chain-closed" });
          return "chain-closed";
        }
        failure = { reason: "timeout", detail: "the report window closed before the report landed" };
      } catch (error) {
        failure = { reason: "refused", detail: (error as Error).message ?? String(error) };
        bump(stats.report, `attempt failed: ${failure.detail.slice(0, 80)}`);
      }
      if (!windowOpen(timing.reportEnds)) return "failed";
      const rushed = desk.retryRush();
      if (rushed) dispatch({ kind: "host-chain-lost" });
      const commands = dispatch({ kind: "attempt-result", generation, clock: outboxClock(), result: failure.reason === "timeout" ? "closed" : "refused", detail: failure.detail });
      const schedule = commands.find((command) => command.kind === "schedule-retry");
      const reducerDelay =
        schedule && "delayMs" in schedule ? schedule.delayMs : rushed ? 0 : Math.max(0, deps.retry.REPORT_RETRY_MS - (performance.now() - attemptStartedAt));
      await sleep(Math.min(reducerDelay, Math.max(0, (timing.reportEnds - source.nowSeconds()) * 1000)));
      if (!windowOpen(timing.reportEnds)) return "failed";
      if (!dispatch({ kind: "retry-fired", generation, clock: outboxClock() }).some((command) => command.kind === "submit")) return "failed";
    }
  };

  /** confirmVotes: game-session.ts:1961-2040. */
  const confirm = async (filedBy: "auto-confirm" | "tap"): Promise<ReportEnd> => {
    confirmedAt = Date.now();
    const confirmNowSeconds = source.nowSeconds();
    if (confirmNowSeconds >= timing.reportEnds) return handover();
    const report = deps.roster.buildReport(view.seats, view.mySeat, desk.verdictOf);
    dispatch({ kind: "sync", inputs, clock: outboxClock() });
    const submit = dispatch({ kind: "confirm", clock: outboxClock(confirmNowSeconds * 1000), report, filedBy }).find((command) => command.kind === "submit");
    const submitted = submit && "generation" in submit ? await submitWithRetries(report, submit.generation) : "failed";
    if (submitted === "sent") return finish("sent");
    // The chain closed the report window: the app's window reads closed and its handover polls at once (game-session.ts:2145-2151,2173,2189).
    if (submitted === "chain-closed") return handover();
    // A failure, or no way to submit, leaves the confirm stage up until the window closes; then the chain says where to go.
    while (!signal.aborted && windowOpen(timing.reportEnds)) await sleep(Math.max(0, (timing.reportEnds - source.nowSeconds()) * 1000) + 100);
    return handover();
  };

  // The auto-confirm engine: game-session.ts:2269-2300.
  dispatch({ kind: "sync", inputs, clock: outboxClock() });
  if (!windowOpen(timing.reportEnds)) return handover();
  dispatch({ kind: "countdown-started", inputs, clock: outboxClock() });
  while (!signal.aborted) {
    const fire = dispatch({ kind: "tick", clock: outboxClock() }).find((command) => command.kind === "confirm");
    if (fire && "filedBy" in fire) return confirm(fire.filedBy);
    if (outbox.state.phase === "handover") return handover();
    await sleep(COUNTDOWN_TICK_MS);
  }
  return finish("left");
}
