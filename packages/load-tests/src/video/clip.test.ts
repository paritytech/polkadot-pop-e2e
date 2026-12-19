import { Vp8RtpPayload } from "werift";
import { describe, expect, it } from "vitest";
import { carriesKeyframe, loadClip, loadVp8Clip, startsVp8Keyframe } from "./clip.js";

describe("loadVp8Clip", () => {
  const clip = loadVp8Clip();

  it("has the H.264 clip's frames and keyframe spacing", () => {
    const h264 = loadClip();
    expect(clip.codec).toBe("vp8");
    expect(clip.frames).toHaveLength(h264.frames.length);
    expect(clip.frames.flatMap((frame, index) => (frame.key ? [index] : []))).toEqual(h264.frames.flatMap((frame, index) => (frame.key ? [index] : [])));
    expect(clip.nextKeyIndex(1)).toBe(48);
    expect(clip.nextKeyIndex(49)).toBe(0);
  });

  it("starts a keyframe exactly on a keyframe's first packet, as werift's depacketizer reads it", () => {
    for (const frame of clip.frames) {
      frame.payloads.forEach((payload, index) => {
        expect(startsVp8Keyframe(payload)).toBe(frame.key && index === 0);
        expect(Vp8RtpPayload.deSerialize(payload).isKeyframe).toBe(frame.key && index === 0);
      });
    }
  });

  it("stamps the camera's PictureID on copies, leaving the clip's packets as they are", () => {
    const frame = clip.frames[5];
    const before = frame.payloads.map((payload) => Buffer.from(payload));
    const stamped = clip.stamp!(frame, 0x1234);
    expect(stamped.map((payload) => Vp8RtpPayload.deSerialize(payload).pictureId)).toEqual(frame.payloads.map(() => 0x1234));
    expect(stamped.map((payload) => payload.subarray(4))).toEqual(frame.payloads.map((payload) => payload.subarray(4)));
    expect(frame.payloads).toEqual(before);
  });
});

describe("startsVp8Keyframe", () => {
  const keyframeHeader = 0x10; // P=0, show_frame=1
  const interHeader = 0x11; // P=1

  it("reads past each optional descriptor field to the payload header", () => {
    // X=0: the descriptor is one octet.
    expect(startsVp8Keyframe(Buffer.from([0x10, keyframeHeader, 0, 0]))).toBe(true);
    expect(startsVp8Keyframe(Buffer.from([0x10, interHeader, 0, 0]))).toBe(false);
    // X=1, I=1 with a 7-bit PictureID, then L=1 and T=1.
    expect(startsVp8Keyframe(Buffer.from([0x90, 0xe0, 0x05, 0x07, 0x20, keyframeHeader, 0, 0]))).toBe(true);
    expect(startsVp8Keyframe(Buffer.from([0x90, 0xe0, 0x05, 0x07, 0x20, interHeader, 0, 0]))).toBe(false);
    // X=1, I=1 with a 15-bit PictureID, K=1.
    expect(startsVp8Keyframe(Buffer.from([0x90, 0x90, 0x81, 0x02, 0x00, keyframeHeader, 0, 0]))).toBe(true);
  });

  it("is false past a frame's first packet and on later partitions", () => {
    expect(startsVp8Keyframe(Buffer.from([0x80, 0x80, 0x80, 0x01, keyframeHeader]))).toBe(false);
    expect(startsVp8Keyframe(Buffer.from([0x11, keyframeHeader, 0, 0]))).toBe(false);
    expect(startsVp8Keyframe(Buffer.from([0x90]))).toBe(false);
  });
});

describe("carriesKeyframe", () => {
  it("reads H.264 as an IDR and VP8 by its payload header", () => {
    const h264 = loadClip();
    const vp8 = loadVp8Clip();
    expect(h264.frames.filter((frame) => frame.payloads.some((payload) => carriesKeyframe(payload, "h264"))).length).toBe(2);
    expect(vp8.frames.filter((frame) => frame.payloads.some((payload) => carriesKeyframe(payload, "vp8"))).length).toBe(2);
    // The same bytes read as the other codec aren't taken for its keyframes.
    expect(vp8.frames.filter((frame) => frame.payloads.some((payload) => carriesKeyframe(payload, "h264"))).length).toBe(0);
  });
});
