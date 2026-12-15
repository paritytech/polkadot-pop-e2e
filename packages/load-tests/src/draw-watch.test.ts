import type { NameLookup } from "@individuality/name-link";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DOUBT_RETRY_MS,
  DRAW_MAX_READS,
  DRAW_POLL_MS,
  DRAW_WAIT_MS,
  NAME_READS_AT_ONCE,
  UNANSWERED,
  drawPhase,
  loadDraw,
  nameCache,
  readError,
  rowLabels,
  slotHex,
  watchNames,
  watchesDraw,
  wheelSlots,
  withinWatch,
  type DrawWatchStats,
  type WatchedDraw,
} from "./draw-watch.js";
import { Histogram } from "./histogram.js";

const slot = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const holder = (n: number) => `holder-${n}`;

/** A drawn draw of `tickets` entries, every one held by an account, the cut at the end. */
function drawOf(tickets: number, extra: Partial<WatchedDraw> = {}): WatchedDraw {
  const slots = Array.from({ length: tickets }, (_, n) => slot(n));
  return {
    status: "Claiming",
    totalEntries: tickets,
    tickets: slots,
    target: slot(tickets),
    holders: Object.fromEntries(slots.map((ticket, n) => [ticket, holder(n)])),
    ticket: null,
    winningTickets: [],
    ...extra,
  };
}

const statsOf = (): DrawWatchStats => ({ drawWatch: {}, drawNames: {}, drawNameMs: new Histogram() });
const noStore: NameLookup = { name: null, why: "no store", reason: "no-store" };
const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

/** A read that settles when the test says, with every ticket asked in order and how many are in flight at most. */
function gatedReads() {
  const asked: string[] = [];
  const pending: Array<(name: string | null) => void> = [];
  let inFlight = 0;
  let peak = 0;
  const read = (ticket: string) => {
    asked.push(ticket);
    peak = Math.max(peak, ++inFlight);
    return new Promise<string | null>((resolve) =>
      pending.push((name) => {
        inFlight--;
        resolve(name);
      }),
    );
  };
  return { read, asked, pending, peak: () => peak };
}

describe("rowLabels", () => {
  it("reads the first ones ahead of the rest, never more than NAME_READS_AT_ONCE at a time", async () => {
    const slots = Array.from({ length: 20 }, (_, n) => slotHex(slot(n)));
    const reads = gatedReads();
    rowLabels(slots, reads.read, () => {}, [0, 17, 9]);
    expect(reads.asked).toEqual([0, 17, 9, 1, 2, 3].map((n) => slots[n]));
    while (reads.pending.length) {
      reads.pending.shift()!(null);
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(reads.asked).toHaveLength(20);
    expect(new Set(reads.asked).size).toBe(20);
    expect(reads.peak()).toBe(NAME_READS_AT_ONCE);
  });

  it("starts no read once stopped", async () => {
    const slots = Array.from({ length: 10 }, (_, n) => slotHex(slot(n)));
    const reads = gatedReads();
    const row = rowLabels(slots, reads.read, () => {});
    row.stop();
    reads.pending.shift()!("ALICE");
    await Promise.resolve();
    await Promise.resolve();
    expect(reads.asked).toHaveLength(NAME_READS_AT_ONCE);
  });
});

describe("nameCache", () => {
  it("reads a named ticket once and asks again for one without a name", async () => {
    const lookup = vi.fn(async (ticket: string) => (ticket === "a" ? "ALICE" : null));
    const nameOf = nameCache(lookup);
    expect(await nameOf("a")).toBe("ALICE");
    expect(await nameOf("a")).toBe("ALICE");
    expect(await nameOf("b")).toBeNull();
    await Promise.resolve();
    expect(await nameOf("b")).toBeNull();
    expect(lookup.mock.calls.map(([ticket]) => ticket)).toEqual(["a", "b", "b"]);
  });
});

describe("the wheel", () => {
  it("reads only Claiming and Clearing as drawn, as the app's drawPhase does", () => {
    expect(["DrawWinners", "Drawing", "Registration", "Claiming", "ClearingWinners", "Finalizing", "gone"].map(drawPhase)).toEqual([
      "waiting",
      "waiting",
      "waiting",
      "drawn",
      "drawn",
      "over",
      "over",
    ]);
  });

  it("puts the player's ticket first and reads it and the winners first, as the app's stage does", () => {
    const draw = drawOf(5, { ticket: slot(3), winningTickets: [slot(1).toUpperCase().replace("0X", "0x"), slot(4)] });
    const { slots, first } = wheelSlots(draw);
    expect(slots).toEqual([3, 0, 1, 2, 4].map((n) => slotHex(slot(n))));
    expect(first).toEqual([0, 2, 4]);
  });

  it("keeps the chain's order for a player without a ticket, the first slot still read first", () => {
    const { slots, first } = wheelSlots(drawOf(3, { winningTickets: [slot(2)] }));
    expect(slots).toEqual([0, 1, 2].map((n) => slotHex(slot(n))));
    expect(first).toEqual([0, 2]);
  });
});

describe("watchesDraw", () => {
  const watchers = (players: number, ghostsPerHost: number, n: number) =>
    Array.from({ length: players }, (_, player) => player).filter((player) => watchesDraw(player, players, ghostsPerHost, n));

  it("takes every host's first ghost before any host's second, so the watchers spread over hosts", () => {
    expect(watchers(100, 10, 10)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(watchers(100, 10, 12)).toEqual([0, 1, 10, 11, 20, 30, 40, 50, 60, 70, 80, 90]);
  });

  it("is the first n players with one ghost a host, as lite bots are", () => {
    expect(watchers(50, 1, 5)).toEqual([0, 1, 2, 3, 4]);
  });

  it("makes everyone watch when n covers every player", () => {
    expect(watchers(25, 10, 25)).toHaveLength(25);
  });
});

describe("readError", () => {
  afterEach(() => vi.useRealTimers());

  it("sorts failures into fixed words, so the counts add up across bots", async () => {
    expect(readError(new Error("the call to 0x1234abcd failed"))).toBe("other");
    expect(readError(new Error("the call to 0x9999eeee failed"))).toBe("other");
    expect(readError("not an Error")).toBe("other");
    vi.useFakeTimers();
    const waiting = withinWatch(new Promise(() => {}), 1_234).catch((error: unknown) => readError(error));
    await vi.advanceTimersByTimeAsync(1_234);
    expect(await waiting).toBe(UNANSWERED);
  });
});

describe("loadDraw", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("polls a draw still drawing its winners, target or not, and takes it once it is claiming", async () => {
    const ready = drawOf(2);
    const read = vi
      .fn<() => Promise<WatchedDraw[]>>()
      .mockResolvedValueOnce([drawOf(2, { status: "Registration", target: null })])
      .mockResolvedValueOnce([drawOf(2, { status: "DrawWinners" })])
      .mockResolvedValue([ready]);
    const counts: Record<string, number> = {};
    const loading = loadDraw(read, counts, Date.now() + DRAW_WAIT_MS);
    await vi.advanceTimersByTimeAsync(2 * DRAW_POLL_MS);
    expect(await loading).toBe(ready);
    expect(read).toHaveBeenCalledTimes(3);
    expect(counts).toEqual({ wheel: 1 });
  });

  it("takes the first draw that is not over, as the page does", async () => {
    const live = drawOf(3);
    const counts: Record<string, number> = {};
    expect(await loadDraw(async () => [drawOf(2, { status: "gone" }), live], counts, Date.now() + DRAW_WAIT_MS)).toBe(live);
  });

  it("settles on no draw after the page's three doubtful re-reads", async () => {
    const read = vi.fn(async (): Promise<WatchedDraw[]> => []);
    const counts: Record<string, number> = {};
    const loading = loadDraw(read, counts, Date.now() + DRAW_WAIT_MS);
    await vi.advanceTimersByTimeAsync(DOUBT_RETRY_MS.reduce((sum, ms) => sum + ms, 0));
    expect(await loading).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(4);
    expect(counts).toEqual({ "no draw": 1 });
  });

  it("reads a short entry list again, and draws it if it still comes back short", async () => {
    const short = drawOf(3, { totalEntries: 5 });
    const read = vi.fn(async () => [short]);
    const counts: Record<string, number> = {};
    const loading = loadDraw(read, counts, Date.now() + DRAW_WAIT_MS);
    await vi.advanceTimersByTimeAsync(DOUBT_RETRY_MS.reduce((sum, ms) => sum + ms, 0));
    expect(await loading).toBe(short);
    expect(read).toHaveBeenCalledTimes(4);
    expect(counts).toEqual({ "wheel, still doubtful": 1 });
  });

  it("stops at the first failed read, as the page does", async () => {
    const read = vi.fn(async (): Promise<WatchedDraw[]> => {
      throw new Error("the call to 0x99 failed");
    });
    const counts: Record<string, number> = {};
    expect(await loadDraw(read, counts, Date.now() + DRAW_WAIT_MS)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(counts).toEqual({ "draw read failed: other": 1 });
  });

  it("gives up waiting after the page's 61 reads", async () => {
    const read = vi.fn(async () => [drawOf(2, { status: "DrawWinners" })]);
    const counts: Record<string, number> = {};
    const loading = loadDraw(read, counts, Date.now() + 2 * DRAW_WAIT_MS);
    await vi.advanceTimersByTimeAsync(DRAW_MAX_READS * DRAW_POLL_MS);
    expect(await loading).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(DRAW_MAX_READS + 1);
    expect(counts).toEqual({ [`still waiting after ${DRAW_MAX_READS + 1} reads`]: 1 });
  });

  it("does not read names of a drawn draw without a wheel", async () => {
    const counts: Record<string, number> = {};
    expect(await loadDraw(async () => [drawOf(0)], counts, Date.now() + DRAW_WAIT_MS)).toBeUndefined();
    expect(counts).toEqual({ "drawn, no wheel": 1 });
  });

  // A bot still waiting when its host's deadline comes is killed and loses its messages' result.
  it("ends by its deadline, even with a read that never answers, in a word that sums across bots", async () => {
    const counts: Record<string, number> = {};
    let settled = false;
    const loading = loadDraw(() => new Promise<WatchedDraw[]>(() => {}), counts, Date.now() + 10_007).then((draw) => {
      settled = true;
      return draw;
    });
    await vi.advanceTimersByTimeAsync(10_007);
    expect(settled).toBe(true);
    expect(await loading).toBeUndefined();
    expect(counts).toEqual({ [`draw read failed: ${UNANSWERED}`]: 1 });
  });

  it("ends by its deadline while the draw is still waiting", async () => {
    const counts: Record<string, number> = {};
    const loading = loadDraw(async () => [drawOf(2, { status: "DrawWinners" })], counts, Date.now() + 4 * DRAW_POLL_MS + 500);
    await vi.advanceTimersByTimeAsync(5 * DRAW_POLL_MS);
    expect(await loading).toBeUndefined();
    expect(counts).toEqual({ "no wheel by the watch's end": 1 });
  });
});

describe("watchNames", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("looks every ticket's holder up for the time on the page, counted by outcome", async () => {
    const draw = drawOf(30, { holders: { [slot(0)]: holder(0), [slot(1)]: holder(1), [slot(2)]: holder(2) } });
    const asked: string[] = [];
    const lookup = async (who: string): Promise<NameLookup> => {
      asked.push(who);
      await after(100, null);
      if (who === holder(1)) throw new Error("the call to 0x99 failed");
      return who === holder(0) ? { name: "alice", why: "signed", reason: "named" } : noStore;
    };
    const stats = statsOf();
    const watching = watchNames(draw, lookup, { watchMs: 10_000, landMs: 10_000 }, stats);
    await vi.advanceTimersByTimeAsync(10_000);
    await watching;
    expect(asked).toEqual([holder(0), holder(1), holder(2)]);
    expect(stats.drawNames).toEqual({ named: 1, "read-failed: other": 1, "no-store": 1, "no-holder": 27 });
    expect(stats.drawNameMs.total).toBe(30);
  });

  it("starts no lookup after the time on the page, and counts the ones in flight once they land", async () => {
    let lookups = 0;
    const lookup = async () => {
      lookups++;
      return after(150, noStore);
    };
    const stats = statsOf();
    let done = false;
    const watching = watchNames(drawOf(1000), lookup, { watchMs: 1_000, landMs: 10_000 }, stats).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1_000);
    // 6 at a time, 150 ms each: 7 rounds started by 1 s, the last 6 still in flight
    expect(lookups).toBe(42);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    await watching;
    expect(lookups).toBe(42);
    expect(stats.drawNames).toEqual({ "no-store": 42 });
  });

  it("counts lookups that never answer as unanswered once their time to land is up, and nothing after", async () => {
    const answers: Array<(lookup: NameLookup) => void> = [];
    const lookup = () => new Promise<NameLookup>((resolve) => answers.push(resolve));
    const stats = statsOf();
    const watching = watchNames(drawOf(100), lookup, { watchMs: 1_000, landMs: 5_000 }, stats);
    await vi.advanceTimersByTimeAsync(6_000);
    await watching;
    expect(stats.drawNames).toEqual({ [UNANSWERED]: NAME_READS_AT_ONCE });
    expect(stats.drawNameMs.total).toBe(NAME_READS_AT_ONCE);
    // an answer after the watch closed changes nothing
    answers.forEach((answer) => answer(noStore));
    await vi.advanceTimersByTimeAsync(0);
    expect(stats.drawNames).toEqual({ [UNANSWERED]: NAME_READS_AT_ONCE });
  });
});
