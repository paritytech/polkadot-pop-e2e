// regression(onLive, onCandidate): what upgrading a chain from live (A) to the candidate
// (A') does to the SDK, from the same requirements checked against each. It compares
// levels only; where the runtime's types changed is diff's. The version lock is the one
// rule here about the runtimes themselves: it reads diff's change, not a level.

import { SIGNS_WITH_HIGHEST } from "../check/pipeline.ts";
import type { RuntimeCheck } from "../check/types.ts";
import type { PipelineChange } from "../diff/types.ts";
import { RANK } from "../level.ts";
import type { Level } from "../../model/types.ts";
import type { EntryVerdict, PipelineVerdict, Regression, Verdict } from "./types.ts";

/**
 * The Partial policy: the candidate breaks an entry when it fits worse than live did
 * and below BackwardsCompatible. An entry that already did not fit on live is
 * pre-existing: this upgrade did not cause it. A read written with `?.` gets no pass:
 * polkadot-api's typed API is a Proxy, so `api.query.X?.Y` is always defined, and a
 * call to an entry the runtime lacks throws.
 */
export function verdict(before: Level, after: Level): Verdict {
  if (RANK[after] >= RANK.BackwardsCompatible) return "ok";
  return RANK[after] < RANK[before] ? "breaking" : "pre-existing";
}

/**
 * The version lock: an extension version both runtimes have must stay as it is, so that
 * clients can keep using it; a format that has to change gets a new version. Any change to
 * the version's extension list or to their types violates it, whatever the SDK expects of
 * that version. A version the candidate adds or removes does not.
 * `change`: diff's for that version; null when both runtimes have it alike.
 */
export const violatesVersionLock = (change: PipelineChange | null): boolean => change?.status === "changed";

const mismatch = () => new Error("live and the candidate were checked against different requirements");

/** `onLive`: R checked against live. `onCandidate`: the same R checked against the candidate. */
export default function regression(onLive: RuntimeCheck, onCandidate: RuntimeCheck): Regression {
  if (onLive.chain !== onCandidate.chain || onLive.entries.length !== onCandidate.entries.length) throw mismatch();
  const entries = onLive.entries.map(({ requirement, level: before }, index): EntryVerdict => {
    const candidateEntry = onCandidate.entries[index];
    if (candidateEntry?.requirement.selector !== requirement.selector) throw mismatch();
    const after = candidateEntry.level;
    return { requirement, before, after, verdict: verdict(before, after) };
  });

  const versions = [...new Set([...onLive.pipelines, ...onCandidate.pipelines].map((pipeline) => pipeline.version))];
  // On People, person-origin transactions sign with the runtime's highest version, D's or not: encodingPipelineVersion in
  // fixtures/product-sdk-0.42.0/product-sdk/packages/individuality/src/as-person-codec.ts returns Math.max(...declared).
  const highest = SIGNS_WITH_HIGHEST.has(onLive.chain)
    ? Math.max(...onCandidate.pipelines.filter((pipeline) => pipeline.actual).map((pipeline) => pipeline.version))
    : null;
  const pipelines = versions
    .sort((a, b) => a - b)
    .map((version): PipelineVerdict => {
      const livePipeline = onLive.pipelines.find((pipeline) => pipeline.version === version);
      const candidatePipeline = onCandidate.pipelines.find((pipeline) => pipeline.version === version);
      // check grades every version D or its own runtime has, so a version one check lacks
      // is on neither: Missing there, as pipelineLevel grades it.
      const before = livePipeline?.level ?? "Missing";
      const after = candidatePipeline?.level ?? "Missing";
      // The candidate's new highest version: person-origin transactions use it from the upgrade on.
      // Breaking unless check found a list of D's to grade it against, and it fits.
      if (version === highest && !livePipeline?.actual) {
        const fits = Boolean(candidatePipeline?.expected) && RANK[after] >= RANK.BackwardsCompatible;
        return { version, before, after, verdict: fits ? "ok" : "breaking" };
      }
      // Any other version D lacks: nothing this upgrade breaks.
      const signed = [livePipeline, candidatePipeline].some((pipeline) => pipeline?.expected);
      return { version, before, after, verdict: signed ? verdict(before, after) : "ok" };
    });

  return { entries, pipelines };
}
