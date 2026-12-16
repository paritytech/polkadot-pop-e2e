import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Histogram, type QuantileSummary } from "./histogram.js";
import type { Sample } from "./prometheus.js";
import type { ChainResult, GameOutcomes } from "./chain.js";
import type { ClaimResult } from "./claim.js";
import { summarizeGameProcessing, summarizePhases, type GameProcessing, type PhaseLoad } from "./phases.js";
import type { HostUsage, SignallingShardResult } from "./signalling.js";
import { STALL_MS, SignallingStats, bump, creditedDeliveries, sumSections, total, type CountSection, type SummedSection } from "./stats.js";
import { summarizeVideoGroups, videoFindings, videoMarkdown, type VideoGroupSummaries } from "./video/report.js";
import { VideoGroups } from "./video/stats.js";
import { iso } from "./time.js";

/** Limits a step stays within to pass. */
export interface Thresholds {
  maxLoss: number;
  maxP95Ms: number;
  maxSubmitFailureRate: number;
  /** Above this client event-loop delay the ghosts, not the target, may be the limit. */
  maxClientLagMs: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = { maxLoss: 0.01, maxP95Ms: 2_000, maxSubmitFailureRate: 0.01, maxClientLagMs: 250 };

interface NodeSummary {
  submitAvgMs: number | null;
  cpuCores: number | null;
  rssMb: number | null;
  submits: number | null;
}

export interface StepSummary {
  layer: SignallingShardResult["layer"];
  players: number;
  shards: number;
  verdict: "pass" | "fail" | "inconclusive";
  /** What exceeded a threshold, in terms of where it points. */
  findings: string[];
  /** What the counts show without failing the step. */
  notes: string[];
  stats: Omit<SignallingStats, "latency" | "submitRtt" | "subscriptionLifetimeMs" | "healthProbeMs" | "acceptedExpiries" | "deliveredUpTo" | "add">;
  expectedDeliveries: number;
  /** Deliveries of statements accepted in the window, a statement replaced before it arrived counted with the one that replaced it. */
  deliveries: number;
  loss: number;
  latencyMs: QuantileSummary;
  submitRttMs: QuantileSummary;
  subscriptionLifetimeMs: QuantileSummary;
  healthProbeMs: QuantileSummary;
  clientLagP99Ms: number;
  /** Per People node over the window: statement-store submit time, CPU cores used, RSS. */
  nodes: Record<string, NodeSummary>;
  hosts: HostUsage | null;
  video: VideoGroupSummaries | null;
}

function nodeSummary(start: Sample, end: Sample, seconds: number): NodeSummary {
  const delta = (name: string) => (name in end && name in start ? end[name] - start[name] : null);
  const submitSum = delta("substrate_sub_statement_store_submit_duration_seconds_sum");
  const submits = delta("substrate_sub_statement_store_submit_duration_seconds_count");
  const cpu = delta("process_cpu_seconds_total");
  return {
    submitAvgMs: submitSum !== null && submits ? (submitSum / submits) * 1000 : null,
    cpuCores: cpu !== null ? cpu / seconds : null,
    rssMb: "process_resident_memory_bytes" in end ? end.process_resident_memory_bytes / 2 ** 20 : null,
    submits,
  };
}

function mergeHosts(results: SignallingShardResult[]): HostUsage | null {
  const usages = results.flatMap((result) => (result.hosts ? [result.hosts] : []));
  if (usages.length === 0) return null;
  const ghosts = usages.reduce((sum, usage) => sum + usage.ghosts, 0);
  const failures: Record<string, number> = {};
  const unseated: Record<string, number> = {};
  for (const usage of usages) {
    for (const [key, count] of Object.entries(usage.failures)) bump(failures, key, count);
    for (const [key, count] of Object.entries(usage.unseated ?? {})) bump(unseated, key, count);
  }
  const weighted = (pick: (usage: HostUsage) => number) => usages.reduce((sum, usage) => sum + pick(usage) * usage.ghosts, 0) / ghosts;
  return {
    processes: usages.reduce((sum, usage) => sum + usage.processes, 0),
    ghosts,
    failures,
    unseated,
    cpuPercentPerGhost: weighted((usage) => usage.cpuPercentPerGhost),
    rssMbPerGhost: weighted((usage) => usage.rssMbPerGhost),
  };
}

/** One step's shard results combined, with a verdict against `thresholds`. */
export function summarizeStep(results: SignallingShardResult[], thresholds: Thresholds): StepSummary {
  const { players, layer } = results[0];
  const stats = new SignallingStats();
  for (const result of results) stats.add(result.stats);
  const clientLagP99Ms = Math.max(...results.map((result) => result.clientLoopDelayMs.p99));
  const { expectedDeliveries } = stats;
  const deliveries = creditedDeliveries(stats);
  const loss = expectedDeliveries > 0 ? Math.max(0, 1 - deliveries / expectedDeliveries) : 1;
  const nodes: Record<string, NodeSummary> = {};
  const metered = results.find((result) => result.metrics);
  if (metered?.metrics) {
    const seconds = (metered.window.end - metered.window.start) / 1000;
    for (const [url, end] of Object.entries(metered.metrics.end)) {
      const start = metered.metrics.start[url];
      if (!("error" in end) && start && !("error" in start)) nodes[url] = nodeSummary(start as Sample, end as Sample, seconds);
    }
  }
  const hosts = mergeHosts(results);
  const videoResults = results.flatMap((result) => (result.video ? [result.video] : []));
  let video: VideoGroupSummaries | null = null;
  if (videoResults.length > 0) {
    const groups = new VideoGroups();
    for (const result of videoResults) groups.add(result);
    video = summarizeVideoGroups(groups);
  }

  const findings: string[] = [];
  const submitTotal = total(stats.submits);
  const submitFailures = submitTotal - (stats.submits.new ?? 0) - (stats.submits.known ?? 0);
  const latency = stats.latency.summary();
  if (total(stats.connectFailures) > 0) findings.push(`RPC: ${total(stats.connectFailures)} connections rejected`);
  if (total(stats.connectionsLost) > 0) findings.push(`RPC: ${total(stats.connectionsLost)} connections dropped`);
  if (total(stats.subscribeFailures) > 0) findings.push(`RPC: ${total(stats.subscribeFailures)} subscriptions not opened`);
  if (total(stats.subscriptionsEnded) > 0) {
    const lifetime = stats.subscriptionLifetimeMs.summary();
    const formatSeconds = (ms: number | null) => (ms === null ? "–" : `${Math.round(ms / 1000)} s`);
    findings.push(
      `statement store: ${total(stats.subscriptionsEnded)} subscriptions ended early, ${stats.emptySubscriptionEnds} of them before their first statement, after ${formatSeconds(lifetime.p50)} (p50) / ${formatSeconds(lifetime.max)} (max) open`,
    );
  }
  if (stats.silentSubscriptions > 0) findings.push(`statement store: ${stats.silentSubscriptions} of ${stats.subscribed} subscriptions delivered nothing`);
  if (stats.uncountedStatements > 0) findings.push(`delivery: ${stats.uncountedStatements} statements under a topic no bot co-player listens on, counted as due to nobody`);
  if (stats.stalledSubscriptions > 0) {
    findings.push(`statement store: ${stats.stalledSubscriptions} of ${stats.subscribed} subscriptions stopped delivering ${STALL_MS / 1000} s or more before the game ended`);
  }
  // The counter's view of a submit that timed out and was accepted late, not a loss.
  const notes = stats.deliveredInWindow > expectedDeliveries ? ["delivery: more arrived than were counted as sent, so some submits that timed out were accepted late"] : [];
  const countsText = (counts: Record<string, number>) =>
    Object.entries(counts)
      .map(([key, count]) => `${key} ${count}`)
      .join(", ");
  if (stats.playerLinks > 0) notes.push(`links to real players: ${stats.playerLinksUp} of ${stats.playerLinks} up when the game ended`);
  if (total(stats.recoveries) > 0) notes.push(`link recovery: ${countsText(stats.recoveries)}`);
  if (total(stats.chainEvents) > 0) notes.push(`chain watches through the hosts: ${countsText(stats.chainEvents)}`);
  if (total(stats.identifierReads) > 0) notes.push(`co-players' identifiers read: ${countsText(stats.identifierReads)}`);
  if (total(stats.healthProbes) > 0) {
    const probeMs = stats.healthProbeMs.summary();
    notes.push(`health probes: ${countsText(stats.healthProbes)}, p50 / p95 ${probeMs.p50 ?? "–"} / ${probeMs.p95 ?? "–"} ms`);
  }
  if (hosts && total(hosts.failures) > 0) findings.push(`host: ${total(hosts.failures)} of ${hosts.processes} truapi-host processes failed`);
  if (hosts?.unseated && total(hosts.unseated) > 0) findings.push(`seats: ${total(hosts.unseated)} of ${hosts.ghosts} bots without seats from the chain ${JSON.stringify(hosts.unseated)}`);
  if (stats.linksUp < stats.links) findings.push(`signalling: ${stats.links - stats.linksUp} of ${stats.links} links not up when the game ended`);
  if (submitTotal > 0 && submitFailures / submitTotal > thresholds.maxSubmitFailureRate) {
    findings.push(`submit: ${submitFailures}/${submitTotal} not accepted`);
  }
  if (loss > thresholds.maxLoss) findings.push(`delivery: ${(loss * 100).toFixed(2)}% lost`);
  if ((latency.p95 ?? Infinity) > thresholds.maxP95Ms) findings.push(`delivery: p95 ${latency.p95} ms`);
  const videoVerdict = video ? videoFindings(video.all) : { findings: [], clientBound: false };
  findings.push(...videoVerdict.findings);
  const clientBound = clientLagP99Ms > thresholds.maxClientLagMs || videoVerdict.clientBound;
  if (clientLagP99Ms > thresholds.maxClientLagMs) findings.push(`client: event loop p99 ${clientLagP99Ms.toFixed(0)} ms, add shards`);
  // A machine that sent no result, or started late, makes the target look lossy when it isn't.
  const shardCount = results[0].shard.count;
  const missingShards = shardCount - results.length;
  if (missingShards > 0) findings.push(`client: ${missingShards} of ${shardCount} machines sent no result`);
  const lateShards = results.filter((result) => result.lateMs > 1_000).length;
  if (lateShards > 0) findings.push(`client: ${lateShards} of ${shardCount} machines started over 1 s late`);
  const inconclusive = clientBound || missingShards > 0 || lateShards > 0;

  const { latency: _latency, submitRtt, subscriptionLifetimeMs, healthProbeMs, acceptedExpiries: _accepted, deliveredUpTo: _deliveredUpTo, ...counts } = stats;
  return {
    layer,
    players,
    shards: results.length,
    verdict: findings.length === 0 ? "pass" : inconclusive ? "inconclusive" : "fail",
    findings,
    notes,
    stats: counts,
    expectedDeliveries,
    deliveries,
    loss,
    latencyMs: latency,
    submitRttMs: submitRtt.summary(),
    subscriptionLifetimeMs: subscriptionLifetimeMs.summary(),
    healthProbeMs: healthProbeMs.summary(),
    clientLagP99Ms,
    nodes,
    hosts,
    video,
  };
}

function stepsMarkdown(target: string, steps: StepSummary[]): string {
  const cell = (value: number | null | undefined, digits = 0) => (value === null || value === undefined ? "–" : value.toFixed(digits));
  const withHosts = steps.some((step) => step.hosts);
  const rows = steps.map((step) => {
    const node = Object.values(step.nodes)[0];
    return [
      step.players,
      step.verdict,
      `${cell(step.latencyMs.p50)} / ${cell(step.latencyMs.p95)} / ${cell(step.latencyMs.p99)}`,
      `${(step.loss * 100).toFixed(2)}%`,
      cell(step.submitRttMs.p95),
      cell(node?.submitAvgMs, 2),
      cell(node?.cpuCores, 2),
      ...(withHosts ? [`${cell(step.hosts?.cpuPercentPerGhost, 1)}% / ${cell(step.hosts?.rssMbPerGhost)} MB`] : []),
      cell(step.clientLagP99Ms),
      step.findings.join("; ") || "–",
    ].join(" | ");
  });
  const passing = steps.filter((step) => step.verdict === "pass").map((step) => step.players);
  const header = [
    "Players",
    "Verdict",
    "Delivery p50 / p95 / p99 ms",
    "Lost",
    "Submit p95 ms",
    "Node submit avg ms",
    "Node CPU cores",
    ...(withHosts ? ["Host CPU / RSS per ghost"] : []),
    "Client lag p99 ms",
    "Findings",
  ];
  return [
    `### ${steps[0].layer === "host" ? "Host" : "Signalling"} load on ${target}`,
    "",
    `Highest passing player count: **${passing.length > 0 ? Math.max(...passing) : "none"}**`,
    "",
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((row) => `| ${row} |`),
    "",
    ...steps.flatMap((step) => step.notes.map((note) => `- ${step.players} players: ${note}`)),
    ...(steps.some((step) => step.notes.length > 0) ? [""] : []),
  ].join("\n");
}

function phasesMarkdown(phases: PhaseLoad[]): string[] {
  if (phases.length === 0) return ["Blocks by phase: no finalized block of the game was read.", ""];
  const percent = (share: number) => `${Math.round(share * 100)}`;
  const withWitness = phases.some((phase) => phase.maxWitnessBytes !== null);
  const withProposals = phases.some((phase) => phase.proposalEnds !== null);
  const header = [
    "Phase",
    "Blocks",
    "Block time p50 / max s",
    "Max extrinsics",
    "Max normal % ref / proof",
    "Max mandatory % ref / proof",
    "Max KB",
    ...(withWitness ? ["Max PoV KB"] : []),
    "Max unincluded",
    "Max credit trees",
    "Max finality lag",
    "Failed extrinsics",
    ...(withProposals ? ["Collator 1 block ends"] : []),
  ];
  const rows = phases.map((phase) =>
    [
      phase.phase,
      `${phase.blocks} (#${phase.firstBlock}–#${phase.lastBlock})`,
      [phase.blockMs.p50, phase.blockMs.max].map((ms) => (ms === null ? "–" : (ms / 1000).toFixed(1))).join(" / "),
      phase.maxExtrinsics,
      `${percent(phase.maxNormal.refTime)} / ${percent(phase.maxNormal.proofSize)}`,
      `${percent(phase.maxMandatory.refTime)} / ${percent(phase.maxMandatory.proofSize)}`,
      (phase.maxBytes / 1024).toFixed(1),
      ...(withWitness ? [phase.maxWitnessBytes === null ? "–" : (phase.maxWitnessBytes / 1024).toFixed(1)] : []),
      phase.maxUnincluded,
      phase.maxCreditTrees,
      phase.maxFinalityLag,
      phase.failedExtrinsics,
      ...(withProposals
        ? [
            Object.entries(phase.proposalEnds ?? {})
              .map(([end, count]) => `${end} ${count}`)
              .join(", ") || "–",
          ]
        : []),
    ].join(" | "),
  );
  return ["Blocks by phase:", "", `| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row} |`), ""];
}

function processingMarkdown({ shuffle, playerProcess, heaviestStep }: GameProcessing): string {
  const parts = [
    shuffle ? `shuffle ${shuffle.blocks} blocks / ${seconds(shuffle.ms)}` : "shuffle –",
    playerProcess
      ? `reports ended #${playerProcess.reportEndBlock}, GameEnded ${playerProcess.gameEndBlock === null ? "not seen" : `#${playerProcess.gameEndBlock}`}: ${playerProcess.blocks} blocks / ${seconds(playerProcess.ms)}`
      : "player processing –",
    heaviestStep
      ? `heaviest step ${Math.round(heaviestStep.share * 100)}% of ${heaviestStep.source === "step call" ? "the step budget" : "a block's ref time"} (#${heaviestStep.block}, ${heaviestStep.source})`
      : "heaviest step –",
  ];
  return `Game processing: ${parts.join("; ")}.`;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const BURST_HEADER = ["| Burst | Succeeded | In time | Inclusion p50 / p95 / max ms | Burst length | Blocks |", "|---|---|---|---|---|---|"];
const phaseRow = (name: string, phase: ChainResult["signUp"] | null) =>
  phase
    ? `| ${name} | ${phase.ok}/${phase.submitted} | ${phase.inTime} | ${phase.inclusionMs.p50 ?? "–"} / ${phase.inclusionMs.p95 ?? "–"} / ${phase.inclusionMs.max ?? "–"} | ${seconds(phase.durationMs)} | ${phase.firstBlock ?? "–"}–${phase.lastBlock ?? "–"} |`
    : `| ${name} | skipped | | | | |`;

function claimLines(claim: ClaimResult): string[] {
  return [
    `Credits: ${claim.claimable} of ${claim.awarded} claimable on Asset Hub ${seconds(claim.claimableAfterMs)} after the reports, into collections ${claim.collections.join(", ") || "–"}; ${claim.claimed} claimed on chain once every player was done.`,
    ...(claim.playerMs
      ? [`A player's claims, one at a time: all done in ${[claim.playerMs.p50, claim.playerMs.p95, claim.playerMs.max].map((ms) => (ms === null ? "–" : seconds(ms))).join(" / ")} (p50 / p95 / max).`]
      : []),
    "",
  ];
}

/** What a claim step left undone. */
export function claimFindings(claim: ClaimResult): string[] {
  const findings: string[] = [];
  if (claim.awarded === 0) findings.push("claim: the players have no unclaimed credits of the game");
  if (claim.claimable < claim.awarded) {
    findings.push(`claim: ${claim.awarded - claim.claimable} of ${claim.awarded} credits not claimable after ${Math.round(claim.claimableAfterMs / 1000)} s`);
  }
  if (claim.collections.length === 0) findings.push("claim: no claimable collection on Asset Hub");
  if (claim.burst && claim.claimed < claim.claimable) findings.push(`claim: ${claim.claimable - claim.claimed} of ${claim.claimable} credits not claimed on chain`);
  for (const [failure, count] of Object.entries(claim.burst?.failures ?? {})) findings.push(`claim ${failure}: ${count}`);
  return findings;
}

/** The `load claim` report as Markdown: its findings, the NFT claim burst row and the credits lines. */
export function claimMarkdown(claim: ClaimResult, players: number, gameIndex: number, target: string): string {
  const findings = claimFindings(claim);
  return [
    `### NFT claims of game ${gameIndex} for ${players} players on ${target}`,
    "",
    findings.length > 0 ? findings.map((finding) => `- ${finding}`).join("\n") : "- every claim was in",
    "",
    ...BURST_HEADER,
    phaseRow("NFT claim", claim.burst),
    "",
    ...claimLines(claim),
  ].join("\n");
}

/** What the chain shows of the lite bots' game, as Markdown lines. */
function outcomeLines(outcomes: GameOutcomes, players: number): string[] {
  const count = (value: number | null) => value ?? "–";
  const { draw, credits } = outcomes;
  return [
    `On chain: ${count(outcomes.signedUp)} of ${players} bots signed up, ${count(outcomes.reported)} reports counted, ${count(outcomes.attended)} bots attended.`,
    draw ? `Prize draw: ${draw.draws} draws, ${draw.tickets} bot tickets, ${draw.claimed} of ${draw.wins} bot wins claimed ${seconds(draw.claimWaitMs)} after the winners were drawn.` : "Prize draw: –",
    credits
      ? `NFT credits: ${credits.awarded} awarded, ${credits.claimable} claimable, ${credits.claimed} claimed by the worker or the stash ${seconds(credits.claimWaitMs)} after the game.`
      : "NFT credits: –",
    "",
  ];
}

/** One chain game's result: the timeline of its phases, the transaction bursts or what the lite bots did, the People blocks of each phase. */
export function chainMarkdown(result: ChainResult): string {
  const durations = result.timeline.slice(1).map((entry, i) => `${result.timeline[i].state} ${seconds(entry.at - result.timeline[i].at)}`);
  return [
    `### Chain game with ${result.players} players on ${result.target}: ${result.verdict}`,
    "",
    ...(result.plan
      ? [
          `Target: game ${result.plan.index ?? "next"}, plays at ${iso(result.plan.playsAt)}, registration ends ${iso(result.plan.registrationEnds)}; the run needed ${Math.round(result.plan.neededMs / 1000)} s before it.`,
          "",
        ]
      : []),
    result.findings.length > 0 ? result.findings.map((finding) => `- ${finding}`).join("\n") : "- every sign-up, report and claim was in",
    "",
    ...(result.capacity.length > 0 ? [`**Capacity:** ${result.capacity.join("; ")}.`, ""] : []),
    ...(result.signUp || result.report
      ? [...BURST_HEADER, phaseRow("sign-up", result.signUp), phaseRow("report", result.report), ...(result.claim ? [phaseRow("NFT claim", result.claim.burst)] : []), ""]
      : []),
    ...(result.claim ? claimLines(result.claim) : []),
    ...(result.outcomes ? outcomeLines(result.outcomes, result.players) : []),
    ...(result.draw
      ? [
          `Prize draw entries: ${result.draw.entries} sign-ups entered, the others didn't ${JSON.stringify(result.draw.skips)} (\`not-member-yet\`: the game can't make the player a member, so the app leaves the ticket out).`,
          ...(result.draw.outcome
            ? [
                `Prize draw: ${result.draw.outcome.draws} draws, ${result.draw.outcome.tickets} bot tickets, ${result.draw.outcome.winners.length} bot wins, ${result.draw.outcome.claimCount} prizes claimed (claim p50 / p95 / max ${result.draw.outcome.claimMs.p50 ?? "–"} / ${result.draw.outcome.claimMs.p95 ?? "–"} / ${result.draw.outcome.claimMs.max ?? "–"} ms, failures ${JSON.stringify(result.draw.outcome.claimFailures)}); the winners own ${result.draw.outcome.prizeBalance} of the prize assets.`,
                `Winners: ${result.draw.outcome.winners.join(", ") || "–"}`,
              ]
            : []),
          "",
        ]
      : []),
    `Phases: ${durations.join(" → ") || "–"}`,
    "",
    ...phasesMarkdown(summarizePhases(result)),
    processingMarkdown(summarizeGameProcessing(result)),
    "",
    ...(result.notes.length > 0 ? ["Notes:", "", ...result.notes.map((note) => `- ${note}`), ""] : []),
  ].join("\n");
}

/** The sections a host shard result carries for lite bots: src/phone/stats.ts `PhoneStats` and src/phone/payoff.ts's per-bot results summed. */
interface PhoneSections {
  phones?: CountSection;
  payoff?: CountSection;
}

/** A `load signup` machine's result: its bots' Register taps, summed. */
interface SignUpShardResult {
  layer: "signup";
  target: string;
  players: number;
  shard: { index: number; count: number };
  signUp: CountSection;
}

/** One run's phones with `players` lite bots: every machine's sections summed, and what the chain shows of them. */
export interface PhonesSummary {
  players: number;
  signUpMachines: number;
  signUp: SummedSection | null;
  phones: SummedSection | null;
  payoff: SummedSection | null;
  outcomes: GameOutcomes | null;
}

/** A summed section as Markdown lines: each field's counts by key, or a histogram's quantiles. */
function sectionLines(section: SummedSection): string[] {
  return Object.entries(section).map(([field, value]) => {
    if (typeof value === "number") return `- ${field}: ${value}`;
    if (value instanceof Histogram) {
      const { count, p50, p95, max } = value.summary();
      return `- ${field}: p50 / p95 / max ${[p50, p95, max].map((ms) => (ms === null ? "–" : seconds(ms))).join(" / ")} of ${count}`;
    }
    return `- ${field}: ${Object.entries(value).map(([key, count]) => `${key} ${count}`).join(", ") || "–"}`;
  });
}

/** The phones' summary as Markdown: what the bots' hosts recorded next to what the chain shows. */
export function phonesMarkdown(target: string, summary: PhonesSummary): string {
  const block = (title: string, section: SummedSection | null) => (section ? [title, "", ...sectionLines(section), ""] : []);
  return [
    `### Phones with ${summary.players} lite bots on ${target}`,
    "",
    ...block(`Sign-up taps, ${summary.signUpMachines} machines:`, summary.signUp),
    ...block("Game, as the bots' apps saw it:", summary.phones),
    ...block("After the game, as the bots' apps saw it:", summary.payoff),
    ...(summary.outcomes ? outcomeLines(summary.outcomes, summary.players) : ["On chain: no chain result.", ""]),
  ].join("\n");
}

/**
 * Merges every result file in `dir` into `summary.json` and `summary.md`; returns the markdown.
 * Signalling and host shard results make a step each; lite bots' sign-up and phone sections are
 * summed over machines and shown with the chain's read of the same game.
 */
export async function writeSummary(dir: string, thresholds: Thresholds): Promise<string> {
  const files = await readdir(dir);
  const readJson = async <T>(file: string) => JSON.parse(await readFile(join(dir, file), "utf8")) as T;
  const byStep = new Map<string, Array<SignallingShardResult & PhoneSections>>();
  for (const file of files.filter((name) => /^(signalling|host)\.n\d+\.shard\d+\.json$/.test(name))) {
    const result = await readJson<SignallingShardResult & PhoneSections>(file);
    const key = `${result.layer}/${result.players}`;
    byStep.set(key, [...(byStep.get(key) ?? []), result]);
  }
  const signUps = await Promise.all(files.filter((name) => /^signup\.n\d+\.shard\d+\.json$/.test(name)).map((file) => readJson<SignUpShardResult>(file)));
  const chains = await Promise.all(files.filter((name) => /^chain\.n\d+\.json$/.test(name)).map((file) => readJson<ChainResult>(file)));
  const target = byStep.values().next().value?.[0].target ?? signUps[0]?.target ?? chains[0]?.target;
  if (target === undefined) throw new Error(`no signalling, host, sign-up or chain results in ${dir}`);

  const steps = [...byStep.values()].sort((a, b) => a[0].players - b[0].players).map((results) => summarizeStep(results, thresholds));
  const stepsText = (["signalling", "host"] as const)
    .map((layer) => steps.filter((step) => step.layer === layer))
    .filter((layerSteps) => layerSteps.length > 0)
    .map((layerSteps) => {
      const withVideo = layerSteps.flatMap((step) => (step.video ? [{ players: step.players, video: step.video }] : []));
      return [stepsMarkdown(target, layerSteps), ...(withVideo.length > 0 ? [videoMarkdown(target, withVideo)] : [])].join("\n");
    });

  const hostResults = [...byStep.values()].flat().filter((result) => result.phones || result.payoff);
  const phoneCounts = [...new Set([...signUps.map((result) => result.players), ...hostResults.map((result) => result.players), ...chains.filter((chain) => chain.outcomes).map((chain) => chain.players)])];
  const phones = phoneCounts.sort((a, b) => a - b).map((players): PhonesSummary => {
    const machineSignUps = signUps.filter((result) => result.players === players);
    const hosts = hostResults.filter((result) => result.players === players);
    const sum = (sections: Array<CountSection | undefined>) => (sections.some(Boolean) ? sumSections(sections.filter((section) => section !== undefined)) : null);
    return {
      players,
      signUpMachines: machineSignUps.length,
      signUp: sum(machineSignUps.map((result) => result.signUp)),
      phones: sum(hosts.map((result) => result.phones)),
      payoff: sum(hosts.map((result) => result.payoff)),
      outcomes: chains.find((chain) => chain.players === players)?.outcomes ?? null,
    };
  });
  const text = [...stepsText, ...phones.map((summary) => phonesMarkdown(target, summary))].join("\n");
  await writeFile(join(dir, "summary.json"), JSON.stringify({ target, thresholds, steps, phones }, null, 2));
  await writeFile(join(dir, "summary.md"), text);
  return text;
}
