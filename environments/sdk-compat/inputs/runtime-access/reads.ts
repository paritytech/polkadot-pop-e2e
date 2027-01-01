import { resolve } from "node:path";
import * as ts from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { API, type Checker, type Symbol as TsSymbol } from "typescript/sync";
import { CHAIN_KEYS, KINDS } from "../../model/selector.ts";
import { declarationsOf } from "./trace/ast.ts";
import { recordWraps } from "./trace/index.ts";
import type { Assignment, Found, NameChecker } from "./trace/types.ts";
import type { RuntimeAccess } from "./types.ts";

/**
 * Find the runtime APIs used in one SDK source file without executing it.
 * `reportedAs` is the path to show in the report when it differs from the path on disk.
 */
export function readsIn(fileName: string, text: string, reportedAs = fileName): RuntimeAccess[] {
  // 1. Parse the source into a syntax tree. The checker tells us where each name was declared.
  using source = parseSourceCode(resolve(fileName), text);

  // 2. Prepare fresh collections for this file's runtime accesses and the code that uses them.
  const scanner = new RuntimeAccessScanner(source, reportedAs);

  // 3. Walk the tree once, inspecting each piece of code as we go.
  const found = scanner.scan();

  // 4. Trace the calls inside each transaction now that we have seen the whole file.
  recordWraps(found);
  return scanner.accesses;
}

interface ParsedSource extends Disposable {
  file: ts.SourceFile;
  checker: NameChecker;
}

/** Collect runtime accesses for the report and the information needed to trace their arguments. */
class RuntimeAccessScanner {
  readonly accesses: RuntimeAccess[] = [];
  readonly #builders = new Map<ts.Node, RuntimeAccess>();
  readonly #references: ts.Expression[] = [];
  readonly #functionCalls: ts.CallExpression[] = [];
  readonly #assignments: Assignment[] = [];
  readonly #source: ParsedSource;
  readonly #reportedAs: string;

  constructor(source: ParsedSource, reportedAs: string) {
    this.#source = source;
    this.#reportedAs = reportedAs;
  }

  scan(): Found {
    const visit = (node: ts.Node): void => {
      if (isInSourceTest(node)) return;
      this.#inspect(node);
      node.forEachChild(visit);
    };
    visit(this.#source.file);

    return {
      checker: this.#source.checker,
      builders: this.#builders,
      references: this.#references,
      functionCalls: this.#functionCalls,
      assignments: this.#assignments,
    };
  }

  /** One node can serve several purposes. A builder such as `api.tx.Sudo.sudo` is also a reference. */
  #inspect(node: ts.Node): void {
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      this.#references.push(node);
    }
    if (ts.isPropertyAccessExpression(node) && !isInsideLongerAccess(node)) this.#recordAccess(node);
    if (ts.isCallExpression(node)) this.#functionCalls.push(node);

    const assignment = assignmentOf(node);
    if (assignment) this.#assignments.push(assignment);
  }

  /**
   * Expand aliases, then find the runtime entry in the resulting path.
   * For example, `players.getValue` can expand to `chain.individuality.query.Game?.Players.getValue`,
   * which gives us `query:Game.Players` on `individuality` with optional chaining.
   */
  #recordAccess(node: ts.PropertyAccessExpression): void {
    const { checker, file } = this.#source;
    const path = fullPath(checker, node);
    const found = path && findEntry(path);
    if (!found) return;

    const { endsPath, ...entry } = found;
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const access = { ...entry, file: this.#reportedAs, line };
    this.accesses.push(access);

    // Keep the same object so recordWraps can add the trace to the reported access.
    if (endsPath && entry.selector.startsWith("tx:")) this.#builders.set(node, access);
  }
}

/** In `Game?.Players`, `Players` is marked optional. */
interface PathPart {
  name: string;
  optional: boolean;
}

type AccessPath = PathPart[];

// Limit alias expansion so circular references cannot loop.
const MAX_ALIAS_DEPTH = 10;

// `list = [a]`, `list ??= [a]`: what a name is given after its declaration.
const ASSIGNS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

/** Identify where an existing variable or property gets a new value. */
function assignmentOf(node: ts.Node): Assignment | undefined {
  if (ts.isBinaryExpression(node) && ASSIGNS.has(node.operatorToken.kind)) {
    return { target: node.left, source: node.right };
  }
  // A loop that declares its own variable is already traced through the declaration.
  if (ts.isForOfStatement(node) && !ts.isVariableDeclarationList(node.initializer)) {
    return { target: node.initializer, source: node.expression };
  }
  // In `({ call = fallback } = options)`, the default is another possible source.
  if (ts.isShorthandPropertyAssignment(node) && node.objectAssignmentInitializer && ts.isIdentifier(node.name)) {
    return { target: node.name, source: node.objectAssignmentInitializer };
  }
  return undefined;
}

/**
 * Expand a dot path through local const aliases. If `players` is an alias for
 * `query.Game.Players`, then `players.getValue` stands for `query.Game.Players.getValue`.
 * Calls and bracket accesses cannot be expanded as paths.
 */
function fullPath(checker: NameChecker, expression: ts.Expression, aliasDepth = 0): AccessPath | null {
  if (ts.isPropertyAccessExpression(expression)) {
    const before = fullPath(checker, expression.expression, aliasDepth);
    return before && [...before, { name: expression.name.text, optional: expression.questionDotToken !== undefined }];
  }
  // Parentheses, non-null assertions, and casts don't change the path.
  if (ts.isParenthesizedExpression(expression) || ts.isNonNullExpression(expression) || ts.isAsExpression(expression)) {
    return fullPath(checker, expression.expression, aliasDepth);
  }
  if (ts.isIdentifier(expression)) {
    return aliasedPath(checker, expression, aliasDepth) ?? [{ name: expression.text, optional: false }];
  }
  // A class that keeps its client on a field: bulletin-sdk's `this.api.tx.TransactionStorage.store`.
  if (expression.kind === ts.SyntaxKind.ThisKeyword) return [{ name: "this", optional: false }];
  return null;
}

/**
 * Look up the value assigned to a const alias. Treat `const { query } = chain.individuality`
 * like `const query = chain.individuality.query`. Don't follow `let`: it can be reassigned.
 */
function aliasedPath(checker: NameChecker, name: ts.Identifier, aliasDepth: number): AccessPath | null {
  if (aliasDepth >= MAX_ALIAS_DEPTH) return null;
  const declaration = declarationsOf(checker.getSymbolAtLocation(name))[0];
  if (!declaration) return null;

  if (ts.isVariableDeclaration(declaration)) {
    if (!isConst(declaration) || !declaration.initializer) return null;
    return fullPath(checker, declaration.initializer, aliasDepth + 1);
  }
  if (ts.isBindingElement(declaration)) {
    const destructured = destructuredNames(declaration);
    if (!destructured || !isConst(destructured.from) || !destructured.from.initializer) return null;
    const assigned = fullPath(checker, destructured.from.initializer, aliasDepth + 1);
    return assigned && [...assigned, ...destructured.names];
  }
  return null;
}

/**
 * Follow the properties picked out by object destructuring. In
 * `const { query: { Game: game } } = chain.individuality`, `game` picks out `query.Game`.
 * Also return the declaration so the caller can find the value being destructured.
 */
function destructuredNames(element: ts.BindingElement): { from: ts.VariableDeclaration; names: AccessPath } | null {
  const names: AccessPath = [];
  let node: ts.Node = element;
  while (ts.isBindingElement(node)) {
    if (!ts.isObjectBindingPattern(node.parent)) return null;
    const key = node.propertyName ?? node.name;
    if (!key || !ts.isIdentifier(key)) return null;
    names.unshift({ name: key.text, optional: false });
    node = node.parent.parent;
  }
  return ts.isVariableDeclaration(node) ? { from: node, names } : null;
}

/**
 * Find the first PAPI-shaped access, such as `query.Game.Players`. The name just
 * before `query` gives the chain if it is a known key: `individuality.query` names
 * the chain, but `api.query` leaves it unknown. `endsPath`: nothing follows the entry, as
 * in `api.tx.Sudo.sudo`, which a call then builds; not `query.Game.Players.getValue`.
 */
function findEntry(path: AccessPath): (Pick<RuntimeAccess, "selector" | "chain" | "optional"> & { endsPath: boolean }) | null {
  for (let i = 0; i + 2 < path.length; i++) {
    const kind = KINDS.find((k) => k === path[i]?.name);
    const pallet = path[i + 1];
    const entry = path[i + 2];
    if (!kind || !pallet || !entry || !/^[A-Z]/.test(pallet.name)) continue;
    const before = path[i - 1]?.name;
    return {
      selector: `${kind}:${pallet.name}.${entry.name}`,
      chain: CHAIN_KEYS.find((key) => key === before) ?? null,
      optional: pallet.optional || entry.optional,
      endsPath: i + 3 === path.length,
    };
  }
  return null;
}

// One compiler process serves every file. The first file starts it, and it ends with this process.
let compiler: API | undefined;

/**
 * Parse just this file. We use TypeScript to resolve local names without following imports
 * or checking types. Walking the tree is local, but each checker query calls the compiler process.
 */
function parseSourceCode(fileName: string, text: string): ParsedSource {
  compiler ??= new API();
  const snapshot = compiler.createSnapshot({
    fileSystem: createFileSystem([[fileName, text]]),
    createPrograms: [
      { rootFiles: [fileName], compilerOptions: { noLib: true, noResolve: true, allowJs: true, noEmit: true, types: [] } },
    ],
  });
  const [program] = snapshot.operation.createdPrograms;
  const checker = snapshot.getProject(program.id)?.checker;
  const file = program.getSourceFile(fileName);
  if (!checker || !file) throw new Error(`${fileName}: TypeScript did not open the file`);
  return { checker: remembering(checker), file, [Symbol.dispose]: () => snapshot.dispose() };
}

/** Ask the compiler process about each node once: the trace needs the same answers many times. */
function remembering(checker: Checker): NameChecker {
  const once = (ask: (node: ts.Node) => TsSymbol | undefined) => {
    const answers = new Map<ts.Node, TsSymbol | undefined>();
    return (node: ts.Node): TsSymbol | undefined => {
      if (!answers.has(node)) answers.set(node, ask(node));
      return answers.get(node);
    };
  };
  return {
    getSymbolAtLocation: once((node) => checker.getSymbolAtLocation(node)),
    getShorthandAssignmentValueSymbol: once((node) => checker.getShorthandAssignmentValueSymbol(node)),
    getExportSpecifierLocalTargetSymbol: once((node) => checker.getExportSpecifierLocalTargetSymbol(node)),
  };
}

function isConst(declaration: ts.VariableDeclaration): boolean {
  return (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;
}

/** `if (import.meta.vitest) { ... }`: tests kept inside a source file. */
function isInSourceTest(node: ts.Node): boolean {
  return ts.isIfStatement(node) && node.expression.getText() === "import.meta.vitest";
}

/** Analyze `a.b.c` once, rather than also analyzing its `a.b` prefix. */
function isInsideLongerAccess(node: ts.PropertyAccessExpression): boolean {
  return ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node;
}
