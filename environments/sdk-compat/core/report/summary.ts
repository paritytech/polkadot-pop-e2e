// A run's totals, for the gate job that adds them up over every candidate.

import { violatesVersionLock } from "../regression/index.ts";
import type { Run } from "./types.ts";

export interface ChainSummary {
  chain: string;
  breaking: number;
  lockViolations: number;
  /** Why the chain could not be checked. Then nothing on it was counted. */
  error?: string;
}

export interface Summary {
  /** Entries and extension versions with a `breaking` verdict. */
  breaking: number;
  /** Extension versions changed in place, whatever their verdict. One that also breaks counts in both. */
  lockViolations: number;
  /** Chains that could not be checked. */
  unknown: number;
  chains: ChainSummary[];
}

export default function summarize(run: Run): Summary {
  const chains: ChainSummary[] = [
    ...run.reports.map((report) => ({
      chain: report.chain,
      breaking: [...report.entries, ...report.pipelines].filter((finding) => finding.verdict === "breaking").length,
      lockViolations: report.pipelines.filter((pipeline) => violatesVersionLock(pipeline.change)).length,
    })),
    ...run.failed.map(({ chain, error }) => ({ chain, breaking: 0, lockViolations: 0, error })),
  ];
  const total = (count: "breaking" | "lockViolations") => chains.reduce((sum, chain) => sum + chain[count], 0);
  return { breaking: total("breaking"), lockViolations: total("lockViolations"), unknown: run.failed.length, chains };
}
