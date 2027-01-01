import type { TraceResult } from "../types.ts";
import type { Trace } from "./types.ts";

export const UNKNOWN: Trace = { calls: [], complete: false, changeable: false };

/** Keep each call once. If any source is unknown, the combined trace is incomplete. */
export function combine(results: TraceResult[]): TraceResult {
  return {
    calls: [...new Set(results.flatMap((result) => result.calls))],
    complete: results.every((result) => result.complete),
  };
}
