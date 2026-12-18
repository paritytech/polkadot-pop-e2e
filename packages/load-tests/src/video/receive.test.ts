import { describe, expect, it } from "vitest";
import { ReceiveStream } from "./receive.js";
import { VideoStats } from "./stats.js";

/** A one-packet IDR frame: NAL type 5 with the marker bit set. */
const IDR = Buffer.from([0x65, 0x88]);

describe("ReceiveStream", () => {
  // A bot counts as having video only when each camera-on period of each co-player brought a keyframe.
  it("counts the camera-on periods that ended without a keyframe", () => {
    const stream = new ReceiveStream(new VideoStats(), { start: 0, end: 10_000 }, () => {});
    stream.activate(0);
    stream.deactivate(1_000);
    stream.activate(2_000);
    stream.record(1, true, IDR, 2_100);
    stream.record(2, true, IDR, 2_200);
    expect(stream.framelessPeriods).toBe(1);
  });
});
