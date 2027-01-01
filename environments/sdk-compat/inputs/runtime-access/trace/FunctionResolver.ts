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
import type WriteTracker from "./WriteTracker.ts";

/**
 * Resolve calls, arguments and return values within one source file. Each field can
 * reuse the same callers while tracing the values passed to different parameters.
 */
export default class FunctionResolver {
  readonly #found: Found;
  readonly #writes: WriteTracker;
  readonly #callers = new Map<ts.FunctionLikeDeclaration, readonly ts.CallExpression[]>();

  constructor(found: Found, writes: WriteTracker) {
    this.#found = found;
    this.#writes = writes;
  }

  /** The local function or method of the same class that a call runs: `wrap(tx)` or `this.wrap(tx)`. */
  helperOf(call: ts.CallExpression): ts.FunctionLikeDeclaration | undefined {
    const callee = unwrap(call.expression);
    if (ts.isIdentifier(callee)) return this.#localFunction(callee);
    return ts.isPropertyAccessExpression(callee) && isThis(callee.expression) ? this.#classMethod(callee) : undefined;
  }

  /** Return all known call sites, or an empty list if we cannot account for every caller. */
  callersOf(fn: ts.FunctionLikeDeclaration): readonly ts.CallExpression[] {
    const cached = this.#callers.get(fn);
    if (cached) return cached;
    const callers = this.#findCallers(fn);
    this.#callers.set(fn, callers);
    return callers;
  }

  /** The parameter that receives an argument, as in `addTo(calls)` where `calls` goes to `list`. */
  parameterFor(argument: ts.Node, call: ts.CallExpression): ts.ParameterDeclaration | undefined {
    const index = call.arguments.findIndex((each) => each === argument);
    // A spread can shift the position of every argument after it.
    if (index < 0 || call.arguments.slice(0, index).some(ts.isSpreadElement)) return undefined;

    const helper = this.helperOf(call);
    // A function can reach its arguments without naming their parameters.
    if (!helper || this.#readsArguments(helper)) return undefined;
    const parameter = runtimeParameters(helper)[index];
    return parameter?.dotDotDotToken ? undefined : parameter;
  }

  /**
   * Which expressions could supply a parameter? An empty list means the callers omitted
   * the argument. An unknown caller gives `undefined`, even if the parameter has a default.
   */
  argumentsFor(parameter: ts.ParameterDeclaration): readonly ts.Expression[] | undefined {
    const fn = parameter.parent;
    // For `list.map(tx => tx.decodedCall)`, follow `list` to find `tx`.
    if (isFunctionLiteral(fn) && ts.isCallExpression(fn.parent) && fn.parent.arguments.includes(fn)) {
      const callee = unwrap(fn.parent.expression);
      if (!ts.isPropertyAccessExpression(callee)) return undefined;
      const otherArgs = fn.parent.arguments.filter((arg) => arg !== fn);
      return [callee.expression, ...otherArgs];
    }

    if (!ts.isFunctionLikeDeclaration(fn)) return undefined;
    const callers = this.callersOf(fn);
    if (callers.length === 0) return undefined;
    const index = runtimeParameters(fn).indexOf(parameter);
    if (index < 0) return undefined;

    const sources: ts.Expression[] = [];
    for (const { arguments: args } of callers) {
      // A spread can shift the position of every argument after it.
      if (args.some(ts.isSpreadElement)) sources.push(...args);
      else if (parameter.dotDotDotToken) sources.push(...args.slice(index));
      else if (args[index]) sources.push(args[index]);
    }
    return sources;
  }

  /** The function that hands a value back: with `return list`, or as the body of an arrow function. */
  returnedBy(value: ts.Node): ts.FunctionLikeDeclaration | undefined {
    const { parent } = value;
    if (ts.isArrowFunction(parent)) return parent.body === value ? parent : undefined;
    if (!ts.isReturnStatement(parent)) return undefined;
    const fn = ts.findAncestor(parent, ts.isFunctionLikeDeclaration);
    // A generator hands its caller an iterator.
    return fn?.asteriskToken ? undefined : fn;
  }

  /** Collect explicit and implicit returns, skipping returns inside nested functions. */
  returnValuesOf(fn: ts.FunctionLikeDeclaration): readonly ts.Expression[] | undefined {
    // A generator gives its caller an iterator.
    if (!fn.body || fn.asteriskToken) return undefined;
    if (!ts.isBlock(fn.body)) return [fn.body];

    const values: ts.Expression[] = [];
    function visit(node: ts.Node): void {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression) values.push(node.expression);
      node.forEachChild(visit);
    }
    fn.body.forEachChild(visit);
    return values;
  }

  /** Follow a local helper only if the name still refers to its original definition. */
  #localFunction(name: ts.Identifier): ts.FunctionLikeDeclaration | undefined {
    const symbol = this.#found.checker.getSymbolAtLocation(name);
    const fn = singleDeclaration(symbol);
    if (!symbol || !fn || this.#writes.hasWritesTo(symbol)) return undefined;
    // A `declare function` signature cannot tell us how the helper uses its arguments.
    if (ts.isFunctionDeclaration(fn) && fn.body) return fn;
    if (ts.isVariableDeclaration(fn) && fn.initializer && isFunctionLiteral(fn.initializer)) return fn.initializer;
    return undefined;
  }

  /**
   * Follow `this.build()` only if the class has one implementation and no write replaces it.
   * A subclass can still override the method at runtime.
   */
  #classMethod(callee: ts.PropertyAccessExpression): ts.FunctionLikeDeclaration | undefined {
    const owner = ts.findAncestor(callee, ts.isClassLikeDeclaration);
    if (!owner) return undefined;

    const name = callee.name.text;
    const members = owner.members.filter((member) => {
      if (ts.isMethodDeclaration(member) && !member.body) return false; // Overload signature.
      return memberName(ts.getNameOfDeclaration(member)) === name;
    });
    const [member] = members;
    if (members.length !== 1 || !member || this.#writes.writesProperty(name)) return undefined;

    if (ts.isMethodDeclaration(member)) return member;
    if (ts.isPropertyDeclaration(member) && member.initializer && isFunctionLiteral(member.initializer)) {
      return member.initializer;
    }
    return undefined;
  }

  /** True when a function's own body names `arguments`. An arrow function has none of its own. */
  #readsArguments(fn: ts.FunctionLikeDeclaration): boolean {
    const hasOwn = (node: ts.Node): boolean => ts.isFunctionLikeDeclaration(node) && !ts.isArrowFunction(node);
    const names = this.#found.references.filter((node) => ts.isIdentifier(node) && node.text === "arguments");
    return names.some((name) => ts.findAncestor(name, hasOwn) === fn);
  }

  /**
   * Find calls in this file. Match local functions and functions kept in an object by their declaration,
   * and class members by name alone.
   * An exported function has none we can rely on: other files can call it too.
   */
  #findCallers(fn: ts.FunctionLikeDeclaration): ts.CallExpression[] {
    const owner = isFunctionLiteral(fn) ? fn.parent : fn;
    if (ts.isMethodDeclaration(owner) || ts.isPropertyDeclaration(owner) || ts.isPropertyAssignment(owner)) {
      const { name } = owner;
      if (!ts.isIdentifier(name) && !ts.isPrivateIdentifier(name)) return [];
      if (ts.isObjectLiteralExpression(owner.parent)) return this.#objectCallers(owner.parent, name.text);
      // A private `#wrap` can only be reached by its name.
      if (ts.isIdentifier(name) && this.#reachedAnotherWay(name.text)) return [];
      return this.#directCalls((node) => namedAccess(node)?.key === name.text);
    }

    if (!ts.isFunctionDeclaration(owner) && !ts.isVariableDeclaration(owner)) return [];
    const { name } = owner;
    if (!name || !ts.isIdentifier(name)) return [];
    const symbol = this.#found.checker.getSymbolAtLocation(name);
    if (!symbol || hasExportKeyword(owner)) return [];
    // `export { wrap }` and `export default wrap` name the helper without calling it, so they end up here as indirect uses.
    return this.#directCalls((node) =>
      ts.isIdentifier(node) && node !== name && variableSymbol(node, this.#found.checker) === symbol,
    );
  }

  /**
   * Find calls of a function kept in an object, as in `const wrappers = { sudo: (tx) => ... }; wrappers.sudo(tx)`.
   * Only while the object stays in its variable. Handed on, as in `subscribe({ next })`, other code picks the arguments.
   */
  #objectCallers(object: ts.ObjectLiteralExpression, key: string): ts.CallExpression[] {
    const { checker, references } = this.#found;
    const value = outermost(object);
    const holder = value.parent;
    if (!ts.isVariableDeclaration(holder) || holder.initializer !== value || !ts.isIdentifier(holder.name)) return [];
    const symbol = checker.getSymbolAtLocation(holder.name);
    if (!symbol || singleDeclaration(symbol) !== holder || hasExportKeyword(holder)) return [];

    const isObject = (node: ts.Expression): boolean =>
      ts.isIdentifier(node) && node !== holder.name && variableSymbol(node, checker) === symbol;
    // Any other use of the object, as in `wrappers[kind]` or `const { sudo } = wrappers`, can reach the function unseen.
    const readByName = new Set(references.flatMap((node) => namedAccess(node)?.object ?? []));
    if (references.some((node) => isObject(node) && !readByName.has(node))) return [];

    return this.#directCalls((node) => {
      const access = namedAccess(node);
      return access?.key === key && isObject(access.object);
    });
  }

  /**
   * A class member found by name can also be reached as `x[key](...)`, `this[key]` or `const { wrap } = x`.
   * None of these shows what the member is called with.
   */
  #reachedAnotherWay(key: string): boolean {
    const { functionCalls, references } = this.#found;
    const hasUnknownKey = (node: ts.Expression): node is ts.ElementAccessExpression => {
      if (!ts.isElementAccessExpression(node)) return false;
      const index = unwrap(node.argumentExpression);
      return !ts.isStringLiteralLikeNode(index) && !ts.isNumericLiteral(index);
    };
    const isPatternKey = (node: ts.Expression): boolean => {
      if (!ts.isIdentifier(node) || node.text !== key || !ts.isBindingElement(node.parent)) return false;
      return ts.isObjectBindingPattern(node.parent.parent) && (node.parent.propertyName ?? node.parent.name) === node;
    };

    if (functionCalls.some((call) => hasUnknownKey(unwrap(call.expression)))) return true;
    return references.some(
      (node) => isPatternKey(node) || (hasUnknownKey(node) && unwrap(node.expression).kind === ts.SyntaxKind.ThisKeyword),
    );
  }

  /**
   * Trust explicit calls only when every reference is a direct call.
   * Even `const alias = wrap` can hide arguments passed through `alias`.
   */
  #directCalls(matches: (node: ts.Expression) => boolean): ts.CallExpression[] {
    const sites = this.#found.functionCalls.filter((call) => matches(unwrap(call.expression)));
    if (sites.length === 0) return [];

    const callees = new Set(sites.map((call) => unwrap(call.expression)));
    const hasIndirectUse = this.#found.references.some((node) => !callees.has(node) && matches(node));
    return hasIndirectUse ? [] : sites;
  }
}

/** In `function add(this: Client, list)`, the first argument goes to `list`. */
function runtimeParameters(fn: ts.FunctionLikeDeclaration): readonly ts.ParameterDeclaration[] {
  const [first] = fn.parameters;
  return first && ts.isIdentifier(first.name) && first.name.text === "this" ? fn.parameters.slice(1) : fn.parameters;
}

/** Read a class member's name when it is written directly or as a string literal. */
function memberName(name: ts.DeclarationName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  const key = ts.isComputedPropertyName(name) ? unwrap(name.expression) : name;
  return ts.isStringLiteralLikeNode(key) ? key.text : undefined;
}
