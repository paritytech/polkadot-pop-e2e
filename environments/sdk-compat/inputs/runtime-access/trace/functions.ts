import * as ts from "typescript/ast";
import {
  hasExportKeyword,
  isFunctionLiteral,
  isThis,
  namedAccess,
  outermost,
  singleDeclaration,
  unwrap,
  variableSymbol,
} from "./ast.ts";
import type { Found } from "./types.ts";
import { writesProperty, writesTo } from "./writes.ts";

/** The local function or method of the same class that a call runs: `wrap(tx)` or `this.wrap(tx)`. */
export function helperOf(call: ts.CallExpression, found: Found): ts.FunctionLikeDeclaration | undefined {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee)) return localFunction(callee, found);
  return ts.isPropertyAccessExpression(callee) && isThis(callee.expression) ? classMethod(callee, found) : undefined;
}

/** Follow a local helper only if the name still refers to its original definition. */
function localFunction(name: ts.Identifier, found: Found): ts.FunctionLikeDeclaration | undefined {
  const symbol = found.checker.getSymbolAtLocation(name);
  const fn = singleDeclaration(symbol);
  if (!symbol || !fn || writesTo(symbol, found).length > 0) return undefined;
  // A `declare function` signature cannot tell us how the helper uses its arguments.
  if (ts.isFunctionDeclaration(fn) && fn.body) return fn;
  if (ts.isVariableDeclaration(fn) && fn.initializer && isFunctionLiteral(fn.initializer)) return fn.initializer;
  return undefined;
}

/** Read a class member's name when it is written directly or as a string literal. */
function memberName(name: ts.DeclarationName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  const key = ts.isComputedPropertyName(name) ? unwrap(name.expression) : name;
  return ts.isStringLiteralLikeNode(key) ? key.text : undefined;
}

/**
 * Follow `this.build()` only if the class has one implementation and no write replaces it.
 * A subclass can still override the method at runtime.
 */
function classMethod(callee: ts.PropertyAccessExpression, { assignments }: Found): ts.FunctionLikeDeclaration | undefined {
  const owner = ts.findAncestor(callee, ts.isClassLikeDeclaration);
  if (!owner) return undefined;

  const name = callee.name.text;
  const members = owner.members.filter((member) => {
    if (ts.isMethodDeclaration(member) && !member.body) return false; // Overload signature.
    return memberName(ts.getNameOfDeclaration(member)) === name;
  });
  const [member] = members;
  if (members.length !== 1 || !member || writesProperty(name, assignments)) return undefined;

  if (ts.isMethodDeclaration(member)) return member;
  if (ts.isPropertyDeclaration(member) && member.initializer && isFunctionLiteral(member.initializer)) {
    return member.initializer;
  }
  return undefined;
}

/** The parameter of a helper in this file that an argument goes to: `list` for `calls` in `addTo(calls)`. */
export function parameterGiven(argument: ts.Node, call: ts.CallExpression, found: Found): ts.ParameterDeclaration | undefined {
  const index = call.arguments.findIndex((each) => each === argument);
  const helper = index < 0 ? undefined : helperOf(call, found);
  // A spread shifts the arguments after it, and `arguments` reaches them without their names.
  if (!helper || call.arguments.slice(0, index).some(ts.isSpreadElement) || readsArguments(helper, found)) return undefined;
  const parameter = runtimeParameters(helper)[index];
  return parameter?.dotDotDotToken ? undefined : parameter;
}

/** In `function add(this: Client, list)`, the first argument goes to `list`. */
export function runtimeParameters(fn: ts.FunctionLikeDeclaration): readonly ts.ParameterDeclaration[] {
  const [first] = fn.parameters;
  return first && ts.isIdentifier(first.name) && first.name.text === "this" ? fn.parameters.slice(1) : fn.parameters;
}

/** True when a function's own body names `arguments`. An arrow function has none of its own. */
function readsArguments(fn: ts.FunctionLikeDeclaration, { references }: Found): boolean {
  const hasOwn = (node: ts.Node): boolean => ts.isFunctionLikeDeclaration(node) && !ts.isArrowFunction(node);
  const names = references.filter((node) => ts.isIdentifier(node) && node.text === "arguments");
  return names.some((name) => ts.findAncestor(name, hasOwn) === fn);
}

/** The function that hands a value back: with `return list`, or as the body of an arrow function. */
export function returnedBy(value: ts.Node): ts.FunctionLikeDeclaration | undefined {
  const { parent } = value;
  if (ts.isArrowFunction(parent)) return parent.body === value ? parent : undefined;
  if (!ts.isReturnStatement(parent)) return undefined;
  const fn = ts.findAncestor(parent, ts.isFunctionLikeDeclaration);
  // A generator hands its caller an iterator.
  return fn?.asteriskToken ? undefined : fn;
}

/**
 * Find calls in this file. Match local functions and functions kept in an object by their declaration,
 * and class members by name alone.
 * An exported function has none we can rely on: other files can call it too.
 */
export function callersOf(fn: ts.SignatureDeclaration, found: Found): ts.CallExpression[] {
  const owner = isFunctionLiteral(fn) ? fn.parent : fn;
  if (ts.isMethodDeclaration(owner) || ts.isPropertyDeclaration(owner) || ts.isPropertyAssignment(owner)) {
    const { name } = owner;
    if (!ts.isIdentifier(name) && !ts.isPrivateIdentifier(name)) return [];
    if (ts.isObjectLiteralExpression(owner.parent)) return objectCallers(owner.parent, name.text, found);
    // A private `#wrap` can only be reached by its name.
    if (ts.isIdentifier(name) && reachedAnotherWay(name.text, found)) return [];
    return directCalls(found, (node) => namedAccess(node)?.key === name.text);
  }

  if (!ts.isFunctionDeclaration(owner) && !ts.isVariableDeclaration(owner)) return [];
  const { name } = owner;
  if (!name || !ts.isIdentifier(name)) return [];
  const symbol = found.checker.getSymbolAtLocation(name);
  if (!symbol || hasExportKeyword(owner)) return [];
  // `export { wrap }` and `export default wrap` name the helper without calling it, so they end up here as indirect uses.
  return directCalls(found, (node) =>
    ts.isIdentifier(node) && node !== name && variableSymbol(node, found.checker) === symbol,
  );
}

/**
 * Find calls of a function kept in an object, as in `const wrappers = { sudo: (tx) => ... }; wrappers.sudo(tx)`.
 * Only while the object stays in its variable. Handed on, as in `subscribe({ next })`, other code picks the arguments.
 */
function objectCallers(object: ts.ObjectLiteralExpression, key: string, found: Found): ts.CallExpression[] {
  const value = outermost(object);
  const holder = value.parent;
  if (!ts.isVariableDeclaration(holder) || holder.initializer !== value || !ts.isIdentifier(holder.name)) return [];
  const symbol = found.checker.getSymbolAtLocation(holder.name);
  if (!symbol || singleDeclaration(symbol) !== holder || hasExportKeyword(holder)) return [];

  const isObject = (node: ts.Expression): boolean =>
    ts.isIdentifier(node) && node !== holder.name && variableSymbol(node, found.checker) === symbol;
  // Any other use of the object, as in `wrappers[kind]` or `const { sudo } = wrappers`, can reach the function unseen.
  const readByName = new Set(found.references.flatMap((node) => namedAccess(node)?.object ?? []));
  if (found.references.some((node) => isObject(node) && !readByName.has(node))) return [];

  return directCalls(found, (node) => {
    const access = namedAccess(node);
    return access?.key === key && isObject(access.object);
  });
}

/**
 * A class member found by name can also be reached as `x[key](...)`, `this[key]` or `const { wrap } = x`.
 * None of these shows what the member is called with.
 */
function reachedAnotherWay(key: string, { calls, references }: Found): boolean {
  const hasUnknownKey = (node: ts.Expression): node is ts.ElementAccessExpression => {
    if (!ts.isElementAccessExpression(node)) return false;
    const index = unwrap(node.argumentExpression);
    return !ts.isStringLiteralLikeNode(index) && !ts.isNumericLiteral(index);
  };
  const isPatternKey = (node: ts.Expression): boolean => {
    if (!ts.isIdentifier(node) || node.text !== key || !ts.isBindingElement(node.parent)) return false;
    return ts.isObjectBindingPattern(node.parent.parent) && (node.parent.propertyName ?? node.parent.name) === node;
  };

  if (calls.some((call) => hasUnknownKey(unwrap(call.expression)))) return true;
  return references.some(
    (node) => isPatternKey(node) || (hasUnknownKey(node) && unwrap(node.expression).kind === ts.SyntaxKind.ThisKeyword),
  );
}

/**
 * Trust explicit calls only when every reference is a direct call.
 * Even `const alias = wrap` can hide arguments passed through `alias`.
 */
function directCalls({ calls, references }: Found, matches: (node: ts.Expression) => boolean): ts.CallExpression[] {
  const sites = calls.filter((call) => matches(unwrap(call.expression)));
  if (sites.length === 0) return [];

  const callees = new Set(sites.map((call) => unwrap(call.expression)));
  const hasIndirectUse = references.some((node) => !callees.has(node) && matches(node));
  return hasIndirectUse ? [] : sites;
}
