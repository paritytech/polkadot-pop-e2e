import { p256 } from "@noble/curves/nist.js";
import {
  createStoreClock,
  JOLLITY_WIRE,
  statementTransport,
  toHex,
  type CreateTransport,
  type StatementStoreLike,
  type WireStatement,
} from "@jollity/statement-core";
import { AccountId } from "@polkadot-api/substrate-bindings";
import { describe, expect, it } from "vitest";
import { SignallingBot } from "./bot.js";
import type { PhonesShardResult } from "./host.js";
import { playerFromSecret, type Player } from "./keys.js";
import { PROFILES, type SignallingProfile } from "./profile.js";
import { DEFAULT_THRESHOLDS, summarizeStep } from "./report.js";
import { SignallingStats } from "./stats.js";
import { sleep } from "./time.js";
import { loadClip } from "./video/clip.js";
import { videoMarkdown } from "./video/report.js";
import { VideoGroups } from "./video/stats.js";

const accountId = AccountId();

type StoredStatement = { data: string; signer: string; channel: string; expiry: bigint; topics: string[] };

/**
 * A statement store in memory: one statement per channel, each delivered to the subscribers of its
 * topic, and a subscriber that opens later gets the statement each channel still contains, as a node
 * answers a new subscription.
 */
class MemoryStore {
  readonly submitted: WireStatement[] = [];
  private readonly latestByChannel = new Map<string, StoredStatement>();
  private readonly subscribers = new Set<{ topics: Set<string>; onPage(page: { statements: StoredStatement[] }): void }>();

  storeOf(player: Player): StatementStoreLike {
    const signer = toHex(player.publicKey);
    return {
      createProofAuthorized: async () => ({ signer }),
      submit: async (wire) => {
        const current = this.latestByChannel.get(wire.channel);
        if (current && current.expiry >= wire.expiry) throw new Error(`statement rejected: {"status":"rejected","reason":"channelPriorityTooLow"}`);
        const statement = { data: wire.data, signer: (wire.proof as { signer: string }).signer, channel: wire.channel, expiry: wire.expiry, topics: wire.topics };
        this.latestByChannel.set(wire.channel, statement);
        this.submitted.push(wire);
        for (const subscriber of this.subscribers) {
          if (wire.topics.some((topic) => subscriber.topics.has(topic))) setTimeout(() => subscriber.onPage({ statements: [statement] }), 5);
        }
        return { status: "new" };
      },
      subscribe: (filter, onPage) => {
        const subscriber = { topics: new Set(filter.matchAny), onPage };
        this.subscribers.add(subscriber);
        const statements = [...this.latestByChannel.values()].filter((statement) => statement.topics.some((topic) => subscriber.topics.has(topic)));
        if (statements.length > 0) setTimeout(() => onPage({ statements }), 5);
        return { unsubscribe: () => this.subscribers.delete(subscriber) };
      },
    };
  }
}

/** The app's statement transport of `player` over `memory`, as the app's game source builds it, with each player's identifier from `secrets`. */
function appTransport(memory: MemoryStore, player: Player, namespace: string, secrets: Map<string, Uint8Array>): CreateTransport {
  return statementTransport({
    resolveStore: async () => memory.storeOf(player),
    storeClock: createStoreClock({ base: () => ({ ms: Date.now(), kind: "device" }) }),
    namespace,
    signerOf: (peer) => toHex(accountId.enc(peer)),
    ...JOLLITY_WIRE,
    keys: {
      secret: async () => secrets.get(player.address)!,
      peerIdentifier: async (peer) => p256.getPublicKey(secrets.get(peer)!, false),
    },
  });
}

const playersOf = (count: number) => Array.from({ length: count }, (_, index) => playerFromSecret(index, new Uint8Array(64).fill(index + 1)));
const secretsOf = (players: Player[]) => new Map(players.map((player) => [player.address, p256.utils.randomSecretKey()]));

// The bots are what a load test puts on the statement store, so they must link through the app's
// transport as phones do, also with a co-player that opens the room after the others.
describe("SignallingBot", () => {
  it("links every co-player in one room through the app's transport", { timeout: 30_000 }, async () => {
    const memory = new MemoryStore();
    const stats = new SignallingStats();
    const players = playersOf(3);
    const secrets = secretsOf(players);
    const game = { room: "g1", bots: new Set(players.map((player) => player.address)) };
    const bots = players.map(
      (player) =>
        new SignallingBot({
          self: player.address,
          roster: players.filter((other) => other !== player).map((other) => other.address),
          namespace: "bot-test",
          profile: PROFILES.jollity,
          stats,
          window: { start: 0, end: Number.MAX_SAFE_INTEGER },
          linkFailureShare: 0,
          game,
          appTransport: appTransport(memory, player, "bot-test", secrets),
        }),
    );
    const [late, ...early] = bots;
    for (const bot of early) bot.open();
    // Real time: the transport seals and deflates with the platform's WebCrypto and streams,
    // which fake timers don't drive. Links form within about 3 s of its debounces.
    await sleep(3_000);
    // The late player subscribes after the others sent their first statements, so it links only
    // through what the store still contains for it.
    late.open();
    await sleep(5_000);
    for (const bot of bots) await bot.close();
    for (const bot of bots) bot.leave();

    expect(stats.links).toBe(6);
    expect(stats.linksUp).toBe(6);
    // One presence channel per phone and one per phone and co-player, and the offers in them deflated and sealed.
    expect(new Set(memory.submitted.map((wire) => wire.channel)).size).toBe(3 + 6);
    expect(memory.submitted.some((wire) => wire.data.startsWith("0x01"))).toBe(true);
    expect(memory.submitted.some((wire) => Buffer.from(wire.data.slice(2), "hex").toString().includes("a=fingerprint"))).toBe(false);
  });

  // 12 bots are the fewest whose two rounds of 6 seat every bot with new co-players in round 2.
  it("plays video to the current group over real peer connections set up through the transport", { timeout: 60_000 }, async () => {
    const memory = new MemoryStore();
    const stats = new SignallingStats();
    const groups = new VideoGroups();
    const video = groups.stunOnly;
    const profile: SignallingProfile = { ...PROFILES.jollity, preconnectMs: 6_000, roundMs: 5_000, breakMs: 1_000 };
    const players = playersOf(12);
    const secrets = secretsOf(players);
    const game = { room: "g1", bots: new Set(players.map((player) => player.address)) };
    // Round 1 deals the players to tables in order, round 2 by a stride of 7, so every table is new.
    const tableOf = (index: number, round: number) => Math.floor(((index * (round === 0 ? 1 : 7)) % 12) / 6);
    const matesOf = (index: number, round: number) => players.filter((_, other) => other !== index && tableOf(other, round) === tableOf(index, round)).map((other) => other.address);
    const clip = loadClip();
    const roomOpenAt = Date.now();
    const bots = players.map((player, index) => {
      const rounds = [
        { activeFrom: roomOpenAt, group: matesOf(index, 0) },
        { activeFrom: roomOpenAt + profile.preconnectMs + profile.roundMs, group: matesOf(index, 1) },
      ];
      return new SignallingBot({
        self: player.address,
        roster: [...new Set(rounds.flatMap(({ group }) => group))],
        namespace: "video-test",
        profile,
        stats,
        window: { start: 0, end: Number.MAX_SAFE_INTEGER },
        linkFailureShare: 0,
        game,
        appTransport: appTransport(memory, player, "video-test", secrets),
        video: {
          rounds,
          clip,
          ice: { stunUrls: [], turn: [], relay: false, interfaceAddress: "127.0.0.1" },
          stats: video,
          playerStats: groups.players,
        },
      });
    });
    for (const bot of bots) bot.open();
    // Past the switch to the second round's groups at 11 s, with time for its keyframes.
    await sleep(16_000);
    await Promise.all(bots.map((bot) => bot.close()));
    for (const bot of bots) bot.leave();

    expect(stats.linksUp).toBe(stats.links);
    expect(video.linksWithVideo).toBe(stats.links);
    expect(video.candidateTypes).toEqual({ host: stats.links });
    expect(video.linkPaths).toEqual({ direct: stats.links });
    // One loopback host candidate per link and side, sent in the description and received by the co-player.
    expect(video.localCandidates).toEqual({ host: stats.links });
    expect(video.remoteCandidates).toEqual({ host: stats.links });
    expect(video.candidateErrors).toEqual({});
    expect(video.failures).toEqual({});
    // Each round's group sends both ways, and a group that starts in the second round starts
    // mid-GOP, so its first frame comes from a PLI served with the next IDR.
    expect(video.streamsWithFrames).toBe(video.streams);
    expect(video.pliSent).toBeGreaterThan(0);
    expect(video.pliReceived).toBeGreaterThan(0);
    expect(video.keyframesForced).toBeGreaterThan(0);
    expect(video.packetsLost).toBe(0);
    const result = {
      layer: "host",
      runId: "video-test",
      players: players.length,
      shard: { index: 0, count: 1 },
      target: "memory",
      profile,
      window: { start: 0, end: Number.MAX_SAFE_INTEGER },
      lateMs: 0,
      stats,
      clientLoopDelayMs: { p50: 0, p99: 0, max: 0 },
      hosts: { processes: players.length, failures: {}, cpuPercentPerBot: 0, rssMbPerBot: 0 },
      video: groups,
    };
    const summary = summarizeStep([JSON.parse(JSON.stringify(result)) as PhonesShardResult], DEFAULT_THRESHOLDS);
    console.log(videoMarkdown("memory", [{ players: players.length, video: summary.video! }]));
    expect(summary.video?.all.linksUp).toBe(stats.linksUp);
    // Over 1 would mean frames from a co-player on standby, whose camera should be off.
    expect(summary.video?.all.frameShare).toBeGreaterThan(0.9);
    expect(summary.video?.all.frameShare).toBeLessThan(1.05);
    expect(summary.findings.filter((finding) => /^(video|TURN)/.test(finding))).toEqual([]);
  });
});
