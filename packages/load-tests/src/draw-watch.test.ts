import type { NameLookup } from "@individuality/name-link";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DRAW_MAX_READS,
  DRAW_POLL_MS,
  DRAW_WAIT_MS,
  NAME_READS_AT_ONCE,
  nameCache,
  rowLabels,
  slotHex,
  waitForWheel,
  watchNames,
  wheelOf,
  wheelSlots,
  type DrawWatchStats,
  type WatchedDraw,
} from "./draw-watch.js";
import { Histogram } from "./histogram.js";

const slot = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const holder = (n: number) => `holder-${n}`;

function drawOf(tickets: number, extra: Partial<WatchedDraw> = {}): WatchedDraw {
  const slots = Array.from({ length: tickets }, (_, n) => slot(n));
  return {
    tickets: slots,
    target: slot(tickets),
    holders: Object.fromEntries(slots.map((ticket, n) => [ticket, holder(n)])),
    ticket: null,
    winningTickets: [],
    ...extra,
  };
}

const statsOf = (): DrawWatchStats => ({ drawWatch: {}, drawNames: {}, drawNameMs: new Histogram() });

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
  it("is the first draw with tickets and a target", () => {
    const waiting = drawOf(3, { target: null });
    const cleared = drawOf(0);
    const ready = drawOf(2);
    expect(wheelOf([waiting, cleared, ready])).toBe(ready);
    expect(wheelOf([waiting, cleared])).toBeUndefined();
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

describe("waitForWheel", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("polls every DRAW_POLL_MS until the draw can be drawn", async () => {
    const ready = drawOf(2);
    const read = vi
      .fn<() => Promise<WatchedDraw[]>>()
      .mockResolvedValueOnce([drawOf(2, { target: null })])
      .mockRejectedValueOnce(new Error("block not pinned"))
      .mockResolvedValue([ready]);
    const counts: Record<string, number> = {};
    const waiting = waitForWheel(read, counts, Date.now() + DRAW_WAIT_MS);
    await vi.advanceTimersByTimeAsync(2 * DRAW_POLL_MS);
    expect(await waiting).toBe(ready);
    expect(read).toHaveBeenCalledTimes(3);
    expect(counts).toEqual({ wheel: 1 });
  });

  it("gives up after DRAW_MAX_READS reads, saying why", async () => {
    const read = vi.fn(async () => [drawOf(2, { target: null })]);
    const counts: Record<string, number> = {};
    const waiting = waitForWheel(read, counts, Date.now() + 2 * DRAW_WAIT_MS);
    await vi.advanceTimersByTimeAsync(DRAW_MAX_READS * DRAW_POLL_MS);
    expect(await waiting).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(DRAW_MAX_READS);
    expect(counts).toEqual({ [`no wheel after ${DRAW_MAX_READS} reads`]: 1 });
  });

  // A bot still waiting when its host's deadline comes is killed and loses its messages' result.
  it("stops at its deadline, even with a read that never answers", async () => {
    const counts: Record<string, number> = {};
    let settled = false;
    const waiting = waitForWheel(() => new Promise<WatchedDraw[]>(() => {}), counts, Date.now() + 10_000).then((draw) => {
      settled = true;
      return draw;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(true);
    expect(await waiting).toBeUndefined();
    expect(counts).toEqual({ "no wheel, last read failed: draw read: no answer in 10 s": 1 });
  });

  it("says when the deadline, not the page's reads, ended the wait", async () => {
    const counts: Record<string, number> = {};
    const waiting = waitForWheel(async () => [drawOf(2, { target: null })], counts, Date.now() + 4 * DRAW_POLL_MS);
    await vi.advanceTimersByTimeAsync(4 * DRAW_POLL_MS);
    expect(await waiting).toBeUndefined();
    expect(counts).toEqual({ "no wheel by the watch's end, after 4 reads": 1 });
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
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (who === holder(1)) throw new Error("the call to 0x99 failed");
      return who === holder(0) ? { name: "alice", why: "signed", reason: "named" } : { name: null, why: "no store", reason: "no-store" };
    };
    const stats = statsOf();
    const watching = watchNames(draw, lookup, 10_000, stats);
    await vi.advanceTimersByTimeAsync(10_000);
    await watching;
    expect(asked).toEqual([holder(0), holder(1), holder(2)]);
    expect(stats.drawNames).toEqual({ named: 1, "read-failed: the call to 0x99 failed": 1, "no-store": 1, "no-holder": 27 });
    expect(stats.drawNameMs.total).toBe(30);
  });

  it("stops starting lookups when the time on the page is up", async () => {
    const draw = drawOf(1000);
    let lookups = 0;
    const lookup = async (): Promise<NameLookup> => {
      lookups++;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { name: null, why: "no store", reason: "no-store" };
    };
    const stats = statsOf();
    const watching = watchNames(draw, lookup, 1_000, stats);
    await vi.advanceTimersByTimeAsync(1_000);
    await watching;
    const atStop = lookups;
    await vi.advanceTimersByTimeAsync(5_000);
    // 6 at a time, 100 ms each, for 1 s: 60 started; the 6 in flight at the stop land and count
    expect(atStop).toBe(60);
    expect(lookups).toBe(atStop);
    expect(stats.drawNames).toEqual({ "no-store": 60 });
  });
});
