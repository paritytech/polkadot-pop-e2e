import { argumentFields, isHandedOn, transactionFor } from "./builders.ts";
import FieldTracer from "./FieldTracer.ts";
import FunctionResolver from "./FunctionResolver.ts";
import { combine, UNKNOWN } from "./results.ts";
import type { Found } from "./types.ts";
import WriteTracker from "./WriteTracker.ts";

/**
 * Set `wraps` on each transaction the SDK builds, grouped by argument field.
 * For `Sudo.sudo({ call: tx.decodedCall })`, link `call` to the builder that produced `tx`
 * so the chain check can place both transactions on the same chain.
 */
export function recordWraps(found: Found): void {
  if (found.builders.size === 0) return;

  const writes = new WriteTracker(found);
  const functions = new FunctionResolver(found, writes);
  const context = { found, writes, functions };

  for (const call of found.functionCalls) {
    const transaction = transactionFor(call, found, writes);
    if (!transaction) continue;

    const wraps = (transaction.wraps ??= {});
    for (const [field, value] of argumentFields(call.arguments[0])) {
      const result = FieldTracer.trace(value, context);
      if (result.complete && result.calls.length === 0) continue;

      // A builder saved in a variable can be called more than once.
      const previous = wraps[field];
      wraps[field] = previous ? combine([previous, result]) : result;
    }
  }

  // A builder that is handed on gets called where this file does not show it.
  for (const [builder, transaction] of found.builders) {
    if (!isHandedOn(builder, found, writes)) continue;
    const wraps = (transaction.wraps ??= {});
    wraps["*"] = combine([wraps["*"] ?? UNKNOWN, UNKNOWN]);
  }
}
