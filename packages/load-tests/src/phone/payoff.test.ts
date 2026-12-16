import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GameSource } from "./app.js";
import {
  ALBUM_CLOSE_MS,
  COIN_DROP_MS,
  collectablesPerson,
  DRAW_WAIT_PATIENCE_MS,
  ORB_FLIGHT_MS,
  PERSON_READ_MS,
  runPayoff,
  VESSEL_LAND_MS,
  VESSEL_OPEN_MS,
  wheelStage,
  type CollectablesScreenDeps,
  type CollectablesScreenHost,
  type CollectablesScreenInput,
  type CollectablesScreenView,
  type DrawScreenDeps,
  type DrawScreenHost,
  type DrawScreenView,
  type PayoffApp,
  type PayoffContext,
  type PrizeDrawView,
  type StageEvents,
} from "./payoff.js";

const slotHex = (hex: string) => hex.replace(/^0x/i, "").toLowerCase();
/** The wheel story's length in these tests; the app's comes from lib/draw/wheel/mount.ts. */
const WHEEL_KNOWN_RUN_MS = 20_000;

/** The stage's names reads: the slots and the ones read first. */
function wheelApp(winners: string[]) {
  const labels: { slots: readonly string[]; first: readonly number[]; stopped: boolean }[] = [];
  const app = {
    WHEEL_KNOWN_RUN_MS,
    WHEEL_PROGRESS_TIMEOUT_MS: WHEEL_KNOWN_RUN_MS * 2,
    slotHex,
    winnersByRule: () => winners,
    nameCache: (lookup: ((ticket: string) => Promise<string | null>) | undefined) => lookup ?? (async () => null),
    rowLabels: (slots: readonly string[], _nameOf: unknown, _onName: unknown, first: readonly number[]) => {
      const row = { slots, first, stopped: false };
      labels.push(row);
      return { stop: () => (row.stopped = true) };
    },
  };
  return { app, labels };
}

function recordingStage() {
  const events: string[] = [];
  const on: StageEvents = {
    mounted: ({ held }) => events.push(held ? "mounted held" : "mounted"),
    failed: () => events.push("failed"),
    waiting: () => events.push("waiting"),
    started: () => events.push("started"),
    ended: () => events.push("ended"),
    done: () => events.push("done"),
  };
  return { events, on };
}

const DRAW = { tickets: ["0xCC", "0xAA", "0xBB", "0xDD"], target: "0x00", winners: 1, won: false, friends: [] };

// The wheel stands in for the app's canvas stage: its name reads must go in the app's order (you,
// then the winners), and its story must reach the way on only after the person's coin.
describe("wheelStage", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reads your ticket's name first, then the winners', and offers the way on after the coin and the story", async () => {
    const { app, labels } = wheelApp(["dd"]);
    const { events, on } = recordingStage();
    wheelStage(app, { ...DRAW, mine: "0xBB" }, { held: false }, on);
    expect(labels[0]).toMatchObject({ slots: ["bb", "cc", "aa", "dd"], first: [0, 3] });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["mounted", "waiting"]);
    await vi.advanceTimersByTimeAsync(COIN_DROP_MS);
    expect(events).toEqual(["mounted", "waiting", "started"]);
    await vi.advanceTimersByTimeAsync(WHEEL_KNOWN_RUN_MS);
    expect(events).toEqual(["mounted", "waiting", "started", "ended"]);
  });

  it("holds a spectator's wheel until the screen releases it, with no coin to wait for", async () => {
    const { app, labels } = wheelApp(["aa"]);
    const { events, on } = recordingStage();
    const stage = wheelStage(app, { ...DRAW, mine: "" }, { held: true }, on);
    expect(labels[0]).toMatchObject({ slots: ["cc", "aa", "bb", "dd"], first: [0, 1] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toEqual(["mounted held"]);
    stage.release();
    await vi.advanceTimersByTimeAsync(WHEEL_KNOWN_RUN_MS);
    expect(events).toEqual(["mounted held", "started", "ended"]);
  });

  it("stops its name reads and its story once destroyed", async () => {
    const { app, labels } = wheelApp([]);
    const { events, on } = recordingStage();
    const stage = wheelStage(app, { ...DRAW, mine: "0xAA" }, { held: false }, on);
    await vi.advanceTimersByTimeAsync(0);
    stage.destroy();
    await vi.advanceTimersByTimeAsync(WHEEL_KNOWN_RUN_MS * 2);
    expect(events).toEqual(["mounted", "waiting"]);
    expect(labels[0]!.stopped).toBe(true);
  });
});

/** A collectables screen host whose view the test sets, recording what the person and the vessel send. */
function collectablesHost(view: Extract<CollectablesScreenView, { kind: "chest" }>) {
  const sent: CollectablesScreenInput[] = [];
  const listeners = new Set<() => void>();
  let current: CollectablesScreenView = view;
  const host: CollectablesScreenHost = {
    view: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    attach: () => {},
    detach: () => {},
    send: (input) => sent.push(input),
  };
  const show = (next: Partial<Extract<CollectablesScreenView, { kind: "chest" }>>) => {
    current = { ...view, ...next };
    listeners.forEach((listener) => listener());
  };
  return { host, sent, show };
}

const CHEST: Extract<CollectablesScreenView, { kind: "chest" }> = { kind: "chest", game: 7, vessel: null, notice: null, action: null, closing: null };
const vessel = (pieces: number, open = false) => ({ seed: "s", pieces: Array.from({ length: pieces }, (_, index) => index), open, canOpen: pieces > 0 });

// The collectables screen opens and lets the player on only on the vessel's reports, so the
// stand-in vessel must report each step once, in order, and the person must press only a way on.
describe("collectablesPerson", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("lands the vessel, flies the pieces in, opens it, presses Continue and closes the album", async () => {
    const { host, sent, show } = collectablesHost(CHEST);
    const person = collectablesPerson(host);
    show({ vessel: vessel(0) });
    await vi.advanceTimersByTimeAsync(VESSEL_LAND_MS);
    show({ vessel: vessel(2) });
    await vi.advanceTimersByTimeAsync(ORB_FLIGHT_MS);
    show({ vessel: vessel(2, true) });
    await vi.advanceTimersByTimeAsync(VESSEL_OPEN_MS);
    expect(sent).toEqual([{ type: "landed" }, { type: "collected", count: 2 }, { type: "vessel-opened" }]);
    show({ vessel: vessel(2, true), action: "continue" });
    await vi.advanceTimersByTimeAsync(PERSON_READ_MS);
    show({ vessel: vessel(2, true), action: "continue", closing: { refusals: 0 } });
    await vi.advanceTimersByTimeAsync(ALBUM_CLOSE_MS);
    expect(sent.slice(3)).toEqual([{ type: "cta" }, { type: "album-done" }]);
    expect(person.pressed()).toBeUndefined();
    person.stop();
  });

  it("presses Continue on a screen with nothing to collect, and says why", async () => {
    const { host, sent, show } = collectablesHost(CHEST);
    const person = collectablesPerson(host);
    show({ notice: { nothing: "no-identity" }, action: "continue" });
    await vi.advanceTimersByTimeAsync(PERSON_READ_MS);
    expect(sent).toEqual([{ type: "cta" }]);
    expect(person.pressed()).toBe("no-identity");
    person.stop();
  });
});

/** A draw screen host that shows `views` in turn as the test asks, and keeps the deps it was built with. */
function drawHost() {
  const sent: string[] = [];
  const listeners = new Set<() => void>();
  let view: DrawScreenView = { kind: "blank" };
  let deps!: DrawScreenDeps;
  const host: DrawScreenHost = {
    view: () => view,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    attach: () => {},
    detach: () => {},
    send: (input) => sent.push(input.type),
    stageElement: () => {},
  };
  return {
    sent,
    create: (built: DrawScreenDeps) => {
      deps = built;
      return host;
    },
    deps: () => deps,
    show: (next: DrawScreenView) => {
      view = next;
      listeners.forEach((listener) => listener());
    },
  };
}

/** A collectables screen host that, on the person's Continue, pockets `hashes` and leaves. */
function leavingCollectables(hashes: string[]) {
  let deps!: CollectablesScreenDeps;
  const { host, show } = collectablesHost(CHEST);
  const create = (built: CollectablesScreenDeps) => {
    deps = built;
    const send = host.send;
    host.send = (input) => {
      send(input);
      if (input.type !== "cta") return;
      deps.pocketed(7, hashes);
      deps.leaveForHumanity(() => {});
    };
    return host;
  };
  return { create, show: () => show({ vessel: vessel(hashes.length, true), action: "continue" }) };
}

function fakeApp(overrides: Partial<PayoffApp>): PayoffApp & { logs: ((entry: { tag: string; message: string; data?: unknown }) => void)[] } {
  const logs: ((entry: { tag: string; message: string; data?: unknown }) => void)[] = [];
  const never = () => new Promise<never>(() => {});
  return {
    logs,
    WHEEL_KNOWN_RUN_MS,
    WHEEL_PROGRESS_TIMEOUT_MS: WHEEL_KNOWN_RUN_MS * 2,
    peekDrawSchedule: () => undefined,
    drawEntryPath: (scheduled) => (scheduled === 0 ? "/collectables" : "/prize-draw"),
    createDrawScreenHost: () => drawHost().create({} as DrawScreenDeps),
    loadDraw: () => undefined,
    peekDraw: () => undefined,
    drawMissFor: () => undefined,
    startAutoClaim: () => {},
    readDrawName: async () => null,
    dotnsReader: async () => null,
    createPrizeDrawPayoffRunner: () => undefined,
    createDrawIdle: () => ({ start() {}, stop() {}, touch() {}, detach() {} }),
    createDrawCeremony: () => undefined,
    rowLabels: () => ({ stop() {} }),
    nameCache: (lookup) => lookup ?? (async () => null),
    slotHex,
    winnersByRule: () => [],
    contactUsernames: async () => [],
    markSeen: async () => {},
    markPocketed: async () => {},
    unsavedPicks: async () => new Set(),
    saveCollectablesPick: async () => {},
    readCollectablesPicks: async () => new Map(),
    readStashPicks: async () => new Map(),
    createCollectablesScreenHost: () => collectablesHost(CHEST).host,
    holdCollectablesFeed: () => () => {},
    runCollectablesFeed: never,
    collectablesSeed: (account, game) => `${account}:${game}`,
    createPayoffScreenRunner: () => undefined,
    armCollectablesRereads: () => () => {},
    openHumanity: async () => {},
    devLog: () => {},
    addDevLogSink: (sink) => {
      logs.push(sink);
      return () => logs.splice(logs.indexOf(sink), 1);
    },
    describeError: String,
    ...overrides,
  };
}

const source = (): GameSource => ({ player: "5Bot", prizeDrawView: async () => [] }) as unknown as GameSource;

function context(overrides: Partial<PayoffContext> = {}): PayoffContext & { abort(): void } {
  const controller = new AbortController();
  return { gameIndex: 7, reported: true, player: "5Bot", leaveAt: Date.now() + 600_000, signal: controller.signal, abort: () => controller.abort(), ...overrides };
}

const WON: PrizeDrawView = {
  gameIndex: 7,
  airdropIndex: 0,
  phase: "drawn",
  userTicket: "0xaa",
  won: true,
  claimed: false,
  wheel: { tickets: ["0xaa", "0xbb", "0xcc"], target: "0x00", winners: 1, holders: { "0xaa": "5Bot", "0xbb": "5Other" } },
};

// The payoff routes as the app does after the report and records what the app's own pages did.
describe("runPayoff", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("skips the draw for a missed report, and for a game whose schedule said no draws", async () => {
    for (const [reported, scheduled] of [
      [false, 2],
      [true, 0],
    ] as const) {
      const draw = vi.fn();
      const collectables = leavingCollectables([]);
      const app = fakeApp({ peekDrawSchedule: () => scheduled, createDrawScreenHost: draw, createCollectablesScreenHost: collectables.create });
      const payoff = runPayoff(source(), context({ reported }), app);
      await vi.advanceTimersByTimeAsync(0);
      collectables.show();
      await vi.advanceTimersByTimeAsync(PERSON_READ_MS);
      const result = await payoff;
      expect(draw).not.toHaveBeenCalled();
      expect(result.route).toEqual({ collectables: 1 });
      expect(result.drawLoad).toEqual({ skipped: 1 });
    }
  });

  it("records the draw, its names, the claim and the pocketed credits of a winner", async () => {
    const screen = drawHost();
    const collectables = leavingCollectables(["0x01", "0x02", "0x03"]);
    const reader = { lookup: async (holder: string) => ({ name: holder === "5Bot" ? "bot.dot" : null, reason: holder === "5Bot" ? "named" : "no-store" }) };
    const pocketed: string[][] = [];
    const app = fakeApp({
      createDrawScreenHost: screen.create,
      createCollectablesScreenHost: collectables.create,
      dotnsReader: async () => reader,
      readDrawName: async (wheel, ticket) => {
        const holder = wheel.holders?.[`0x${ticket}`];
        return holder ? (await reader.lookup(holder)).name : null;
      },
      unsavedPicks: async () => new Set(["0x02"]),
      markPocketed: async (_game, hashes) => void pocketed.push(hashes),
    });
    const bot = source();
    const payoff = runPayoff(bot, context(), app);
    await vi.advanceTimersByTimeAsync(0);
    const deps = screen.deps();
    await bot.prizeDrawView({ gameIndex: 7 });
    screen.show({ kind: "wheel", draw: WON, fallback: false, offered: false });
    await Promise.all(["aa", "bb", "cc"].map((ticket) => deps.names(WON.wheel!, ticket)));
    deps.claim(bot, WON);
    app.logs.forEach((sink) => sink({ tag: "claim", message: "claimed", data: { game: 7, draw: 0 } }));
    deps.toCollectables();
    await vi.advanceTimersByTimeAsync(0);
    collectables.show();
    await vi.advanceTimersByTimeAsync(PERSON_READ_MS);
    const result = await payoff;
    expect(result).toMatchObject({
      route: { "prize-draw": 1 },
      drawLoad: { won: 1 },
      drawReads: 1,
      names: { named: 1, "no-store": 1, "no-holder": 1 },
      prizeClaim: { claimed: 1 },
      collectables: { pocketed: 1 },
      pocketed: 1,
      pocketedCredits: 2,
    });
    expect(result.nameMs.total).toBe(2);
    expect(pocketed).toEqual([["0x01", "0x03"]]);
  });

  it("presses on past a draw still drawing once the load would have stopped polling", async () => {
    const screen = drawHost();
    const app = fakeApp({ createDrawScreenHost: screen.create });
    const run = context();
    const payoff = runPayoff(source(), run, app);
    await vi.advanceTimersByTimeAsync(0);
    screen.show({ kind: "message", message: "waiting" });
    await vi.advanceTimersByTimeAsync(DRAW_WAIT_PATIENCE_MS - 1);
    expect(screen.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(screen.sent).toEqual(["bypass"]);
    screen.deps().toCollectables();
    await vi.advanceTimersByTimeAsync(0);
    run.abort();
    const result = await payoff;
    expect(result.drawLoad).toEqual({ waiting: 1 });
    expect(result.collectables).toEqual({ waiting: 1 });
    expect(result.prizeClaim).toEqual({});
  });

  it("ends by the deadline, with a won prize's claim still out counted as pending", async () => {
    const screen = drawHost();
    const app = fakeApp({ createDrawScreenHost: screen.create });
    const run = context();
    const payoff = runPayoff(source(), run, app);
    await vi.advanceTimersByTimeAsync(0);
    screen.show({ kind: "words", draw: WON });
    screen.deps().claim(source(), WON);
    run.abort();
    const result = await payoff;
    expect(result.drawLoad).toEqual({ won: 1 });
    expect(result.prizeClaim).toEqual({ pending: 1 });
    expect(result.collectables).toEqual({});
  });
});
