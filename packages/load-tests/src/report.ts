import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Histogram, type QuantileSummary } from "./histogram.js";
import type { Sample } from "./prometheus.js";
import type { ChainResult, GameOutcomes } from "./chain.js";
import { summarizeGameProcessing, summarizePhases, type GameProcessing, type PhaseLoad } from "./phases.js";
import { PHONE_PARTS, type BotUsage, type HostUsage, type PhaseUsage, type PhonesShardResult } from "./host.js";
import type { SignUpShardResult } from "./phone/signup.js";
import { STALL_MS, SignallingStats, bump, creditedDeliveries, sumSections, total, type CountSection, type SummedSection } from "./stats.js";
import { summarizeVideoGroups, videoFindings, videoMarkdown, type VideoGroupSummaries } from "./video/report.js";
import { VideoGroups } from "./video/stats.js";

/** Limits a game's messages stay within to pass. */
export interface Thresholds {
  maxLoss: number;
  maxP95Ms: number;
  maxSubmitFailureRate: number;
  /** Above this client event-loop delay the load machines, not the target, may be the limit. */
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
  players: number;
  shards: number;
  verdict: "pass" | "fail" | "inconclusive";
  /** What exceeded a threshold, in terms of where it points. */
  findings: string[];
  /** What the counts show without failing the step. */
  notes: string[];
  stats: Omit<SignallingStats, "latency" | "submitRtt" | "subscriptionLifetimeMs" | "acceptedExpiries" | "deliveredUpTo" | "add">;
  expectedDeliveries: number;
  /** Deliveries of statements accepted in the window, a statement replaced before it arrived counted with the one that replaced it. */
  deliveries: number;
  loss: number;
  latencyMs: QuantileSummary;
  submitRttMs: QuantileSummary;
  subscriptionLifetimeMs: QuantileSummary;
  clientLagP99Ms: number;
  /** Per People node over the window: statement-store submit time, CPU cores used, RSS. */
  nodes: Record<string, NodeSummary>;
  hosts: HostUsage;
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

function mergeHosts(usages: HostUsage[]): HostUsage {
  const processes = usages.reduce((sum, usage) => sum + usage.processes, 0);
  const failures: Record<string, number> = {};
  for (const usage of usages) for (const [key, count] of Object.entries(usage.failures)) bump(failures, key, count);
  const mean = (pick: (usage: HostUsage) => number) => (processes > 0 ? usages.reduce((sum, usage) => sum + pick(usage) * usage.processes, 0) / processes : 0);
  const weighted = (pick: (usage: HostUsage) => BotUsage): BotUsage => ({ cpuPercentPerBot: mean((usage) => pick(usage).cpuPercentPerBot), rssMbPerBot: mean((usage) => pick(usage).rssMbPerBot) });
  const phase = (pick: (usage: HostUsage) => PhaseUsage): PhaseUsage => ({
    ...weighted(pick),
    parts: Object.fromEntries(PHONE_PARTS.map((part) => [part, weighted((usage) => pick(usage).parts[part])])) as PhaseUsage["parts"],
  });
  return { processes, failures, ...phase((usage) => usage), afterGame: phase((usage) => usage.afterGame) };
}

/** One game's machine results combined, with a verdict against `thresholds`. */
export function summarizeStep(results: PhonesShardResult[], thresholds: Thresholds): StepSummary {
  const { players } = results[0];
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
  const hosts = mergeHosts(results.map((result) => result.hosts));
  const groups = new VideoGroups();
  for (const result of results) groups.add(result.video);
  const video = summarizeVideoGroups(groups);
  const missingResults = results.reduce((sum, result) => sum + result.missingResults, 0);
  const unmetered = results.reduce((sum, result) => sum + result.phones.unmetered, 0);

  const findings: string[] = [];
  const submitTotal = total(stats.submits);
  const submitFailures = submitTotal - (stats.submits.new ?? 0) - (stats.submits.known ?? 0);
  const latency = stats.latency.summary();
  if (total(stats.subscriptionsEnded) > 0) {
    const lifetime = stats.subscriptionLifetimeMs.summary();
    const formatSeconds = (ms: number | null) => (ms === null ? "–" : `${Math.round(ms / 1000)} s`);
    findings.push(
      `statement store: ${total(stats.subscriptionsEnded)} subscriptions ended early, ${stats.emptySubscriptionEnds} of them before their first statement, after ${formatSeconds(lifetime.p50)} (p50) / ${formatSeconds(lifetime.max)} (max) open`,
    );
  }
  if (stats.silentSubscriptions > 0) findings.push(`statement store: ${stats.silentSubscriptions} of ${stats.subscribed} subscriptions delivered nothing`);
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
  if (total(hosts.failures) > 0) findings.push(`host: ${total(hosts.failures)} of ${hosts.processes} truapi-host processes failed`);
  // A phone without a result is missing from every count below, so its losses can't show.
  if (missingResults > 0) findings.push(`phones: ${missingResults} of ${hosts.processes} wrote no result`);
  // Their statements are missing from the delivery counts, so a loss among them can't show.
  if (unmetered > 0) findings.push(`phones: ${unmetered} opened links with no subscription on the meter`);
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

  const { latency: _latency, submitRtt, subscriptionLifetimeMs, acceptedExpiries: _accepted, deliveredUpTo: _deliveredUpTo, ...counts } = stats;
  return {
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
    clientLagP99Ms,
    nodes,
    hosts,
    video,
  };
}

function stepsMarkdown(target: string, steps: StepSummary[]): string {
  const cell = (value: number | null | undefined, digits = 0) => (value === null || value === undefined ? "–" : value.toFixed(digits));
  const usage = ({ cpuPercentPerBot, rssMbPerBot }: BotUsage) => `${cell(cpuPercentPerBot, 1)}% / ${cell(rssMbPerBot)} MB`;
  const phaseCells = (phase: PhaseUsage) => [usage(phase), PHONE_PARTS.map((part) => usage(phase.parts[part])).join(" · ")];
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
      ...phaseCells(step.hosts),
      ...phaseCells(step.hosts.afterGame),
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
    "Host CPU / RSS per bot",
    "Of it: host · app · worker",
    "After the game: CPU / peak RSS per bot",
    "Of it: host · app · worker",
    "Client lag p99 ms",
    "Findings",
  ];
  return [
    `### Phone messages on ${target}`,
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

/** One chain game's result: the timeline of its phases, what the bots did, the People blocks of each phase. */
export function chainMarkdown(result: ChainResult): string {
  const durations = result.timeline.slice(1).map((entry, i) => `${result.timeline[i].state} ${seconds(entry.at - result.timeline[i].at)}`);
  return [
    `### Chain game with ${result.players} players on ${result.target}: ${result.verdict}`,
    "",
    result.findings.length > 0 ? result.findings.map((finding) => `- ${finding}`).join("\n") : "- every sign-up, report and claim was in",
    "",
    ...(result.capacity.length > 0 ? [`**Capacity:** ${result.capacity.join("; ")}.`, ""] : []),
    ...outcomeLines(result.outcomes, result.players),
    `Phases: ${durations.join(" → ") || "–"}`,
    "",
    ...phasesMarkdown(summarizePhases(result)),
    processingMarkdown(summarizeGameProcessing(result)),
    "",
    ...(result.notes.length > 0 ? ["Notes:", "", ...result.notes.map((note) => `- ${note}`), ""] : []),
  ].join("\n");
}

/** A phone machine's result as JSON: its `PhoneStats` and payoff sections sum field by field. */
type PhonesShardJson = Omit<PhonesShardResult, "phones" | "payoff" | "worker"> & { phones: CountSection; payoff: CountSection; worker: CountSection };

/** A `load signup` machine's result: its bots' Register taps, summed. */
type SignUpShardJson = Omit<SignUpShardResult, "signUp"> & { signUp: CountSection };

/** One run's phones with `players` lite bots: every machine's sections summed, and what the chain shows of them. */
export interface PhonesSummary {
  players: number;
  signUpMachines: number;
  signUp: SummedSection | null;
  phones: SummedSection | null;
  payoff: SummedSection | null;
  worker: SummedSection | null;
  /** Phones whose host wrote no result, summed over machines; null without phone results. */
  missingResults: number | null;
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

/** The worker's NFT claims next to the credits the apps marked pocketed for it to claim. */
function workerClaimsLine(payoff: SummedSection, worker: SummedSection): string {
  const mints = (worker.mints ?? {}) as Record<string, number>;
  const pocketed = typeof payoff.pocketedCredits === "number" ? payoff.pocketedCredits : 0;
  return `Worker NFT claims: ${mints.landed ?? 0} landed, ${mints["already claimed"] ?? 0} found claimed already, of ${pocketed} credits the apps pocketed.`;
}

/** The phones' summary as Markdown: what the bots' hosts recorded next to what the chain shows. */
export function phonesMarkdown(target: string, summary: PhonesSummary): string {
  const block = (title: string, section: SummedSection | null) => (section ? [title, "", ...sectionLines(section), ""] : []);
  return [
    `### Phones with ${summary.players} lite bots on ${target}`,
    "",
    ...block(`Sign-up taps, ${summary.signUpMachines} machines:`, summary.signUp),
    ...block("Game, as the bots' apps saw it:", summary.phones),
    ...(summary.missingResults ? [`${summary.missingResults} phones wrote no result; the game and after-game sections leave them out.`, ""] : []),
    ...block("After the game, as the bots' apps saw it:", summary.payoff),
    ...block("The Jollity worker, as the bots' hosts ran it:", summary.worker),
    ...(summary.payoff && summary.worker ? [workerClaimsLine(summary.payoff, summary.worker), ""] : []),
    ...(summary.outcomes ? outcomeLines(summary.outcomes, summary.players) : ["On chain: no chain result.", ""]),
  ].join("\n");
}

/**
 * Merges every result file in `dir` into `summary.json` and `summary.md`; returns the markdown.
 * The phone machines' messages are judged against `thresholds`; the sign-up and phone sections are
 * summed over machines and shown with the chain's read of the same game.
 */
export async function writeSummary(dir: string, thresholds: Thresholds): Promise<{ text: string; failed: boolean }> {
  const files = await readdir(dir);
  const readJson = async <T>(file: string) => JSON.parse(await readFile(join(dir, file), "utf8")) as T;
  const byPlayers = new Map<number, PhonesShardJson[]>();
  for (const file of files.filter((name) => /^host\.n\d+\.shard\d+\.json$/.test(name))) {
    const result = await readJson<PhonesShardJson>(file);
    byPlayers.set(result.players, [...(byPlayers.get(result.players) ?? []), result]);
  }
  const signUps = await Promise.all(files.filter((name) => /^signup\.n\d+\.shard\d+\.json$/.test(name)).map((file) => readJson<SignUpShardJson>(file)));
  const chains = await Promise.all(files.filter((name) => /^chain\.n\d+\.json$/.test(name)).map((file) => readJson<ChainResult>(file)));
  const target = byPlayers.values().next().value?.[0].target ?? signUps[0]?.target ?? chains[0]?.target;
  if (target === undefined) throw new Error(`no phone, sign-up or chain results in ${dir}`);

  const steps = [...byPlayers.values()].sort((first, second) => first[0].players - second[0].players).map((results) => summarizeStep(results as unknown as PhonesShardResult[], thresholds));
  const withVideo = steps.flatMap((step) => (step.video ? [{ players: step.players, video: step.video }] : []));
  const stepsText = steps.length > 0 ? [stepsMarkdown(target, steps), ...(withVideo.length > 0 ? [videoMarkdown(target, withVideo)] : [])] : [];

  const hostResults = [...byPlayers.values()].flat();
  const phoneCounts = [...new Set([...signUps.map((result) => result.players), ...hostResults.map((result) => result.players), ...chains.map((chain) => chain.players)])];
  const phones = phoneCounts.sort((first, second) => first - second).map((players): PhonesSummary => {
    const machineSignUps = signUps.filter((result) => result.players === players);
    const hosts = hostResults.filter((result) => result.players === players);
    const sum = (sections: CountSection[]) => (sections.length > 0 ? sumSections(sections) : null);
    return {
      players,
      signUpMachines: machineSignUps.length,
      signUp: sum(machineSignUps.map((result) => result.signUp)),
      phones: sum(hosts.map((result) => result.phones)),
      payoff: sum(hosts.map((result) => result.payoff)),
      worker: sum(hosts.map((result) => result.worker)),
      missingResults: hosts.length > 0 ? hosts.reduce((count, result) => count + result.missingResults, 0) : null,
      outcomes: chains.find((chain) => chain.players === players)?.outcomes ?? null,
    };
  });
  const text = [...stepsText, ...phones.map((summary) => phonesMarkdown(target, summary))].join("\n");
  await writeFile(join(dir, "summary.json"), JSON.stringify({ target, thresholds, steps, phones }, null, 2));
  await writeFile(join(dir, "summary.md"), text);
  return { text, failed: steps.some((step) => step.verdict === "fail") || chains.some((chain) => chain.verdict === "fail") };
}
