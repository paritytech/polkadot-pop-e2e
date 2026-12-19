import type { QuantileSummary } from "../histogram.js";
import { total } from "../stats.js";
import { RELAY_MISSING, VideoStats, type VideoGroups } from "./stats.js";

/** Below this share of the expected frames a step's video fails. */
const MIN_FRAME_SHARE = 0.95;
/** Above this share of camera frames skipped, the bots' machines, not the network, may be the limit. */
const MAX_SKIPPED_SHARE = 0.01;
/** Above this share of the relay candidates the TURN servers owed the links missing, TURN fails the step. */
const MAX_RELAY_MISSING_SHARE = 0.05;

const counts = (record: Record<string, number>) =>
  Object.entries(record)
    .map(([key, count]) => `${key} ${count}`)
    .join(", ") || "–";

export interface VideoSummary {
  bots: number;
  botsWithTurn: number;
  turnBotPaths: Record<string, number>;
  botsWithVideo: number;
  /** The step's links and those up when the game ended, as the signalling table counts them. */
  links: number;
  linksUp: number;
  linksWithVideo: number;
  sendCodecs: Record<string, number>;
  connectMs: QuantileSummary;
  candidateTypes: Record<string, number>;
  linkPaths: Record<string, number>;
  localCandidates: Record<string, number>;
  remoteCandidates: Record<string, number>;
  candidateErrors: Record<string, number>;
  streams: number;
  streamsWithFrames: number;
  firstFrameMs: QuantileSummary;
  framesExpected: number;
  framesReceived: number;
  frameShare: number;
  loss: number;
  /** Average received bitrate of a stream while its camera was on. */
  kbpsPerStream: number;
  pliSent: number;
  pliReceived: number;
  keyframesForced: number;
  skippedShare: number;
  failures: Record<string, number>;
}

/**
 * A step's video over every bot, and over each side of two splits: bots with TURN and with STUN
 * only, and relay-only bots and free ones, which may connect directly.
 */
export interface VideoGroupSummaries {
  all: VideoSummary;
  withTurn: VideoSummary;
  withoutTurn: VideoSummary;
  relayOnly: VideoSummary;
  free: VideoSummary;
  /** Links and streams from bots to real players, apart from the step's findings. */
  players: VideoSummary;
}

export function summarizeVideoGroups(groups: VideoGroups): VideoGroupSummaries {
  const merged = (...parts: VideoStats[]) => {
    const stats = new VideoStats();
    for (const part of parts) stats.add(part);
    return summarizeVideo(stats);
  };
  return {
    all: merged(groups.relayOnly, groups.turnAndDirect, groups.stunOnly),
    withTurn: merged(groups.relayOnly, groups.turnAndDirect),
    withoutTurn: summarizeVideo(groups.stunOnly),
    relayOnly: summarizeVideo(groups.relayOnly),
    free: merged(groups.turnAndDirect, groups.stunOnly),
    players: summarizeVideo(groups.players),
  };
}

function summarizeVideo(stats: VideoStats): VideoSummary {
  const lossBase = stats.streamPackets + stats.packetsLost;
  return {
    bots: stats.bots,
    botsWithTurn: total(stats.turnBotPaths),
    turnBotPaths: stats.turnBotPaths,
    botsWithVideo: stats.botsWithVideo,
    links: stats.links,
    linksUp: stats.linksUp,
    linksWithVideo: stats.linksWithVideo,
    sendCodecs: stats.sendCodecs,
    connectMs: stats.connectMs.summary(),
    candidateTypes: stats.candidateTypes,
    linkPaths: stats.linkPaths,
    localCandidates: stats.localCandidates,
    remoteCandidates: stats.remoteCandidates,
    candidateErrors: stats.candidateErrors,
    streams: stats.streams,
    streamsWithFrames: stats.streamsWithFrames,
    firstFrameMs: stats.firstFrameMs.summary(),
    framesExpected: stats.framesExpected,
    framesReceived: stats.framesReceived,
    frameShare: stats.framesExpected > 0 ? stats.framesReceived / stats.framesExpected : 0,
    loss: lossBase > 0 ? stats.packetsLost / lossBase : 0,
    kbpsPerStream: stats.activeMs > 0 ? (stats.bytesReceived * 8) / stats.activeMs : 0,
    pliSent: stats.pliSent,
    pliReceived: stats.pliReceived,
    keyframesForced: stats.keyframesForced,
    skippedShare: stats.framesSent > 0 ? stats.framesSkipped / (stats.framesSent + stats.framesSkipped) : 0,
    failures: stats.failures,
  };
}

/** What in a step's video points at a problem, and whether it points at the bots' machines. */
export function videoFindings(video: VideoSummary): { findings: string[]; clientBound: boolean } {
  const findings: string[] = [];
  // Links that never came up are the signalling table's finding.
  if (video.linksWithVideo < video.linksUp) findings.push(`video: ${video.linksUp - video.linksWithVideo} of ${video.linksUp} links up never negotiated video`);
  if (video.streamsWithFrames < video.streams) findings.push(`video: ${video.streams - video.streamsWithFrames} of ${video.streams} streams showed no frame`);
  if (video.frameShare < MIN_FRAME_SHARE) findings.push(`video: ${(video.frameShare * 100).toFixed(1)}% of the expected frames arrived`);
  if (total(video.failures) > 0) findings.push(`video: ${JSON.stringify(video.failures)}`);
  const { [RELAY_MISSING]: relaysMissing = 0, ...otherErrors } = video.candidateErrors;
  if (total(otherErrors) > 0) findings.push(`ICE: candidate errors ${JSON.stringify(otherErrors)}`);
  const relaysOwed = relaysMissing + (video.localCandidates.relay ?? 0);
  if (relaysMissing > relaysOwed * MAX_RELAY_MISSING_SHARE) {
    findings.push(
      `TURN: ${relaysMissing} of ${relaysOwed} relay candidates missing, with ${video.linksUp} of ${video.links} links up, ${video.botsWithVideo} of ${video.bots} bots seeing every co-player's video, and bots with TURN servers by their links' path: ${counts(video.turnBotPaths)}`,
    );
  }
  const clientBound = video.skippedShare > MAX_SKIPPED_SHARE;
  if (clientBound) findings.push(`client: cameras skipped ${(video.skippedShare * 100).toFixed(1)}% of frames, add machines`);
  return { findings, clientBound };
}

/** The video table of a layer's steps: a row of every bot, then one per side of each split the step had both sides of. */
export function videoMarkdown(target: string, steps: Array<{ players: number; video: VideoGroupSummaries }>): string {
  const ms = (summary: QuantileSummary) => `${summary.p50 ?? "–"} / ${summary.p95 ?? "–"}`;
  const header = [
    "Players",
    "Bots",
    "Links up / attempted",
    "With video, by codec sent",
    "Bots with video",
    "Connect p50 / p95 ms",
    "Candidate types",
    "Direct / relay links",
    "Candidate errors",
    "Candidates gathered / received",
    "First frame p50 / p95 ms",
    "Frames received / expected",
    "Loss",
    "kbps per stream",
    "PLI sent / received, IDRs forced",
    "Bots with TURN servers, by their links' path",
  ];
  // The real players' row counts links and streams only: its per-bot cells stay empty.
  const row = (players: number, label: string, video: VideoSummary, perBot = true) =>
    [
      players,
      `${label} ${video.bots}`,
      `${video.linksUp} / ${video.links}`,
      `${video.linksWithVideo}${total(video.sendCodecs) > 0 ? `: ${counts(video.sendCodecs)}` : ""}`,
      perBot ? `${video.botsWithVideo} of ${video.bots}` : "–",
      ms(video.connectMs),
      counts(video.candidateTypes),
      `${video.linkPaths.direct ?? 0} / ${video.linkPaths.relay ?? 0}${video.linkPaths.unknown ? `, unknown ${video.linkPaths.unknown}` : ""}`,
      counts(video.candidateErrors),
      `${counts(video.localCandidates)} / ${counts(video.remoteCandidates)}`,
      ms(video.firstFrameMs),
      `${video.framesReceived} / ${video.framesExpected} (${(video.frameShare * 100).toFixed(1)}%)`,
      `${(video.loss * 100).toFixed(2)}%`,
      video.kbpsPerStream.toFixed(0),
      `${video.pliSent} / ${video.pliReceived}, ${video.keyframesForced}`,
      perBot ? `${video.botsWithTurn} of ${video.bots}${video.botsWithTurn > 0 ? `: ${counts(video.turnBotPaths)}` : ""}` : "–",
    ].join(" | ");
  const split = (players: number, sides: Array<[string, VideoSummary]>) =>
    sides.every(([, video]) => video.bots > 0) ? sides.map(([label, video]) => row(players, label, video)) : [];
  const rows = steps.flatMap(({ players, video }) => [
    row(players, "all", video.all),
    ...(video.players.links ? [row(players, "to real players, from", { ...video.players, bots: video.all.bots }, false)] : []),
    ...split(players, [
      ["with TURN", video.withTurn],
      ["without TURN", video.withoutTurn],
    ]),
    ...split(players, [
      ["relay-only", video.relayOnly],
      ["free", video.free],
    ]),
  ]);
  return [`### Video on ${target}`, "", `| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((cells) => `| ${cells} |`), ""].join("\n");
}
