// A run as markdown for the job summary: the verdict first, breaking findings in full,
// pre-existing ones collapsed, ok ones only counted, then what the upgrade changed,
// collapsed. An extension version changed in place is counted and shown in full too,
// whatever its verdict. The JSON has the rest, up to its own limits.

import { listChange } from "../diff/index.ts";
import type { ExtrinsicVersionChange, PipelineChange, TypeChange } from "../diff/types.ts";
import { violatesVersionLock } from "../regression/index.ts";
import type { Verdict } from "../regression/types.ts";
import type { ChainKey, Level } from "../../model/types.ts";
import type { RuntimeAccess } from "../../inputs/runtime-access/types.ts";
import type { EntryFinding, PipelineFinding, Report, Run } from "./types.ts";

const CHAIN: Record<ChainKey, string> = { individuality: "People", assetHub: "Asset Hub", bulletin: "Bulletin" };

// Past these, a cell stops being read; the count says the rest.
const MAX_ACCESSES = 6;
const MAX_NAMES = 5;
const MAX_TYPE_ROWS = 5;

const MARK: Record<Verdict, string> = { breaking: "🔴", "pre-existing": "🟡", ok: "🟢" };

const code = (text: string): string => `\`${text}\``;
/** In a table cell: a `|`, even in code, would end the cell. */
const cellCode = (text: string): string => code(text.replaceAll("|", "\\|"));
const shortHash = (hash: string): string => `${hash.slice(0, 6)}…${hash.slice(-4)}`;

const findings = (report: Report): (EntryFinding | PipelineFinding)[] => [...report.entries, ...report.pipelines];
const count = (report: Report, verdict: Verdict): number =>
  findings(report).filter((finding) => finding.verdict === verdict).length;

/** The extension versions the candidate changed in place; see `violatesVersionLock`. */
const lockViolations = (report: Report): PipelineFinding[] =>
  report.pipelines.filter((pipeline) => violatesVersionLock(pipeline.change));
const violationCount = (violations: number): string => `${violations} version-lock violation${violations === 1 ? "" : "s"}`;
const pipelineMark = (pipeline: PipelineFinding): string =>
  violatesVersionLock(pipeline.change) ? MARK.breaking : MARK[pipeline.verdict];

/** `a.ts:292`, `:318`, `b.ts:132`: a file named once per run of accesses in it. */
function readAt(accesses: RuntimeAccess[]): string {
  let previous = "";
  const shown = accesses.slice(0, MAX_ACCESSES).map((access) => {
    const at = access.file === previous ? `:${access.line}` : `${access.file}:${access.line}`;
    previous = access.file;
    return code(at);
  });
  const more = accesses.length - shown.length;
  return [...shown, ...(more > 0 ? [`+${more} more`] : [])].join(", ");
}

/**
 * Where an entry's types changed, for its row: the path all its changes share, `input.call`
 * (6 changes), or each side they are on. Not for an added or removed entry: its level says it.
 */
function changedAt(finding: EntryFinding): string {
  const { change } = finding;
  if (change?.status !== "changed") return "";
  const paths = change.types.map((type) => type.path.split("."));
  const [first = [], ...rest] = paths;
  const shared: string[] = [];
  for (const [i, segment] of first.entries()) {
    if (!rest.every((other) => other[i] === segment)) break;
    shared.push(segment);
  }
  const where = shared.length > 0 ? [shared.join(".")] : [...new Set(paths.map((segments) => segments[0] ?? ""))];
  const count = paths.length > 1 || change.truncated ? ` (${paths.length}${change.truncated ? "+" : ""} changes)` : "";
  return ` at ${where.map(code).join(", ")}${count}`;
}

/** `Identical → **Partial**`. */
const levels = (before: Level, after: Level, emphasise: boolean): string =>
  `${before} → ${emphasise ? `**${after}**` : after}`;

// How the chain was found, when the code does not name it.
const PLACED_BY = { chain: "", pallet: " †", wrapped: " ‡" };

function entryName(finding: EntryFinding): string {
  const { selector, optional, placedBy } = finding.requirement;
  return `${code(selector)}${optional ? " ?" : ""}${PLACED_BY[placedBy]}`;
}

const ENTRY_TABLE = ["| Entry | Live → candidate | Read at |", "|---|---|---|"];

const entryRow = (finding: EntryFinding, emphasise: boolean): string =>
  `| ${entryName(finding)} | ${levels(finding.before, finding.after, emphasise)}${changedAt(finding)} | ${readAt(finding.requirement.accesses)} |`;

const listOf = (items: string[]): string =>
  items.length > MAX_NAMES ? `${items.slice(0, MAX_NAMES).join(", ")}, … (${items.length})` : items.join(", ");

const names = (ids: string[]): string => listOf(ids.map(code));

/** Extensions added or removed, each once; where a list has one more than once, how often each has it: `A` (2 → 1). */
function counted(ids: string[], before: readonly string[], after: readonly string[]): string {
  const times = (list: readonly string[], id: string) => list.filter((other) => other === id).length;
  return listOf(
    [...new Set(ids)].map((id) => {
      const [from, to] = [times(before, id), times(after, id)];
      return from > 1 || to > 1 ? `${code(id)} (${from} → ${to})` : code(id);
    }),
  );
}

/** An extension version's identifiers, or that it has none. */
const extensions = (ids: string[]): string => (ids.length > 0 ? names(ids) : "no extensions");

/** What the candidate's pipeline does differently from what the SDK signs with. */
function pipelineDifference(pipeline: PipelineFinding): string[] {
  const { version, candidate, expected } = pipeline;
  if (!candidate) return [`The candidate has no v${version}.`];
  if (!expected) return [`The SDK's descriptor has no v${version}.`];
  const { added, removed, reordered } = listChange(expected, candidate);
  return [
    ...(removed.length > 0 ? [`Candidate lacks what the SDK signs with: ${counted(removed, expected, candidate)}`] : []),
    ...(added.length > 0 ? [`Candidate adds: ${counted(added, expected, candidate)}`] : []),
    ...(reordered ? ["Candidate reorders the extensions the SDK signs with."] : []),
    ...(pipeline.retypedFromSdk.length > 0 ? [`Changed type: ${names(pipeline.retypedFromSdk)}`] : []),
  ];
}

/**
 * The three pipelines side by side. Struck through: what the SDK signs with and the
 * candidate lacks. Bold: what the candidate has and the SDK does not sign with.
 */
function pipelineTable(pipeline: PipelineFinding): string[] {
  const expected = pipeline.expected ?? [];
  const live = pipeline.live ?? [];
  const candidate = pipeline.candidate ?? [];
  const rows = Array.from({ length: Math.max(expected.length, live.length, candidate.length) }, (_, i) => {
    const sdk = expected[i];
    const theirs = candidate[i];
    const sdkCell = sdk === undefined ? "—" : candidate.includes(sdk) ? sdk : `~~${sdk}~~`;
    const candidateCell = theirs === undefined ? "—" : expected.includes(theirs) ? theirs : `**${theirs}**`;
    return `| ${i + 1} | ${sdkCell} | ${live[i] ?? "—"} | ${candidateCell} |`;
  });
  return ["| # | SDK (D) | Live | Candidate |", "|---|---|---|---|", ...rows];
}

/** What the candidate did within a version both runtimes have: `removes A`, `adds B`, `reorders the rest`, `retypes C`. */
function inPlaceChanges(change: PipelineChange): string[] {
  const [live, candidate] = [change.live ?? [], change.candidate ?? []];
  return [
    ...(change.removed.length > 0 ? [`removes ${counted(change.removed, live, candidate)}`] : []),
    ...(change.added.length > 0 ? [`adds ${counted(change.added, live, candidate)}`] : []),
    ...(change.reordered ? ["reorders the rest"] : []),
    ...(change.retyped.length > 0 ? [`retypes ${names(change.retyped.map((extension) => extension.identifier))}`] : []),
  ];
}

function breakingPipeline(pipeline: PipelineFinding): string[] {
  // A version live lacks breaks only as the candidate's new highest; see regression.
  const takesOver = pipeline.live === null && pipeline.candidate !== null;
  // Two trailing spaces: a line break inside the paragraph.
  const difference = [
    ...(takesOver ? ["New in the candidate and its highest: person-origin transactions sign with it from the upgrade on."] : []),
    ...pipelineDifference(pipeline),
    ...(violatesVersionLock(pipeline.change) ? ["Changed in place between live and candidate: a version-lock violation."] : []),
  ].map((line) => `${line}  `);
  return [
    `**Transaction extensions v${pipeline.version}: breaking** (${pipeline.before} → ${pipeline.after})  `,
    ...difference,
    "",
    "<details><summary>Full pipelines</summary>",
    "",
    ...pipelineTable(pipeline),
    "</details>",
    "",
  ];
}

/** A version changed in place that the SDK does not break on: a block of its own, as a breaking one has. */
function lockViolation(pipeline: PipelineFinding): string[] {
  const { change } = pipeline;
  if (!change) return [];
  const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}  `;
  return [
    `**Transaction extensions v${pipeline.version}: changed in place** (existing versions must stay unchanged)  `,
    ...inPlaceChanges(change).map(sentence),
    "",
  ];
}

function preExisting(report: Report): string[] {
  const entries = report.entries.filter((f) => f.verdict === "pre-existing");
  const pipelines = report.pipelines.filter((f) => f.verdict === "pre-existing");
  if (entries.length + pipelines.length === 0) return [];
  return [
    `<details><summary>🟡 Pre-existing (${entries.length + pipelines.length}): broken on live already, not caused by this upgrade</summary>`,
    "",
    ...ENTRY_TABLE,
    ...entries.map((f) => entryRow(f, false)),
    ...pipelines.map((p) => `| transaction extensions v${p.version} | ${levels(p.before, p.after, false)} | — |`),
    "</details>",
    "",
  ];
}

/** Where types differ, a row each, up to a few; the first row names what they belong to. */
function typeRows(name: string, types: TypeChange[], truncated: boolean): string[] {
  const rows = types
    .slice(0, MAX_TYPE_ROWS)
    .map(
      (type, index) =>
        `| ${index === 0 ? name : ""} | ${cellCode(type.path)} | ${type.before === null ? "—" : cellCode(type.before)} | ` +
        `${type.after === null ? "—" : cellCode(type.after)} |`,
    );
  const more = types.length - rows.length;
  if (more === 0 && !truncated) return rows;
  // report.json lists up to its limit; past it, the changes are in neither.
  const rest = [...(more > 0 ? [`${more} more in report.json`] : []), ...(truncated ? ["more past its limit"] : [])];
  return [...rows, `| | … ${rest.join(", and ")} | | |`];
}

function entryChangeRows(finding: EntryFinding): string[] {
  const { change } = finding;
  if (!change) return [];
  const status = change.status === "changed" ? "" : ` (${change.status})`;
  const name = `${MARK[finding.verdict]} ${code(finding.requirement.selector)}${status}`;
  // Added or removed with nothing to encode, as a call without arguments: `()` on the side that has it.
  if (change.types.length === 0) {
    const side = (status: string) => (change.status === status ? code("()") : "—");
    return [`| ${name} | — | ${side("removed")} | ${side("added")} |`];
  }
  return typeRows(name, change.types, change.truncated);
}

/** What the candidate did to one extension version, against live; the types it changed go to the table. */
function pipelineChangeLine(finding: PipelineFinding): string {
  const { change } = finding;
  if (!change) return "";
  const what =
    change.status === "added"
      ? [`new, with ${extensions(change.added)}`]
      : change.status === "removed"
        ? [`gone; live had ${extensions(change.removed)}`]
        : inPlaceChanges(change);
  const warning = violatesVersionLock(change) ? " (version-lock violation)" : "";
  return `- ${pipelineMark(finding)} Transaction extensions v${change.version}: ${what.join("; ")}${warning}`;
}

/** Which extrinsic versions the candidate stopped or started accepting. No grade, so no verdict. */
function extrinsicVersionLine({ added, removed }: ExtrinsicVersionChange): string {
  const what = [
    ...(removed.length > 0 ? [`removes ${names(removed.map(String))}`] : []),
    ...(added.length > 0 ? [`adds ${names(added.map(String))}`] : []),
  ];
  return `- ⚪ Extrinsic versions: ${what.join("; ")} (not graded)`;
}

/** Everything the candidate changed within what the SDK uses, whatever its verdict. Collapsed: the JSON lists more. */
function changes(report: Report): string[] {
  const entries = report.entries.filter((f) => f.change);
  const pipelines = report.pipelines.filter((f) => f.change);
  const { extrinsicVersions } = report;
  if (entries.length + pipelines.length === 0 && !extrinsicVersions) return [];
  // Each extension row uses its pipeline's mark.
  const extensionRows = pipelines.flatMap((f) =>
    (f.change?.retyped ?? []).flatMap((extension) =>
      typeRows(`${pipelineMark(f)} v${f.version} ${code(extension.identifier)}`, extension.types, extension.truncated),
    ),
  );
  const tableRows = [...entries.flatMap(entryChangeRows), ...extensionRows];
  const counts = [
    ...(entries.length > 0 ? [`${entries.length} ${entries.length === 1 ? "entry" : "entries"}`] : []),
    ...(pipelines.length > 0 ? [`${pipelines.length} extension version${pipelines.length === 1 ? "" : "s"}`] : []),
    ...(extrinsicVersions ? ["extrinsic versions"] : []),
  ];
  const lines = [...(extrinsicVersions ? [extrinsicVersionLine(extrinsicVersions)] : []), ...pipelines.map(pipelineChangeLine)];
  return [
    `<details><summary>What changed between live and candidate (${counts.join(", ")})</summary>`,
    "",
    ...lines,
    ...(lines.length > 0 ? [""] : []),
    ...(tableRows.length > 0 ? ["| Entry / extension | Where | Live | Candidate |", "|---|---|---|---|", ...tableRows] : []),
    "</details>",
    "",
  ];
}

function chainSection(report: Report): string[] {
  const entries = report.entries.filter((f) => f.verdict === "breaking");
  const pipelines = report.pipelines.filter((f) => f.verdict === "breaking");
  const breaking = entries.length + pipelines.length;
  const violations = lockViolations(report);
  // A violated version has a change, so `rest` is never empty for it.
  const rest = [...preExisting(report), ...changes(report)];
  if (breaking === 0 && rest.length === 0) return [];
  const counts = [
    ...(breaking > 0 ? [`${breaking} breaking`] : []),
    ...(violations.length > 0 ? [violationCount(violations.length)] : []),
  ];
  return [
    `#### ${CHAIN[report.chain]}${counts.length > 0 ? `: ${counts.join(", ")}` : ""}`,
    "",
    ...(entries.length > 0 ? [...ENTRY_TABLE, ...entries.map((f) => entryRow(f, true)), ""] : []),
    ...pipelines.flatMap(breakingPipeline),
    // A breaking version's block already says it changed in place.
    ...violations.filter((f) => f.verdict !== "breaking").flatMap(lockViolation),
    ...rest,
  ];
}

function unplaced(accesses: RuntimeAccess[]): string[] {
  if (accesses.length === 0) return [];
  return [
    `<details><summary>Reads on a chain this run does not check (${accesses.length})</summary>`,
    "",
    ...accesses.map((access) => `- ${code(access.selector)} at ${code(`${access.file}:${access.line}`)}`),
    "</details>",
    "",
  ];
}

/** `warnings`: what the run could not cover, as an SDK package without dist/. They go under the headline. */
export default function renderMarkdown(run: Run, warnings: string[] = []): string {
  const warned = warnings.map((warning) => `> ⚠️ ${warning}`);
  if (run.reports.length === 0 && run.failed.length === 0) {
    return ["### ⚪ SDK compatibility check: no runtime upgraded in this run", ...(warned.length > 0 ? ["", ...warned] : [])].join("\n");
  }
  const breaking = run.reports.reduce((sum, report) => sum + count(report, "breaking"), 0);
  // Counted apart: a version changed in place need not break the SDK, and one that does counts as both.
  const violations = run.reports.reduce((sum, report) => sum + lockViolations(report).length, 0);
  const problems = [
    ...(breaking > 0 ? [`${breaking} breaking change${breaking === 1 ? "" : "s"} for the product-sdk`] : []),
    ...(violations > 0 ? [violationCount(violations)] : []),
  ];
  const verdict = problems.length > 0 ? problems.join(", ") : "no breaking change for the product-sdk";
  const unchecked = run.failed.length > 0 ? `${names(run.failed.map(({ chain }) => chain))} not checked` : "";
  // With no report nothing was graded, so only the unchecked chains are named.
  const said = [...(run.reports.length > 0 ? [verdict] : []), ...(unchecked ? [unchecked] : [])];
  const mark = problems.length > 0 ? MARK.breaking : unchecked ? "⚠️" : MARK.ok;
  const headline = `### ${mark} SDK compatibility check: ${said.join("; ")}`;
  const failed = run.failed.map(({ chain, error }) => `> ⚠️ ${code(chain)} was not checked: ${error}`);
  // Not graded, so the headline stays as it is; but the SDK may build one of these versions.
  const stopsAccepting = run.reports.flatMap(({ chain, extrinsicVersions }) => {
    const removed = extrinsicVersions?.removed ?? [];
    if (removed.length === 0) return [];
    const versions = `extrinsic version${removed.length === 1 ? "" : "s"} ${names(removed.map(String))}`;
    return [`> ⚪ ${CHAIN[chain]}: the candidate stops accepting ${versions} (not graded)`];
  });
  const notes = [...failed, ...warned, ...stopsAccepting];
  const descriptors = run.reports.map((r) => `${code(r.descriptor.chain)} from ${code(shortHash(r.descriptor.codeHash))}`);
  return [
    headline,
    "",
    ...(notes.length > 0 ? [...notes, ""] : []),
    "| Chain | Runtime (live → candidate) | 🔴 Breaking | 🔴 Version lock | 🟡 Pre-existing | 🟢 OK |",
    "|---|---|---|---|---|---|",
    ...run.reports.map((r) => {
      const violations = lockViolations(r);
      const ok = count(r, "ok") - violations.filter((pipeline) => pipeline.verdict === "ok").length;
      return `| ${CHAIN[r.chain]} | ${r.live.specVersion} → ${r.candidate.specVersion} | ` +
        `${count(r, "breaking")} | ${violations.length} | ${count(r, "pre-existing")} | ${ok} |`;
    }),
    "",
    ...run.reports.flatMap(chainSection),
    ...unplaced(run.unplaced),
    `<sub>D: ${descriptors.join(", ")} · ${code("?")} read with ${code("?.")} · ${code("†")} chain inferred from the pallet · ` +
      `${code("‡")} chain of the calls it wraps</sub>`,
  ].join("\n");
}
