import * as ts from "typescript/ast";
import type { Symbol } from "typescript/sync";
import type { TraceResult } from "../types.ts";
import {
  declarationsOf,
  hasExportKeyword,
  isDeclaredElsewhere,
  isFunctionLiteral,
  isOnlyTested,
  isThis,
  outermost,
  propertyValue,
  singleDeclaration,
  unwrap,
  variableSymbol,
  wholeAccess,
} from "./ast.ts";
import { goesIntoBuiltCall, transactionFor } from "./builders.ts";
import type FunctionResolver from "./FunctionResolver.ts";
import { combine, UNKNOWN } from "./results.ts";
import type { Found, Trace } from "./types.ts";
import type WriteTracker from "./WriteTracker.ts";

/** Shared across every field traced in one source file. */
interface TraceContext {
  readonly found: Found;
  readonly functions: FunctionResolver;
  readonly writes: WriteTracker;
}

const MAX_DEPTH = 12;

const NO_CALLS: Trace = { calls: [], complete: true, changeable: false };

type Follow = (source: ts.Expression | undefined) => Trace;

/** A list or object can be changed through any name that holds it or any call that returns it. */
type PendingCheck =
  | { kind: "variable"; symbol: Symbol }
  | { kind: "helper"; helper: ts.FunctionLikeDeclaration };

/**
 * Trace one argument field at a time. For `batch({ calls })`, first work backward from
 * `calls` to its sources. Then follow uses of the list forward, for example into
 * `add(calls)`. A write like `list.push(tx)` there starts a backward trace of `tx`.
 * Keep all the calls we find even if some sources or uses are unknown.
 */
export default class FieldTracer {
  readonly #context: TraceContext;
  // Each visited expression remembers whether it gave a list or object.
  readonly #visited = new Map<ts.Expression, boolean>();
  readonly #checks = new Map<Symbol | ts.FunctionLikeDeclaration, PendingCheck>();
  readonly #aliasWrites: Trace[] = [];

  private constructor(context: TraceContext) {
    this.#context = context;
  }

  static trace(field: ts.Expression, context: TraceContext): TraceResult {
    const tracer = new FieldTracer(context);
    const initial = tracer.#traceBackward(field);
    const allUsesKnown = tracer.#followMutableUses();
    const { calls, complete: allSourcesKnown } = combine([initial, ...tracer.#aliasWrites]);
    return { calls, complete: allSourcesKnown && allUsesKnown };
  }

  /** Visit each expression once per field to avoid cycles. */
  #traceBackward(expression: ts.Expression | undefined, depth = 0): Trace {
    if (!expression || depth > MAX_DEPTH) return UNKNOWN;
    const value = unwrap(expression);

    // Its calls are counted already. Whether it is a list still matters to the name that reaches it now.
    const seen = this.#visited.get(value);
    if (seen !== undefined) return seen ? asChangeable(NO_CALLS) : NO_CALLS;
    this.#visited.set(value, false);

    const trace = this.#traceValue(value, (source) => this.#traceBackward(source, depth + 1));
    this.#visited.set(value, trace.changeable);
    return trace;
  }

  /** Trace an expression by its kind, and note the names and helpers that give a list or object. */
  #traceValue(value: ts.Expression, follow: Follow): Trace {
    if (ts.isCallExpression(value)) return this.#traceCall(value, follow);
    if (ts.isIdentifier(value)) return this.#traceName(value, follow);
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) return follow(value.expression);
    if (ts.isAwaitExpression(value) || ts.isSpreadElement(value)) return follow(value.expression);

    if (ts.isConditionalExpression(value)) return merge([follow(value.whenTrue), follow(value.whenFalse)]);
    if (ts.isBinaryExpression(value)) return traceBinary(value, follow);
    if (ts.isArrayLiteralExpression(value)) return asChangeable(merge(value.elements.map(follow)));
    if (ts.isObjectLiteralExpression(value)) {
      return asChangeable(merge(value.properties.map((prop) => follow(propertyValue(prop)))));
    }

    if (ts.isLiteralExpression(value) || ts.isTemplateExpression(value)) return NO_CALLS;
    if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind)) {
      return NO_CALLS;
    }
    return UNKNOWN;
  }

  /** Stop at a transaction builder or follow what a local helper returns. */
  #traceCall(call: ts.CallExpression, follow: Follow): Trace {
    const { found, functions, writes } = this.#context;
    const transaction = transactionFor(call, found, writes);
    // A built call is not changed after it is built.
    if (transaction) return { calls: [transaction], complete: true, changeable: false };

    const traceReturns = (fn: ts.FunctionLikeDeclaration) => traceSources(functions.returnValuesOf(fn), follow);
    const callee = unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || isThis(callee.expression)) {
      const helper = functions.helperOf(call);
      if (!helper) return UNKNOWN;
      const trace = traceReturns(helper);
      if (trace.changeable) this.#checks.set(helper, { kind: "helper", helper });
      return trace;
    }

    // For methods like `map` and `concat`, trace both the list and the arguments.
    const inputs = call.arguments.map((arg) => (isFunctionLiteral(arg) ? traceReturns(arg) : follow(arg)));
    return asChangeable(merge([follow(callee.expression), ...inputs]));
  }

  /** Trace a variable or parameter to its initial value, defaults and later writes. */
  #traceName(name: ts.Identifier, follow: Follow): Trace {
    if (name.text === "undefined") return NO_CALLS;
    const { found, functions, writes } = this.#context;
    const symbol = variableSymbol(name, found.checker);
    let declaration: ts.Node | undefined = singleDeclaration(symbol);
    if (!symbol || !declaration) return UNKNOWN;

    // Keep the original symbol for writes to `call` in `let { call = fallback } = options`.
    const defaults: ts.Expression[] = [];
    while (ts.isBindingElement(declaration)) {
      if (declaration.initializer) defaults.push(declaration.initializer);
      declaration = declaration.parent.parent;
    }

    const sources: Trace[] = [];
    if (ts.isParameterDeclaration(declaration)) {
      sources.push(traceSources(functions.argumentsFor(declaration), follow));
    } else if (ts.isVariableDeclaration(declaration)) {
      if (ts.isCatchClause(declaration.parent) || isDeclaredElsewhere(declaration)) return UNKNOWN;
      const loop = declaration.parent.parent;
      if (ts.isForOfStatement(loop)) sources.push(follow(loop.expression));
    } else {
      return UNKNOWN;
    }

    if (declaration.initializer) sources.push(follow(declaration.initializer));
    sources.push(...defaults.map(follow));
    for (const value of writes.valuesFor(symbol)) sources.push(follow(value));
    const trace = merge(sources);
    if (trace.changeable) this.#checks.set(symbol, { kind: "variable", symbol });
    return trace;
  }

  /** Each name or helper is checked once. The loop also visits checks added while following a use. */
  #followMutableUses(): boolean {
    let complete = true;
    for (const check of this.#checks.values()) {
      const known =
        check.kind === "variable" ? this.#followVariableUses(check.symbol) : this.#followHelperCalls(check.helper);
      if (!known) complete = false;
    }
    return complete;
  }

  /** Writes to this variable have already been traced. Follow all its other uses. */
  #followVariableUses(symbol: Symbol): boolean {
    const { found, writes } = this.#context;
    const declarations = declarationsOf(symbol);
    // Another file can add to a list that is exported or declared elsewhere.
    const isShared = (declaration: ts.Declaration): boolean =>
      hasExportKeyword(declaration) || (ts.isVariableDeclaration(declaration) && isDeclaredElsewhere(declaration));
    if (declarations.some(isShared)) return false;
    const declared = new Set<ts.Node | undefined>(declarations.map((declaration) => ts.getNameOfDeclaration(declaration)));

    let complete = true;
    for (const node of found.references) {
      if (!ts.isIdentifier(node) || node.text !== symbol.name || declared.has(node)) continue;
      if (variableSymbol(node, found.checker) !== symbol) continue;
      // A mutation can give back the list or part of it. Check whether that result escapes.
      const write = writes.writeAt(node);
      if (write && (!write.returnedReference || this.#isOnlyRead(write.returnedReference))) continue;
      if (!this.#followUse(node)) complete = false;
    }
    return complete;
  }

  /** Each caller gets the returned list or object, as in `const more = pending()`. */
  #followHelperCalls(helper: ts.FunctionLikeDeclaration): boolean {
    const callers = this.#context.functions.callersOf(helper);
    if (callers.length === 0) return false;

    let complete = true;
    for (const call of callers) {
      if (!this.#followUse(call)) complete = false;
    }
    return complete;
  }

  /** Follow a use to its next name or caller. Return false when the value escapes the trace. */
  #followUse(place: ts.Expression): boolean {
    const { functions, writes } = this.#context;
    if (this.#visited.has(place) || this.#isOnlyRead(place)) return true;
    const value = outermost(place);
    const { parent } = value;
    if (ts.isAwaitExpression(parent)) return this.#followUse(parent);
    if (ts.isVariableDeclaration(parent) && parent.initializer === value) return this.#followAlias(parent.name);
    // An assignment like `more = calls` gives the list a name and is itself a value.
    if (ts.isBinaryExpression(parent) && writes.isAssignmentSource(value)) {
      return this.#followAlias(unwrap(parent.left)) && this.#followUse(parent);
    }
    if (ts.isCallExpression(parent)) {
      const parameter = functions.parameterFor(value, parent);
      return parameter !== undefined && this.#followAlias(parameter.name);
    }
    const helper = functions.returnedBy(value);
    if (!helper) return false;
    this.#checks.set(helper, { kind: "helper", helper });
    return true;
  }

  /** Testing a value or passing it to a transaction builder only reads it. */
  #isOnlyRead(expression: ts.Expression): boolean {
    const { found, writes } = this.#context;
    const value = outermost(wholeAccess(expression));
    return isOnlyTested(value) || goesIntoBuiltCall(value, found, writes);
  }

  /** Trace writes through a new name, then follow uses of that name too. */
  #followAlias(name: ts.Node): boolean {
    if (!ts.isIdentifier(name)) return false;
    const { found, writes } = this.#context;
    const symbol = variableSymbol(name, found.checker);
    if (!symbol) return false;
    if (this.#checks.has(symbol)) return true;

    for (const source of writes.valuesFor(symbol)) {
      this.#aliasWrites.push(this.#traceBackward(source));
    }
    this.#checks.set(symbol, { kind: "variable", symbol });
    return true;
  }
}

/** Combine traces in progress. The value is changeable if any source is. */
function merge(results: Trace[]): Trace {
  return { ...combine(results), changeable: results.some((result) => result.changeable) };
}

/** Mark a list or object: `[a, b]`, `{ call }` or what `list.map(...)` gives. */
function asChangeable(trace: Trace): Trace {
  return { ...trace, changeable: true };
}

/**
 * Trace whichever side can supply the result. For `a ?? b` and `a ??= b`, either side can.
 * `(kept = list)` gives the list a second name, so what `kept` is given counts too.
 */
function traceBinary(value: ts.BinaryExpression, follow: Follow): Trace {
  const operator = value.operatorToken.getText();
  const eitherSide = ["??", "||", "&&", "??=", "||=", "&&=", "="];
  if (eitherSide.includes(operator)) return merge([follow(value.left), follow(value.right)]);
  if (operator === ",") return follow(value.right);
  return NO_CALLS;
}

/** Missing sources make the trace incomplete. A known empty list contributes no calls. */
function traceSources(sources: readonly ts.Expression[] | undefined, follow: Follow): Trace {
  return sources === undefined ? UNKNOWN : merge(sources.map(follow));
}
