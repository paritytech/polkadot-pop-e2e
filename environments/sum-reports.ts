// Sums the SDK compatibility check artifacts of one gate run: the breaking changes and version-lock
// violations they report, and what could not be checked. The workflow downloads every
// `release-gate-sdk-compat-*` artifact into one directory, each in its own subdirectory.
//
//   node environments/sum-reports.ts <dir> [--expected <n>]
//
// `--expected` is how many candidates the gate planned. Each planned candidate with no
// artifact directory is unknown. Markdown goes to stdout. With GITHUB_OUTPUT set,
// `breaking=<n>`, `lock_violations=<n>` and `unknown=<n>` are appended to it. An artifact
// without a candidate.env, a report.json, or a report.json summary is one unknown.
// A missing <dir> means none.
//
// Plain node runs this file by stripping its types, so the job needs no install.
// The summary type is sdk-compat's: a change to it fails `pnpm typecheck:environments` here.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { ChainSummary, Summary } from "./sdk-compat/core/report/summary.ts";

const usage = (): never => {
  console.error("usage: sum-reports.ts <dir> [--expected <n>]");
  process.exit(2);
};

const args = () => {
  try {
    return parseArgs({ allowPositionals: true, options: { expected: { type: "string" } } });
  } catch {
    return usage();
  }
};
const parsed = args();
const dir = parsed.positionals[0] ?? usage();
if (parsed.positionals.length > 1) usage();
const expected = parsed.values.expected === undefined ? null : Number(parsed.values.expected);
if (expected !== null && !(Number.isInteger(expected) && expected >= 0)) usage();

const walk = (folder: string): string[] =>
  fs.existsSync(folder)
    ? fs.readdirSync(folder, { withFileTypes: true }).flatMap((dirent) => {
        const file = path.join(folder, dirent.name);
        return dirent.isDirectory() ? walk(file) : [file];
      })
    : [];

const isCount = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;
const cell = (text: string | number): string => String(text).replaceAll("|", "\\|").replaceAll("\n", " ").slice(0, 200);

type Count = keyof Omit<Summary, "chains">;
// Lists every count of a Summary: one added to it or renamed in it fails to compile here.
const COUNTS = { breaking: true, lockViolations: true, unknown: true } satisfies Record<Count, true>;

const isChain = (value: unknown): value is ChainSummary => {
  const chain = value as Partial<ChainSummary> | null;
  return typeof chain?.chain === "string" && isCount(chain.breaking) && isCount(chain.lockViolations);
};

// The summary sdk-compat writes into report.json, or null when there is none to read.
// The file comes from another job, so its shape is checked here, not trusted.
function summaryOf(file: string): Summary | null {
  try {
    const summary: Partial<Summary> | undefined = JSON.parse(fs.readFileSync(file, "utf8")).summary;
    if (!summary || !(Object.keys(COUNTS) as Count[]).every((count) => isCount(summary[count]))) return null;
    return Array.isArray(summary.chains) && summary.chains.every(isChain) ? (summary as Summary) : null;
  } catch {
    return null;
  }
}

interface Artifact extends Record<Count, number> {
  name: string;
  rows: [chain: string, breaking: number, lockViolations: number, note: string][];
}

// One artifact's totals and table rows. An artifact that cannot be checked is one unknown.
function artifactOf(artifactDir: string): Artifact {
  const name = path.basename(artifactDir);
  const files = walk(artifactDir);
  const named = (base: string) => files.find((file) => path.basename(file) === base);
  const captured = named("candidate.env") !== undefined;
  const report = named("report.json");
  const summary = captured && report ? summaryOf(report) : null;
  if (!summary) {
    const why = !captured
      ? "no candidate.env: the runtimes were not captured"
      : !report
        ? "candidate.env but no report.json: the report step did not finish"
        : "report.json has no summary";
    return { name, breaking: 0, lockViolations: 0, unknown: 1, rows: [["-", 0, 0, why]] };
  }
  return {
    name,
    breaking: summary.breaking,
    lockViolations: summary.lockViolations,
    unknown: summary.unknown,
    rows: summary.chains.map((chain) => [
      chain.chain,
      chain.breaking,
      chain.lockViolations,
      chain.error ? `not checked: ${chain.error}` : "",
    ]),
  };
}

const artifacts = fs.existsSync(dir)
  ? fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => artifactOf(path.join(dir, dirent.name)))
      .sort((left, right) => left.name.localeCompare(right.name))
  : [];

// Planned candidates whose artifact directory never appeared (the job died before upload).
const missing = expected === null ? 0 : Math.max(0, expected - artifacts.length);
const total = (count: Count) => artifacts.reduce((sum, artifact) => sum + artifact[count], 0);
const breaking = total("breaking");
const lockViolations = total("lockViolations");
const unknown = total("unknown") + missing;

const lines = ["### SDK compatibility check: breaking changes", ""];
if (artifacts.length === 0) {
  lines.push("Found no SDK compatibility check artifacts, so nothing was checked.", "");
} else {
  lines.push(
    `**${breaking} breaking, ${lockViolations} version-lock violation${lockViolations === 1 ? "" : "s"}, ${unknown} unknown** ` +
      `across ${artifacts.length} artifact${artifacts.length === 1 ? "" : "s"}. ` +
      "Breaking is what breaks product-sdk. A version-lock violation is an extension version changed in place, " +
      "whether or not it breaks the SDK. Unknown means the runtimes were not captured or a chain was not checked, " +
      "so nothing on it is counted.",
    "",
  );
  for (const artifact of artifacts) {
    lines.push(`#### ${cell(artifact.name)}`, "", "| Chain | Breaking | Version lock | Note |", "| --- | ---: | ---: | --- |");
    for (const [chain, broken, locked, note] of artifact.rows) {
      lines.push(`| ${cell(chain)} | ${broken} | ${locked} | ${cell(note)} |`);
    }
    lines.push("");
  }
}
if (missing > 0) {
  const one = missing === 1;
  lines.push(`${missing} planned candidate${one ? " has" : "s have"} no SDK compatibility check artifact, so ${one ? "it is" : "they are"} unknown.`, "");
}
console.log(lines.join("\n"));

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `breaking=${breaking}\nlock_violations=${lockViolations}\nunknown=${unknown}\n`);
}
