// A run as JSON for the artifact: a stable shape of its own, so internal types can change
// without changing what readers of the artifact get. Shapes and descriptors stay out.
//
// Per chain, two comparisons: D (the SDK's descriptor) against each runtime, which the
// verdicts come from, and live (A) against the candidate (A'), under `change`.
// - `entries[]`: each entry the SDK uses. `before` and `after`: D against A and A'.
//   `change`: how A and A' differ in it, or null: `status` and, where its types differ,
//   `types[]` (`path`, `status`, `before`, `after`), up to 100 for its input and 100 for its
//   output; `truncated` when there were more. Entry paths start with `input` or `output`.
//   `placedBy`: how its chain was found. `wraps`: the calls the SDK passes inside it.
// - `pipelines[]`: each transaction extension version, graded the same way, with the
//   identifier lists `expected` (D's), `live` and `candidate`. `retypedFromSdk`: identifiers
//   whose types on A' are not Identical to D's. `change`: A against A', or null: the
//   identifiers `added`, `removed` and `reordered`, and in `retyped[]` the extensions whose
//   types differ, with their `types[]` as an entry's. `lockViolation`: A and A' both have
//   the version and it differs (`change.status` is `changed`), whatever its `verdict`.
// - `extrinsicVersions`: the versions A and A' accept when they differ, ungraded; else null.
// Empty `pipelines` and a null `extrinsicVersions` also mean the SDK uses no transactions there.
// `summary` has the run's totals, which the gate adds up over every candidate (summary.ts).

import type { EntryChange, PipelineChange, TypeChange } from "../diff/types.ts";
import { violatesVersionLock } from "../regression/index.ts";
import type { RuntimeAccess } from "../../inputs/runtime-access/types.ts";
import summarize from "./summary.ts";
import type { Run } from "./types.ts";

export const SCHEMA_VERSION = 1;

const access = ({ selector, chain, optional, file, line }: RuntimeAccess) => ({
  selector,
  chain,
  optional,
  file,
  line,
});

const types = (list: TypeChange[]) => list.map(({ path, status, before, after }) => ({ path, status, before, after }));

/** The calls found inside these calls' arguments, each once. */
const wrapped = (accesses: RuntimeAccess[]): string[] =>
  [...new Set(accesses.flatMap(({ wraps = {} }) => Object.values(wraps).flatMap(({ calls }) => calls.map((call) => call.selector))))].sort();

const entryChange = (change: EntryChange | null) =>
  change && { status: change.status, types: types(change.types), truncated: change.truncated };

/** The lists themselves are the pipeline's `live` and `candidate`. */
const pipelineChange = (change: PipelineChange | null) =>
  change && {
    status: change.status,
    added: change.added,
    removed: change.removed,
    reordered: change.reordered,
    retyped: change.retyped.map((extension) => ({
      identifier: extension.identifier,
      types: types(extension.types),
      truncated: extension.truncated,
    })),
  };

export default function toJson(run: Run) {
  return {
    schemaVersion: SCHEMA_VERSION,
    summary: summarize(run),
    chains: run.reports.map((report) => ({
      chain: report.chain,
      descriptor: report.descriptor,
      live: report.live,
      candidate: report.candidate,
      entries: report.entries.map(({ requirement, before, after, verdict, change }) => ({
        selector: requirement.selector,
        verdict,
        before,
        after,
        change: entryChange(change),
        direction: requirement.direction,
        optional: requirement.optional,
        placedBy: requirement.placedBy,
        wraps: wrapped(requirement.accesses),
        uses: requirement.accesses.map(({ file, line }) => ({ file, line })),
      })),
      pipelines: report.pipelines.map(({ version, verdict, before, after, expected, live, candidate, retypedFromSdk, change }) => ({
        version,
        verdict,
        lockViolation: violatesVersionLock(change),
        before,
        after,
        expected,
        live,
        candidate,
        retypedFromSdk,
        change: pipelineChange(change),
      })),
      extrinsicVersions: report.extrinsicVersions && {
        live: report.extrinsicVersions.live,
        candidate: report.extrinsicVersions.candidate,
        added: report.extrinsicVersions.added,
        removed: report.extrinsicVersions.removed,
      },
    })),
    unplaced: run.unplaced.map(access),
    failed: run.failed,
  };
}
