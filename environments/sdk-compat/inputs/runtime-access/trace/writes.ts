import * as ts from "typescript/ast";
import type { Symbol } from "typescript/sync";
import { declarationsOf, namedAccess, propertyValue, rootOf, unwrap, variableSymbol } from "./ast.ts";
import type { Assignment, Found } from "./types.ts";

/** Find values assigned to a variable or added to its contents, as in `list[0] = tx` and `list.push(tx)`. */
export function writesTo(symbol: Symbol, found: Found): ts.Expression[] {
  /** Match the variable itself or one of its properties, such as `list[0]`. */
  function isVariableOrMember(target: ts.Expression): boolean {
    const root = rootOf(target);
    return ts.isIdentifier(root) && variableSymbol(root, found.checker) === symbol;
  }

  const values: ts.Expression[] = [];
  for (const { target, source } of found.assignments) {
    if (matchesTarget(target, isVariableOrMember)) values.push(source);
  }
  for (const call of found.calls) {
    const addition = additionOf(call, found);
    if (addition && isVariableOrMember(addition.target)) values.push(...addition.values);
  }
  return values;
}

/** Match writes to `x.build` or `x["build"]` on any object in the file. */
export function writesProperty(name: string, assignments: readonly Assignment[]): boolean {
  return assignments.some(({ target }) => matchesTarget(target, (written) => namedAccess(written)?.key === name));
}

/** Match only the targets in a pattern. In `({ call: tx } = options)`, the write is to `tx`. */
export function matchesTarget(target: ts.Expression, matches: (value: ts.Expression) => boolean): boolean {
  const pattern = unwrap(target);
  if (ts.isObjectLiteralExpression(pattern)) {
    return pattern.properties.some((property) => {
      const field = propertyValue(property);
      return field !== undefined && matchesTarget(field, matches);
    });
  }
  if (ts.isArrayLiteralExpression(pattern)) return pattern.elements.some((item) => matchesTarget(item, matches));
  if (ts.isSpreadElement(pattern)) return matchesTarget(pattern.expression, matches);
  if (ts.isBinaryExpression(pattern) && pattern.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return matchesTarget(pattern.left, matches);
  }
  return matches(pattern);
}

/** A call that adds to a list or object: `list.push(tx)`, `list.splice(0, 0, tx)` or `Object.assign(options, more)`. */
interface Addition {
  /** What it adds to: `list`. */
  target: ts.Expression;
  values: readonly ts.Expression[];
  /** `push` and `unshift` give back a number. The others give back the list, or what they took out of it. */
  givesBack: boolean;
}

/** The addition a call makes, going by the name of the method. */
export function additionOf(call: ts.CallExpression, found: Found): Addition | undefined {
  const callee = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) return undefined;
  const { arguments: values } = call;
  const [first] = values;

  switch (callee.name.text) {
    case "push":
    case "unshift":
      return { target: callee.expression, values, givesBack: false };
    case "fill": {
      // Leading spreads can be empty. Only they and the first non-spread argument can supply the fill value.
      const firstFixed = values.findIndex((value) => !ts.isSpreadElement(value));
      const candidates = firstFixed < 0 ? values : values.slice(0, firstFixed + 1);
      return { target: callee.expression, values: candidates, givesBack: true };
    }
    case "splice": {
      // The values come after the start and the count, unless a spread shifts them.
      const shifted = values.slice(0, 2).some(ts.isSpreadElement);
      return { target: callee.expression, values: shifted ? values : values.slice(2), givesBack: true };
    }
    case "assign":
      if (!first || ts.isSpreadElement(first) || !isGlobal(callee.expression, "Object", found)) return undefined;
      return { target: first, values: values.slice(1), givesBack: true };
    default:
      return undefined;
  }
}

/** True for a name the file does not declare itself, as `Object` in `Object.assign`. */
function isGlobal(expression: ts.Expression, name: string, { checker }: Found): boolean {
  const value = unwrap(expression);
  return ts.isIdentifier(value) && value.text === name && declarationsOf(checker.getSymbolAtLocation(value)).length === 0;
}
