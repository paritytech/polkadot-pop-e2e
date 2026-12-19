import { describe, expect, it } from "vitest";
import { lateWindowNote, planTaps, signUpWindow, tallySignUps } from "./signup.js";
import { errorClassOf, outcomeOfPhase } from "./signup-outcome.js";

describe("signUpWindow", () => {
  const registrationEnds = 1_000_000_000;

  it("ends the margin before the registration's end, the window long", () => {
    expect(signUpWindow(registrationEnds, 0, { windowMs: 240_000, marginMs: 30_000 })).toEqual({ start: registrationEnds - 270_000, end: registrationEnds - 30_000 });
  });

  it("starts now on a machine that starts late, ending where it would have", () => {
    const now = registrationEnds - 200_000;
    expect(signUpWindow(registrationEnds, now, { windowMs: 240_000, marginMs: 30_000 })).toEqual({ start: now, end: registrationEnds - 30_000 });
  });

  it("fails once the window has ended", () => {
    const timing = { windowMs: 240_000, marginMs: 30_000 };
    expect(() => signUpWindow(registrationEnds, registrationEnds - 30_000, timing)).toThrow(/has ended/);
    expect(() => signUpWindow(registrationEnds, registrationEnds - 10_000, timing)).toThrow(/has ended/);
    expect(signUpWindow(registrationEnds, registrationEnds - 31_000, timing)).toEqual({ start: registrationEnds - 31_000, end: registrationEnds - 30_000 });
  });
});

describe("lateWindowNote", () => {
  it("says how much of the window a late machine had left, and nothing for a whole window", () => {
    expect(lateWindowNote({ start: 0, end: 600_000 }, 600_000)).toBeUndefined();
    expect(lateWindowNote({ start: 0, end: 170_400 }, 600_000)).toBe("started late: 170 s of the 10 min window left");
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
      { outcome: "registered", seatPath: "free", durations: { open: 900, tap: 3_000, signUp: 12_000 } },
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
