import { describe, expect, it } from "vitest";
import { planTaps, signUpWindow, tallySignUps } from "./signup.js";
import { errorClassOf, outcomeOfPhase } from "./signup-outcome.js";

describe("signUpWindow", () => {
  const registrationEnds = 1_000_000_000;

  it("ends the margin before the registration's end, the window long", () => {
    expect(signUpWindow(registrationEnds, 0, { windowMs: 240_000, marginMs: 30_000 })).toEqual({ start: registrationEnds - 270_000, end: registrationEnds - 30_000 });
  });

  it("fails when the window would start before now", () => {
    expect(() => signUpWindow(registrationEnds, registrationEnds - 200_000, { windowMs: 240_000, marginMs: 30_000 })).toThrow(/doesn't fit/);
  });
});

describe("planTaps", () => {
  it("puts every tap inside the window", () => {
    const window = { start: 1_000, end: 61_000 };
    const taps = planTaps(500, window);
    expect(taps).toHaveLength(500);
    for (const tap of taps) {
      expect(tap).toBeGreaterThanOrEqual(window.start);
      expect(tap).toBeLessThan(window.end);
    }
  });
});

describe("tallySignUps", () => {
  it("counts a bot without a result as failed, with its exit", () => {
    const counts = tallySignUps([
      { outcome: "registered", seatPath: "free", durations: { open: 900, seat: 3_000, signUp: 12_000 } },
      { outcome: "unfunded", seatPath: "unfunded", durations: { open: 800 } },
      { exit: "signal SIGKILL" },
    ]);
    expect(counts.outcomes).toEqual({ registered: 1, unfunded: 1, failed: 1 });
    expect(counts.seatPaths).toEqual({ free: 1, unfunded: 1 });
    expect(counts.errors).toEqual({ "signal SIGKILL": 1 });
    expect(counts.durationMs.total).toBe(1);
  });
});

describe("outcomeOfPhase", () => {
  it("ends the attempt only on the app's final phases", () => {
    expect(outcomeOfPhase("refused")).toBe("refused");
    expect(outcomeOfPhase("reminders-off")).toBe("reminders-off");
    expect(outcomeOfPhase("sending")).toBeUndefined();
    expect(outcomeOfPhase("idle")).toBeUndefined();
  });
});

describe("errorClassOf", () => {
  it("classes errors by type, else by message without numbers", () => {
    class SeatUnfundedError extends Error {
      name = "SeatUnfundedError";
    }
    expect(errorClassOf(new SeatUnfundedError("account holds 0 of the 3"))).toBe("SeatUnfundedError");
    expect(errorClassOf(new Error("app open: no answer in 60 s"))).toBe(errorClassOf(new Error("app open: no answer in 61 s")));
  });
});
