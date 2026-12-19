import type { RtcPayload } from "@jollity/statement-core";
import { describe, expect, it, vi } from "vitest";
import { sleep } from "../time.js";
import { loadClip, loadVp8Clip } from "./clip.js";
import type { IceSetup } from "./ice.js";
import { VideoMesh } from "./mesh.js";
import { VideoStats } from "./stats.js";

// A phone's codec list, by its mesh's ICE settings: the bot's own list cut down, in the phone's order.
const { phoneCodecs } = vi.hoisted(() => ({ phoneCodecs: new Map<object, string[]>() }));
vi.mock("./ice.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ice.js")>();
  return {
    ...actual,
    peerConfig: (ice: IceSetup) => {
      const config = actual.peerConfig(ice);
      const mimeTypes = phoneCodecs.get(ice);
      if (!mimeTypes) return config;
      const video = mimeTypes.map((mimeType) => config.codecs!.video!.find((codec) => codec.mimeType === mimeType)!);
      return { ...config, codecs: { ...config.codecs, video } };
    },
  };
});

async function waitUntil(condition: () => boolean, ms: number): Promise<void> {
  for (const until = Date.now() + ms; !condition() && Date.now() < until; ) await sleep(100);
}

/** A bot and a phone listing `codecs` link up and send each other video for a few seconds; "a", the lower id, offers. */
async function play(codecs: string[], phone: "a" | "b") {
  const bot = phone === "a" ? "b" : "a";
  const clip = loadClip();
  const vp8Clip = loadVp8Clip();
  const meshes = new Map<string, VideoMesh>();
  const botStats = new VideoStats();
  const botPlayerStats = new VideoStats();
  const phoneStats = new VideoStats();
  const meshOf = (self: string, peer: string, stats: VideoStats, playerStats: VideoStats) => {
    const ice = { stunUrls: [], turn: [], relay: false, interfaceAddress: "127.0.0.1" };
    if (self === phone) phoneCodecs.set(ice, codecs);
    const mesh = new VideoMesh({
      self,
      window: { start: 0, end: Number.MAX_SAFE_INTEGER },
      rounds: [{ activeFrom: Date.now(), group: [peer] }],
      clip,
      vp8Clip,
      ice,
      stats,
      playerStats,
      recoveryCounts: {},
      // The bot counts the phone with the real players; the phone counts the bot as its own link.
      isBot: () => self === phone,
      signal: (to: string, payload: RtcPayload) => setTimeout(() => meshes.get(to)?.onSignal(self, payload), 5),
      onLinked: () => {},
    });
    meshes.set(self, mesh);
    return mesh;
  };
  const botMesh = meshOf(bot, phone, botStats, botPlayerStats);
  const phoneMesh = meshOf(phone, bot, phoneStats, new VideoStats());
  botMesh.open([phone]);
  phoneMesh.open([bot]);
  await waitUntil(() => botMesh.decodes(phone) && phoneMesh.decodes(bot), 15_000);
  await sleep(2_000);
  await Promise.all([botMesh.close(), phoneMesh.close()]);
  return { botStats, botPlayerStats, phoneStats };
}

// A phone whose H.264 encoder can't start, such as an Android emulator's WebView, sends and takes
// VP8 alone; with H.264 alone on the bots' side, it got no video to or from them.
describe("a bot and a phone that can't take H.264", () => {
  for (const phone of ["a", "b"] as const) {
    it(`send each other VP8, the phone ${phone === "a" ? "offering" : "answering"}`, { timeout: 30_000 }, async () => {
      const { botStats, botPlayerStats, phoneStats } = await play(["video/VP8"], phone);
      expect(botPlayerStats.sendCodecs).toEqual({ VP8: 1 });
      expect(phoneStats.sendCodecs).toEqual({ VP8: 1 });
      expect(botPlayerStats.failures).toEqual({});
      // Each side got whole VP8 keyframes from the other's camera.
      expect(botPlayerStats.streamsWithFrames).toBe(botPlayerStats.streams);
      expect(phoneStats.streamsWithFrames).toBe(phoneStats.streams);
      expect(phoneStats.framesReceived).toBeGreaterThan(24);
      expect(phoneStats.keyframesReceived).toBeGreaterThan(0);
      // The bot's VP8 camera counts with the real players; its bots' counts stay as they were.
      expect(botPlayerStats.framesSent).toBeGreaterThan(24);
      expect(botStats.sendCodecs).toEqual({});
      expect(botStats.links).toBe(0);
    });
  }

  // The app lists the browser's order when H.264 can't be sent, VP8 first on the emulator. Answering
  // that offer, a bot keeps its own order, so both start on H.264 with VP8 agreed beside it, where
  // the emulator's encoder falls back to; offered H.264 then VP8, the phone answers VP8 first.
  for (const [phone, codec] of [["a", "H264"], ["b", "VP8"]] as const) {
    it(`agree on VP8 with a phone that lists it first, then H.264, the phone ${phone === "a" ? "offering" : "answering"}`, { timeout: 30_000 }, async () => {
      const { botPlayerStats, phoneStats } = await play(["video/VP8", "video/H264"], phone);
      expect(botPlayerStats.sendCodecs).toEqual({ [codec]: 1 });
      expect(phoneStats.sendCodecs).toEqual({ [codec]: 1 });
      expect(botPlayerStats.streamsWithFrames).toBe(botPlayerStats.streams);
      expect(phoneStats.streamsWithFrames).toBe(phoneStats.streams);
      // The frames came from the camera of the link's codec.
      if (codec === "VP8") expect(botPlayerStats.framesSent).toBeGreaterThan(24);
      else expect(botPlayerStats.framesSent).toBe(0);
    });
  }

  it("keeps H.264 with a phone that lists both, H.264 first, as the app does where H.264 encodes", { timeout: 30_000 }, async () => {
    const { botPlayerStats, phoneStats } = await play(["video/H264", "video/VP8"], "a");
    expect(botPlayerStats.sendCodecs).toEqual({ H264: 1 });
    expect(phoneStats.sendCodecs).toEqual({ H264: 1 });
    expect(botPlayerStats.streamsWithFrames).toBe(botPlayerStats.streams);
    expect(phoneStats.streamsWithFrames).toBe(phoneStats.streams);
    expect(botPlayerStats.framesSent).toBe(0);
  });
});
