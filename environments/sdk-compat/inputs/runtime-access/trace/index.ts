import { argumentFields, isHandedOn, transactionFor } from "./builders.ts";
import FieldTracer, { combine, UNKNOWN } from "./field-tracer.ts";
import type { Found } from "./types.ts";

/**
 * Set `wraps` on each transaction the SDK builds, grouped by argument field.
 * For `Sudo.sudo({ call: tx.decodedCall })`, link `call` to the builder that produced `tx`
 * so the chain check can place both transactions on the same chain.
 */
export function recordWraps(found: Found): void {
  for (const call of found.calls) {
    const transaction = transactionFor(call, found);
    if (!transaction) continue;

    const wraps = (transaction.wraps ??= {});
    for (const [field, value] of argumentFields(call.arguments[0])) {
      const result = FieldTracer.trace(value, found);
      if (result.complete && result.calls.length === 0) continue;

      // A builder saved in a variable can be called more than once.
      const previous = wraps[field];
      wraps[field] = previous ? combine([previous, result]) : result;
    }
  }

  // A builder that is handed on gets called where this file does not show it.
  for (const [builder, transaction] of found.builders) {
    if (!isHandedOn(builder, found)) continue;
    const wraps = (transaction.wraps ??= {});
    wraps["*"] = combine([wraps["*"] ?? UNKNOWN, UNKNOWN]);
  }
}
