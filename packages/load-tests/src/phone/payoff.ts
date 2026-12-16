// What a phone does after its report (lifecycle §5): the prize draw page, then the collectables
// screen, then Continue. The app's own screen hosts run both pages (lib/draw/draw-screen-host,
// lib/collectables/collectables-screen-host) on the app's draw load, name reads, auto prize claim,
// 60 s idle, claims feed and host-storage marks. The harness stands in for the browser (the wheel's
// stage, the vessel's animations) and for the person, who drops their coin, lets the draw move on
// by itself and presses Continue on the collectables screen.
import { Histogram } from "../histogram.js";
import { bump } from "../stats.js";
import { appModule, type GameSource } from "./app.js";
import type { AppModulePath } from "./app-exports.js";

export interface PayoffContext {
  gameIndex: number;
  /** The bot's report landed; false when the window closed without it. */
  reported: boolean;
  /** The bot's account, as the source's `player`. */
  player: string;
  /** Epoch ms the host process leaves by. */
  leaveAt: number;
  /** Aborted at `leaveAt`. */
  signal: AbortSignal;
}

/** One bot's payoff, in counts that sum across bots with stats.ts `addCounts`. */
export interface PayoffResult {
  /** The page the payoff opened on: `prize-draw` or `collectables`. */
  route: Record<string, number>;
  /** What the draw page got: won, lost, no-ticket, none, waiting, failed, no-identity, deadline, or skipped. */
  drawLoad: Record<string, number>;
  /** `prizeDrawView` reads from the payoff's start: the draw load's polls and doubt re-reads, and the claim's re-reads. */
  drawReads: number;
  /** From the payoff's start to the draw on screen. */
  drawLoadMs: Histogram;
  /** Name reads by outcome: name-link's reason, no-holder, no-dotns, read-failed, or unanswered by the payoff's end. */
  names: Record<string, number>;
  /** DotNS lookups that answered (any reason but read-failed). */
  nameMs: Histogram;
  /** DotNS lookups that failed. */
  nameFailedMs: Histogram;
  /** How the automatic prize claim ended (lib/draw/auto-claim.ts), for a bot whose draw came up. */
  prizeClaim: Record<string, number>;
  /** How the collectables screen was left: pocketed, empty, nothing, no-identity, skipped, waiting, or deadline. */
  collectables: Record<string, number>;
  /** Bots that marked credits pocketed for the worker to mint. */
  pocketed: number;
  pocketedCredits: number;
}

export function emptyPayoffStats(): PayoffResult {
  return {
    route: {},
    drawLoad: {},
    drawReads: 0,
    drawLoadMs: new Histogram(),
    names: {},
    nameMs: new Histogram(),
    nameFailedMs: new Histogram(),
    prizeClaim: {},
    collectables: {},
    pocketed: 0,
    pocketedCredits: 0,
  };
}

/** The person drags their coin into the slit this long after the wheel waits for it. */
export const COIN_DROP_MS = 3_000;
/** The person reads a message this long before pressing its Continue. */
export const PERSON_READ_MS = 3_000;
/** The person waits on "Drawing the winners…" as long as the draw load polls (lib/draw/draw-load.ts:59-64: 60 reads 3 s apart). */
export const DRAW_WAIT_PATIENCE_MS = 180_000;
/** The vessel's animations (components/collectables/collectables-scene, components/pocket). */
export const VESSEL_LAND_MS = 2_000;
export const ORB_FLIGHT_MS = 1_000;
export const VESSEL_OPEN_MS = 1_500;
export const ALBUM_CLOSE_MS = 3_000;
/** lib/collectables/collectables-screen-deps.ts:32,35, which the app doesn't export. */
const PICKS_WAIT_MS = 5_000;
const PRELOAD_GRACE_MS = 180_000;

export type PayoffRoute = "/prize-draw" | "/collectables";

/** `DrawWheel` of lib/draw/prize-draw.ts. */
export interface DrawWheel {
  tickets: string[];
  target: string;
  winners: number;
  holders?: Record<string, string>;
}

/** The fields of `PrizeDrawView` (lib/draw/prize-draw.ts) the payoff reads. */
export interface PrizeDrawView {
  gameIndex: number;
  airdropIndex: number;
  phase: "waiting" | "drawn" | "over";
  userTicket: string;
  won: boolean;
  claimed: boolean;
  wheel: DrawWheel | null;
}

/** `WheelDraw` of lib/draw/wheel/mount.ts, as the draw screen host hands it to the stage. */
export interface WheelDraw {
  tickets: string[];
  mine: string;
  target: string;
  winners: number;
  won: boolean;
  names?: (ticket: string) => Promise<string | null>;
  friends: readonly string[];
}

/** `StageEvents` of lib/draw/wheel/stage-runner.ts. */
export interface StageEvents {
  mounted(at: { held: boolean; progressMs: number }): void;
  failed(reason: "load" | "mount", error: unknown): void;
  waiting?(): void;
  started?(at: { progressMs: number }): void;
  ended(): void;
  done(): void;
}

/** `StageRunner` of lib/draw/wheel/stage-runner.ts. */
export interface StageRunner {
  release(): void;
  progress(): undefined;
  destroy(): void;
}

/** `DrawScreenView` of lib/draw/draw-screen.ts. */
export type DrawScreenView =
  | { kind: "blank" }
  | { kind: "message"; message: "waiting" | "failed" | "no-identity" }
  | { kind: "words"; draw: PrizeDrawView }
  | { kind: "wheel"; draw: PrizeDrawView; fallback: boolean; offered: boolean };

interface ScreenHost<View, Input> {
  view(): View;
  subscribe(listener: () => void): () => void;
  attach(): void;
  detach(): void;
  send(input: Input): void;
}

export interface DrawScreenHost extends ScreenHost<DrawScreenView, { type: "continue" | "bypass" }> {
  stageElement(element: object | null): void;
}

interface DrawIdleWatch {
  start(): void;
  stop(): void;
  touch(): void;
  detach(): void;
}

/** `DrawIdleDeps` of lib/draw/draw-idle.ts. */
interface DrawIdleDeps {
  key: string;
  onAdvance: () => void;
  deviceNowMs: () => number;
  monoNowMs: () => number;
  store: { get(key: string): string | null; set(key: string, value: string): void; remove(key: string): void };
  setTimer: (run: () => void, ms: number) => () => void;
  onVisible: (run: () => void) => () => void;
}

/** `DrawScreenDeps` of lib/draw/draw-screen-host.ts. */
export interface DrawScreenDeps {
  game: number | undefined;
  override: string | undefined;
  peek(): unknown;
  miss(): unknown;
  source(): Promise<GameSource | null>;
  load(source: GameSource): unknown;
  claim(source: GameSource, draw: PrizeDrawView): void;
  payoff: unknown;
  drawShown(): void;
  markSeen(game: number): void;
  toCollectables(): void;
  preloadCollectables(): void;
  idle(key: string, onAdvance: () => void): DrawIdleWatch;
  touch(element: unknown, idle: DrawIdleWatch): () => void;
  stage(element: unknown, draw: WheelDraw, options: { held: boolean }, on: StageEvents): StageRunner;
  names(wheel: DrawWheel, ticket: string): Promise<string | null>;
  friends(): readonly string[];
  ceremony(): unknown;
  hidden(): boolean;
  log(message: string, data?: unknown, level?: "info" | "warn"): void;
  describe(error: unknown): string;
}

/** `CollectablesScreenView` of lib/collectables/collectables-screen.ts. */
export type CollectablesScreenView =
  | { kind: "restart" }
  | {
      kind: "chest";
      game: number | null;
      vessel: null | { seed: string; pieces: unknown[]; open: boolean; canOpen: boolean };
      notice: null | "partial" | "slow" | "voting" | { nothing: string };
      action: "continue" | "skip" | null;
      closing: null | { refusals: number };
    };

export type CollectablesScreenInput = { type: "landed" | "vessel-opened" | "cta" | "album-done" } | { type: "collected"; count: number };

export type CollectablesScreenHost = ScreenHost<CollectablesScreenView, CollectablesScreenInput>;

/** `CollectablesFeedReads` of lib/collectables/collectables-feed.ts. */
interface CollectablesFeedReads {
  game: number | undefined;
  player: string | undefined;
  read(source: GameSource, options: object): Promise<unknown>;
  watch(source: GameSource, options: object): Promise<void>;
  picks(): Promise<[unknown, unknown]>;
  wait(ms: number, signal: AbortSignal): Promise<void>;
  log(message: string, data?: unknown, level?: "info" | "warn"): void;
}

type FeedListener = (event: unknown) => void;

/** `CollectablesScreenDeps` of lib/collectables/collectables-screen-host.ts. */
export interface CollectablesScreenDeps {
  game: number | undefined;
  override: string | undefined;
  source(): Promise<GameSource | null>;
  seed(source: GameSource): string | null;
  feed(source: GameSource, options: { shared: boolean }, listener: FeedListener): () => void;
  payoff: unknown;
  collectablesOpened(): void;
  collectablesShown(): void;
  collectablesReadRecovered(): void;
  payoffStalled(): void;
  payoffHandedOff(): void;
  payoffSettled(): void;
  leaveForHumanity(refused: () => void): void;
  markSeen(game: number): void;
  pocketed(game: number, hashes: string[]): void;
  savePick(hash: string, collectionId: number): void;
  timer(ms: number, onElapsed: () => void): () => void;
  rereads(reread: () => Promise<boolean>): () => void;
  now(): number;
  log(message: string, data?: unknown, level?: "info" | "warn"): void;
}

/** `NameLookup` of @individuality/name-link. */
interface NameLookup {
  name: string | null;
  reason: string;
}

/** The DotNS reader of lib/player-names.ts `dotnsReader`. */
interface DotnsReader {
  lookup(holder: string): Promise<NameLookup>;
}

/** `SinkEntry` of lib/debug/log-store.ts, as far as the payoff reads it. */
interface LogEntry {
  tag: string;
  message: string;
  data?: unknown;
}

/** The app's modules the payoff runs, flattened: `loadPayoffApp` loads them from the checkout. */
export interface PayoffApp {
  peekDrawSchedule(gameIndex: number): number | undefined;
  drawEntryPath(scheduled: number | undefined): PayoffRoute;
  createDrawScreenHost(deps: DrawScreenDeps): DrawScreenHost;
  loadDraw(source: GameSource, gameIndex: number | undefined): unknown;
  peekDraw(gameIndex: number | undefined): unknown;
  drawMissFor(gameIndex: number | undefined): unknown;
  startAutoClaim(source: GameSource, draw: PrizeDrawView): void;
  readDrawName(wheel: DrawWheel, ticket: string): Promise<string | null>;
  dotnsReader(): Promise<DotnsReader | null>;
  createPrizeDrawPayoffRunner(gameIndex: number): unknown;
  createDrawIdle(deps: DrawIdleDeps): DrawIdleWatch;
  createDrawCeremony(options: { devLog: DrawScreenDeps["log"]; report: () => void }): unknown;
  rowLabels(slots: readonly string[], nameOf: (ticket: string) => Promise<string | null>, onName: (index: number) => void, first: readonly number[]): { stop(): void };
  nameCache(lookup: ((ticket: string) => Promise<string | null>) | undefined): (ticket: string) => Promise<string | null>;
  slotHex(hex: string): string;
  winnersByRule(tickets: readonly string[], target: string, winners: number): string[];
  contactUsernames(): Promise<readonly string[]>;
  markSeen(gameIndex: number, part: "chest" | "draw"): Promise<void>;
  markPocketed(gameIndex: number, hashes: string[]): Promise<void>;
  unsavedPicks(): Promise<ReadonlySet<string>>;
  saveCollectablesPick(hash: string, collectionId: number): Promise<void>;
  readCollectablesPicks(options: { timeoutMs: number }): Promise<unknown>;
  readStashPicks(options: { timeoutMs: number }): Promise<unknown>;
  createCollectablesScreenHost(deps: CollectablesScreenDeps): CollectablesScreenHost;
  holdCollectablesFeed(source: GameSource, reads: CollectablesFeedReads, listener: FeedListener | null, graceMs?: number): () => void;
  runCollectablesFeed(source: GameSource, reads: CollectablesFeedReads, emit: FeedListener, signal: AbortSignal): Promise<void>;
  collectablesSeed(account: string, gameIndex: number | null): string;
  createPayoffScreenRunner(gameIndex: number, route: "/collectables"): unknown;
  armCollectablesRereads(options: { reread: () => Promise<boolean>; hidden: () => boolean; onShown: (listener: () => void) => () => void }): () => void;
  openHumanity(): Promise<void>;
  devLog(tag: string, message: string, data?: unknown, level?: "info" | "warn" | "error"): void;
  addDevLogSink(sink: (entry: LogEntry) => void): () => void;
  describeError(error: unknown): string;
  /** How long the wheel's story runs once it starts, and how long the page waits on its progress (lib/draw/wheel/mount.ts). */
  WHEEL_KNOWN_RUN_MS: number;
  WHEEL_PROGRESS_TIMEOUT_MS: number;
}

export async function loadPayoffApp(): Promise<PayoffApp> {
  const paths: AppModulePath[] = [
    "lib/draw/draw-schedule",
    "lib/draw/draw-screen-host",
    "lib/draw/draw-load",
    "lib/draw/draw-miss",
    "lib/draw/auto-claim",
    "lib/draw/draw-name-lookup",
    "lib/player-names",
    "lib/draw/payoff-runner",
    "lib/draw/draw-idle",
    "lib/draw/wheel/ceremony",
    "lib/draw/wheel/names",
    "lib/draw/wheel/rule",
    "lib/host/contacts",
    "lib/worker-bridge",
    "lib/collectables-picks",
    "lib/host/stash-picks",
    "lib/collectables/collectables-screen-host",
    "lib/collectables/collectables-feed",
    "lib/game-source",
    "lib/payoff-screen-runner",
    "lib/collectables-reread",
    "lib/membership/humanity-target",
    "lib/debug/log-store",
    "lib/host/error-detail",
    "lib/draw/wheel/mount",
  ];
  const modules = await Promise.all(paths.map((path) => appModule<Partial<PayoffApp>>(path)));
  return Object.assign({}, ...modules) as PayoffApp;
}

/** Where the payoff opens: game-session.ts:514-521 `finishReport` for a landed report, :2190-2222 for a missed one. */
export function payoffRoute(app: Pick<PayoffApp, "drawEntryPath" | "peekDrawSchedule">, context: Pick<PayoffContext, "reported" | "gameIndex">): PayoffRoute {
  return context.reported ? app.drawEntryPath(app.peekDrawSchedule(context.gameIndex)) : "/collectables";
}

/** The automatic claim's last log line (lib/draw/auto-claim.ts:49-78), as an outcome. */
const CLAIM_OUTCOMES: Record<string, string> = {
  "the claim window has closed": "window-closed",
  "no signer here: the automatic claim is left to the chat": "no-signer",
  "the automatic claim gave up waiting for the game": "no-attendance",
  "the automatic claim could not read the draw": "unreadable",
  "the draw is no longer on the chain": "no-draw",
  claimed: "claimed",
  "already claimed": "already-claimed",
  "the chain would not pay the claim": "not-payable",
  "the automatic claim did not land: the chat has it": "not-claimed",
};

/** Resolves once `signal` aborts. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** A one-shot timer the person or the browser runs; returns its cancel. */
function after(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}

/** Everything one payoff records, with the hooks it reads the app's own outcomes through. */
class PayoffRecord {
  readonly stats = emptyPayoffStats();
  /** The draw the page showed, once one came up. */
  draw: PrizeDrawView | undefined;
  claimStarted = false;
  claimOutcome: string | undefined;
  readonly claimSettled: Promise<void>;
  private settleClaim!: () => void;
  private lookupsInFlight = 0;
  private readonly writes: Promise<unknown>[] = [];
  private readonly holderSlots = new WeakMap<DrawWheel, Set<string>>();
  private readonly observed = new WeakSet<DotnsReader>();
  private readonly removeSink: () => void;

  constructor(
    private readonly app: PayoffApp,
    readonly gameIndex: number,
  ) {
    this.claimSettled = new Promise((resolve) => (this.settleClaim = resolve));
    this.removeSink = app.addDevLogSink((entry) => {
      const { tag, message, data } = entry;
      if (tag !== "claim" || !data || typeof data !== "object" || !("game" in data) || data.game !== gameIndex) return;
      const outcome = CLAIM_OUTCOMES[message];
      if (!outcome || this.claimOutcome) return;
      this.claimOutcome = outcome;
      this.settleClaim();
    });
  }

  /** A host-storage write the payoff waits for before it returns. */
  track(write: Promise<unknown>): void {
    this.writes.push(write.catch(() => {}));
  }

  writesLanded(): Promise<unknown> {
    return Promise.all(this.writes);
  }

  /** The app's name read of one ticket, its outcome and time recorded. */
  async readName(wheel: DrawWheel, ticket: string): Promise<string | null> {
    let slots = this.holderSlots.get(wheel);
    if (!slots) {
      slots = new Set(Object.keys(wheel.holders ?? {}).map(this.app.slotHex));
      this.holderSlots.set(wheel, slots);
    }
    if (!slots.has(this.app.slotHex(ticket))) bump(this.stats.names, "no-holder");
    else {
      const reader = await this.app.dotnsReader();
      if (reader) this.observe(reader);
      else bump(this.stats.names, "no-dotns");
    }
    return this.app.readDrawName(wheel, ticket);
  }

  /** Times each DotNS lookup the app's readDrawName makes through the reader it shares. */
  private observe(reader: DotnsReader): void {
    if (this.observed.has(reader)) return;
    this.observed.add(reader);
    const lookup = reader.lookup;
    reader.lookup = async (holder) => {
      const startedAt = Date.now();
      this.lookupsInFlight += 1;
      try {
        const found = await lookup(holder);
        bump(this.stats.names, found.reason);
        this.stats.nameMs.add(Date.now() - startedAt);
        return found;
      } catch (error) {
        bump(this.stats.names, "read-failed");
        this.stats.nameFailedMs.add(Date.now() - startedAt);
        throw error;
      } finally {
        this.lookupsInFlight -= 1;
      }
    };
  }

  /** The draw screen started the claim for `draw` (lib/draw/auto-claim.ts:44-51 starts nothing for a draw not won or claimed). */
  claimFor(draw: PrizeDrawView): void {
    if (draw.won && !draw.claimed) this.claimStarted = true;
  }

  finish(): PayoffResult {
    this.removeSink();
    if (this.lookupsInFlight > 0) bump(this.stats.names, "unanswered", this.lookupsInFlight);
    const draw = this.draw;
    if (draw) {
      const claim = !draw.won ? "not-won" : (this.claimOutcome ?? (draw.claimed ? "already-claimed" : this.claimStarted ? "pending" : "not-started"));
      bump(this.stats.prizeClaim, claim);
    }
    return this.stats;
  }
}

/** The bot's prizeDrawView reads from now on, counted until the returned restore. */
function countDrawReads(source: GameSource, stats: PayoffResult): () => void {
  const read = source.prizeDrawView;
  source.prizeDrawView = (options) => {
    stats.drawReads += 1;
    return read(options);
  };
  return () => {
    source.prizeDrawView = read;
  };
}

/**
 * Runs the payoff of `context.gameIndex` as the app does after the report, until the person's
 * Continue on the collectables screen and a won prize's claim end, or `context.signal`.
 */
export async function runPayoff(source: GameSource, context: PayoffContext, app?: PayoffApp): Promise<PayoffResult> {
  const loaded = app ?? (await loadPayoffApp());
  const record = new PayoffRecord(loaded, context.gameIndex);
  const restoreReads = countDrawReads(source, record.stats);
  const end = aborted(context.signal);
  try {
    const route = payoffRoute(loaded, context);
    bump(record.stats.route, route.slice(1));
    if (route === "/prize-draw") await prizeDrawPage(source, context, loaded, record, end);
    else bump(record.stats.drawLoad, "skipped");
    if (!context.signal.aborted) await collectablesPage(source, context, loaded, record, end);
    // the claim carries on after the draw page (lib/draw/auto-claim.ts header)
    if (record.claimStarted && !record.claimOutcome) await Promise.race([record.claimSettled, end]);
    await Promise.race([record.writesLanded(), end]);
  } finally {
    restoreReads();
  }
  return record.finish();
}

/** The draw page, as app/prize-draw/page.tsx runs it through lib/draw/draw-screen-deps.ts, until it routes on. */
async function prizeDrawPage(source: GameSource, context: PayoffContext, app: PayoffApp, record: PayoffRecord, end: Promise<void>): Promise<void> {
  const { gameIndex } = context;
  const startedAt = Date.now();
  let routed!: () => void;
  const toCollectables = new Promise<void>((resolve) => (routed = resolve));
  // draw-screen-deps.ts:41-42: the contacts, asked for as the screen opens
  let friends: readonly string[] = [];
  void app.contactUsernames().then(
    (names) => (friends = names),
    () => {},
  );
  const idleStore = new Map<string, string>();
  const log: DrawScreenDeps["log"] = (message, data, level) => app.devLog("draw", message, data, level);
  const host = app.createDrawScreenHost({
    game: gameIndex,
    override: undefined,
    peek: () => app.peekDraw(gameIndex),
    miss: () => app.drawMissFor(gameIndex),
    source: async () => source,
    load: (from) => app.loadDraw(from, gameIndex),
    claim: (from, draw) => {
      record.claimFor(draw);
      app.startAutoClaim(from, draw);
    },
    payoff: app.createPrizeDrawPayoffRunner(gameIndex),
    // the draw's telemetry fact (Sentry) has no place without a browser
    drawShown: () => {},
    markSeen: (game) => record.track(app.markSeen(game, "draw")),
    toCollectables: routed,
    // collectables-screen-deps.ts:67-73 preloadCollectablesFeed
    preloadCollectables: () => app.holdCollectablesFeed(source, feedReads(app, gameIndex), null, PRELOAD_GRACE_MS)(),
    // draw-idle.ts:142-170 createBrowserDrawIdle, on a page that stays visible
    idle: (key, onAdvance) =>
      app.createDrawIdle({
        key,
        onAdvance,
        deviceNowMs: Date.now,
        monoNowMs: () => performance.now(),
        store: { get: (name) => idleStore.get(name) ?? null, set: (name, value) => idleStore.set(name, value), remove: (name) => idleStore.delete(name) },
        setTimer: (run, ms) => after(ms, run),
        onVisible: () => () => {},
      }),
    // the person never taps the wheel, so nothing restarts the idle
    touch: () => () => {},
    stage: (_element, draw, options, on) => wheelStage(app, draw, options, on),
    names: (wheel, ticket) => record.readName(wheel, ticket),
    friends: () => friends,
    ceremony: () => app.createDrawCeremony({ devLog: log, report: () => {} }),
    hidden: () => false,
    log,
    describe: app.describeError,
  });
  let message: Extract<DrawScreenView, { kind: "message" }>["message"] | undefined;
  let cancelPress = () => {};
  const look = () => {
    const view = host.view();
    if ((view.kind === "words" || view.kind === "wheel") && !record.draw) {
      record.draw = view.draw;
      record.stats.drawLoadMs.add(Date.now() - startedAt);
    }
    if (view.kind !== "message") return cancelPress();
    if (view.message === message) return;
    message = view.message;
    // the message's Continue (draw-screen.ts D2, D3)
    cancelPress();
    cancelPress = after(view.message === "waiting" ? DRAW_WAIT_PATIENCE_MS : PERSON_READ_MS, () => host.send({ type: "bypass" }));
  };
  const stopLooking = host.subscribe(look);
  // the stage's element comes with the page's first render, before its effects attach the host
  host.stageElement({});
  host.attach();
  look();
  const left = await Promise.race([toCollectables.then(() => true), end.then(() => false)]);
  cancelPress();
  stopLooking();
  host.detach();
  const draw = record.draw;
  const outcome = draw ? (draw.won ? "won" : draw.userTicket ? "lost" : "no-ticket") : (message ?? (left ? "none" : "deadline"));
  bump(record.stats.drawLoad, outcome);
}

/** lib/collectables/collectables-screen-deps.ts:38-64 `feedReads`, for this game. */
function feedReads(app: PayoffApp, gameIndex: number): CollectablesFeedReads {
  return {
    game: gameIndex,
    player: undefined,
    read: (source, options) => source.collectablesView(options),
    watch: (source, options) => ("watchCollectables" in source && typeof source.watchCollectables === "function" ? source.watchCollectables(options) : Promise.resolve()),
    picks: () =>
      Promise.all([
        app.readCollectablesPicks({ timeoutMs: PICKS_WAIT_MS }),
        app.readStashPicks({ timeoutMs: PICKS_WAIT_MS }).then((stash) => stash ?? new Map()),
      ]),
    wait: (ms, signal) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
      }),
    log: (message, data, level) => app.devLog("chest", message, data, level),
  };
}

/**
 * The wheel's stage without a canvas (lib/draw/wheel/stage-runner.ts, mount.ts): it reads every
 * ticket's name as the mounted stage does, waits for the person's coin, plays the story's length,
 * then offers the way on. Nobody holds the page's hold, so it never says `done`.
 */
export function wheelStage(
  app: Pick<PayoffApp, "slotHex" | "winnersByRule" | "rowLabels" | "nameCache" | "WHEEL_KNOWN_RUN_MS" | "WHEEL_PROGRESS_TIMEOUT_MS">,
  draw: WheelDraw, options: { held: boolean }, on: StageEvents): StageRunner {
  // mount.ts:455-457: you are slot 0, the rest follow; a spectator's slots are the chain's
  const mine = app.slotHex(draw.mine);
  const spectator = mine === "";
  const slots = spectator ? draw.tickets.map(app.slotHex) : [mine, ...draw.tickets.map(app.slotHex).filter((slot) => slot !== mine)];
  // mount.ts:493-494,513: you and the winners read first
  const winners = new Set(app.winnersByRule(draw.tickets, draw.target, draw.winners).map(app.slotHex));
  const first = slots.flatMap((slot, index) => (index === 0 || winners.has(slot) ? [index] : []));
  const labels = app.rowLabels(slots, app.nameCache(draw.names), () => {}, first);
  let held = options.held;
  let destroyed = false;
  const timers: Array<() => void> = [];
  const later = (ms: number, run: () => void) => timers.push(after(ms, () => !destroyed && run()));
  const story = () => {
    on.started?.({ progressMs: app.WHEEL_PROGRESS_TIMEOUT_MS });
    later(app.WHEEL_KNOWN_RUN_MS, () => on.ended());
  };
  const play = () => {
    if (spectator) return story();
    on.waiting?.();
    later(COIN_DROP_MS, story);
  };
  later(0, () => {
    on.mounted({ held, progressMs: app.WHEEL_PROGRESS_TIMEOUT_MS });
    if (!held) play();
  });
  return {
    release() {
      if (!held) return;
      held = false;
      play();
    },
    progress: () => undefined,
    destroy() {
      destroyed = true;
      labels.stop();
      timers.forEach((cancel) => cancel());
    },
  };
}

/** The collectables page (app/collectables/page.tsx through collectables-screen-deps.ts) until the person's Continue leaves it. */
async function collectablesPage(source: GameSource, context: PayoffContext, app: PayoffApp, record: PayoffRecord, end: Promise<void>): Promise<void> {
  const { gameIndex } = context;
  const reads = feedReads(app, gameIndex);
  let handedOff!: () => void;
  const left = new Promise<void>((resolve) => (handedOff = resolve));
  let pocketed = false;
  const noop = () => {};
  const host = app.createCollectablesScreenHost({
    game: gameIndex,
    override: undefined,
    source: async () => source,
    seed: (from) => (from.player ? app.collectablesSeed(from.player, gameIndex) : null),
    feed(from, { shared }, listener) {
      if (shared) return app.holdCollectablesFeed(from, reads, listener);
      const controller = new AbortController();
      void app.runCollectablesFeed(from, reads, listener, controller.signal);
      return () => controller.abort();
    },
    payoff: app.createPayoffScreenRunner(gameIndex, "/collectables"),
    // the journey's telemetry facts (Sentry) have no place without a browser
    collectablesOpened: noop,
    collectablesShown: noop,
    collectablesReadRecovered: noop,
    payoffStalled: noop,
    payoffHandedOff: noop,
    payoffSettled: noop,
    leaveForHumanity: (refused) => {
      handedOff();
      record.track(app.openHumanity().catch(() => refused()));
    },
    markSeen: (game) => record.track(app.markSeen(game, "chest")),
    // collectables-screen-deps.ts:108: a piece whose pick is not stored yet waits
    pocketed: (game, hashes) => {
      pocketed = true;
      record.track(
        app.unsavedPicks().then((unsaved) => {
          const kept = hashes.filter((hash) => !unsaved.has(hash));
          record.stats.pocketed += 1;
          record.stats.pocketedCredits += kept.length;
          return app.markPocketed(game, kept);
        }),
      );
    },
    savePick: (hash, collectionId) => void app.saveCollectablesPick(hash, collectionId),
    timer: (ms, onElapsed) => after(ms, onElapsed),
    rereads: (reread) => app.armCollectablesRereads({ reread, hidden: () => false, onShown: () => noop }),
    now: Date.now,
    log: (message, data, level) => app.devLog("chest", message, data, level),
  });
  const person = collectablesPerson(host);
  host.attach();
  person.look();
  const done = await Promise.race([left.then(() => true), end.then(() => false)]);
  person.stop();
  host.detach();
  const pressed = person.pressed();
  const view = host.view();
  const answered = view.kind === "chest" && (Boolean(view.vessel?.pieces.length) || (typeof view.notice === "object" && view.notice !== null));
  const outcome = !done ? (answered ? "deadline" : "waiting") : pocketed ? "pocketed" : (pressed ?? "empty");
  bump(record.stats.collectables, outcome);
}

/**
 * The person and the vessel on the collectables screen (app/collectables/page.tsx:140-245): the
 * vessel lands, its pieces fly in and it opens when the screen says so; the person presses the
 * way on as soon as one is up, and the album closes.
 */
export function collectablesPerson(host: CollectablesScreenHost): { look(): void; stop(): void; pressed(): string | undefined } {
  const timers: Array<() => void> = [];
  const later = (ms: number, run: () => void) => timers.push(after(ms, run));
  let landing = false;
  let landed = false;
  let flying = 0;
  let opening = false;
  let closing = false;
  let pressedOn: string | undefined;
  let pressing = false;
  const look = () => {
    const view = host.view();
    if (view.kind !== "chest") return;
    const { vessel } = view;
    if (vessel && !landing) {
      landing = true;
      later(VESSEL_LAND_MS, () => {
        landed = true;
        host.send({ type: "landed" });
      });
    }
    if (vessel && landed && vessel.pieces.length > flying) {
      const count = vessel.pieces.length;
      flying = count;
      later(ORB_FLIGHT_MS, () => host.send({ type: "collected", count }));
    }
    if (vessel?.open && !opening) {
      opening = true;
      later(VESSEL_OPEN_MS, () => host.send({ type: "vessel-opened" }));
    }
    if (view.closing && !closing) {
      closing = true;
      later(ALBUM_CLOSE_MS, () => host.send({ type: "album-done" }));
    }
    if (view.action && !view.closing && !pressing) {
      pressing = true;
      const nothing = view.notice !== null && typeof view.notice === "object" ? view.notice.nothing : null;
      const pressed = nothing ? (nothing === "no-identity" ? "no-identity" : "nothing") : view.action === "skip" ? "skipped" : undefined;
      later(PERSON_READ_MS, () => {
        pressedOn = pressed;
        host.send({ type: "cta" });
      });
    }
  };
  const stopLooking = host.subscribe(look);
  return {
    look,
    stop() {
      stopLooking();
      timers.forEach((cancel) => cancel());
    },
    pressed: () => pressedOn,
  };
}
