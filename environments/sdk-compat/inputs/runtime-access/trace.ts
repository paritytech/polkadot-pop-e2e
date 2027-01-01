import * as ts from "typescript/ast";
import type { Symbol } from "typescript/sync";
import type { Carried, RuntimeAccess } from "./types.ts";

/** Both `tx = value` and `for (tx of list)` give an existing target a new value. */
export interface Assignment {
  target: ts.Expression;
  source: ts.Expression;
}

/** What the scanner asks TypeScript's checker. */
export interface NameChecker {
  getSymbolAtLocation(node: ts.Node): Symbol | undefined;
  getShorthandAssignmentValueSymbol(node: ts.Node): Symbol | undefined;
  getExportSpecifierLocalTargetSymbol(node: ts.Node): Symbol | undefined;
}

/** What reads.ts found in one source file. */
export interface Found {
  checker: NameChecker;
  /** Transaction builders such as api.tx.Sudo.sudo, indexed by their source expression. */
  builders: ReadonlyMap<ts.Node, RuntimeAccess>;
  /** Names, property accesses and bracket accesses that could refer to a helper. */
  references: readonly ts.Expression[];
  calls: readonly ts.CallExpression[];
  assignments: readonly Assignment[];
}

const MAX_DEPTH = 12;

/** A trace in progress. `changeable`: the value is, or came out of, a list or object that code can still add to. */
interface Trace extends Carried {
  changeable: boolean;
}

const NO_CALLS: Trace = { calls: [], complete: true, changeable: false };
const UNKNOWN: Trace = { calls: [], complete: false, changeable: false };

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
      const result = traceField(value, found);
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

/**
 * True when a builder is used as a value, as in `submit(api.tx.Sudo.sudo, args)`.
 * Calling it and testing it, as in `if (!api.tx.Sudo?.sudo)`, are not.
 */
function isHandedOn(builder: ts.Node, found: Found): boolean {
  const value = outermost(builder);
  const { parent } = value;
  if (ts.isCallExpression(parent) && parent.expression === value) return false;
  if (isOnlyTested(value)) return false;
  if (!ts.isVariableDeclaration(parent) || parent.initializer !== value || !ts.isIdentifier(parent.name)) return true;

  // `const sudo = api.tx.Sudo.sudo` is fine while every use of `sudo` is a call.
  const { name } = parent;
  const symbol = found.checker.getSymbolAtLocation(name);
  if (!symbol || hasExportKeyword(parent) || writesTo(symbol, found).length > 0) return true;
  const callees = new Set(found.calls.map((call) => unwrap(call.expression)));
  return found.references.some(
    (node) => ts.isIdentifier(node) && node !== name && !callees.has(node) && variableSymbol(node, found.checker) === symbol,
  );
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
function isOnlyTested(value: ts.Node): boolean {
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

/** Find the builder used by a call, either directly or through a variable like `const sudo = api.tx.Sudo.sudo`. */
function transactionFor(call: ts.CallExpression, found: Found): RuntimeAccess | undefined {
  const callee = unwrap(call.expression);
  const direct = found.builders.get(callee);
  if (direct || !ts.isIdentifier(callee)) return direct;

  const symbol = found.checker.getSymbolAtLocation(callee);
  const declaration = singleDeclaration(symbol);
  if (!symbol || !declaration || !ts.isVariableDeclaration(declaration)) return undefined;
  const alias = declaration.initializer && found.builders.get(unwrap(declaration.initializer));
  return alias && writesTo(symbol, found).length === 0 ? alias : undefined;
}

type Field = [name: string, value: ts.Expression];

/** Pair each field name with its value. Use `*` for the whole argument if any field can't be named. */
function argumentFields(argument: ts.Expression | undefined): Field[] {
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

/** Extract the value from an object property, including shorthand `{ call }` and spreads `{ ...args }`. */
function propertyValue(property: ts.ObjectLiteralElementLike): ts.Expression | undefined {
  if (ts.isPropertyAssignment(property)) return property.initializer;
  if (ts.isShorthandPropertyAssignment(property)) return ts.isIdentifier(property.name) ? property.name : undefined;
  if (ts.isSpreadAssignment(property)) return property.expression;
  return undefined;
}

/** Keep each call once. If any source is unknown, the combined trace is incomplete. */
function combine(results: Carried[]): Carried {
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

type Follow = (source: ts.Expression | undefined) => Trace;

/** Each expression a trace went through, with whether it gave a list or object. */
type Visited = Map<ts.Expression, boolean>;

/** Says whether the trace accounts for one place that holds a list or object. */
type AccountsFor = (place: ts.Expression) => boolean;

/**
 * Trace one field back to all the transactions that could supply its value.
 * If we lose track of a value, keep the calls we found and set `complete` to false.
 */
function traceField(field: ts.Expression, found: Found): Carried {
  const visited: Visited = new Map();
  const traces: Trace[] = [];
  // One check per name that holds a list or object, and per helper that returns one.
  const checks = new Map<Symbol | ts.FunctionLikeDeclaration, () => boolean>();
  const checkMentions = (name: Symbol): void => {
    if (!checks.has(name)) checks.set(name, () => everyMentionSeen(name, found, accountsFor));
  };
  const checkCallers = (helper: ts.FunctionLikeDeclaration): void => {
    if (!checks.has(helper)) checks.set(helper, () => everyCallSeen(helper, found, accountsFor));
  };

  /** Visit each expression once per field to avoid cycles. */
  function visit(expression: ts.Expression | undefined, depth: number): Trace {
    if (!expression || depth > MAX_DEPTH) return UNKNOWN;
    const value = unwrap(expression);

    // Its calls are counted already. Whether it is a list still matters to the name that reaches it now.
    const seen = visited.get(value);
    if (seen !== undefined) return seen ? asChangeable(NO_CALLS) : NO_CALLS;
    visited.set(value, false);

    const trace = traceValue(value, (source) => visit(source, depth + 1));
    visited.set(value, trace.changeable);
    return trace;
  }

  /** Trace an expression by its kind, and note the names and helpers that give a list or object. */
  function traceValue(value: ts.Expression, follow: Follow): Trace {
    if (ts.isCallExpression(value)) {
      const trace = traceCall(value, found, follow);
      const helper = trace.changeable ? helperOf(value, found) : undefined;
      if (helper) checkCallers(helper);
      return trace;
    }
    if (ts.isIdentifier(value)) {
      const trace = traceName(value, found, follow);
      const symbol = variableSymbol(value, found.checker);
      if (trace.changeable && symbol) checkMentions(symbol);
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

  /** Give a list or object one more name: follow what is added through that name, and check its mentions too. */
  function watch(name: ts.Node): boolean {
    const symbol = ts.isIdentifier(name) ? variableSymbol(name, found.checker) : undefined;
    if (!symbol) return false;
    if (!checks.has(symbol)) traces.push(...writesTo(symbol, found).map((source) => visit(source, 0)));
    checkMentions(symbol);
    return true;
  }

  /**
   * True when the trace accounts for a place that holds a list or object: it went through the place,
   * the value is only read there, or it follows where the value goes next.
   */
  function accountsFor(place: ts.Expression): boolean {
    if (visited.has(place) || isOnlyRead(place, found)) return true;
    const value = outermost(place);
    const { parent } = value;
    if (ts.isAwaitExpression(parent)) return accountsFor(parent);
    // A second name: `const more = calls`, or `more = calls`, which is itself a value that holds the list.
    if (ts.isVariableDeclaration(parent) && parent.initializer === value) return watch(parent.name);
    if (ts.isBinaryExpression(parent) && found.assignments.some(({ source }) => source === value)) {
      return watch(unwrap(parent.left)) && accountsFor(parent);
    }
    // The parameter of a helper in this file.
    if (ts.isCallExpression(parent)) {
      const parameter = parameterGiven(value, parent, found);
      return parameter !== undefined && watch(parameter.name);
    }
    // Handed back by a helper: each of its callers has it.
    const helper = returnedBy(value);
    if (helper) checkCallers(helper);
    return helper !== undefined;
  }

  traces.push(visit(field, 0));
  // A list or object can be added to wherever it is reached, so each of those places gets checked.
  // Every check runs, also after one fails: it can lead to more calls. The checks grow while they run.
  let allSeen = true;
  for (const check of checks.values()) allSeen = check() && allSeen;
  const { calls, complete } = merge(traces);
  return { calls, complete: complete && allSeen };
}

/**
 * True when the trace accounts for every mention of a name that holds a list or object:
 * the mention starts a write the trace follows, or `accountsFor` says so.
 * Anywhere else, as in `submit(calls)` with `submit` from another file, code can add to it unseen.
 */
function everyMentionSeen(symbol: Symbol, found: Found, accountsFor: AccountsFor): boolean {
  const declarations = declarationsOf(symbol);
  // Another file can add to a list that is exported, or declared elsewhere.
  const isShared = (declaration: ts.Declaration): boolean =>
    hasExportKeyword(declaration) || (ts.isVariableDeclaration(declaration) && isDeclaredElsewhere(declaration));
  if (declarations.some(isShared)) return false;
  const declared = new Set<ts.Node | undefined>(declarations.map((declaration) => ts.getNameOfDeclaration(declaration)));

  const isMention = (node: ts.Expression): boolean =>
    ts.isIdentifier(node) &&
    node.text === symbol.name &&
    !declared.has(node) &&
    variableSymbol(node, found.checker) === symbol;
  const mentions = found.references.filter(isMention);
  return mentions.map((mention) => startsWrite(mention, found) || accountsFor(mention)).every(Boolean);
}

/** The same for a helper that returns a list or object: each of its callers gets it, as in `pending().push(tx)`. */
function everyCallSeen(helper: ts.FunctionLikeDeclaration, found: Found, accountsFor: AccountsFor): boolean {
  const callers = callersOf(helper, found);
  return callers.length > 0 && callers.map(accountsFor).every(Boolean);
}

/** The parameter of a helper in this file that an argument goes to: `list` for `calls` in `addTo(calls)`. */
function parameterGiven(argument: ts.Node, call: ts.CallExpression, found: Found): ts.ParameterDeclaration | undefined {
  const index = call.arguments.findIndex((each) => each === argument);
  const helper = index < 0 ? undefined : helperOf(call, found);
  // A spread shifts the arguments after it, and `arguments` reaches them without their names.
  if (!helper || call.arguments.slice(0, index).some(ts.isSpreadElement) || readsArguments(helper, found)) return undefined;
  const parameter = runtimeParameters(helper)[index];
  return parameter?.dotDotDotToken ? undefined : parameter;
}

/** In `function add(this: Client, list)`, the first argument goes to `list`. */
function runtimeParameters(fn: ts.FunctionLikeDeclaration): readonly ts.ParameterDeclaration[] {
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
function returnedBy(value: ts.Node): ts.FunctionLikeDeclaration | undefined {
  const { parent } = value;
  if (ts.isArrowFunction(parent)) return parent.body === value ? parent : undefined;
  if (!ts.isReturnStatement(parent)) return undefined;
  const fn = ts.findAncestor(parent, ts.isFunctionLikeDeclaration);
  // A generator hands its caller an iterator.
  return fn?.asteriskToken ? undefined : fn;
}

/** True when a value, or a part taken from it, is kept nowhere: it is only tested, or goes into a built call. */
function isOnlyRead(expression: ts.Expression, found: Found): boolean {
  const value = outermost(wholeAccess(expression));
  return isOnlyTested(value) || goesIntoBuiltCall(value, found);
}

/** The longest access an expression starts: `list.items[0]` for `list`. */
function wholeAccess(start: ts.Expression): ts.Expression {
  let access = start;
  for (;;) {
    const value = outermost(access);
    const { parent } = value;
    if (!ts.isPropertyAccessExpression(parent) && !ts.isElementAccessExpression(parent)) return access;
    if (parent.expression !== value) return access;
    access = parent;
  }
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

/** True when a value goes straight into a call the SDK builds, as in `batch({ calls })`. Building only reads it. */
function goesIntoBuiltCall(value: ts.Node, found: Found): boolean {
  for (;;) {
    const { parent } = value;
    if (ts.isCallExpression(parent)) {
      return parent.arguments.some((argument) => argument === value) && transactionFor(parent, found) !== undefined;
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

/** The local function or method of the same class that a call runs: `wrap(tx)` or `this.wrap(tx)`. */
function helperOf(call: ts.CallExpression, found: Found): ts.FunctionLikeDeclaration | undefined {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee)) return localFunction(callee, found);
  return ts.isPropertyAccessExpression(callee) && isThis(callee.expression) ? classMethod(callee, found) : undefined;
}

function isThis(expression: ts.Expression): boolean {
  return unwrap(expression).kind === ts.SyntaxKind.ThisKeyword;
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

/** Resolve the variable behind a name. In `{ call }` and `export { call }` the name itself is not the variable. */
function variableSymbol(name: ts.Identifier, checker: NameChecker): Symbol | undefined {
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
function singleDeclaration(symbol: Symbol | undefined): ts.Declaration | undefined {
  const declarations = declarationsOf(symbol);
  return declarations.length === 1 ? declarations[0] : undefined;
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

/** Match only the targets in a pattern. In `({ call: tx } = options)`, the write is to `tx`. */
function matchesTarget(target: ts.Expression, matches: (value: ts.Expression) => boolean): boolean {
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

/** The name an access starts from: `list` in `list.items[0]`. */
function rootOf(target: ts.Expression): ts.Expression {
  let root = unwrap(target);
  while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = unwrap(root.expression);
  return root;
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
function additionOf(call: ts.CallExpression, found: Found): Addition | undefined {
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

/** Find values assigned to a variable or added to its contents, as in `list[0] = tx` and `list.push(tx)`. */
function writesTo(symbol: Symbol, found: Found): ts.Expression[] {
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

/**
 * Find calls in this file. Match local functions and functions kept in an object by their declaration,
 * and class members by name alone.
 * An exported function has none we can rely on: other files can call it too.
 */
function callersOf(fn: ts.SignatureDeclaration, found: Found): ts.CallExpression[] {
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

/** True for `export function wrap` and `export const wrap = ...`, including `export default`. */
function hasExportKeyword(declaration: ts.Declaration): boolean {
  return (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) !== 0;
}

/** Split `x.wrap` or `x["wrap"]` into the object and the property name. */
function namedAccess(node: ts.Expression): { object: ts.Expression; key: string } | undefined {
  if (ts.isPropertyAccessExpression(node)) return { object: unwrap(node.expression), key: node.name.text };
  if (!ts.isElementAccessExpression(node)) return undefined;
  const key = unwrap(node.argumentExpression);
  return ts.isStringLiteralLikeNode(key) ? { object: unwrap(node.expression), key: key.text } : undefined;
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

/** Match writes to `x.build` or `x["build"]` on any object in the file. */
function writesProperty(name: string, assignments: readonly Assignment[]): boolean {
  return assignments.some(({ target }) => matchesTarget(target, (written) => namedAccess(written)?.key === name));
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

/** Check for `declare` on the variable or an enclosing block like `declare global`. */
function isDeclaredElsewhere(declaration: ts.VariableDeclaration): boolean {
  const hasDeclare = (node: ts.Node): boolean => {
    if (!ts.canHaveModifiers(node)) return false;
    return node.getModifiers()?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) ?? false;
  };
  return ts.findAncestor(declaration, hasDeclare) !== undefined;
}

/** Recognize arrow functions and `function` expressions that can be passed as values. */
function isFunctionLiteral(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/** The reverse of `unwrap`: step out to the outermost parentheses or TypeScript assertion around a value. */
function outermost(value: ts.Node): ts.Node {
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
function unwrap(expression: ts.Expression): ts.Expression {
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
