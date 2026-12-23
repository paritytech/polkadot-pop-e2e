// A lite bot as the phone its alarm opens at T-60 s: the deployed app's own lib runs in the bot's
// host, from the home screen's open through the game screen to its report, then the payoff. The
// harness stands in for the person (who taps Person on a co-player whose video it sees) and the
// browser (werift, no DOM); what lives in the app's React hooks is mimicked here, each with the
// app file it follows.
import type { GameSnapshot, GameTimingInfo } from "@jollity/game-chain";
import { calculateSnapshot, hostSeat } from "@jollity/game-chain/game";
import type { TurnServer } from "@jollity/protocol";
import { AccountId } from "@polkadot-api/substrate-bindings";
import { toHex, type SignalStats } from "@jollity/statement-core";
import { RTCPeerConnection } from "werift";
import { SignallingBot, type BotOptions } from "../bot.js";
import { bump, type SignallingStats } from "../stats.js";
import { sleep, untilAborted } from "../time.js";
import { peerConfig } from "../video/ice.js";
import { botVideo, type RunIce } from "../video/run.js";
import type { VideoGroup, VideoGroups } from "../video/stats.js";
import { appModule, appPackage, openApp, type ChainHealthResult, type ChainHealthWhere, type GameSource, type GameStatus, type ReportStatus } from "./app.js";
import { installBrowser } from "./browser.js";
import { PhoneHealth, type HealthPhase, type TurnOutcome } from "./health.js";
import type { ClockState, GameScreenSource, LiveGameView, LiveSeat, PlayerId, Vote } from "./live-game.js";
import { runPayoff, type PayoffResult } from "./payoff.js";
import { fileReport, type OutboxModule, type OutboxState, type ReportEnd, type ReportVote, type RetryModule } from "./report.js";
import { meterHostStatements, type HostStatementStore } from "./statements.js";
import type { PhoneStats } from "./stats.js";

const accountId = AccountId();
/** A player's public key, lower-case hex, as `PhoneSetup.botKeys` holds them. */
const keyOf = (id: PlayerId) => toHex(accountId.enc(id)).toLowerCase();

/** What one phone plays, and where its counts go. */
export interface PhoneSetup {
  /** The game the bot is signed up to, in chain seconds; its alarm opened the app. */
  gameAt: number;
  /** When the phone is put away, payoff or not. */
  leaveAt: number;
  /** The app's product account, the namespace of its rooms' topics. */
  namespace: string;
  stats: SignallingStats;
  phones: PhoneStats;
  window: { start: number; end: number };
  /**
   * The run's bots by public key, lower-case hex: deliveries count between them alone, and a
   * co-player outside it is a real player, whom the bot files Person where the app takes the tap (confirmStage).
   */
  botKeys: ReadonlySet<string>;
  /** The run's ICE settings, this bot's group of them, and the counts per group. */
  video: { ice: RunIce; group: VideoGroup; groups: VideoGroups };
}

/**
 * The person's tap: Person on a co-player whose video they see in their open turn, this long after
 * it first decodes in that turn, uniform between the two. An assumption (README, Known differences):
 * the app has no record of how long a person looks before tapping.
 */
export const PERSON_TAP_DELAY_MS = { min: 1_000, max: 4_000 } as const;

/** The room a phone's mesh opens: `SignallingBot` on the app's transport, metered at the host. */
export interface PhoneRoom {
  decodes(peer: PlayerId): boolean;
  /** A frame on `peer`'s data channel, such as a tap's gesture. */
  send(peer: PlayerId, bytes: Uint8Array): void;
  transportStats(): SignalStats | undefined;
  setPeers(peers: PlayerId[]): void;
  close(): Promise<void>;
  /** Stops counting: the meter comes off the host's store and the deliveries close. */
  leave(): void;
}

/**
 * The room as a phone opens it: a `SignallingBot` whose statements are counted where the app's
 * transport puts them, on the statement store of the truapi client in the app's own copy of
 * `@parity/product-sdk-host` (a second copy would create a client the app never uses).
 */
export async function openSignallingRoom(options: BotOptions): Promise<PhoneRoom> {
  const bot = new SignallingBot(options);
  const { getTruApi } = await appPackage<{ getTruApi(): Promise<{ statementStore: unknown } | null | undefined> }>("@parity/product-sdk-host");
  const client = await getTruApi();
  const stopMeter = client ? meterHostStatements(client.statementStore as HostStatementStore, bot.meter()) : undefined;
  bot.open();
  return {
    decodes: (peer) => bot.decodes(peer),
    send: (peer, bytes) => bot.send(peer, bytes),
    transportStats: () => bot.transportStats(),
    setPeers: (peers) => bot.setPeers(peers),
    close: () => bot.close(),
    leave: () => {
      stopMeter?.();
      bot.leave();
    },
  };
}

/** `TurnBooks` of lib/turn-books.ts: the fields read here; the rest goes back to the app as it came. */
interface TurnBooks {
  turnVotes: Record<number, Partial<Record<PlayerId, Vote>>>;
  autoSeals: Record<number, readonly PlayerId[]>;
  banVotes: Record<number, readonly PlayerId[]>;
  sealed: ReadonlySet<number>;
  sealEpoch: number;
  firstOpenedTurn: number | undefined;
  restoredFirstOpenedTurn: number | undefined;
  videoRoleHistory: Record<PlayerId, { fromTurn: number | null } | undefined>;
  banned: ReadonlySet<PlayerId>;
  coldReconciled: boolean;
  topUpEpoch: number;
}

interface TurnWorld {
  stride: number;
  candidates: (round: number, roundTurn: number) => PlayerId[];
  host: (round: number, roundTurn: number) => PlayerId | "none";
  banned: ReadonlySet<PlayerId>;
  renderedVotes: TurnBooks["turnVotes"];
}

interface EvidenceState {
  intakeClosed: boolean;
  confirmGateOpen: boolean;
  frozenVideoRoleHistory: TurnBooks["videoRoleHistory"] | null;
  finalOverrides: Partial<Record<PlayerId, Vote>>;
  unseenFlipped: ReadonlySet<PlayerId>;
}

interface ConfirmInput {
  books: TurnBooks;
  evidence: EvidenceState;
  policy: {
    youId: PlayerId | null;
    hostId: PlayerId | null;
    ghost: (id: PlayerId) => boolean;
    roster: ReadonlySet<PlayerId>;
    confirming: boolean;
    clockReady: boolean;
    reportLocked: boolean;
    openTurn?: { key: number; stage: string };
    live?: { seats: LiveSeat[][]; mySeat: number[]; stride: number; startedAtFirstTurn: boolean };
    unseenVerdict: Vote;
  };
}

/** `WaitingNetworkCheckResult` of lib/webrtc/waiting-network-check.ts. */
type WaitingCheckResult = "pass" | "blocked" | "runtime-stalled" | "inconclusive" | "unsupported" | "cancelled";

/** The `RTCIceServer`s in the app's ICE list. */
type IceServer = { urls: string | string[]; username?: string; credential?: string };

/** The app's modules a phone's game runs on. */
export interface AppLib {
  books: {
    emptyTurnBooks(): TurnBooks;
    turnBooks(books: TurnBooks, event: Record<string, unknown> & { kind: string }, world: TurnWorld): { books: TurnBooks; stage?: "cold" | "held" | "ran" };
    remountClockState(
      boundarySecond: number | null | undefined,
      state: ClockState | undefined,
      snapshot: GameSnapshot,
      tickSecond: number,
      restoredFirstOpenedTurn: number | undefined,
      restoredViaDoor?: boolean,
    ): { boundarySecond: number | null; state: ClockState | undefined };
  };
  evidence: {
    emptyEvidenceProjection(): EvidenceState;
    evidenceProjection(state: EvidenceState, event: Record<string, unknown> & { kind: string }): EvidenceState;
    presentedFrameAdmitted(input: { presented: boolean; sharedOpenTurn: boolean; inRoster: boolean; self: boolean; ghost: boolean; intakeClosed: boolean }): boolean;
    voteShown(input: ConfirmInput, id: PlayerId): Vote | undefined;
    votable(input: ConfirmInput, id: PlayerId): boolean;
    playerProjection(input: ConfirmInput, id: PlayerId): { seen: boolean; neverShared: boolean; noVideo: boolean };
  };
  history: { markVideoRoleSeen(history: TurnBooks["videoRoleHistory"], id: PlayerId, fromTurn: number | null): { history: TurnBooks["videoRoleHistory"]; changed: boolean } };
  roster: {
    coPlayers(rounds: LiveSeat[][], mySeat: number[]): PlayerId[];
    buildReport(rounds: LiveGameView["seats"], mySeat: number[], verdictOf: (id: PlayerId) => Vote | undefined): ReportVote[][];
  };
  roundVote: {
    voteForRound(
      books: TurnBooks,
      evidenceFrozen: boolean,
      event: { turn: number; round: number; id: PlayerId; verdict: Vote },
      world: TurnWorld,
    ): { accepted: boolean; books: TurnBooks };
  };
  gesture: { encodeGesture(gesture: { tag: "Accept" | "Unaccept"; roundIndex: number; acceptorAccountId: Uint8Array }): Uint8Array | null };
  home: { homeHandover(status: GameStatus, now: number, cameraLive: boolean): { gameAt: number; door: boolean } | null };
  waitingCheck: {
    runWaitingNetworkCheck(options: { iceServers: IceServer[]; signal?: AbortSignal; createPeerConnection?: (configuration: { iceServers?: IceServer[] }) => unknown }): Promise<{ result: WaitingCheckResult }>;
    waitingNetworkAllowsHandover(options: { inWaiting: boolean; done: boolean; result: WaitingCheckResult }): boolean;
  };
  pathMode: { probePath(options: { iceServers: IceServer[]; signal?: AbortSignal; createPeerConnection?: (configuration: { iceServers?: IceServer[] }) => unknown }): Promise<{ mode: string }> };
  lateJoin: { UNSEEN_VERDICT: Vote };
  votes: {
    loadVotes(gameIndex: number, account: string): Promise<{ ok: true; value: StoredVotes | null } | { ok: false }>;
    saveVotes(votes: StoredVotes): Promise<void>;
    clearVotes(): Promise<void>;
  };
  joined: { markJoined(gameAt: number, viaWaitingRoom?: boolean): void; cameThroughWaitingRoom(gameAt: number): boolean; handoverAt(gameAt: number): number };
  chainClock: { chainNowMs(): number | null };
  gameClock: { SESSION_TICK_MS: number };
  meshRound: { meshRoundOfSnapshot(snapshot: GameSnapshot | undefined): number | null; meshRoundAt(gameMs: number, timing: GameTimingInfo): number | null };
  postGame: { rememberPostGame(index: number): void };
  handoff: { resolvePostGameHandoff(source: GameSource): Promise<{ gameIndex: number; report: string } | null> };
  ice: {
    setTurnGameShape(shape: { rounds: number; maxGroupSize: number } | undefined): void;
    fetchIceServers(signal?: AbortSignal, reason?: "warmup" | "network-change"): Promise<IceServer[]>;
    observeTurnOutcome(listener: (outcome: TurnOutcome) => void): () => void;
  };
  warmup: { warmPlayerIceServers(account: Uint8Array | undefined, signal?: AbortSignal): Promise<void> };
  drawSchedule: { preloadDrawSchedule(source: GameSource, gameAt: number): Promise<unknown> };
  drawLoad: { loadDraw(source: GameSource, gameIndex: number): { release(): void } };
  calibration: { CALIBRATION_WAIT_MS: number };
  source: { playerIdOf(ref: NonNullable<LiveSeat["player"]>): PlayerId };
  outbox: OutboxModule;
  retry: RetryModule;
  missed: { reportMissed(status: Pick<ReportStatus, "closed" | "report">): boolean };
  bridge: { markSeen(gameIndex: number, part: "report"): Promise<void> };
}

/** `StoredVotes` of lib/game-votes.ts. */
interface StoredVotes {
  gameIndex: number;
  account: string;
  turnVotes: TurnBooks["turnVotes"];
  banned: PlayerId[];
  overrides: Partial<Record<PlayerId, Vote>>;
  unseenFlipped?: PlayerId[];
  autoSeals: TurnBooks["autoSeals"];
  banVotes?: TurnBooks["banVotes"];
  firstOpenedTurn?: number;
  videoRoleHistory?: TurnBooks["videoRoleHistory"];
  away?: true;
}

export async function loadAppLib(): Promise<AppLib> {
  const entries = {
    books: "lib/turn-books",
    evidence: "lib/evidence-projection",
    history: "lib/video-role-history",
    roster: "lib/game-roster",
    roundVote: "lib/round-vote",
    gesture: "lib/webrtc/gesture",
    home: "lib/home-screen",
    waitingCheck: "lib/webrtc/waiting-network-check",
    pathMode: "lib/webrtc/path-mode",
    lateJoin: "lib/late-join",
    votes: "lib/game-votes",
    joined: "lib/joined",
    chainClock: "lib/chain-clock",
    gameClock: "lib/game-clock",
    meshRound: "lib/mesh-round",
    postGame: "lib/post-game",
    handoff: "lib/post-game-handoff",
    ice: "lib/webrtc/ice",
    warmup: "lib/webrtc/use-turn-warmup",
    drawSchedule: "lib/draw/draw-schedule",
    drawLoad: "lib/draw/draw-load",
    calibration: "lib/store-calibration",
    source: "lib/game-source",
    outbox: "lib/report-outbox",
    retry: "lib/report-retry",
    missed: "lib/report-missed",
    bridge: "lib/worker-bridge",
  } as const;
  const loaded = await Promise.all(Object.entries(entries).map(async ([name, path]) => [name, await appModule(path)] as const));
  return Object.fromEntries(loaded) as unknown as AppLib;
}

/** The live view's re-read until it resolves (game-session.ts:213). */
const LIVE_POLL_MS = 2_500;
/** The stored votes' read (game-session.ts:739-810): released after this; each attempt that has
 *  not answered in VOTE_READ_ATTEMPT_MS (:496, not exported) is retried on a doubling wait. */
const VOTE_RELEASE_MS = 3_000;
const VOTE_READ_ATTEMPT_MS = 3_000;
const VOTE_RETRY_MAX_MS = 8_000;
/** use-waiting-network-check.ts:22 (not exported): the pre-handover check runs this long before the handover. */
const PRE_HANDOVER_CHECK_LEAD_S = 15;
/** The home page's clock re-renders each second, and its handover effect runs with it. */
const HOME_TICK_MS = 1_000;
/** How often a confirm waiting on the stored votes checks for its release (game-session.ts:228). */
const CONFIRM_RELEASE_POLL_MS = 250;
/** The step at which the rounds' mesh switches are looked up on the game clock. */
const MESH_SWITCH_STEP_MS = 250;

const isGhost = (id: PlayerId) => id.startsWith("ghost:");

/** A TURN outcome as a count key: how it came or why it failed, and what requested it. */
function turnOutcomeKey(outcome: TurnOutcome): string {
  const source = outcome.source ? ` (${outcome.source})` : "";
  if (outcome.received !== "false") return `${outcome.received}${source}`;
  return `failed ${outcome.stage}${outcome.cause ? ` ${outcome.cause}` : ""}${source}`;
}

/** A probe result as a count key: where, then the outcome and, for a failure, its class. */
function probeKey(where: ChainHealthWhere, result: ChainHealthResult): string {
  return `${where} ${result.outcome}${"errorClass" in result ? ` ${result.errorClass}` : ""}`;
}

/** How the game screen let the phone go: to the payoff, with whether its report landed. */
interface GameEnd {
  gameIndex: number;
  reported: boolean;
}

/**
 * Plays the bot's phone from the alarm's open until `leaveAt` and returns the payoff's counts, or
 * undefined when the payoff didn't start: the home screen opens, probes its host's chain, warms TURN
 * and, once the host answers and the waiting room's network check is done, hands over to the game;
 * the game screen plays the game with the bot's mesh and the person's taps and files the report.
 */
export async function playPhone(setup: PhoneSetup): Promise<PayoffResult | undefined> {
  const { phones, leaveAt } = setup;
  installBrowser();
  const openedAt = Date.now();
  let source: GameScreenSource;
  try {
    source = await openApp();
  } catch (error) {
    bump(phones.opens, `failed: ${(error as Error).message.slice(0, 120)}`);
    return undefined;
  }
  bump(phones.opens, "opened");
  phones.bots++;
  const leave = new AbortController();
  const leaveTimer = setTimeout(() => leave.abort(), Math.max(0, leaveAt - Date.now()));
  const app = await loadAppLib();
  const health = await PhoneHealth.open(source, (where, result) => {
    bump(phones.probes, probeKey(where, result));
    phones.probeMs.add(result.latencyMs);
  });
  const stopTurnOutcomes = app.ice.observeTurnOutcome((outcome) => bump(phones.turn, turnOutcomeKey(outcome)));
  let game: PhoneGame | undefined;
  try {
    if (!(await homeScreen(setup, source, app, health, leave.signal))) return undefined;
    game = new PhoneGame(setup, source, app, health, leave.signal, openedAt);
    const end = await game.play();
    health.stop();
    return end && source.player
      ? await runPayoff(source, { ...end, signal: leave.signal })
      : undefined;
  } finally {
    health.stop();
    stopTurnOutcomes();
    game?.release();
    clearTimeout(leaveTimer);
  }
}

/**
 * The home screen an alarm opens (app/page.tsx:131-234): the open probe and the registered
 * player's pre-game probes, the TURN warm-up and the draw schedule; in the waiting room, the
 * network check once the host answers (`useWaitingNetworkCheck`); then the handover to /game
 * (`homeHandover`) once the check allows it. Resolves false if the phone is put away first.
 */
async function homeScreen(setup: PhoneSetup, source: GameScreenSource, app: AppLib, health: PhoneHealth, signal: AbortSignal): Promise<boolean> {
  const { phones, gameAt } = setup;
  let status: GameStatus | undefined;
  const stopStatus = source.watchStatus((next) => (status = next));
  void health.probe("open");
  const stopProbes = health.startPreGameProbes(gameAt, true);
  const warmStartedAt = Date.now();
  void app.warmup.warmPlayerIceServers(source.playerAccountId).then(() => phones.turnMs.add(Date.now() - warmStartedAt));
  void app.drawSchedule.preloadDrawSchedule(source, gameAt);
  const check = new WaitingNetworkCheck(setup, source, app);
  try {
    while (!signal.aborted) {
      const inWaiting = status?.kind === "waiting";
      check.activate(inWaiting && health.answering, gameAt);
      const handover = status && app.home.homeHandover(status, source.nowSeconds(), true);
      if (handover && app.waitingCheck.waitingNetworkAllowsHandover({ inWaiting, done: check.done, result: check.result })) {
        app.joined.markJoined(handover.gameAt, handover.door);
        bump(phones.handover, handover.door ? `waiting room, check ${check.result}` : "late join");
        phones.handoverMs.add(Date.now() - warmStartedAt);
        return true;
      }
      await sleep(HOME_TICK_MS);
    }
    bump(phones.handover, `none by the leave: ${status?.kind ?? "no status"}, host ${health.answering ? "answering" : "not answering"}, check ${check.done ? check.result : "not done"}`);
    return false;
  } finally {
    check.activate(false, gameAt);
    stopProbes();
    stopStatus();
  }
}

/**
 * The waiting room's network check (lib/webrtc/use-waiting-network-check.ts): while the room is
 * up and the host answers, the app's check gathers on a throwaway connection (werift, with this
 * bot's ICE setup) against the app's ICE servers, then the app's path probe; a second run comes
 * 15 s before the handover, cancelling one still running. `done` once a run of this activation
 * finished; a confirmed engine stall stays for the game.
 */
class WaitingNetworkCheck {
  done = false;
  result: WaitingCheckResult = "inconclusive";
  private active = false;
  private running = false;
  private pending = false;
  private controller: AbortController | undefined;
  private preHandover: NodeJS.Timeout | undefined;
  private generation = 0;

  constructor(
    private readonly setup: PhoneSetup,
    private readonly source: GameScreenSource,
    private readonly app: AppLib,
  ) {}

  /** use-waiting-network-check.ts:39-144: the effect runs while `active`, and stops when it turns false. */
  activate(active: boolean, gameAt: number): void {
    if (active === this.active) return;
    this.active = active;
    this.generation++;
    if (this.result !== "runtime-stalled") {
      this.done = false;
      this.result = "inconclusive";
    }
    clearTimeout(this.preHandover);
    this.controller?.abort();
    this.pending = false;
    if (!active) return;
    void this.run("initial");
    const delayMs = Math.max(0, (this.app.joined.handoverAt(gameAt) - PRE_HANDOVER_CHECK_LEAD_S - this.source.nowSeconds()) * 1_000);
    this.preHandover = setTimeout(() => void this.run("pre-handover"), delayMs);
  }

  private async run(trigger: "initial" | "pre-handover"): Promise<void> {
    if (this.running) {
      this.pending = true;
      this.controller?.abort();
      return;
    }
    const generation = this.generation;
    this.running = true;
    const controller = (this.controller = new AbortController());
    const { app, setup } = this;
    try {
      const iceServers = await app.ice.fetchIceServers(controller.signal, "warmup");
      if (controller.signal.aborted || generation !== this.generation) return;
      const createPeerConnection = (configuration: { iceServers?: IceServer[] }) => this.peerConnection(configuration);
      const evidence = await app.waitingCheck.runWaitingNetworkCheck({ iceServers, signal: controller.signal, createPeerConnection });
      if (evidence.result === "cancelled" || generation !== this.generation) return;
      if (this.result !== "runtime-stalled") this.result = evidence.result;
      this.done = true;
      bump(setup.phones.waitingCheck, `${trigger} ${evidence.result}`);
      const probe = await app.pathMode.probePath({ iceServers, signal: controller.signal, createPeerConnection });
      if (!controller.signal.aborted) bump(setup.phones.pathProbe, probe.mode);
    } catch (error) {
      bump(setup.phones.waitingCheck, `${trigger} failed: ${(error as Error).message.slice(0, 80)}`);
    } finally {
      this.running = false;
      if (this.pending && this.active) {
        this.pending = false;
        void this.run("pre-handover");
      }
    }
  }

  /** A throwaway connection as this bot's mesh makes one: its ICE group's TURN servers of the app's list, and its relay policy. */
  private peerConnection(configuration: { iceServers?: IceServer[] }): RTCPeerConnection {
    const { ice, group } = this.setup.video;
    const turn = group === "stunOnly" ? [] : (configuration.iceServers ?? []).filter((server) => [server.urls].flat().some((url) => /^turns?:/i.test(url)));
    return new RTCPeerConnection(peerConfig({ ...ice, turn: turn as TurnServer[], relay: group === "relayOnly" }));
  }
}

/** The game screen (lib/game-session.ts `useGameSession`) as a bot's phone runs it. */
export class PhoneGame {
  private books: TurnBooks;
  private evidence: EvidenceState;
  private readonly outbox: { state: OutboxState };
  private snapshot: GameSnapshot | undefined;
  private firstMidGameTickAt: number | null | undefined;
  private votesRestored = false;
  private voteRestoreReleased = false;
  private confirmReleased = false;
  private handoverProbed = false;
  private hostChainLost = false;
  private submitted = false;
  private meshRound: number | null = null;
  private room: PhoneRoom | undefined;
  private meshOpening: Promise<void> | undefined;
  private meshClosing: Promise<void> | undefined;
  private drawLoad: { release(): void } | undefined;
  private readonly signallingReady: Promise<unknown>;
  /** The person's taps planned, by turn and co-player, and their timers. */
  private readonly tapsPlanned = new Set<string>();
  private readonly tapTimers = new Set<NodeJS.Timeout>();
  /** What the last save carried, as the save effect's dependencies (game-session.ts:819-837). */
  private savedWith: unknown[] | undefined;
  private transportSeen: SignalStats | undefined;

  constructor(
    private readonly setup: PhoneSetup,
    private readonly source: GameScreenSource,
    private readonly app: AppLib,
    private readonly health: Pick<PhoneHealth, "phase" | "turnWhere" | "lost" | "probe" | "noteHealthy" | "startRound" | "stopRoundRechecks">,
    private readonly signal: AbortSignal,
    private readonly openedAt: number,
    private readonly openRoom: (options: BotOptions) => Promise<PhoneRoom> = openSignallingRoom,
  ) {
    this.books = app.books.emptyTurnBooks();
    this.evidence = app.evidence.emptyEvidenceProjection();
    this.outbox = { state: app.outbox.emptyReportOutbox() };
    // useCalibratedSignalling (lib/store-calibration.ts): the transport waits for the calibration, at most CALIBRATION_WAIT_MS.
    const calibrated = source.calibrateSignalling
      ? source.calibrateSignalling().then(
          (calibration) => bump(setup.phones.calibrations, calibration.outcome),
          () => bump(setup.phones.calibrations, "failed"),
        )
      : Promise.resolve();
    this.signallingReady = Promise.race([calibrated, sleep(app.calibration.CALIBRATION_WAIT_MS)]);
  }

  /** The draw's load the confirm screen started, held until the payoff is done. */
  release(): void {
    this.drawLoad?.release();
  }

  async play(): Promise<GameEnd | undefined> {
    const resolved = await this.pollView();
    if (!resolved || "reported" in resolved) return resolved;
    const view = resolved;
    const { phones } = this.setup;
    bump(phones.gameView, "resolved");
    phones.gameViewMs.add(Date.now() - this.openedAt);
    this.app.postGame.rememberPostGame(view.gameIndex);
    if (view.reportSent) {
      bump(phones.report, "sent before");
      return { gameIndex: view.gameIndex, reported: true };
    }
    this.app.ice.setTurnGameShape({ rounds: view.timing.rounds, maxGroupSize: view.timing.maxGroupSize });
    this.restoreVotes(view);
    try {
      return await this.runSession(view);
    } finally {
      this.tapTimers.forEach((timer) => clearTimeout(timer));
      await this.closeMesh().catch((error: unknown) => bump(phones.gameView, `mesh failed: ${(error as Error).message.slice(0, 80)}`));
      this.room?.leave();
    }
  }

  /** The live view, polled until it resolves; past reporting, where the report's status sends the phone (game-session.ts:528-576). */
  private async pollView(): Promise<LiveGameView | GameEnd | undefined> {
    const { phones } = this.setup;
    while (!this.signal.aborted) {
      let view: LiveGameView | null;
      try {
        view = (await this.source.gameView()) as LiveGameView | null;
      } catch (error) {
        // The app's poll has no catch: a read that throws ends it, and the phone stays on the screen.
        bump(phones.gameView, `failed: ${(error as Error).message.slice(0, 80)}`);
        await untilAborted(this.signal);
        return undefined;
      }
      if (view) return view;
      const handoff = await this.app.handoff.resolvePostGameHandoff(this.source);
      if (handoff) {
        bump(phones.gameView, `past reporting: ${handoff.report}`);
        return { gameIndex: handoff.gameIndex, reported: handoff.report === "sent" };
      }
      await sleep(LIVE_POLL_MS);
    }
    bump(phones.gameView, "none by the leave");
    return undefined;
  }

  /**
   * The stored books' read once the live view resolves (game-session.ts:735-810): released after
   * 3 s; each attempt has 3 s before the next starts on a doubling wait, and the first that answers wins.
   */
  private restoreVotes(view: LiveGameView): void {
    const account = this.source.player;
    // game-session.ts:1279: with no account there is nothing to restore.
    if (!account) {
      this.voteRestoreReleased = this.votesRestored = true;
      return;
    }
    let restoreDone = false;
    const release = setTimeout(() => (this.voteRestoreReleased = true), VOTE_RELEASE_MS);
    const read = (backoffMs: number): void => {
      let retryScheduled = false;
      const scheduleRetry = () => {
        if (retryScheduled || restoreDone || this.signal.aborted) return;
        retryScheduled = true;
        setTimeout(() => read(Math.min(backoffMs * 2, VOTE_RETRY_MAX_MS)), backoffMs);
      };
      setTimeout(scheduleRetry, VOTE_READ_ATTEMPT_MS);
      void this.app.votes.loadVotes(view.gameIndex, account).then((result) => {
        if (this.signal.aborted || restoreDone) return;
        if (!result.ok) return scheduleRetry();
        restoreDone = true;
        clearTimeout(release);
        const stored = result.value;
        if (stored) {
          this.evidence = this.app.evidence.evidenceProjection(this.evidence, { kind: "restore-choices", overrides: stored.overrides, unseenFlipped: stored.unseenFlipped });
        }
        this.books = this.app.books.turnBooks(this.books, { kind: "restore", stored, released: this.voteRestoreReleased }, this.world(view)).books;
        this.books = this.app.books.turnBooks(this.books, { kind: "top-up" }, this.world(view)).books;
        this.votesRestored = true;
        this.voteRestoreReleased = true;
        this.saveVotes(view);
      });
    };
    read(1_000);
  }

  private idIn(view: LiveGameView, round: number, slot: number): PlayerId | undefined {
    const seat = view.seats[round]?.[slot];
    if (!seat) return undefined;
    return seat.player ? this.app.source.playerIdOf(seat.player) : `ghost:${round}:${slot}`;
  }

  private groupSizeIn(view: LiveGameView, round: number): number {
    return view.seats[round]?.filter((seat) => seat.player !== null).length ?? 0;
  }

  /** game-session.ts:1928-1946 */
  private world(view: LiveGameView): TurnWorld {
    const chairs = Array.from({ length: view.timing.maxGroupSize }, (_, chair) => chair);
    const me = this.source.player;
    return {
      stride: view.timing.maxGroupSize,
      candidates: (round, turn) =>
        chairs
          .filter((seat) => seat !== hostSeat(turn, this.groupSizeIn(view, round)))
          .map((seat) => this.idIn(view, round, seat))
          .filter((id): id is PlayerId => id !== undefined && id !== me && !isGhost(id)),
      host: (round, turn) => {
        const id = this.idIn(view, round, hostSeat(turn, this.groupSizeIn(view, round)));
        return id === undefined || isGhost(id) ? "none" : id;
      },
      banned: this.books.banned,
      renderedVotes: this.books.turnVotes,
    };
  }

  private clockReady(): boolean {
    const state = this.source.clockState?.();
    return state === undefined || (state.ready && (state.coldStartedAt === undefined || this.books.coldReconciled));
  }

  /** The account co-players of `round`, who have a mesh link (game-session.ts:1419-1423). */
  private accountPeersOf(view: LiveGameView, round: number): PlayerId[] {
    return (view.seats[round] ?? [])
      .flatMap((seat) => (seat.player?.type === "Account" ? [this.app.source.playerIdOf(seat.player)] : []))
      .filter((id) => id !== this.source.player);
  }

  /** The room's roster from `round` on: its group, and every later round's on standby (game-session.ts:1430-1440). */
  private rosterFrom(view: LiveGameView, round: number): PlayerId[] {
    const roster = new Set<PlayerId>();
    for (let later = round; later < view.seats.length; later++) for (const id of this.accountPeersOf(view, later)) roster.add(id);
    return [...roster];
  }

  /**
   * The session's tick (game-session.ts:838-905), and what follows from the snapshot it publishes:
   * the health card's phase and the handover and round probes (:1013-1112), the decoded video the
   * confirm stage judges by (:1758-1813), the person's taps, the mesh's rounds (:1414-1497), the
   * books' save (:819-837) and the confirm stage.
   */
  private async runSession(view: LiveGameView): Promise<GameEnd | undefined> {
    const tickMs = this.app.gameClock.SESSION_TICK_MS;
    let previousKind: GameSnapshot["kind"] | undefined;
    while (!this.signal.aborted) {
      this.tick(view);
      const snapshot = this.snapshot;
      const live = snapshot !== undefined && snapshot.kind !== "idle" && snapshot.kind !== "waiting-room";
      const phase: HealthPhase = !live ? "pre-game" : snapshot.kind === "round" ? "round" : "post-game";
      this.health.phase = phase;
      this.health.turnWhere = live ? "recheck" : "handover";
      if (!live && !this.handoverProbed) {
        this.handoverProbed = true;
        void this.health.probe("handover").then((result) => {
          if (result?.outcome !== "host-chain-lost") return;
          this.hostChainLost = true;
          this.outbox.state = this.app.outbox.reportOutbox(this.outbox.state, { kind: "host-chain-lost" }).state;
        });
      }
      if (snapshot?.kind !== previousKind) {
        previousKind = snapshot?.kind;
        this.health.stopRoundRechecks();
        if (live && snapshot.kind === "round") this.health.startRound();
      }
      this.noteFreshTraffic(phase);
      this.noteVideo(view);
      this.followMeshRound(view);
      this.saveVotes(view);
      if (snapshot?.kind === "reporting" || snapshot?.kind === "finished") return this.confirmStage(view);
      await sleep(tickMs);
    }
    return undefined;
  }

  private tick(view: LiveGameView): void {
    const { timing } = view;
    const nowSecond = this.source.nowSeconds();
    const snapshot = calculateSnapshot(nowSecond, timing);
    const viaDoor = this.app.joined.cameThroughWaitingRoom(timing.gameDate);
    const remount = this.app.books.remountClockState(
      this.firstMidGameTickAt,
      this.source.clockState?.(),
      snapshot,
      nowSecond,
      this.books.restoredFirstOpenedTurn,
      viaDoor,
    );
    this.firstMidGameTickAt = remount.boundarySecond;
    const topUpEpoch = this.books.topUpEpoch;
    const ticked = this.app.books.turnBooks(
      this.books,
      {
        kind: "tick",
        snapshot,
        clock: {
          timing,
          state: remount.state,
          restorePending: Boolean(this.source.player) && !this.voteRestoreReleased,
          frozeAway: false,
          chainSeen: () => this.app.chainClock.chainNowMs() !== null,
          viaDoor: () => viaDoor,
        },
      },
      this.world(view),
    );
    this.books = ticked.books;
    if (ticked.stage !== "cold") this.snapshot = snapshot;
    if (this.books.topUpEpoch !== topUpEpoch) this.books = this.app.books.turnBooks(this.books, { kind: "top-up" }, this.world(view)).books;
  }

  /**
   * The books saved to host storage whenever the save effect's dependencies change, once the stored
   * ones are back and until the report lands (game-session.ts:819-837); the outbox drops a save
   * that repeats the last one.
   */
  private saveVotes(view: LiveGameView): void {
    const account = this.source.player;
    if (!this.votesRestored || this.submitted || !account) return;
    const { books, evidence } = this;
    const deps = [books.turnVotes, books.banVotes, books.banned, evidence, books.firstOpenedTurn, books.videoRoleHistory, books.sealEpoch];
    if (this.savedWith?.every((dep, index) => dep === deps[index])) return;
    this.savedWith = deps;
    const entry: StoredVotes = {
      gameIndex: view.gameIndex,
      account,
      turnVotes: books.turnVotes,
      banned: [...books.banned],
      overrides: evidence.finalOverrides,
      unseenFlipped: [...evidence.unseenFlipped],
      autoSeals: books.autoSeals,
      banVotes: books.banVotes,
      firstOpenedTurn: books.firstOpenedTurn,
      videoRoleHistory: books.videoRoleHistory,
    };
    const reduced = this.app.outbox.reportOutbox(this.outbox.state, { kind: "save-votes", entry });
    this.outbox.state = reduced.state;
    if (reduced.commands.some((command) => command.kind === "save-votes")) void this.app.votes.saveVotes(entry);
  }

  /** A statement the transport moved while the in-round bar is up clears it (game-session.ts:1049-1063). */
  private noteFreshTraffic(phase: HealthPhase): void {
    const previous = this.transportSeen;
    const current = this.room?.transportStats();
    this.transportSeen = current;
    if (!previous || !current) return;
    const fresh =
      current.submitsOk > previous.submitsOk ||
      current.framesRecv > previous.framesRecv ||
      current.lastSubmitOkAt > previous.lastSubmitOkAt ||
      current.lastInboundAt > previous.lastInboundAt;
    if (fresh && this.health.lost && phase === "round") void this.health.noteHealthy();
  }

  /**
   * A co-player whose video decodes while it sits in the bot's open turn becomes seen, from that
   * turn (game-session.ts:1758-1813), and the person plans to tap Person on them.
   */
  private noteVideo(view: LiveGameView): void {
    const snapshot = this.snapshot;
    if (!this.room || snapshot?.kind !== "round") return;
    const clockReady = this.clockReady();
    const stride = view.timing.maxGroupSize;
    const turnKey = snapshot.round * stride + snapshot.hostPosition;
    const roster = new Set(this.app.roster.coPlayers(view.seats, view.mySeat));
    for (let slot = 0; slot < stride; slot++) {
      const id = this.idIn(view, snapshot.round, slot);
      if (id === undefined || !this.room.decodes(id)) continue;
      const admitted = this.app.evidence.presentedFrameAdmitted({
        presented: true,
        sharedOpenTurn: clockReady,
        inRoster: roster.has(id),
        self: id === this.source.player,
        ghost: isGhost(id),
        intakeClosed: this.evidence.intakeClosed,
      });
      if (!admitted) continue;
      const marked = this.app.history.markVideoRoleSeen(this.books.videoRoleHistory, id, clockReady ? turnKey : null);
      if (marked.changed) this.books = { ...this.books, videoRoleHistory: marked.history };
      this.planTap(view, turnKey, id);
    }
  }

  /** The person sees `id` in turn `turnKey` and taps Person on its tile a human moment later. */
  private planTap(view: LiveGameView, turnKey: number, id: PlayerId): void {
    const key = `${turnKey}:${id}`;
    if (this.tapsPlanned.has(key)) return;
    this.tapsPlanned.add(key);
    const { min, max } = PERSON_TAP_DELAY_MS;
    const timer = setTimeout(() => {
      this.tapTimers.delete(timer);
      this.tap(view, turnKey, id);
    }, min + Math.random() * (max - min));
    this.tapTimers.add(timer);
  }

  /**
   * The tile's tap, as `voteFor` takes it in a round (game-session.ts:1841-1926): only on a
   * votable co-player of the turn still open, through the books' tap (`voteForRound`), then the
   * Accept gesture to the co-player over its mesh link.
   */
  private tap(view: LiveGameView, turnKey: number, id: PlayerId): void {
    const { app, source, setup } = this;
    const snapshot = this.snapshot;
    const stride = view.timing.maxGroupSize;
    if (this.signal.aborted || snapshot?.kind !== "round" || snapshot.round * stride + snapshot.hostPosition !== turnKey) {
      bump(setup.phones.taps, "turn over");
      return;
    }
    const host = this.world(view).host(snapshot.round, snapshot.hostPosition);
    const input = this.projection(view, { confirming: false, hostId: host === "none" ? null : host, openTurn: { key: turnKey, stage: snapshot.stage } });
    if (!app.evidence.votable(input, id)) {
      bump(setup.phones.taps, "not votable");
      return;
    }
    const voted = app.roundVote.voteForRound(this.books, this.evidence.intakeClosed, { turn: turnKey, round: snapshot.round, id, verdict: "person" }, this.world(view));
    if (!voted.accepted) {
      bump(setup.phones.taps, "rejected");
      return;
    }
    this.books = voted.books;
    bump(setup.phones.taps, "person");
    this.saveVotes(view);
    const account = source.playerAccountId;
    const gesture = account && app.gesture.encodeGesture({ tag: "Accept", roundIndex: snapshot.round, acceptorAccountId: account });
    if (gesture && this.accountPeersOf(view, snapshot.round).includes(id)) this.room?.send(id, gesture);
  }

  /** The confirm projection's input (game-session.ts:1731-1752). */
  private projection(view: LiveGameView, options: { confirming: boolean; hostId: PlayerId | null; openTurn?: { key: number; stage: string } }): ConfirmInput {
    const { app, source } = this;
    return {
      books: this.books,
      evidence: this.evidence,
      policy: {
        youId: source.player ?? null,
        hostId: options.hostId,
        ghost: isGhost,
        roster: new Set(app.roster.coPlayers(view.seats, view.mySeat)),
        confirming: options.confirming,
        clockReady: this.clockReady(),
        reportLocked: false,
        ...(options.openTurn && { openTurn: options.openTurn }),
        live: { seats: view.seats, mySeat: view.mySeat, stride: view.timing.maxGroupSize, startedAtFirstTurn: app.joined.cameThroughWaitingRoom(view.timing.gameDate) },
        unseenVerdict: app.lateJoin.UNSEEN_VERDICT,
      },
    };
  }

  /** The mesh's round from the snapshot (lib/mesh-round.ts): the room opens on the first, follows the next, closes after the last. */
  private followMeshRound(view: LiveGameView): void {
    const round = this.app.meshRound.meshRoundOfSnapshot(this.snapshot);
    if (round === this.meshRound) return;
    const previous = this.meshRound;
    this.meshRound = round;
    if (round === null) {
      if (previous !== null) void this.closeMesh();
      return;
    }
    if (this.meshOpening) {
      this.room?.setPeers(this.rosterFrom(view, round));
      return;
    }
    if (this.rosterFrom(view, round).length > 0) this.meshOpening = this.openMesh(view, round);
  }

  /** When the mesh turns to each round from `round` on, as wall time, from the app's mesh rounds on the game clock. */
  private meshRounds(view: LiveGameView, round: number): Array<{ activeFrom: number; group: PlayerId[] }> {
    const { timing } = view;
    const gameToWall = Date.now() - this.source.nowSeconds() * 1000;
    const switches = new Map<number, number>();
    for (let gameMs = 0; gameMs < (timing.reportEnds - timing.gameDate) * 1000; gameMs += MESH_SWITCH_STEP_MS) {
      const at = this.app.meshRound.meshRoundAt(gameMs, timing);
      if (at !== null && !switches.has(at)) switches.set(at, timing.gameDate * 1000 + gameMs + gameToWall);
    }
    return Array.from({ length: view.seats.length - round }, (_, offset) => ({
      activeFrom: offset === 0 ? Date.now() : (switches.get(round + offset) ?? Date.now()),
      group: this.accountPeersOf(view, round + offset),
    }));
  }

  /** useMesh's room (lib/webrtc/useMesh.ts:467-600): the calibrated transport, the app's ICE servers, then the room. */
  private async openMesh(view: LiveGameView, round: number): Promise<void> {
    const { setup, source } = this;
    await this.signallingReady;
    if (this.signal.aborted || !source.player || !source.signalling) return;
    const fetchedFrom = Date.now();
    const servers = await this.app.ice.fetchIceServers(this.signal);
    setup.phones.turnMs.add(Date.now() - fetchedFrom);
    const current = this.meshRound ?? round;
    const roster = this.rosterFrom(view, current);
    const bots = new Set(roster.filter((id) => setup.botKeys.has(keyOf(id))));
    const turn = servers.slice(1) as TurnServer[];
    const { ice, group, groups } = setup.video;
    this.room = await this.openRoom({
      self: source.player,
      roster,
      namespace: setup.namespace,
      stats: setup.stats,
      window: setup.window,
      video: botVideo(ice, { group, turn: group === "stunOnly" ? [] : turn }, groups, this.meshRounds(view, current)),
      game: { room: `g${view.gameIndex}`, bots },
      appTransport: source.signalling,
    });
  }

  /** The room closes once, when the last round is over or the phone leaves. */
  private closeMesh(): Promise<void> {
    this.meshClosing ??= (async () => {
      await this.meshOpening;
      await this.room?.close();
    })();
    return this.meshClosing;
  }

  /**
   * The confirm stage (game-session.ts:1261-1347): evidence intake closes, the gate opens once the
   * stored books are back and the clock is settled (or at the last-call release), then the report
   * is filed on the verdicts the confirm tiles show. The draw starts loading here (:1349-1380).
   */
  private async confirmStage(view: LiveGameView): Promise<GameEnd | undefined> {
    const { app, source, setup } = this;
    this.drawLoad = app.drawLoad.loadDraw(source, view.gameIndex);
    this.evidence = app.evidence.evidenceProjection(this.evidence, { kind: "enter-confirm" });
    // game-session.ts:1279-1290: `restoreDone` is the stored read alone, not its 3 s release.
    while (!this.signal.aborted && !(this.confirmReleased || (this.votesRestored && this.clockReady()))) {
      const clock = { monotonicMs: performance.now(), gameMs: source.nowSeconds() * 1000, latchMs: Date.now(), chainAnchored: app.chainClock.chainNowMs() !== null };
      const inputs = { gameIndex: view.gameIndex, reportEndsMs: view.timing.reportEnds * 1000, confirming: true, confirmReady: false, votesMissing: 0, hasSubmitPath: Boolean(source.submitReport) };
      this.outbox.state = app.outbox.reportOutbox(this.outbox.state, { kind: "sync", inputs, clock }).state;
      const released = app.outbox.reportOutbox(this.outbox.state, { kind: "release-tick", clock });
      this.outbox.state = released.state;
      if (released.commands.some((command) => command.kind === "confirm-release")) this.confirmReleased = true;
      else await sleep(CONFIRM_RELEASE_POLL_MS);
    }
    this.evidence = app.evidence.evidenceProjection(this.evidence, { kind: "open-confirm-gate", ready: true, videoRoleHistory: this.books.videoRoleHistory });
    const input = () => this.projection(view, { confirming: true, hostId: null });
    const verdictOf = (id: PlayerId) => app.evidence.voteShown(input(), id);
    const coPlayers = app.roster.coPlayers(view.seats, view.mySeat);
    // The run's bots are accounts: a full person's seat (`person:` id, game-source.ts playerIdOf) is a real player.
    const accounts = new Set(view.seats.flat().flatMap((seat) => (seat.player?.type === "Account" ? [app.source.playerIdOf(seat.player)] : [])));
    const isBot = (id: PlayerId) => accounts.has(id) && setup.botKeys.has(keyOf(id));
    // A load bot doesn't judge a real player: a co-player outside the run's bots that the app files
    // NotPerson, a no-video tile or a seen one that lost the turns' majority, is turned to Person with
    // the tap a person has on that screen (game-session.ts voteFor: the `override` event, where
    // `votable` allows it). Before the countdown starts, so there is no countdown for the change to
    // restart. Bots keep the app's verdicts on each other, so their attendance still measures the
    // video between them. `botKeys` holds this run's bots alone: another run's bots in the same game
    // would count as real players.
    const flipped = new Set<PlayerId>();
    for (const id of coPlayers) {
      if (isBot(id) || verdictOf(id) === "person" || !app.evidence.votable(input(), id)) continue;
      const { noVideo } = app.evidence.playerProjection(input(), id);
      this.evidence = app.evidence.evidenceProjection(this.evidence, { kind: "override", id, verdict: "person", changed: true, noVideo });
      flipped.add(id);
    }
    // A real player's count says whether the bot turned them, so one the app wouldn't take the tap on shows.
    for (const id of coPlayers) {
      const seen = app.evidence.playerProjection(input(), id);
      const real = isBot(id) ? "" : flipped.has(id) ? ", real player flipped" : ", real player";
      bump(setup.phones.votes, `${verdictOf(id)} ${seen.seen ? "seen" : seen.neverShared ? "never shared" : "unseen"}${real}`);
    }
    const end: ReportEnd = await fileReport({
      source,
      view,
      app,
      outbox: this.outbox,
      verdictOf,
      retryRush: () => {
        const rushed = this.hostChainLost;
        this.hostChainLost = false;
        return rushed;
      },
      noteHealthy: () => (this.health.lost ? this.health.noteHealthy() : Promise.resolve()),
      stats: setup.phones,
      signal: this.signal,
    });
    this.submitted = end === "sent";
    return end === "left" ? undefined : { gameIndex: view.gameIndex, reported: end === "sent" };
  }
}
