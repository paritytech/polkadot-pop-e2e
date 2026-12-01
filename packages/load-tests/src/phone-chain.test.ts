import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HealthProbes, type ProbeOutcome } from "./phone-chain.js";

/** Probes whose builds `answer` settles, with the whole second each build started at and each outcome. */
function probesOf(answer: () => Promise<void>) {
  const start = Date.now();
  const builds: number[] = [];
  const outcomes: ProbeOutcome[] = [];
  const probes = new HealthProbes(
    () => {
      builds.push(Math.round((Date.now() - start) / 1000));
      return answer();
    },
    (outcome) => outcomes.push(outcome),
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

  it("probes again at once after each 5 s timeout, while the timed-out builds carry on", async () => {
    const { probes, builds, outcomes, start } = probesOf(() => new Promise(() => {}));
    probes.round(start, start + 30_000);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(builds).toEqual([10, 15, 20, 25]);
    expect(outcomes).toEqual(["timeout", "timeout", "timeout", "timeout"]);
  });

  it("probes every 20 s before the room opens and once when it does, sharing a probe still running", async () => {
    const { probes, builds, start } = probesOf(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
    probes.preGame(start + 50_000);
    probes.handover(start + 50_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(builds).toEqual([0, 21, 42, 50]);
  });
});
