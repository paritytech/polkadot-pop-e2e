import * as ts from "typescript/ast";
import type { Symbol } from "typescript/sync";
import { declarationsOf, namedAccess, propertyValue, rootOf, unwrap, variableSymbol } from "./ast.ts";
import type { Found, NameChecker } from "./types.ts";

interface Write {
  readonly target: ts.Expression;
  readonly values: readonly ts.Expression[];
  /** A call that returns the target or part of it, as in `list.fill(tx)` or `list.splice(0, 1)`. */
  readonly returnedReference?: ts.CallExpression;
}

/**
 * Index the writes in one file. Backward tracing asks what a variable was given.
 * Forward tracing asks whether a particular use of that variable is a known write.
 */
export default class WriteTracker {
  readonly #valuesBySymbol = new Map<Symbol, Set<ts.Expression>>();
  readonly #writesByMention = new Map<ts.Expression, Write>();
  readonly #assignedProperties = new Set<string>();
  readonly #assignmentSources = new Set<ts.Node>();

  constructor({ assignments, functionCalls, checker }: Found) {
    for (const { target, source } of assignments) {
      this.#assignmentSources.add(source);
      for (const written of assignmentTargets(target)) {
        const property = namedAccess(written);
        if (property) this.#assignedProperties.add(property.key);
        this.#record({ target: written, values: [source] }, checker);
      }
    }
    for (const call of functionCalls) {
      const addition = additionOf(call, checker);
      if (addition) this.#record(addition, checker);
    }
  }

  /** Values assigned to a variable or added to its contents, including through its properties. */
  valuesFor(symbol: Symbol): Iterable<ts.Expression> {
    return this.#valuesBySymbol.get(symbol) ?? [];
  }

  /** A builder or helper that gets another value can no longer be resolved by its declaration. */
  hasWritesTo(symbol: Symbol): boolean {
    return this.#valuesBySymbol.has(symbol);
  }

  /** Match assignments to `x.build` or `x["build"]` on any object in the file. */
  writesProperty(name: string): boolean {
    return this.#assignedProperties.has(name);
  }

  /** The write starting at this exact mention, such as `list` in `list[0] = tx` or `list.push(tx)`. */
  writeAt(mention: ts.Expression): Write | undefined {
    return this.#writesByMention.get(mention);
  }

  /** Whether this expression supplies a value to an assignment, as in `more = calls`. */
  isAssignmentSource(value: ts.Node): boolean {
    return this.#assignmentSources.has(value);
  }

  #record(write: Write, checker: NameChecker): void {
    const root = rootOf(write.target);
    if (!ts.isIdentifier(root)) return;
    this.#writesByMention.set(root, write);

    // Calls such as `list.splice(0, 1)` can remove items without supplying new values.
    if (write.values.length === 0) return;
    const symbol = variableSymbol(root, checker);
    if (!symbol) return;
    // A destructuring assignment can write the same source to several properties of one variable.
    const values = this.#valuesBySymbol.get(symbol) ?? new Set<ts.Expression>();
    for (const value of write.values) values.add(value);
    this.#valuesBySymbol.set(symbol, values);
  }
}

/** Yield only the targets of a pattern. In `({ call: tx } = options)`, the write is to `tx`. */
function* assignmentTargets(target: ts.Expression): Iterable<ts.Expression> {
  const pattern = unwrap(target);
  if (ts.isObjectLiteralExpression(pattern)) {
    for (const property of pattern.properties) {
      const field = propertyValue(property);
      if (field) yield* assignmentTargets(field);
    }
  } else if (ts.isArrayLiteralExpression(pattern)) {
    for (const item of pattern.elements) yield* assignmentTargets(item);
  } else if (ts.isSpreadElement(pattern)) {
    yield* assignmentTargets(pattern.expression);
  } else if (ts.isBinaryExpression(pattern) && pattern.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    yield* assignmentTargets(pattern.left);
  } else {
    yield pattern;
  }
}

/** The addition a call makes, going by the name of the method. */
function additionOf(call: ts.CallExpression, checker: NameChecker): Write | undefined {
  const callee = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) return undefined;
  const { arguments: values } = call;
  const [first] = values;

  switch (callee.name.text) {
    case "push":
    case "unshift":
      return { target: callee.expression, values };
    case "fill": {
      // Leading spreads can be empty. Only they and the first non-spread argument can supply the fill value.
      const firstFixed = values.findIndex((value) => !ts.isSpreadElement(value));
      const candidates = firstFixed < 0 ? values : values.slice(0, firstFixed + 1);
      return { target: callee.expression, values: candidates, returnedReference: call };
    }
    case "splice": {
      // The values come after the start and the count, unless a spread shifts them.
      const shifted = values.slice(0, 2).some(ts.isSpreadElement);
      return { target: callee.expression, values: shifted ? values : values.slice(2), returnedReference: call };
    }
    case "assign":
      if (!first || ts.isSpreadElement(first) || !isGlobal(callee.expression, "Object", checker)) return undefined;
      return { target: first, values: values.slice(1), returnedReference: call };
    default:
      return undefined;
  }
}

/** True for a name the file does not declare itself, as `Object` in `Object.assign`. */
function isGlobal(expression: ts.Expression, name: string, checker: NameChecker): boolean {
  const value = unwrap(expression);
  return ts.isIdentifier(value) && value.text === name && declarationsOf(checker.getSymbolAtLocation(value)).length === 0;
}
