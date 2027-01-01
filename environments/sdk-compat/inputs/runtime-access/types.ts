import type { ChainKey, Selector } from "../../model/types.ts";

/**
 * What the scanner found when it followed one argument field back to its sources.
 * For `api.tx.Utility.batch_all({ calls })`, this answers "What can end up in the batch?"
 */
export interface TraceResult {
  /** The runtime calls that may reach this field, each linked to its source location. */
  calls: RuntimeAccess[];

  /**
   * Could the scanner account for every possible source of calls in this file?
   * If an imported helper can add to the list, we keep the calls we found and
   * set `complete` to false. There may be others.
   */
  complete: boolean;
}

/**
 * The calls a transaction may contain, grouped by the field that supplies them.
 * A key is either a field name from the builder's first argument or `"*"` for
 * the whole argument. The key tells us what we traced. {@link TraceResult.complete}
 * tells us whether we could follow it all the way.
 *
 * @example A named field
 * ```ts
 * const tx = api.tx.System.remark({ remark: "hello" });
 * api.tx.Sudo.sudo({ call: tx.decodedCall });
 * ```
 * On the `sudo` access, `wraps.call` is the trace for the field named `call`.
 * Its `calls` list contains the access to `System.remark`.
 * On the `remark` access, `wraps` is `{}`. The SDK built a transaction, but
 * the only field was a plain string. We omit fields known to contain no calls.
 *
 * @example The whole argument
 * ```ts
 * const args = { call: tx.decodedCall };
 * api.tx.Sudo.sudo(args);
 * ```
 * The builder receives `args` without any field names at the call site.
 * Using the same `tx` as above, `wraps["*"]` still points to `System.remark`
 * and `complete` is true. We also trace the whole argument for `sudo({ ...args })`.
 *
 * @example The builder is passed to other code
 * ```ts
 * submit(api.tx.Sudo.sudo);
 * ```
 * We cannot see what arguments `submit` might give `sudo`. Here `wraps["*"]`
 * is `{ calls: [], complete: false }`. The empty list means we found no calls.
 * The flag tells the checker there could still be some.
 */
export type WrappedCalls = Record<string, TraceResult>;

/** One place in the SDK source code that accesses a runtime API. */
export interface RuntimeAccess {
  /** The runtime entry, e.g. `tx:Game.report` for `chain.individuality.tx.Game.report(args)`. */
  selector: Selector;

  /** The chain named in the source, e.g. `individuality`, or null if we cannot identify it. */
  chain: ChainKey | null;

  /** Whether the pallet or entry uses optional chaining, as in `api.tx.Sudo?.sudo`. */
  optional: boolean;

  /** Path relative to the scan root, prefixed with the package name when scanning multiple roots. */
  file: string;

  /** Line where the access starts, counting from 1. */
  line: number;

  /**
   * Which calls can this transaction wrap? See {@link WrappedCalls} for examples.
   *
   * - `undefined` means there is no transaction to trace at this access.
   *   For example, `if (!api.tx.Sudo?.sudo)` only checks whether the builder exists.
   * - `{}` means the SDK called the builder and we found no inner calls or unknown inputs.
   * - An entry such as `wraps.call` or `wraps["*"]` holds the result of tracing
   *   a named field or the whole argument, even when the result is incomplete.
   */
  wraps?: WrappedCalls;
}
