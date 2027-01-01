// The runtime accesses in one source file, found in two steps:
//
//   1. fullPath   what an expression stands for, with const aliases replaced by what they hold:
//                 `players.getValue` -> chain.individuality.query.Game?.Players.getValue
//   2. findEntry  the `<kind>.<Pallet>.<entry>` in that path:
//                 -> query:Game.Players on individuality, optional
//
// It parses the file with TypeScript but checks no types: the program exists only so
// the checker can say which declaration a local name refers to. The compiler runs as a
// child process: walking the parsed file is local, asking the checker is a call to it.
//
// A third step, recordWraps in trace/index.ts, links each transaction to the calls it wraps.

import { resolve } from "node:path";
import * as ts from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { API, type Checker, type Symbol as TsSymbol } from "typescript/sync";
import { CHAIN_KEYS, KINDS } from "../../model/selector.ts";
import { declarationsOf } from "./trace/ast.ts";
import { recordWraps } from "./trace/index.ts";
import type { Assignment, NameChecker } from "./trace/types.ts";
import type { RuntimeAccess } from "./types.ts";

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

/** `reportedAs`: the path the accesses carry, when it is not the one the file was read from. */
export function readsIn(fileName: string, text: string, reportedAs = fileName): RuntimeAccess[] {
  using snapshot = singleFileSnapshot(resolve(fileName), text);
  const { checker, file } = snapshot;
  const reads: RuntimeAccess[] = [];
  // Collect references alongside calls so both exclude in-source tests.
  const builders = new Map<ts.Node, RuntimeAccess>();
  const references: ts.Expression[] = [];
  const calls: ts.CallExpression[] = [];
  const assignments: Assignment[] = [];

  const visit = (node: ts.Node): void => {
    if (isInSourceTest(node)) return;
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      references.push(node);
    }
    if (ts.isPropertyAccessExpression(node) && !isInsideLongerAccess(node)) {
      const path = fullPath(checker, node);
      const found = path && findEntry(path);
      if (found) {
        const { endsPath, ...entry } = found;
        const read = { ...entry, file: reportedAs, line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1 };
        reads.push(read);
        if (endsPath && entry.selector.startsWith("tx:")) builders.set(node, read);
      }
    }
    if (ts.isCallExpression(node)) calls.push(node);
    if (ts.isBinaryExpression(node) && ASSIGNS.has(node.operatorToken.kind)) {
      assignments.push({ target: node.left, source: node.right });
    }
    // A loop that declares its own variable is already traced through the declaration.
    if (ts.isForOfStatement(node) && !ts.isVariableDeclarationList(node.initializer)) {
      assignments.push({ target: node.initializer, source: node.expression });
    }
    // In `({ call = fallback } = options)`, the default is another possible source.
    if (ts.isShorthandPropertyAssignment(node) && node.objectAssignmentInitializer && ts.isIdentifier(node.name)) {
      assignments.push({ target: node.name, source: node.objectAssignmentInitializer });
    }
    node.forEachChild(visit);
  };
  visit(file);
  recordWraps({ checker, builders, references, calls, assignments });
  return reads;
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

/** Give TypeScript just this file so it can resolve local names without following imports. */
function singleFileSnapshot(fileName: string, text: string): Disposable & { checker: NameChecker; file: ts.SourceFile } {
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
