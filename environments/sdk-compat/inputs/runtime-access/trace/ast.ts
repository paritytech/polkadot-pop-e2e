import * as ts from "typescript/ast";
import type { Symbol } from "typescript/sync";
import type { NameChecker } from "./types.ts";

/** Resolve the variable behind a name. In `{ call }` and `export { call }` the name itself is not the variable. */
export function variableSymbol(name: ts.Identifier, checker: NameChecker): Symbol | undefined {
  if (ts.isExportSpecifier(name.parent)) return checker.getExportSpecifierLocalTargetSymbol(name.parent);
  return ts.isShorthandPropertyAssignment(name.parent) && name.parent.name === name
    ? checker.getShorthandAssignmentValueSymbol(name.parent)
    : checker.getSymbolAtLocation(name);
}

/** The nodes that declare a symbol. The checker names them by handle; each handle gives the node in this file. */
export function declarationsOf(symbol: Symbol | undefined): ts.Declaration[] {
  return (symbol?.declarations ?? []).flatMap((handle) => handle.resolve() ?? []);
}

/** With multiple declarations like `var tx = a; var tx = b;`, we can't rely on the first one. */
export function singleDeclaration(symbol: Symbol | undefined): ts.Declaration | undefined {
  const declarations = declarationsOf(symbol);
  return declarations.length === 1 ? declarations[0] : undefined;
}

/** True for `export function wrap` and `export const wrap = ...`, including `export default`. */
export function hasExportKeyword(declaration: ts.Declaration): boolean {
  return (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) !== 0;
}

/** Check for `declare` on the variable or an enclosing block like `declare global`. */
export function isDeclaredElsewhere(declaration: ts.VariableDeclaration): boolean {
  const hasDeclare = (node: ts.Node): boolean => {
    if (!ts.canHaveModifiers(node)) return false;
    return node.getModifiers()?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) ?? false;
  };
  return ts.findAncestor(declaration, hasDeclare) !== undefined;
}

/** The reverse of `unwrap`: step out to the outermost parentheses or TypeScript assertion around a value. */
export function outermost(value: ts.Node): ts.Node {
  let { parent } = value;
  while (
    ts.isParenthesizedExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isAsExpression(parent) ||
    ts.isSatisfiesExpression(parent)
  ) {
    value = parent;
    parent = value.parent;
  }
  return value;
}

/** Strip parentheses and TypeScript assertions that leave the runtime value unchanged. */
export function unwrap(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isNonNullExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression)
  ) {
    expression = expression.expression;
  }
  return expression;
}

/** Extract the value from an object property, including shorthand `{ call }` and spreads `{ ...args }`. */
export function propertyValue(property: ts.ObjectLiteralElementLike): ts.Expression | undefined {
  if (ts.isPropertyAssignment(property)) return property.initializer;
  if (ts.isShorthandPropertyAssignment(property)) return ts.isIdentifier(property.name) ? property.name : undefined;
  if (ts.isSpreadAssignment(property)) return property.expression;
  return undefined;
}

/** Split `x.wrap` or `x["wrap"]` into the object and the property name. */
export function namedAccess(node: ts.Expression): { object: ts.Expression; key: string } | undefined {
  if (ts.isPropertyAccessExpression(node)) return { object: unwrap(node.expression), key: node.name.text };
  if (!ts.isElementAccessExpression(node)) return undefined;
  const key = unwrap(node.argumentExpression);
  return ts.isStringLiteralLikeNode(key) ? { object: unwrap(node.expression), key: key.text } : undefined;
}

/** The name an access starts from: `list` in `list.items[0]`. */
export function rootOf(target: ts.Expression): ts.Expression {
  let root = unwrap(target);
  while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = unwrap(root.expression);
  return root;
}

/** The longest access an expression starts: `list.items[0]` for `list`. */
export function wholeAccess(start: ts.Expression): ts.Expression {
  let access = start;
  for (;;) {
    const value = outermost(access);
    const { parent } = value;
    if (!ts.isPropertyAccessExpression(parent) && !ts.isElementAccessExpression(parent)) return access;
    if (parent.expression !== value) return access;
    access = parent;
  }
}

export function isThis(expression: ts.Expression): boolean {
  return unwrap(expression).kind === ts.SyntaxKind.ThisKeyword;
}

/** Recognize arrow functions and `function` expressions that can be passed as values. */
export function isFunctionLiteral(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

const COMPARES: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
]);

/** True when a value is only checked, as in `if (!x)`, `x && run()`, `typeof x` or `x == null`, or not used at all. */
export function isOnlyTested(value: ts.Node): boolean {
  const { parent } = value;
  if (ts.isExpressionStatement(parent) || ts.isTypeOfExpression(parent)) return true;
  if (ts.isPrefixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.ExclamationToken;
  if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return parent.expression === value;
  if (ts.isConditionalExpression(parent)) return parent.condition === value;
  if (!ts.isBinaryExpression(parent)) return false;

  const operator = parent.operatorToken.kind;
  if (COMPARES.has(operator)) return true;
  // `x && run()` never passes a usable `x` on. In `flag && x` or `x || other` it can become the result.
  if (operator === ts.SyntaxKind.AmpersandAmpersandToken && parent.left === value) return true;
  const passesOn = [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken];
  return passesOn.includes(operator) && isOnlyTested(outermost(parent));
}
