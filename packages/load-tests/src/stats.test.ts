import { describe, expect, it } from "vitest";
import { meterMissed, SignallingStats } from "./stats.js";

// A phone that opened the app but never got to its room (sign-up failed, host never answered)
// must not count as a missed meter: that failed the phones job and blamed the meter.
describe("meterMissed", () => {
  it("ignores a phone whose room never opened links", () => {
    expect(meterMissed(new SignallingStats())).toBe(false);
  });

  it("flags a room with links and no counted subscription, and not one with a subscription", () => {
    const stats = new SignallingStats();
    stats.playerLinks = 2;
    expect(meterMissed(stats)).toBe(true);
    stats.subscribed = 1;
    expect(meterMissed(stats)).toBe(false);
  });
});
