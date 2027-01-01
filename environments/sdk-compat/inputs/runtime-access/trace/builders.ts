import * as ts from "typescript/ast";
import type { RuntimeAccess } from "../types.ts";
import { hasExportKeyword, isOnlyTested, outermost, propertyValue, singleDeclaration, unwrap, variableSymbol } from "./ast.ts";
import type { Found } from "./types.ts";
import type WriteTracker from "./WriteTracker.ts";

/** Find the builder used by a call, either directly or through a variable like `const sudo = api.tx.Sudo.sudo`. */
export function transactionFor(call: ts.CallExpression, found: Found, writes: WriteTracker): RuntimeAccess | undefined {
  const callee = unwrap(call.expression);
  const direct = found.builders.get(callee);
  if (direct || !ts.isIdentifier(callee)) return direct;

  const symbol = found.checker.getSymbolAtLocation(callee);
  const declaration = singleDeclaration(symbol);
  if (!symbol || !declaration || !ts.isVariableDeclaration(declaration)) return undefined;
  const alias = declaration.initializer && found.builders.get(unwrap(declaration.initializer));
  return alias && !writes.hasWritesTo(symbol) ? alias : undefined;
}

type Field = [name: string, value: ts.Expression];

/** Pair each field name with its value. Use `*` for the whole argument if any field can't be named. */
export function argumentFields(argument: ts.Expression | undefined): Field[] {
  if (!argument) return [];
  const object = unwrap(argument);
  if (!ts.isObjectLiteralExpression(object)) return [["*", argument]];

  const fields: Field[] = [];
  for (const property of object.properties) {
    const name = ts.isSpreadAssignment(property) ? undefined : property.name;
    const value = propertyValue(property);
    if (!name || !value || !(ts.isIdentifier(name) || ts.isStringLiteral(name))) return [["*", argument]];
    fields.push([name.text, value]);
  }
  return fields;
}

/**
 * True when a builder is used as a value, as in `submit(api.tx.Sudo.sudo, args)`.
 * Calling it and testing it, as in `if (!api.tx.Sudo?.sudo)`, are not.
 */
export function isHandedOn(builder: ts.Node, found: Found, writes: WriteTracker): boolean {
  const value = outermost(builder);
  const { parent } = value;
  if (ts.isCallExpression(parent) && parent.expression === value) return false;
  if (isOnlyTested(value)) return false;
  if (!ts.isVariableDeclaration(parent) || parent.initializer !== value || !ts.isIdentifier(parent.name)) return true;

  // `const sudo = api.tx.Sudo.sudo` is fine while every use of `sudo` is a call.
  const { name } = parent;
  const symbol = found.checker.getSymbolAtLocation(name);
  if (!symbol || hasExportKeyword(parent) || writes.hasWritesTo(symbol)) return true;
  const callees = new Set(found.functionCalls.map((call) => unwrap(call.expression)));
  return found.references.some(
    (node) => ts.isIdentifier(node) && node !== name && !callees.has(node) && variableSymbol(node, found.checker) === symbol,
  );
}

/** True when a value goes straight into a call the SDK builds, as in `batch({ calls })`. Building only reads it. */
export function goesIntoBuiltCall(value: ts.Node, found: Found, writes: WriteTracker): boolean {
  for (;;) {
    const { parent } = value;
    if (ts.isCallExpression(parent)) {
      return parent.arguments.some((argument) => argument === value) && transactionFor(parent, found, writes) !== undefined;
    }
    const isInsideLiteral =
      ts.isObjectLiteralExpression(parent) ||
      ts.isArrayLiteralExpression(parent) ||
      ts.isSpreadElement(parent) ||
      ts.isSpreadAssignment(parent) ||
      ts.isShorthandPropertyAssignment(parent) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === value);
    if (!isInsideLiteral) return false;
    value = outermost(parent);
  }
}
