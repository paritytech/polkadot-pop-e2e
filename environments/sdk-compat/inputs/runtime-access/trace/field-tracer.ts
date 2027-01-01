import * as ts from "typescript/ast";
import type { Symbol } from "typescript/sync";
import type { Carried } from "../types.ts";
import {
  declarationsOf,
  hasExportKeyword,
  isDeclaredElsewhere,
  isFunctionLiteral,
  isOnlyTested,
  isThis,
  outermost,
  propertyValue,
  rootOf,
  singleDeclaration,
  unwrap,
  variableSymbol,
  wholeAccess,
} from "./ast.ts";
import { goesIntoBuiltCall, transactionFor } from "./builders.ts";
import { callersOf, helperOf, parameterGiven, returnedBy, runtimeParameters } from "./functions.ts";
import type { Found, Trace } from "./types.ts";
import { additionOf, matchesTarget, writesTo } from "./writes.ts";

const MAX_DEPTH = 12;

const NO_CALLS: Trace = { calls: [], complete: true, changeable: false };
export const UNKNOWN: Trace = { calls: [], complete: false, changeable: false };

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
  readonly #found: Found;
  // Each visited expression remembers whether it gave a list or object.
  readonly #visited = new Map<ts.Expression, boolean>();
  readonly #checks = new Map<Symbol | ts.FunctionLikeDeclaration, PendingCheck>();
  readonly #aliasWrites: Trace[] = [];

  private constructor(found: Found) {
    this.#found = found;
  }

  static trace(field: ts.Expression, found: Found): Carried {
    const tracer = new FieldTracer(found);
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
    const found = this.#found;
    if (ts.isCallExpression(value)) {
      const trace = traceCall(value, found, follow);
      const helper = trace.changeable ? helperOf(value, found) : undefined;
      if (helper) this.#checks.set(helper, { kind: "helper", helper });
      return trace;
    }
    if (ts.isIdentifier(value)) {
      const trace = traceName(value, found, follow);
      const symbol = variableSymbol(value, found.checker);
      if (trace.changeable && symbol) this.#checks.set(symbol, { kind: "variable", symbol });
      return trace;
    }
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
    const found = this.#found;
    const declarations = declarationsOf(symbol);
    // Another file can add to a list that is exported or declared elsewhere.
    const isShared = (declaration: ts.Declaration): boolean =>
      hasExportKeyword(declaration) || (ts.isVariableDeclaration(declaration) && isDeclaredElsewhere(declaration));
    if (declarations.some(isShared)) return false;
    const declared = new Set<ts.Node | undefined>(declarations.map((declaration) => ts.getNameOfDeclaration(declaration)));

    let complete = true;
    for (const node of found.references) {
      if (!ts.isIdentifier(node) || node.text !== symbol.name || declared.has(node)) continue;
      if (variableSymbol(node, found.checker) !== symbol || startsWrite(node, found)) continue;
      if (!this.#followUse(node)) complete = false;
    }
    return complete;
  }

  /** Each caller gets the returned list or object, as in `const more = pending()`. */
  #followHelperCalls(helper: ts.FunctionLikeDeclaration): boolean {
    const callers = callersOf(helper, this.#found);
    if (callers.length === 0) return false;

    let complete = true;
    for (const call of callers) {
      if (!this.#followUse(call)) complete = false;
    }
    return complete;
  }

  /** Follow a use to its next name or caller. Return false when the value escapes the trace. */
  #followUse(place: ts.Expression): boolean {
    const found = this.#found;
    if (this.#visited.has(place) || isOnlyRead(place, found)) return true;
    const value = outermost(place);
    const { parent } = value;
    if (ts.isAwaitExpression(parent)) return this.#followUse(parent);
    if (ts.isVariableDeclaration(parent) && parent.initializer === value) return this.#followAlias(parent.name);
    // An assignment like `more = calls` gives the list a name and is itself a value.
    if (ts.isBinaryExpression(parent) && found.assignments.some(({ source }) => source === value)) {
      return this.#followAlias(unwrap(parent.left)) && this.#followUse(parent);
    }
    if (ts.isCallExpression(parent)) {
      const parameter = parameterGiven(value, parent, found);
      return parameter !== undefined && this.#followAlias(parameter.name);
    }
    const helper = returnedBy(value);
    if (!helper) return false;
    this.#checks.set(helper, { kind: "helper", helper });
    return true;
  }

  /** Trace writes through a new name, then follow uses of that name too. */
  #followAlias(name: ts.Node): boolean {
    if (!ts.isIdentifier(name)) return false;
    const symbol = variableSymbol(name, this.#found.checker);
    if (!symbol) return false;
    if (this.#checks.has(symbol)) return true;

    for (const source of writesTo(symbol, this.#found)) {
      this.#aliasWrites.push(this.#traceBackward(source));
    }
    this.#checks.set(symbol, { kind: "variable", symbol });
    return true;
  }
}

/** Keep each call once. If any source is unknown, the combined trace is incomplete. */
export function combine(results: Carried[]): Carried {
  return {
    calls: [...new Set(results.flatMap((result) => result.calls))],
    complete: results.every((result) => result.complete),
  };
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

/**
 * Stop at a transaction builder or follow what a local helper returns.
 * For methods like `map` and `concat`, trace both the list and the arguments.
 */
function traceCall(call: ts.CallExpression, found: Found, follow: Follow): Trace {
  const transaction = transactionFor(call, found);
  // A built call is not changed after it is built.
  if (transaction) return { calls: [transaction], complete: true, changeable: false };

  const callee = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(callee) || isThis(callee.expression)) return traceReturns(helperOf(call, found), follow);

  const inputs = call.arguments.map((arg) => (isFunctionLiteral(arg) ? traceReturns(arg, follow) : follow(arg)));
  return asChangeable(merge([follow(callee.expression), ...inputs]));
}

/** Trace every value a function can return, including the implicit return of an arrow function. */
function traceReturns(fn: ts.FunctionLikeDeclaration | undefined, follow: Follow): Trace {
  // A generator supplies the values it yields. Its return value can be different.
  if (!fn?.body || fn.asteriskToken) return UNKNOWN;
  if (!ts.isBlock(fn.body)) return follow(fn.body);

  const results: Trace[] = [];

  /** Collect returns from this function only, skipping nested functions. */
  function visit(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) results.push(follow(node.expression));
    node.forEachChild(visit);
  }
  fn.body.forEachChild(visit);
  return merge(results);
}

/** Trace a variable or parameter to its initial value, defaults and later writes. */
function traceName(name: ts.Identifier, found: Found, follow: Follow): Trace {
  if (name.text === "undefined") return NO_CALLS;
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
    sources.push(traceArguments(declaration, found, follow));
  } else if (ts.isVariableDeclaration(declaration)) {
    if (ts.isCatchClause(declaration.parent) || isDeclaredElsewhere(declaration)) return UNKNOWN;
    const loop = declaration.parent.parent;
    if (ts.isForOfStatement(loop)) sources.push(follow(loop.expression));
  } else {
    return UNKNOWN;
  }

  if (declaration.initializer) sources.push(follow(declaration.initializer));
  sources.push(...defaults.map(follow));
  sources.push(...writesTo(symbol, found).map(follow));
  return merge(sources);
}

/**
 * Trace the arguments that callers pass to a parameter.
 * For an inline callback like `list.map(tx => tx.decodedCall)`, follow `list` to find `tx`.
 */
function traceArguments(parameter: ts.ParameterDeclaration, found: Found, follow: Follow): Trace {
  const fn = parameter.parent;
  if (isFunctionLiteral(fn) && ts.isCallExpression(fn.parent) && fn.parent.arguments.includes(fn)) {
    const callee = unwrap(fn.parent.expression);
    if (!ts.isPropertyAccessExpression(callee)) return UNKNOWN;
    const otherArgs = fn.parent.arguments.filter((arg) => arg !== fn);
    return merge([callee.expression, ...otherArgs].map(follow));
  }

  if (!ts.isFunctionLikeDeclaration(fn)) return UNKNOWN;
  const callers = callersOf(fn, found);
  if (callers.length === 0) return UNKNOWN;
  const index = runtimeParameters(fn).indexOf(parameter);
  if (index < 0) return UNKNOWN;
  const sources: ts.Expression[] = [];
  for (const { arguments: args } of callers) {
    // A spread can shift the position of every argument after it.
    if (args.some(ts.isSpreadElement)) sources.push(...args);
    else if (parameter.dotDotDotToken) sources.push(...args.slice(index));
    else if (args[index]) sources.push(args[index]);
  }
  return merge(sources.map(follow));
}

/** True when a value, or a part taken from it, is kept nowhere: it is only tested, or goes into a built call. */
function isOnlyRead(expression: ts.Expression, found: Found): boolean {
  const value = outermost(wholeAccess(expression));
  return isOnlyTested(value) || goesIntoBuiltCall(value, found);
}

/** True when a write that `writesTo` follows starts at this mention: `list` in `list[0] = tx` or `list.push(tx)`. */
function startsWrite(mention: ts.Expression, found: Found): boolean {
  const startsHere = (target: ts.Expression): boolean => rootOf(target) === mention;
  if (found.assignments.some(({ target }) => matchesTarget(target, startsHere))) return true;
  return found.calls.some((call) => {
    const addition = additionOf(call, found);
    // What the call gives back holds the list, or parts of it, so it must go nowhere.
    return addition !== undefined && startsHere(addition.target) && (!addition.givesBack || isOnlyRead(call, found));
  });
}
