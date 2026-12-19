import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { H264Packetizer, splitH264NalUnits, Vp8Packetizer } from "werift";

/** H.264 Constrained Baseline 3.1 in packetization-mode=1: what the app prefers from a phone. */
export const H264_FMTP = "profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1";
export const FRAMES_PER_SECOND = 24;
export const FRAME_MS = 1000 / FRAMES_PER_SECOND;
export const FRAME_TICKS = 90_000 / FRAMES_PER_SECOND;

const NAL_IDR = 5;
const NAL_SEI = 6;
const NAL_AUD = 9;
const NAL_STAP_A = 24;
const NAL_FU_A = 28;

/** 360×360 at 24 fps, about 290 kbps, an IDR every 2 s: `pnpm clip` writes it again. */
export const DEFAULT_CLIP = resolve(import.meta.dirname, "../../media/clip.h264");
/** The same picture in VP8, about 300 kbps, a keyframe every 2 s, no hidden frames: `pnpm clip:vp8` writes it again. */
export const DEFAULT_VP8_CLIP = resolve(import.meta.dirname, "../../media/clip.ivf");

/** The video codecs a bot sends: H.264 to the bots and to players that take it, VP8 to players that can't. */
export type VideoCodec = "h264" | "vp8";

export interface ClipFrame {
  /** RTP payloads, the last of which carries the marker bit. */
  payloads: Buffer[];
  key: boolean;
}

export interface Clip {
  codec: VideoCodec;
  frames: ClipFrame[];
  /** The first keyframe at or after `index`, wrapping to the clip's start. */
  nextKeyIndex(index: number): number;
  /**
   * The payloads of `frame` as the `picture`th frame a camera sends, where the format numbers its
   * frames: VP8's PictureID, which a receiver follows from frame to frame, runs on as the clip loops.
   */
  stamp?(frame: ClipFrame, picture: number): Buffer[];
}

const keyIndexesOf = (path: string, frames: ClipFrame[]) => {
  const keyIndexes = frames.flatMap((frame, index) => (frame.key ? [index] : []));
  if (keyIndexes.length === 0) throw new Error(`${path} has no keyframe`);
  return (index: number) => keyIndexes.find((key) => key >= index) ?? keyIndexes[0];
};

const START_CODE = Buffer.from([0, 0, 0, 1]);

/**
 * An Annex-B clip encoded with access unit delimiters, as frames of RFC 6184 packetization-mode=1
 * payloads without AUD and SEI: single NAL units, STAP-A for SPS and PPS, FU-A above the MTU.
 */
export function loadClip(path = DEFAULT_CLIP): Clip {
  const packetizer = new H264Packetizer({ inputFormat: "annexb" });
  const frames: ClipFrame[] = [];
  let nals: Buffer[] = [];
  const flush = () => {
    if (nals.length === 0) return;
    const accessUnit = Buffer.concat(nals.flatMap((nal) => [START_CODE, nal]));
    frames.push({ payloads: packetizer.packetize(accessUnit, 0).map((packet) => packet.payload), key: nals.some((nal) => (nal[0] & 0x1f) === NAL_IDR) });
    nals = [];
  };
  for (const nal of splitH264NalUnits(readFileSync(path), 4, "annexb")) {
    const type = nal[0] & 0x1f;
    if (type === NAL_AUD) flush();
    else if (type !== NAL_SEI) nals.push(nal);
  }
  flush();
  return { codec: "h264", frames, nextKeyIndex: keyIndexesOf(path, frames) };
}

const IVF_HEADER = 32;
const IVF_FRAME_HEADER = 12;
/** Where werift's VP8 descriptor (X=1, I=1, M=1) carries the 15-bit PictureID. */
const VP8_PICTURE_ID_OFFSET = 2;

/**
 * An IVF clip of VP8 frames, as frames of RFC 7741 payloads with the 4-octet descriptor libwebrtc
 * senders write (werift's `Vp8Packetizer`): one partition, a 15-bit PictureID that `stamp` sets.
 */
export function loadVp8Clip(path = DEFAULT_VP8_CLIP): Clip {
  const file = readFileSync(path);
  if (file.toString("latin1", 0, 4) !== "DKIF" || file.toString("latin1", 8, 12) !== "VP80") throw new Error(`${path} is not an IVF file of VP8`);
  const packetizer = new Vp8Packetizer();
  const frames: ClipFrame[] = [];
  for (let offset = file.readUInt16LE(6) || IVF_HEADER; offset + IVF_FRAME_HEADER <= file.length; ) {
    const size = file.readUInt32LE(offset);
    const data = file.subarray(offset + IVF_FRAME_HEADER, offset + IVF_FRAME_HEADER + size);
    offset += IVF_FRAME_HEADER + size;
    // A hidden frame (an alternate reference) would take a frame slot without showing a picture.
    if (((data[0] >> 4) & 1) === 0) throw new Error(`${path} has a hidden frame: encode it without alternate reference frames`);
    frames.push({ payloads: packetizer.packetize(data, 0).map((packet) => packet.payload), key: (data[0] & 1) === 0 });
  }
  return {
    codec: "vp8",
    frames,
    nextKeyIndex: keyIndexesOf(path, frames),
    // Copies: the senders keep a sent packet for retransmission while the clip's buffers loop.
    stamp: (frame, picture) =>
      frame.payloads.map((payload) => {
        const stamped = Buffer.from(payload);
        stamped[VP8_PICTURE_ID_OFFSET] = 0x80 | ((picture >> 8) & 0x7f);
        stamped[VP8_PICTURE_ID_OFFSET + 1] = picture & 0xff;
        return stamped;
      }),
  };
}

/** Whether a VP8 RTP payload starts a keyframe: the first packet of the frame (S=1, PID=0) with P=0 (RFC 7741). */
export function startsVp8Keyframe(payload: Buffer): boolean {
  if (payload.length < 2 || (payload[0] & 0x17) !== 0x10) return false;
  let offset = 1;
  if (payload[0] & 0x80) {
    const extensions = payload[1];
    offset = 2;
    if (extensions & 0x80) offset += payload[offset] & 0x80 ? 2 : 1;
    if (extensions & 0x40) offset += 1;
    if (extensions & 0x30) offset += 1;
  }
  return offset < payload.length && (payload[offset] & 0x01) === 0;
}

/** Whether an RTP payload of `codec` carries (the start of) a keyframe. */
export function carriesKeyframe(payload: Buffer, codec: VideoCodec): boolean {
  return codec === "vp8" ? startsVp8Keyframe(payload) : carriesIdr(payload);
}

/** Whether an H.264 RTP payload carries (the start of) an IDR slice. */
export function carriesIdr(payload: Buffer): boolean {
  const type = payload[0] & 0x1f;
  if (type === NAL_IDR) return true;
  if (type === NAL_FU_A) return (payload[1] & 0x1f) === NAL_IDR;
  if (type === NAL_STAP_A) {
    for (let offset = 1; offset + 2 < payload.length; offset += 2 + payload.readUInt16BE(offset)) {
      if ((payload[offset + 2] & 0x1f) === NAL_IDR) return true;
    }
  }
  return false;
}
