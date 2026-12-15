import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import check from "../check/index.ts";
import type { PipelineCheck, RuntimeCheck } from "../check/types.ts";
import SdkDescriptor from "../../inputs/descriptor/index.ts";
import diff from "../diff/index.ts";
import type { EntryChange, PipelineChange, RuntimeDiff, TypePath } from "../diff/types.ts";
import { violatesVersionLock } from "../regression/index.ts";
import type { Verdict } from "../regression/types.ts";
import buildRequirements from "../requirements/index.ts";
import type { Requirements } from "../requirements/types.ts";
import Runtime from "../../inputs/runtime/index.ts";
import type { Level, Selector } from "../../model/types.ts";
import RuntimeAccesses from "../../inputs/runtime-access/index.ts";
import type { RuntimeAccess } from "../../inputs/runtime-access/types.ts";
import { assembleReport } from "./index.ts";
import toJson from "./json.ts";
import renderMarkdown from "./markdown.ts";
import summarize from "./summary.ts";
import type { EntryFinding, PipelineFinding, Report, Run } from "./types.ts";

// ── Hand-built findings ──────────────────────────────────

const access = (file: string, line: number, selector: Selector = "query:Game.Players"): RuntimeAccess => ({
  selector,
  chain: "individuality",
  optional: false,
  file,
  line,
});

const entry = (
  selector: Selector,
  verdict: Verdict,
  before: Level,
  after: Level,
  {
    accesses = [access("app/src/a.ts", 1, selector)],
    change = null,
    optional = false,
    placedBy = "chain",
  }: { accesses?: RuntimeAccess[]; change?: EntryChange | null; optional?: boolean; placedBy?: "chain" | "pallet" | "wrapped" } = {},
): EntryFinding => ({
  requirement: { selector, direction: "both", expected: null, accesses, placedBy, optional },
  before,
  after,
  verdict,
  change,
});

/** An entry change whose types were added at these paths, `u32` each. */
const changed = (selector: Selector, paths: TypePath[], status: EntryChange["status"] = "changed"): EntryChange => ({
  selector,
  status,
  types: paths.map((path) => ({ path, status: "added", before: null, after: "u32" })),
  truncated: false,
});

const pipeline = (overrides: Partial<PipelineFinding>): PipelineFinding => ({
  version: 0,
  expected: ["A", "B", "C"],
  live: ["A", "B", "C"],
  candidate: ["A", "B", "C"],
  before: "Identical",
  after: "Identical",
  verdict: "ok",
  retypedFromSdk: [],
  change: null,
  ...overrides,
});

const pipelineChange = (overrides: Partial<PipelineChange>): PipelineChange => ({
  version: 0,
  status: "changed",
  live: ["A", "B", "C"],
  candidate: ["A", "B", "C"],
  added: [],
  removed: [],
  reordered: false,
  retyped: [],
  ...overrides,
});

const version = (specVersion: number) => ({ specName: "people", specVersion, transactionVersion: 1, codeHash: "0x" });

const report = (overrides: Partial<Report>): Report => ({
  chain: "individuality",
  descriptor: { chain: "paseo-individuality", codeHash: `0x${"ab".repeat(32)}` },
  live: version(1),
  candidate: version(2),
  entries: [],
  pipelines: [],
  extrinsicVersions: null,
  ...overrides,
});

const run = (...reports: Report[]): Run => ({ reports, unplaced: [], failed: [] });

describe("renderMarkdown", () => {
  it("leads with the number of breaking changes and counts every verdict per chain", async () => {
    const markdown = renderMarkdown(
      run(
        report({
          entries: [
            entry("query:Game.Players", "breaking", "Identical", "Missing"),
            entry("query:Game.Rounds", "ok", "Identical", "Identical"),
            entry("constants:Score.Suffix", "pre-existing", "Missing", "Missing"),
          ],
          pipelines: [pipeline({})],
        }),
        report({ chain: "assetHub", entries: [entry("query:System.Number", "ok", "Identical", "Identical")] }),
      ),
    );
    const lines = markdown.split("\n");
    assert.equal(lines[0], "### 🔴 SDK compatibility check: 1 breaking change for the product-sdk");
    assert.ok(lines.includes("| People | 1 → 2 | 1 | 0 | 1 | 2 |"));
    assert.ok(lines.includes("| Asset Hub | 1 → 2 | 0 | 0 | 0 | 1 |"));
    assert.ok(lines.includes("#### People: 1 breaking"));
    // A chain with nothing to show gets no section.
    assert.ok(!lines.some((line) => line.startsWith("#### Asset Hub")));
  });

  it("says so when nothing breaks", async () => {
    const markdown = renderMarkdown(run(report({ entries: [entry("query:Game.Players", "ok", "Identical", "Identical")] })));
    assert.ok(markdown.startsWith("### 🟢 SDK compatibility check: no breaking change for the product-sdk\n"));
    assert.ok(!markdown.includes("####"));
  });

  it("shows where an entry changed, where it is read, and its markers", async () => {
    const markdown = renderMarkdown(
      run(
        report({
          entries: [
            entry("tx:Sudo.sudo", "breaking", "Identical", "Partial", {
              change: changed("tx:Sudo.sudo", ["input.call"]),
              placedBy: "pallet",
              accesses: [access("a.ts", 1), access("a.ts", 9), access("b.ts", 3)],
            }),
            entry("query:Game.Seats", "breaking", "Identical", "Incompatible", { optional: true }),
            entry("tx:Utility.batch", "breaking", "Identical", "Missing", { placedBy: "wrapped" }),
          ],
        }),
      ),
    );
    assert.ok(markdown.includes("| `tx:Sudo.sudo` † | Identical → **Partial** at `input.call` | `a.ts:1`, `:9`, `b.ts:3` |"));
    assert.ok(markdown.includes("| `query:Game.Seats` ? | Identical → **Incompatible** | `app/src/a.ts:1` |"));
    assert.ok(markdown.includes("| `tx:Utility.batch` ‡ | Identical → **Missing** | `app/src/a.ts:1` |"));
    assert.ok(markdown.endsWith("· `†` chain inferred from the pallet · `‡` chain of the calls it wraps</sub>"));
  });

  it("names the path an entry's changes share and counts them, or each side they are on", async () => {
    const cell = (change: EntryChange) =>
      renderMarkdown(run(report({ entries: [entry(change.selector, "breaking", "Identical", "Partial", { change })] })))
        .split("\n")
        .find((line) => line.startsWith(`| \`${change.selector}\``));
    assert.match(cell(changed("tx:Sudo.sudo", ["input.call.A.x", "input.call.B"])) ?? "", /\*\*Partial\*\* at `input.call` \(2 changes\) \|/);
    assert.match(cell(changed("apis:A.b", ["input.0", "output.ok"])) ?? "", /\*\*Partial\*\* at `input`, `output` \(2 changes\) \|/);
    assert.match(cell({ ...changed("apis:A.b", ["output.ok"]), truncated: true }) ?? "", / at `output.ok` \(1\+ changes\) \|/);
    // An added or removed entry: its level already says it.
    assert.match(cell(changed("query:A.b", ["output"], "removed")) ?? "", /\*\*Partial\*\* \|/);
  });

  it("caps the places an entry is read at", async () => {
    const accesses = Array.from({ length: 9 }, (_, i) => access(`f${i}.ts`, i));
    const markdown = renderMarkdown(run(report({ entries: [entry("query:Game.Players", "breaking", "Identical", "Missing", { accesses })] })));
    assert.ok(markdown.includes("`f5.ts:5`, +3 more |"));
  });

  it("collapses the pre-existing findings", async () => {
    const markdown = renderMarkdown(
      run(
        report({
          entries: [entry("constants:Score.Suffix", "pre-existing", "Missing", "Missing")],
          pipelines: [pipeline({ verdict: "pre-existing", before: "Incompatible", after: "Incompatible" })],
        }),
      ),
    );
    assert.ok(markdown.includes("#### People\n"));
    assert.ok(markdown.includes("<details><summary>🟡 Pre-existing (2): broken on live already, not caused by this upgrade</summary>"));
    assert.ok(markdown.includes("| `constants:Score.Suffix` | Missing → Missing | `app/src/a.ts:1` |"));
    assert.ok(markdown.includes("| transaction extensions v0 | Incompatible → Incompatible | — |"));
  });

  it("summarises a breaking pipeline against what the SDK signs with", async () => {
    const markdown = renderMarkdown(
      run(
        report({
          pipelines: [
            pipeline({
              candidate: ["C", "A", "D"],
              after: "Incompatible",
              verdict: "breaking",
            }),
          ],
        }),
      ),
    );
    assert.ok(markdown.includes("**Transaction extensions v0: breaking** (Identical → Incompatible)  "));
    assert.ok(markdown.includes("Candidate lacks what the SDK signs with: `B`  "));
    assert.ok(markdown.includes("Candidate adds: `D`  "));
    assert.ok(markdown.includes("Candidate reorders the extensions the SDK signs with.  "));
    assert.ok(markdown.includes("| 2 | ~~B~~ | B | A |"));
    assert.ok(markdown.includes("| 3 | C | C | **D** |"));
  });

  it("reports an extension version changed in place, even one the SDK does not break on", () => {
    // The SDK has no v1 to sign with, so its verdict is ok: the version lock is not about the SDK.
    const lists = { live: ["A", "B", "C"], candidate: ["C", "A", "D"] };
    const markdown = renderMarkdown(
      run(
        report({
          pipelines: [
            pipeline({
              version: 1,
              expected: null,
              before: "Present",
              after: "Present",
              ...lists,
              change: pipelineChange({
                version: 1,
                ...lists,
                removed: ["B"],
                added: ["D"],
                reordered: true,
                retyped: [{ identifier: "C", types: [{ path: "type", status: "changed", before: "u32", after: "u64" }], truncated: false }],
              }),
            }),
          ],
        }),
      ),
    );
    const lines = markdown.split("\n");
    assert.equal(lines[0], "### 🔴 SDK compatibility check: 1 version-lock violation");
    assert.ok(lines.includes("| People | 1 → 2 | 0 | 1 | 0 | 0 |"));
    assert.ok(lines.includes("#### People: 1 version-lock violation"));
    const at = lines.indexOf("**Transaction extensions v1: changed in place** (existing versions must stay unchanged)  ");
    assert.deepEqual(lines.slice(at + 1, at + 6), ["Removes `B`  ", "Adds `D`  ", "Reorders the rest  ", "Retypes `C`  ", ""]);
    assert.ok(lines.includes("- 🔴 Transaction extensions v1: removes `B`; adds `D`; reorders the rest; retypes `C` (version-lock violation)"));
    assert.ok(lines.includes("| 🔴 v1 `C` | `type` | `u32` | `u64` |"));
  });

  it("counts a version that breaks the SDK and changed in place as both, in one block", () => {
    const lists = { live: ["A", "B", "C"], candidate: ["A", "B"] };
    const markdown = renderMarkdown(
      run(
        report({
          entries: [entry("query:Game.Players", "breaking", "Identical", "Missing")],
          pipelines: [pipeline({ ...lists, after: "Incompatible", verdict: "breaking", change: pipelineChange({ ...lists, removed: ["C"] }) })],
        }),
        report({
          chain: "assetHub",
          pipelines: [pipeline({ ...lists, expected: null, change: pipelineChange({ ...lists, removed: ["C"] }) })],
        }),
      ),
    );
    const lines = markdown.split("\n");
    assert.equal(lines[0], "### 🔴 SDK compatibility check: 2 breaking changes for the product-sdk, 2 version-lock violations");
    assert.ok(lines.includes("| People | 1 → 2 | 2 | 1 | 0 | 0 |"));
    assert.ok(lines.includes("| Asset Hub | 1 → 2 | 0 | 1 | 0 | 0 |"));
    assert.ok(lines.includes("#### People: 2 breaking, 1 version-lock violation"));
    assert.ok(lines.includes("#### Asset Hub: 1 version-lock violation"));
    const block = lines.slice(lines.indexOf("**Transaction extensions v0: breaking** (Identical → Incompatible)  "));
    assert.deepEqual(block.slice(1, 3), [
      "Candidate lacks what the SDK signs with: `C`  ",
      "Changed in place between live and candidate: a version-lock violation.  ",
    ]);
    // People's is in its breaking block; only Asset Hub's gets a block of its own.
    assert.equal(lines.filter((line) => line.includes("changed in place**")).length, 1);
  });

  it("leaves a version the candidate adds or removes out of the version lock", () => {
    const markdown = renderMarkdown(
      run(
        report({
          pipelines: [
            pipeline({}),
            pipeline({ version: 1, expected: null, live: null, before: "Missing", after: "Present", change: pipelineChange({ version: 1, status: "added", live: null, added: ["A", "B", "C"] }) }),
            pipeline({ version: 2, expected: null, candidate: null, before: "Present", after: "Missing", change: pipelineChange({ version: 2, status: "removed", candidate: null, removed: ["A", "B", "C"] }) }),
          ],
        }),
      ),
    );
    assert.ok(markdown.startsWith("### 🟢 SDK compatibility check: no breaking change for the product-sdk\n"));
    assert.ok(markdown.includes("#### People\n"));
    assert.ok(markdown.includes("| People | 1 → 2 | 0 | 0 | 0 | 3 |"));
    assert.ok(!markdown.includes("version-lock") && !markdown.includes("changed in place"));
  });

  it("lists what changed between live and candidate, whatever its verdict, collapsed", async () => {
    const markdown = renderMarkdown(
      run(
        report({
          entries: [
            entry("query:Game.Players", "ok", "Identical", "Identical", { change: changed("query:Game.Players", ["output.a", "output.b"]) }),
            entry("constants:Game.Gone", "breaking", "Identical", "Missing", {
              change: {
                selector: "constants:Game.Gone",
                status: "removed",
                types: [{ path: "output", status: "removed", before: "enum { A, B }", after: null }],
                truncated: false,
              },
            }),
            entry("query:Game.Same", "ok", "Identical", "Identical"),
          ],
          pipelines: [
            pipeline({
              verdict: "breaking",
              change: pipelineChange({
                removed: ["B"],
                added: ["D"],
                reordered: true,
                retyped: [
                  {
                    identifier: "C",
                    types: [{ path: "type", status: "changed", before: "u32", after: "Option<u32>" }],
                    truncated: false,
                  },
                ],
              }),
            }),
            pipeline({ version: 1, change: pipelineChange({ version: 1, status: "added", live: null, added: ["A", "B"] }) }),
          ],
        }),
      ),
    );
    const section = markdown.slice(markdown.indexOf("<details><summary>What changed"));
    assert.deepEqual(section.slice(0, section.indexOf("</details>")).split("\n"), [
      "<details><summary>What changed between live and candidate (2 entries, 2 extension versions)</summary>",
      "",
      "- 🔴 Transaction extensions v0: removes `B`; adds `D`; reorders the rest; retypes `C` (version-lock violation)",
      "- 🟢 Transaction extensions v1: new, with `A`, `B`",
      "",
      "| Entry / extension | Where | Live | Candidate |",
      "|---|---|---|---|",
      "| 🟢 `query:Game.Players` | `output.a` | — | `u32` |",
      "|  | `output.b` | — | `u32` |",
      "| 🔴 `constants:Game.Gone` (removed) | `output` | `enum { A, B }` | — |",
      "| 🔴 v0 `C` | `type` | `u32` | `Option<u32>` |",
      "",
    ]);
  });

  it("gives an added or removed entry with nothing to encode a row of its own", async () => {
    const gone: EntryChange = { selector: "tx:Game.offboard", status: "removed", types: [], truncated: false };
    const markdown = renderMarkdown(run(report({ entries: [entry("tx:Game.offboard", "breaking", "Identical", "Missing", { change: gone })] })));
    assert.ok(markdown.includes("| 🔴 `tx:Game.offboard` (removed) | — | `()` | — |"));
    assert.ok(markdown.includes("<details><summary>What changed between live and candidate (1 entry)</summary>"));
  });

  it("says when an extension version that comes or goes has no extensions", async () => {
    const markdown = renderMarkdown(
      run(
        report({
          pipelines: [
            pipeline({ version: 2, change: pipelineChange({ version: 2, status: "added", live: null, candidate: [] }) }),
            pipeline({ version: 3, change: pipelineChange({ version: 3, status: "removed", live: [], candidate: null }) }),
          ],
        }),
      ),
    );
    assert.ok(markdown.includes("- 🟢 Transaction extensions v2: new, with no extensions\n"));
    assert.ok(markdown.includes("- 🟢 Transaction extensions v3: gone; live had no extensions\n"));
  });

  it("lists the extrinsic versions the candidate stops or starts accepting, ungraded", async () => {
    const markdown = renderMarkdown(
      run(report({ extrinsicVersions: { live: [4, 5], candidate: [5, 6], added: [6], removed: [4] } })),
    );
    assert.ok(markdown.includes("<details><summary>What changed between live and candidate (extrinsic versions)</summary>"));
    assert.ok(markdown.includes("- ⚪ Extrinsic versions: removes `4`; adds `6` (not graded)\n"));
  });

  it("says under the headline when a candidate stops accepting an extrinsic version, without grading it", () => {
    const markdown = renderMarkdown(run(report({ extrinsicVersions: { live: [4, 5], candidate: [5], added: [], removed: [4] } })));
    assert.deepEqual(markdown.split("\n").slice(0, 4), [
      "### 🟢 SDK compatibility check: no breaking change for the product-sdk",
      "",
      "> ⚪ People: the candidate stops accepting extrinsic version `4` (not graded)",
      "",
    ]);
    const adds = renderMarkdown(run(report({ extrinsicVersions: { live: [4], candidate: [4, 5], added: [5], removed: [] } })));
    assert.ok(!adds.includes("> ⚪"));
  });

  it("says how often each list has an extension one lists twice, rather than that it moved", () => {
    const lists = { expected: ["A", "A", "B"], live: ["A", "A", "B"], candidate: ["A", "B"] };
    const markdown = renderMarkdown(
      run(
        report({
          pipelines: [
            pipeline({ ...lists, verdict: "breaking", after: "Incompatible", change: pipelineChange({ ...lists, removed: ["A"] }) }),
          ],
        }),
      ),
    );
    assert.ok(markdown.includes("<details><summary>What changed between live and candidate (1 extension version)</summary>"));
    assert.ok(markdown.includes("- 🔴 Transaction extensions v0: removes `A` (2 → 1) (version-lock violation)\n"));
    assert.ok(markdown.includes("Candidate lacks what the SDK signs with: `A` (2 → 1)  "));
    assert.ok(!markdown.includes("reorders"));
  });

  it("caps the changes it lists per entry, and keeps a table cell whole", async () => {
    const paths = Array.from({ length: 7 }, (_, i): TypePath => `output.f${i}`);
    const change = { ...changed("query:Game.Players", paths), truncated: true };
    change.types[0] = { path: "output.f0", status: "changed", before: "A | B", after: "u32" };
    const markdown = renderMarkdown(run(report({ entries: [entry("query:Game.Players", "ok", "Identical", "Identical", { change })] })));
    assert.ok(markdown.includes("| 🟢 `query:Game.Players` | `output.f0` | `A \\| B` | `u32` |"));
    assert.ok(markdown.includes("|  | `output.f4` | — | `u32` |\n| | … 2 more in report.json, and more past its limit | | |"));
    // Nothing breaking or pre-existing, and still a section: the upgrade changed something.
    assert.ok(markdown.includes("#### People\n"));
  });

  it("says when the candidate has no such pipeline", async () => {
    const markdown = renderMarkdown(
      run(report({ pipelines: [pipeline({ candidate: null, after: "Missing", verdict: "breaking" })] })),
    );
    assert.ok(markdown.includes("The candidate has no v0."));
  });

  it("says why a version new in the candidate breaks, and when D lacks it", () => {
    const added = { version: 1, live: null, before: "Missing", verdict: "breaking" } as const;
    const lacks = renderMarkdown(run(report({ pipelines: [pipeline({ ...added, expected: null, after: "Present" })] })));
    const block = lacks.split("\n").slice(lacks.split("\n").indexOf("**Transaction extensions v1: breaking** (Missing → Present)  "));
    assert.deepEqual(block.slice(1, 3), [
      "New in the candidate and its highest: person-origin transactions sign with it from the upgrade on.  ",
      "The SDK's descriptor has no v1.  ",
    ]);
    const misfits = renderMarkdown(
      run(report({ pipelines: [pipeline({ ...added, after: "Partial", candidate: ["A", "B"] })] })),
    );
    assert.ok(misfits.includes("New in the candidate and its highest: person-origin transactions sign with it from the upgrade on.  "));
    assert.ok(misfits.includes("Candidate lacks what the SDK signs with: `C`"));
  });

  it("says when no runtime was upgraded", () => {
    assert.equal(renderMarkdown({ reports: [], unplaced: [], failed: [] }), "### ⚪ SDK compatibility check: no runtime upgraded in this run");
  });

  it("names the chains it could not check, in the headline and under it", () => {
    const markdown = renderMarkdown({ reports: [report({})], unplaced: [], failed: [{ chain: "people", error: "no live runtime" }] });
    assert.deepEqual(markdown.split("\n").slice(0, 4), [
      "### ⚠️ SDK compatibility check: no breaking change for the product-sdk; `people` not checked",
      "",
      "> ⚠️ `people` was not checked: no live runtime",
      "",
    ]);
  });

  it("keeps a breaking headline red when a chain could not be checked", () => {
    const markdown = renderMarkdown({
      reports: [report({ entries: [entry("query:Game.Players", "breaking", "Identical", "Missing")] })],
      unplaced: [],
      failed: [{ chain: "people", error: "no live runtime" }],
    });
    assert.equal(markdown.split("\n")[0], "### 🔴 SDK compatibility check: 1 breaking change for the product-sdk; `people` not checked");
  });

  it("claims no verdict when no chain could be checked", () => {
    const failed = [
      { chain: "people", error: "no descriptor" },
      { chain: "asset-hub", error: "no descriptor" },
    ];
    const markdown = renderMarkdown({ reports: [], unplaced: [], failed });
    assert.equal(markdown.split("\n")[0], "### ⚠️ SDK compatibility check: `people`, `asset-hub` not checked");
  });

  it("puts the warnings under the headline, after the chains it could not check", () => {
    const markdown = renderMarkdown(
      { reports: [report({})], unplaced: [], failed: [{ chain: "people", error: "no live runtime" }] },
      ["relay: the SDK does not read this chain; not checked"],
    );
    assert.deepEqual(markdown.split("\n").slice(1, 5), [
      "",
      "> ⚠️ `people` was not checked: no live runtime",
      "> ⚠️ relay: the SDK does not read this chain; not checked",
      "",
    ]);
  });

  it("keeps the warnings when no runtime was upgraded", () => {
    assert.equal(
      renderMarkdown({ reports: [], unplaced: [], failed: [] }, ["relay: the SDK does not read this chain; not checked"]),
      "### ⚪ SDK compatibility check: no runtime upgraded in this run\n\n> ⚠️ relay: the SDK does not read this chain; not checked",
    );
  });

  it("lists the reads on chains the run does not check", async () => {
    const markdown = renderMarkdown({
      reports: [report({})],
      unplaced: [access("cloud-storage/src/verify.ts", 100, "query:TransactionStorage.Transactions")],
      failed: [],
    });
    assert.ok(markdown.includes("<details><summary>Reads on a chain this run does not check (1)</summary>"));
    assert.ok(markdown.includes("- `query:TransactionStorage.Transactions` at `cloud-storage/src/verify.ts:100`"));
  });
});

describe("toJson", () => {
  it("writes a stable shape, without the internal objects", async () => {
    const json = toJson({
      reports: [
        report({
          entries: [
            entry("tx:Sudo.sudo", "breaking", "Identical", "Partial", {
              change: changed("tx:Sudo.sudo", ["input.call"]),
              accesses: [access("a.ts", 7)],
            }),
          ],
          pipelines: [
            pipeline({
              retypedFromSdk: ["B"],
              change: pipelineChange({
                removed: ["C"],
                retyped: [{ identifier: "B", types: [{ path: "type", status: "changed", before: "u32", after: "u64" }], truncated: false }],
              }),
            }),
          ],
        }),
      ],
      unplaced: [],
      failed: [],
    });
    assert.equal(json.schemaVersion, 1);
    assert.deepEqual(json.summary, {
      breaking: 1,
      lockViolations: 1,
      unknown: 0,
      chains: [{ chain: "individuality", breaking: 1, lockViolations: 1 }],
    });
    assert.equal(json.chains[0]?.extrinsicVersions, null);
    // Its own shape, not the internal object: a field added inside does not reach the artifact.
    const versions = { live: [4, 5], candidate: [5], added: [], removed: [4], internal: true };
    const withVersions = toJson(run(report({ extrinsicVersions: versions })));
    assert.deepEqual(withVersions.chains[0]?.extrinsicVersions, { live: [4, 5], candidate: [5], added: [], removed: [4] });
    assert.deepEqual(json.chains[0]?.entries, [
      {
        selector: "tx:Sudo.sudo",
        verdict: "breaking",
        before: "Identical",
        after: "Partial",
        change: {
          status: "changed",
          types: [{ path: "input.call", status: "added", before: null, after: "u32" }],
          truncated: false,
        },
        direction: "both",
        optional: false,
        placedBy: "chain",
        wraps: [],
        uses: [{ file: "a.ts", line: 7 }],
      },
    ]);
    assert.deepEqual(json.chains[0]?.pipelines[0]?.retypedFromSdk, ["B"]);
    // Changed in place, whatever the verdict; a version the candidate adds is not.
    assert.deepEqual([json.chains[0]?.pipelines[0]?.verdict, json.chains[0]?.pipelines[0]?.lockViolation], ["ok", true]);
    const addsVersion = pipeline({ version: 1, live: null, change: pipelineChange({ version: 1, status: "added", live: null }) });
    assert.deepEqual(
      toJson(run(report({ pipelines: [pipeline({}), addsVersion] }))).chains[0]?.pipelines.map((p) => p.lockViolation),
      [false, false],
    );
    // The lists themselves are the pipeline's live and candidate.
    assert.deepEqual(json.chains[0]?.pipelines[0]?.change, {
      status: "changed",
      added: [],
      removed: ["C"],
      reordered: false,
      retyped: [{ identifier: "B", types: [{ path: "type", status: "changed", before: "u32", after: "u64" }], truncated: false }],
    });
    // Plain data: survives a round trip.
    assert.deepEqual(JSON.parse(JSON.stringify(json)), json);
  });
});

describe("summarize", () => {
  it("counts breaking entries and extension versions, and leaves pre-existing and ok ones out", () => {
    const summary = summarize(
      run(
        report({
          entries: [
            entry("query:Game.Players", "breaking", "Identical", "Missing"),
            entry("query:Game.Scores", "pre-existing", "Partial", "Partial"),
            entry("tx:Game.sign_up", "ok", "Identical", "Identical"),
          ],
          pipelines: [pipeline({ after: "Incompatible", verdict: "breaking" }), pipeline({ version: 1 })],
        }),
      ),
    );
    assert.deepEqual(summary, {
      breaking: 2,
      lockViolations: 0,
      unknown: 0,
      chains: [{ chain: "individuality", breaking: 2, lockViolations: 0 }],
    });
  });

  it("counts a version changed in place apart from breaking, and in both when it also breaks", () => {
    const lists = { live: ["A", "B", "C"], candidate: ["A", "B"] };
    const inPlace = pipelineChange({ ...lists, removed: ["C"] });
    const summary = summarize(
      run(
        report({ pipelines: [pipeline({ ...lists, after: "Incompatible", verdict: "breaking", change: inPlace })] }),
        // The SDK does not sign with this one, so its verdict is ok.
        report({ chain: "assetHub", pipelines: [pipeline({ ...lists, expected: null, change: inPlace })] }),
      ),
    );
    assert.deepEqual([summary.breaking, summary.lockViolations], [1, 2]);
    assert.deepEqual(summary.chains, [
      { chain: "individuality", breaking: 1, lockViolations: 1 },
      { chain: "assetHub", breaking: 0, lockViolations: 1 },
    ]);
  });

  it("leaves a version the candidate adds or removes out of the version lock", () => {
    const added = pipeline({ version: 1, live: null, change: pipelineChange({ version: 1, status: "added", live: null }) });
    const removed = pipeline({ candidate: null, change: pipelineChange({ status: "removed", candidate: null }) });
    assert.equal(summarize(run(report({ pipelines: [removed, added] }))).lockViolations, 0);
  });

  it("counts a chain that could not be checked as unknown, beside the chains that were", () => {
    const summary = summarize({
      reports: [report({ entries: [entry("query:Game.Players", "breaking", "Identical", "Missing")] })],
      unplaced: [],
      failed: [{ chain: "asset-hub", error: "no live runtime" }],
    });
    assert.deepEqual(summary, {
      breaking: 1,
      lockViolations: 0,
      unknown: 1,
      chains: [
        { chain: "individuality", breaking: 1, lockViolations: 0 },
        { chain: "asset-hub", breaking: 0, lockViolations: 0, error: "no live runtime" },
      ],
    });
  });

  it("is zero when no runtime was upgraded", () => {
    assert.deepEqual(summarize(run()), { breaking: 0, lockViolations: 0, unknown: 0, chains: [] });
  });

  it("agrees with the markdown headline", () => {
    const lists = { live: ["A", "B", "C"], candidate: ["A", "B"] };
    const both = run(
      report({
        entries: [entry("query:Game.Players", "breaking", "Identical", "Missing")],
        pipelines: [pipeline({ ...lists, after: "Incompatible", verdict: "breaking", change: pipelineChange({ ...lists, removed: ["C"] }) })],
      }),
      report({ chain: "assetHub", pipelines: [pipeline({ ...lists, expected: null, change: pipelineChange({ ...lists, removed: ["C"] }) })] }),
    );
    const { breaking, lockViolations } = summarize(both);
    assert.equal(
      renderMarkdown(both).split("\n")[0],
      `### 🔴 SDK compatibility check: ${breaking} breaking changes for the product-sdk, ${lockViolations} version-lock violations`,
    );
  });
});

describe("assembleReport", () => {
  const players = entry("query:Game.Players", "ok", "Identical", "Identical").requirement;
  const sudo = entry("tx:Sudo.sudo", "ok", "Identical", "Identical").requirement;
  const checked = (specVersion: number, levels: [Level, Level], pipelines: PipelineCheck[]): RuntimeCheck => ({
    chain: "individuality",
    descriptor: { chain: "paseo-individuality", codeHash: "0x00" },
    runtime: version(specVersion),
    entries: [
      { requirement: players, level: levels[0] },
      { requirement: sudo, level: levels[1] },
    ],
    pipelines,
  });

  const added = pipelineChange({ version: 1, status: "added", live: null, candidate: ["A", "B"], added: ["A", "B"] });

  it("joins both checks, their verdicts and the diff into one chain's report", () => {
    const r = assembleReport(
      checked(1, ["Identical", "Identical"], [{ version: 0, expected: ["A"], actual: ["A"], level: "Identical", retyped: [] }]),
      checked(
        2,
        ["Identical", "Partial"],
        [
          { version: 0, expected: ["A"], actual: ["A"], level: "BackwardsCompatible", retyped: ["A"] },
          { version: 1, expected: null, actual: ["A", "B"], level: "Present", retyped: [] },
        ],
      ),
      {
        chain: "individuality",
        entries: [changed("tx:Sudo.sudo", ["input.call"])],
        pipelines: [added],
        extrinsicVersions: { live: [4, 5], candidate: [5], added: [], removed: [4] },
      },
    );
    assert.deepEqual(r.extrinsicVersions?.removed, [4]);
    assert.deepEqual([r.live.specVersion, r.candidate.specVersion], [1, 2]);
    assert.deepEqual(
      r.entries.map((e) => `${e.requirement.selector} ${e.before}->${e.after} ${e.verdict} [${(e.change?.types ?? []).map((t) => t.path).join()}]`),
      ["query:Game.Players Identical->Identical ok []", "tx:Sudo.sudo Identical->Partial breaking [input.call]"],
    );
    // Lists from each side, D's from either, what the candidate retyped, and what changed.
    assert.deepEqual(r.pipelines, [
      pipeline({ after: "BackwardsCompatible", expected: ["A"], live: ["A"], candidate: ["A"], retypedFromSdk: ["A"] }),
      // New on People, the candidate's highest, and D lacks it: breaking.
      pipeline({ version: 1, before: "Missing", after: "Present", verdict: "breaking", expected: null, live: null, candidate: ["A", "B"], change: added }),
    ]);
  });

  it("refuses a diff of other requirements or another chain: its changes would vanish", () => {
    const live = checked(1, ["Identical", "Identical"], []);
    const assemble = (changes: RuntimeDiff) => () => assembleReport(live, checked(2, ["Identical", "Identical"], []), changes);
    const refused = /the diff is not of the requirements and chain the checks are/;
    const none = { entries: [], pipelines: [], extrinsicVersions: null };
    assert.throws(assemble({ ...none, chain: "assetHub" }), refused);
    assert.throws(assemble({ ...none, chain: "individuality", entries: [changed("query:Game.Rounds", ["output"])] }), refused);
    assert.throws(assemble({ ...none, chain: "individuality", pipelines: [added] }), refused);
  });
});

// Fixture setup: see Testing in sdk-compat/README.md.

const FIXTURES = path.join(import.meta.dirname, "..", "..", "fixtures");
const skip = fs.existsSync(FIXTURES) ? false : "fixtures/ not downloaded";

const assembleFixtureReport = (requirements: Requirements, live: Runtime, candidate: Runtime): Report =>
  assembleReport(check(requirements, live), check(requirements, candidate), diff(requirements, live, candidate));

describe("assembleReport on the fixtures", { skip }, () => {
  type Chain = "individuality" | "assetHub";
  const WASM: Record<Chain, string> = {
    individuality: "next_people_paseo_runtime.compact.compressed.wasm",
    assetHub: "next_asset_hub_paseo_runtime.compact.compressed.wasm",
  };
  const DESCRIPTOR: Record<Chain, string> = { individuality: "paseo-individuality", assetHub: "paseo-asset-hub" };
  const packagesOf = (sdk: string) => path.join(FIXTURES, `product-sdk-${sdk}`, "product-sdk", "packages");

  // Loading a runtime runs its wasm; do each once.
  const runtimes = new Map<string, Runtime>();
  const runtime = (release: string, chain: Chain): Runtime => {
    const key = `${release} ${chain}`;
    const known = runtimes.get(key);
    if (known) return known;
    const loaded = new Runtime(fs.readFileSync(path.join(FIXTURES, `runtime-${release}`, WASM[chain])));
    runtimes.set(key, loaded);
    return loaded;
  };

  /** One chain's requirements for an SDK version. */
  const requirementsOf = async (sdk: string, chain: Chain, runtimeAccesses: RuntimeAccesses): Promise<Requirements> => {
    const descriptor = await SdkDescriptor.load(path.join(packagesOf(sdk), "descriptors", "chains", DESCRIPTOR[chain]));
    const [requirements] = buildRequirements({ [chain]: descriptor }, runtimeAccesses).chains;
    assert.ok(requirements);
    return requirements;
  };

  /** One chain's report for an SDK version and an upgrade, by default People from v0.3.1 to v0.3.4. */
  const fixtureReport = async (
    sdk: string,
    { live = "0.3.1", candidate = "0.3.4", chain = "individuality" as Chain, runtimeAccesses = RuntimeAccesses.scan(packagesOf(sdk)) } = {},
  ): Promise<Report> => assembleFixtureReport(await requirementsOf(sdk, chain, runtimeAccesses), runtime(live, chain), runtime(candidate, chain));
  const notOk = (r: Report) =>
    r.entries.filter((e) => e.verdict !== "ok").map((e) => `${e.verdict} ${e.requirement.selector} ${e.before}->${e.after}`);
  const breaking = (r: Report) => [
    ...r.entries
      .filter((e) => e.verdict === "breaking")
      .map((e) => {
        const at = e.change?.status === "changed" ? e.change.types.map((t) => t.path.split(".").slice(0, 2).join(".")) : [];
        return `${e.requirement.selector} ${e.before}->${e.after} ${[...new Set(at)].join(",")}`.trim();
      }),
    ...r.pipelines.filter((p) => p.verdict === "breaking").map((p) => `pipeline v${p.version} ${p.before}->${p.after}`),
  ];
  const pipelines = (r: Report) => r.pipelines.map((p) => `v${p.version} ${p.verdict} ${p.before}->${p.after}`);

  it("finds nothing breaking for the SDK generated from the candidate", async () => {
    const r = await fixtureReport("0.42.0");
    assert.deepEqual(pipelines(r), ["v0 ok Incompatible->Identical", "v1 ok Missing->Identical"]);
    // Read by the SDK as a fallback for older runtimes; neither runtime has it.
    assert.deepEqual(notOk(r), ["pre-existing constants:Score.Suffix Missing->Missing"]);
  });

  // The same upgrade: nothing breaks that SDK, but v0 lost the person extensions in place (v1 has them now).
  it("reports v0 changed in place, even for the SDK generated from the candidate", async () => {
    const violated = (r: Report) => r.pipelines.filter((p) => violatesVersionLock(p.change)).map((p) => `v${p.version} ${p.verdict}`);
    const r = await fixtureReport("0.42.0");
    assert.deepEqual(breaking(r), []);
    assert.deepEqual(violated(r), ["v0 ok"]);
    const lines = renderMarkdown({ reports: [r], unplaced: [], failed: [] }).split("\n");
    assert.equal(lines[0], "### 🔴 SDK compatibility check: 1 version-lock violation");
    assert.ok(lines.includes("**Transaction extensions v0: changed in place** (existing versions must stay unchanged)  "));
    assert.ok(lines.includes("Adds `CheckMetadataHash`  "));
    // The next upgrade leaves both versions as they are.
    assert.deepEqual(violated(await fixtureReport("0.42.0", { live: "0.3.4", candidate: "nightly-3004007" })), []);
  });

  // Demo 1, the gate's case: the next runtime drops a constant the current SDK reads.
  it("breaks the current SDK on the nightly: a constant it reads is gone (Rule 1)", async () => {
    const r = await fixtureReport("0.42.0", { live: "0.3.4", candidate: "nightly-3004007" });
    assert.deepEqual(breaking(r), ["constants:Game.airdrop_event_id_base Identical->Missing"]);
    const gone = r.entries.find((e) => e.requirement.selector === "constants:Game.airdrop_event_id_base");
    assert.deepEqual(
      gone?.requirement.accesses.map((access) => `${access.file}:${access.line}`),
      [
        "individuality/src/airdrop-read.ts:292",
        "individuality/src/airdrop-read.ts:318",
        "individuality/src/prize-status.ts:132",
        "individuality/src/signup.ts:290",
      ],
    );
  });

  // Demo 2: an SDK whose descriptors still match v0.3.1.
  it("breaks SDK 0.28.0 on People: the extension move (Rule 3)", async () => {
    const r = await fixtureReport("0.28.0");
    // Not `tx:Sudo.sudo`: two calls changed, but those are not what the SDK wraps in it.
    assert.deepEqual(breaking(r), ["pipeline v0 Identical->Partial"]);
    // v0 drops extensions the SDK signs with: Partial, as the SDK may still pass values for them.
    // v1 is the candidate's new highest, which this SDK's D lacks: graded against D's v0, it only adds
    // CheckMetadataHash. This SDK in fact refuses any version but v0, which is not modelled.
    assert.deepEqual(pipelines(r), ["v0 breaking Identical->Partial", "v1 ok Missing->BackwardsCompatible"]);
    assert.deepEqual(r.pipelines[1]?.expected, r.pipelines[0]?.expected);
  });

  it("breaks SDK 0.28.0 on Asset Hub: a runtime API result that no longer always decodes (Rule 2)", async () => {
    assert.deepEqual(breaking(await fixtureReport("0.28.0", { chain: "assetHub" })), [
      "apis:ReviveApi.call Identical->Partial output.result",
      "pipeline v0 Identical->Partial",
    ]);
  });

  it("names the runtimes and D in the report", async () => {
    const r = await fixtureReport("0.42.0");
    assert.equal(r.chain, "individuality");
    assert.deepEqual([r.live.specVersion, r.candidate.specVersion], [3001000, 3004000]);
    assert.equal(r.descriptor.codeHash, r.candidate.codeHash);
  });

  it("finds nothing breaking when live and candidate are the same runtime", async () => {
    const r = await fixtureReport("0.28.0", { live: "0.3.4", candidate: "0.3.4" });
    assert.ok([...r.entries, ...r.pipelines].every((finding) => finding.verdict !== "breaking"));
  });
});

describe("renderMarkdown on demo 1", { skip }, () => {
  it("renders the current SDK breaking on the nightly", async () => {
    const packages = path.join(FIXTURES, "product-sdk-0.42.0", "product-sdk", "packages");
    const descriptor = await SdkDescriptor.load(path.join(packages, "descriptors", "chains", "paseo-individuality"));
    const set = buildRequirements({ individuality: descriptor }, RuntimeAccesses.scan(packages));
    const wasm = (release: string) =>
      new Runtime(fs.readFileSync(path.join(FIXTURES, `runtime-${release}`, "next_people_paseo_runtime.compact.compressed.wasm")));
    const [requirements] = set.chains;
    assert.ok(requirements);
    const markdown = renderMarkdown({
      reports: [assembleFixtureReport(requirements, wasm("0.3.4"), wasm("nightly-3004007"))],
      unplaced: [],
      failed: [],
    });
    assert.equal(
      markdown,
      [
        "### 🔴 SDK compatibility check: 1 breaking change for the product-sdk",
        "",
        "| Chain | Runtime (live → candidate) | 🔴 Breaking | 🔴 Version lock | 🟡 Pre-existing | 🟢 OK |",
        "|---|---|---|---|---|---|",
        "| People | 3004000 → 3004007 | 1 | 0 | 1 | 52 |",
        "",
        "#### People: 1 breaking",
        "",
        "| Entry | Live → candidate | Read at |",
        "|---|---|---|",
        "| `constants:Game.airdrop_event_id_base` | Identical → **Missing** | `individuality/src/airdrop-read.ts:292`, `:318`, `individuality/src/prize-status.ts:132`, `individuality/src/signup.ts:290` |",
        "",
        "<details><summary>🟡 Pre-existing (1): broken on live already, not caused by this upgrade</summary>",
        "",
        "| Entry | Live → candidate | Read at |",
        "|---|---|---|",
        "| `constants:Score.Suffix` | Missing → Missing | `individuality/src/rings.ts:297` |",
        "</details>",
        "",
        "<details><summary>What changed between live and candidate (2 entries)</summary>",
        "",
        "| Entry / extension | Where | Live | Candidate |",
        "|---|---|---|---|",
        "| 🔴 `constants:Game.airdrop_event_id_base` (removed) | `output` | `[u8; 27]` | — |",
        "| 🟢 `query:Score.Participants` | `output.attended_games_while_recognized` | — | `u32` |",
        "</details>",
        "",
        "<sub>D: `paseo-individuality` from `0x69e7…7871` · `?` read with `?.` · `†` chain inferred from the pallet · `‡` chain of the calls it wraps</sub>",
      ].join("\n"),
    );
  });
});
