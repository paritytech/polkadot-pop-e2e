import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HealthProbes, type ProbeOutcome } from "./phone-chain.js";

/** Probes whose builds `answer` settles, with the whole second each build started at and each outcome. */
function probesOf(answer: () => Promise<void>, random = () => 0.5) {
  const start = Date.now();
  const builds: number[] = [];
  const outcomes: ProbeOutcome[] = [];
  const probes = new HealthProbes(
    () => {
      builds.push(Math.round((Date.now() - start) / 1000));
      return answer();
    },
    (outcome) => outcomes.push(outcome),
    random,
  );
  return { probes, builds, outcomes, start };
}

// Each probe is a transaction build through the host, so its cadence is RPC load: a slow host
// makes the app probe more, not less, and the builds it gave up on carry on in the host.
describe("HealthProbes", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("probes a round 10 s in, every 10 s, and every 30 s after two healthy ones", async () => {
    const { probes, builds, start } = probesOf(async () => {});
    probes.round(start, start + 72_000);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(builds).toEqual([10, 20, 50]);
  });

  it("retries a first timeout within 2 s, then, the second one reading as a lost chain, probes every 15 s while the timed-out builds carry on", async () => {
    const { probes, builds, outcomes, start } = probesOf(() => new Promise(() => {}));
    probes.round(start, start + 300_000);
    await vi.advanceTimersByTimeAsync(300_000);
    // with the draw at 0.5: 10 s in, timeout at 15, retry after 1 s, then each 5 s bound and 10 s: the 15, 30, 60 s backoff never comes
    expect(builds).toEqual([10, 16, ...Array.from({ length: 18 }, (_, index) => 31 + index * 15)]);
    expect(outcomes).toEqual(["timeout", ...builds.slice(1).map(() => "lost")]);
  });

  it("spreads a first timeout's retry over 2 s by the draw", async () => {
    const low = probesOf(() => new Promise(() => {}), () => 0);
    const high = probesOf(() => new Promise(() => {}), () => 0.999_999);
    low.probes.round(low.start, low.start + 60_000);
    high.probes.round(high.start, high.start + 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(low.builds).toEqual([10, 15, 30, 45]);
    expect(high.builds).toEqual([10, 17, 32, 47]);
  });

  it("holds the host stuck for no lone timeout: two healthy probes after one slow the round to 30 s", async () => {
    let calls = 0;
    const { probes, builds, start } = probesOf(() => (calls++ === 0 ? new Promise(() => {}) : Promise.resolve()));
    probes.round(start, start + 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(builds).toEqual([10, 16, 26, 56]);
  });

  it("probes every 10 s while the chain reads lost, and a healthy probe ends it", async () => {
    let calls = 0;
    const { probes, builds, outcomes, start } = probesOf(() => (calls++ < 2 ? new Promise(() => {}) : Promise.resolve()));
    probes.round(start, start + 70_000);
    await vi.advanceTimersByTimeAsync(70_000);
    // the lost one ends at 21, then 10 s; the first healthy one ends the bar, the second slows to 30 s
    expect(builds).toEqual([10, 16, 31, 41]);
    expect(outcomes).toEqual(["timeout", "lost", "healthy", "healthy"]);
  });

  it("probes every 20 s before the room opens and once when it does, sharing a probe still running", async () => {
    const { probes, builds, start } = probesOf(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
    probes.preGame(start + 50_000);
    probes.handover(start + 50_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(builds).toEqual([0, 21, 42, 50]);
  });
});
