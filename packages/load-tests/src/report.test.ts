import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Histogram } from "./histogram.js";
import { DEFAULT_THRESHOLDS, summarizeStep, writeSummary, type PhonesSummary } from "./report.js";
import type { PhonesShardResult } from "./host.js";
import { PhoneStats } from "./phone/stats.js";
import { DeliveryCounter, STALL_MS, SignallingStats, countDeliveryGap, creditedDeliveries } from "./stats.js";
import { summarizeVideoGroups, videoFindings, videoMarkdown } from "./video/report.js";
import { RELAY_MISSING, VideoGroups, VideoStats } from "./video/stats.js";

const zero = { cpuPercentPerBot: 0, rssMbPerBot: 0 };
const idle = { ...zero, parts: { host: zero, app: zero, worker: zero } };

function shard(index: number, accepted: number, delivered: number, lagMs = 10, record?: (stats: SignallingStats) => void): PhonesShardResult {
  const stats = new SignallingStats();
  record?.(stats);
  stats.subscribed += 50;
  stats.acceptedInWindow = accepted;
  // One game room of 100 players: each statement is due to the 99 others.
  stats.expectedDeliveries = accepted * 99;
  // The shard's statements on one channel, the deliveries spread over receivers up to the last of them.
  stats.acceptedExpiries[`channel ${index}`] = Array.from({ length: accepted }, (_, expiry) => String(expiry + 1));
  for (let receiver = 0; receiver * accepted < delivered; receiver++) {
    stats.deliveredUpTo[`shard ${index} receiver ${receiver}`] = { [`channel ${index}`]: String(Math.min(accepted, delivered - receiver * accepted)) };
  }
  stats.deliveredInWindow = delivered;
  stats.submits = { new: accepted };
  for (let i = 0; i < delivered; i++) stats.latency.add(40);
  // Every bot plays video: its links up with video and every expected frame through.
  const video = new VideoGroups();
  Object.assign(video.stunOnly, { bots: 50, links: 100, linksUp: 100, linksWithVideo: 100, streams: 100, streamsWithFrames: 100, framesExpected: 1_000, framesReceived: 1_000 });
  // Shard results arrive at the summary as JSON, histograms included.
  return JSON.parse(
    JSON.stringify({
      layer: "host",
      runId: "test",
      players: 100,
      shard: { index, count: 2 },
      target: "test",
      window: { start: 0, end: 151_000 },
      lateMs: 0,
      stats,
      clientLoopDelayMs: { p50: lagMs, p99: lagMs, max: lagMs },
      hosts: { processes: 50, failures: {}, ...idle, afterGame: idle },
      missingResults: 0,
      video,
      phones: new PhoneStats(),
      payoff: {},
      worker: {},
    }),
  );
}

describe("summarizeStep", () => {
  it("passes a step whose every due delivery arrived across shards", () => {
    const summary = summarizeStep([shard(0, 10, 990), shard(1, 10, 990)], DEFAULT_THRESHOLDS);
    expect(summary.loss).toBe(0);
    expect(summary.verdict).toBe("pass");
  });

  it("fails a step that loses more than the threshold", () => {
    const summary = summarizeStep([shard(0, 10, 990), shard(1, 10, 900)], DEFAULT_THRESHOLDS);
    expect(summary.loss).toBeCloseTo(90 / 1980);
    expect(summary.verdict).toBe("fail");
  });

  // A submit that timed out at the client and was accepted late arrives without being counted as
  // sent: the counts are off, nothing was lost, so the step must not fail on it.
  it("notes more deliveries than were counted as sent without failing the step", () => {
    const late = shard(1, 10, 990);
    late.stats.deliveredInWindow = 1_000;
    const summary = summarizeStep([shard(0, 10, 990), late], DEFAULT_THRESHOLDS);
    expect(summary.verdict).toBe("pass");
    expect(summary.notes).toEqual(["delivery: more arrived than were counted as sent, so some submits that timed out were accepted late"]);
  });

  // A phone that wrote no result, or whose statements the meter never saw, is left out of the
  // delivery counts, so its losses can't fail the step otherwise.
  it("fails a step with phones that wrote no result or went unmetered", () => {
    const dead = shard(1, 10, 990);
    dead.missingResults = 3;
    dead.phones.unmetered = 2;
    const summary = summarizeStep([shard(0, 10, 990), dead], DEFAULT_THRESHOLDS);
    expect(summary.verdict).toBe("fail");
    expect(summary.findings).toEqual(expect.arrayContaining(["phones: 3 of 100 wrote no result", "phones: 2 opened links with no subscription on the meter"]));
  });

  it("does not blame the target when a load process fell behind", () => {
    const summary = summarizeStep([shard(0, 10, 990), shard(1, 10, 900, 400)], DEFAULT_THRESHOLDS);
    expect(summary.verdict).toBe("inconclusive");
  });

  // A machine that died sends no result while the others still expect its bots' deliveries:
  // without this, a load machine's failure reads as the statement store losing messages.
  it("does not blame the target when a load machine sent no result", () => {
    const summary = summarizeStep([shard(0, 10, 500)], DEFAULT_THRESHOLDS);
    expect(summary.findings).toContain("client: 1 of 2 machines sent no result");
    expect(summary.verdict).toBe("inconclusive");
  });

  it("weights a phone's CPU and RSS, whole and by part, in both phases, by each machine's bots", () => {
    const usage = (cpuPercentPerBot: number, rssMbPerBot: number) => ({ cpuPercentPerBot, rssMbPerBot });
    const busy = shard(0, 10, 990);
    const busyGame = { ...usage(12, 400), parts: { host: usage(4, 150), app: usage(7, 200), worker: usage(1, 50) } };
    busy.hosts = { processes: 30, failures: {}, ...busyGame, afterGame: busyGame };
    const quiet = shard(1, 10, 990);
    const quietGame = { ...usage(4, 200), parts: { host: usage(2, 100), app: usage(1, 80), worker: usage(1, 20) } };
    quiet.hosts = { processes: 10, failures: {}, ...quietGame, afterGame: quietGame };
    const { hosts } = summarizeStep([busy, quiet], DEFAULT_THRESHOLDS);
    const merged = { ...usage(10, 350), parts: { host: usage(3.5, 137.5), app: usage(5.5, 170), worker: usage(1, 42.5) } };
    expect({ ...usage(hosts.cpuPercentPerBot, hosts.rssMbPerBot), parts: hosts.parts }).toEqual(merged);
    expect(hosts.afterGame).toEqual(merged);
  });

  // statement-core's expiry floor carries a burst's expiries past the end of their second, so the
  // next statement on a channel can decode to an earlier time while its expiry still rises. The one
  // it replaced has to count as delivered with it, or the summary reads loss that didn't happen.
  it("credits a replaced statement when its successor decodes to an earlier time", () => {
    const stats = new SignallingStats();
    const sender = new DeliveryCounter(stats, { start: 0, end: 151_000 }, "sender");
    const receiver = new DeliveryCounter(stats, { start: 0, end: 151_000 }, "receiver");
    const first = { channel: "0xfloor", expiry: 0x7000_0000_0000_0001n, stampedAt: 1_000 };
    const second = { channel: "0xfloor", expiry: 0x7000_0000_0000_0002n, stampedAt: 500 };
    sender.accepted(first, 1);
    sender.accepted(second, 1);
    receiver.receive(second, 500, 600);
    // Shard results arrive at the summary as JSON, where a u64 expiry has to keep every digit.
    const merged = new SignallingStats();
    merged.add(JSON.parse(JSON.stringify(stats)));
    expect(merged.expectedDeliveries).toBe(2);
    expect(creditedDeliveries(merged)).toBe(2);
  });

  // A feed the node ends before it delivers anything is a subscription that never worked; one
  // that ends later is a reader dropped mid-game. The summary has to tell the two apart.
  it("reports how long ended subscriptions were open and how many ended before a statement", () => {
    vi.useFakeTimers({ now: 0 });
    const record = (stats: SignallingStats) => {
      const silent = new DeliveryCounter(stats, { start: 0, end: 151_000 }, "silent");
      const delivering = new DeliveryCounter(stats, { start: 0, end: 151_000 }, "delivering");
      silent.recordSubscribe();
      delivering.recordSubscribe();
      // a statement sent before the window: one statement delivered, no delivery counted
      delivering.receive({ channel: "early", expiry: 1n, stampedAt: -1 }, -1, 1_000);
      vi.advanceTimersByTime(30_000);
      silent.recordEnd("closed");
      delivering.recordEnd("closed");
    };
    const summary = summarizeStep([shard(0, 10, 990, 10, record), shard(1, 10, 990)], DEFAULT_THRESHOLDS);
    vi.useRealTimers();
    expect(summary.stats.emptySubscriptionEnds).toBe(1);
    expect(summary.subscriptionLifetimeMs.count).toBe(2);
    expect(summary.findings).toContainEqual(expect.stringContaining("2 subscriptions ended early, 1 of them before their first statement"));
  });
});

// A subscription that went quiet before the game ended is the store dropping a slow reader;
// one that never delivered points at the connection or the filter instead.
describe("countDeliveryGap", () => {
  const windowEnd = 200_000;
  it("tells a silent subscription from a stalled one and a live one", () => {
    const stats = new SignallingStats();
    countDeliveryGap(stats, 0, windowEnd);
    countDeliveryGap(stats, windowEnd - STALL_MS - 1, windowEnd);
    countDeliveryGap(stats, windowEnd - STALL_MS + 1, windowEnd);
    expect([stats.silentSubscriptions, stats.stalledSubscriptions]).toEqual([1, 1]);
  });
});

// A mixed run compares bots that take TURN relay ports with bots on STUN only, and bots that may
// connect only through a relay, as phones on some mobile networks, with bots free to connect directly.
describe("videoMarkdown", () => {
  /** The table's header cells and each row's cells. */
  const tableOf = (groups: VideoGroups) => {
    const [header, ...rows] = videoMarkdown("test", [{ players: 6, video: summarizeVideoGroups(groups) }])
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .map((line) => line.slice(2, -2).split(" | "));
    return { header, rows };
  };

  it("adds a row per side of each split under the step's row when the step had both sides", () => {
    const groups = new VideoGroups();
    groups.relayOnly.bots = 1;
    groups.relayOnly.linkPaths = { relay: 2 };
    groups.turnAndDirect.bots = 2;
    groups.turnAndDirect.linkPaths = { direct: 3, relay: 1 };
    groups.turnAndDirect.candidateErrors = { "TURN server without a relay candidate": 3 };
    groups.stunOnly.bots = 3;
    groups.stunOnly.linkPaths = { direct: 4 };
    const { header, rows } = tableOf(groups);
    const paths = header.indexOf("Direct / relay links");

    expect(rows.map((cells) => cells[1])).toEqual(["all 6", "with TURN 3", "without TURN 3", "relay-only 1", "free 5"]);
    expect(rows.map((cells) => cells[paths])).toEqual(["7 / 3", "3 / 3", "4 / 0", "0 / 2", "7 / 1"]);
    expect(rows[1]).toContain("TURN server without a relay candidate 3");
    expect(rows[2]).not.toContain("TURN server without a relay candidate 3");
  });

  it("shows only the step's row for a split with one side empty", () => {
    const groups = new VideoGroups();
    groups.stunOnly.bots = 3;
    expect(tableOf(groups).rows.map((cells) => cells[1])).toEqual(["all 3"]);
    groups.stunOnly = new VideoStats();
    groups.relayOnly.bots = 3;
    expect(tableOf(groups).rows.map((cells) => cells[1])).toEqual(["all 3"]);
  });

  // Missing relay candidates look like lost video unless the report shows each bot's outcome.
  it("reports links up, bots with video and TURN bots by path when relay candidates are missing", () => {
    const groups = new VideoGroups();
    Object.assign(groups.turnAndDirect, {
      bots: 500,
      botsWithVideo: 498,
      turnBotPaths: { direct: 497, relay: 3 },
      links: 4_940,
      linksUp: 4_938,
      localCandidates: { relay: 9_000 },
      candidateErrors: { [RELAY_MISSING]: 1_000 },
    });
    const { header, rows } = tableOf(groups);

    expect(videoFindings(summarizeVideoGroups(groups).all).findings).toContain(
      "TURN: 1000 of 10000 relay candidates missing, with 4938 of 4940 links up, 498 of 500 bots seeing every co-player's video, and bots with TURN servers by their links' path: direct 497, relay 3",
    );
    expect(rows[0][header.indexOf("Bots with video")]).toBe("498 of 500");
    expect(rows[0][header.indexOf("Bots with TURN servers, by their links' path")]).toBe("500 of 500: direct 497, relay 3");
  });
});

describe("writeSummary", () => {
  it("sums the sign-up machines' sections and shows them with the chain's read of the game", async () => {
    const dir = await mkdtemp(join(tmpdir(), "load-summary-"));
    const machine = (index: number, outcomes: Record<string, number>, durations: number[]) => {
      const durationMs = new Histogram();
      for (const ms of durations) durationMs.add(ms);
      return JSON.stringify({ layer: "signup", target: "paseo", players: 4, shard: { index, count: 2 }, signUp: { outcomes, durationMs, bots: 2 } });
    };
    await writeFile(join(dir, "signup.n4.shard0.json"), machine(0, { registered: 2 }, [10_000, 12_000]));
    await writeFile(join(dir, "signup.n4.shard1.json"), machine(1, { registered: 1, unfunded: 1 }, [11_000, 30_000]));
    const outcomes = { signedUp: 3, reported: 3, attended: 2, draw: null, credits: null };
    await writeFile(join(dir, "chain.n4.json"), JSON.stringify({ players: 4, target: "paseo", verdict: "fail", outcomes }));
    const { text, failed } = await writeSummary(dir, DEFAULT_THRESHOLDS);
    expect(failed).toBe(true);
    const summary: { phones: PhonesSummary[] } = JSON.parse(await readFile(join(dir, "summary.json"), "utf8"));
    const [phones] = summary.phones;
    expect(phones.signUpMachines).toBe(2);
    expect(phones.signUp?.outcomes).toEqual({ registered: 3, unfunded: 1 });
    expect(phones.signUp?.bots).toBe(4);
    expect(phones.outcomes).toEqual(outcomes);
    expect(text).toContain("- durationMs: p50 / p95 / max");
    expect(text).toContain("On chain: 3 of 4 bots signed up, 3 reports counted, 2 bots attended.");
  });

  it("sums the workers' sections over machines and sets their claims against the credits the apps pocketed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "load-summary-"));
    for (const index of [0, 1]) {
      const machine = { ...shard(index, 10, 990), payoff: { pocketedCredits: 2 }, worker: { bots: 50, mints: { landed: index + 1, "waits: the host has no purses": 1 } } };
      await writeFile(join(dir, `host.n100.shard${index}.json`), JSON.stringify(machine));
    }
    const { text } = await writeSummary(dir, DEFAULT_THRESHOLDS);
    expect(text).toContain("- mints: landed 3, waits: the host has no purses 2");
    expect(text).toContain("Worker NFT claims: 3 landed, 0 found claimed already, of 4 credits the apps pocketed.");
  });
});
