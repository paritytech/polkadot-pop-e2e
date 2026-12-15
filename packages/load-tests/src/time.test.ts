import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readInLanes, retryUntil } from "./time.js";

// A chain run follows its game for hours over a public node: a read the node doesn't answer once
// must cost a retry, not the run, and only a node that stays silent past the wait ends it.
describe("retryUntil", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reads again after failures, backing off, until a read is answered", async () => {
    let reads = 0;
    const retries: Array<[number, number]> = [];
    const value = retryUntil(
      async () => {
        if (++reads < 4) throw new Error("chain time read: no answer in 30 s");
        return 42;
      },
      600_000,
      (_error, attempt, pauseMs) => retries.push([attempt, pauseMs]),
    );
    await vi.advanceTimersByTimeAsync(7_000);
    await expect(value).resolves.toBe(42);
    expect(retries).toEqual([
      [1, 1_000],
      [2, 2_000],
      [3, 4_000],
    ]);
  });

  it("fails once the wait has passed, with how many reads it took", async () => {
    const value = retryUntil(
      async () => {
        throw new Error("chain time read: no answer in 30 s");
      },
      60_000,
      () => {},
    );
    const failure = expect(value).rejects.toThrow("chain time read: no answer in 30 s, 7 reads over 60 s");
    await vi.advanceTimersByTimeAsync(120_000);
    await failure;
  });
});

/** Lets other pending reads run `turns` times before this one goes on. */
async function yieldTurns(turns: number): Promise<void> {
  for (let turn = 0; turn < turns; turn++) await Promise.resolve();
}

// Reads that share one client slow each other down, so each lane is one client: a lane must never
// run two reads at once, and a run that already failed must not keep loading the node.
describe("readInLanes", () => {
  it("reads every item in item order with at most one read per lane at a time", async () => {
    const running = new Map<string, number>();
    let most = 0;
    const results = await readInLanes([1, 2, 3, 4, 5, 6, 7], ["first", "second", "third"], async (lane, item) => {
      running.set(lane, (running.get(lane) ?? 0) + 1);
      most = Math.max(most, running.get(lane)!);
      await yieldTurns(item % 3);
      running.set(lane, running.get(lane)! - 1);
      return item * 10;
    });
    expect(results).toEqual([10, 20, 30, 40, 50, 60, 70]);
    expect(most).toBe(1);
  });

  it("rejects with the first failure and starts no read after it", async () => {
    const started: number[] = [];
    const value = readInLanes([1, 2, 3, 4, 5, 6], ["first", "second"], async (_lane, item) => {
      started.push(item);
      await yieldTurns(1);
      if (item === 2) throw new Error("claims of bot 2: no answer in 60 s");
      return item;
    });
    await expect(value).rejects.toThrow("claims of bot 2: no answer in 60 s");
    await yieldTurns(10);
    expect(started).toEqual([1, 2, 3]);
  });
});
