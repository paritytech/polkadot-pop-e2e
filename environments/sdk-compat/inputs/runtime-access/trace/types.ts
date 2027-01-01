import type * as ts from "typescript/ast";
import type { Symbol } from "typescript/sync";
import type { RuntimeAccess, TraceResult } from "../types.ts";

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

/** The information collected in one source file before tracing any transaction arguments. */
export interface Found {
  /** Resolves a name in the source to the variable or function it refers to. */
  checker: NameChecker;

  /** Transaction builders such as `api.tx.Sudo.sudo`, indexed by their source expression. */
  builders: ReadonlyMap<ts.Node, RuntimeAccess>;

  /** Names and property accesses, such as `list`, `list.push` and `list[0]`. */
  references: readonly ts.Expression[];

  /** All JavaScript function calls, including helpers and methods such as `calls.push(tx)`. */
  functionCalls: readonly ts.CallExpression[];

  /** Places where an existing variable or property receives a new value. */
  assignments: readonly Assignment[];
}

/** A trace in progress, while we still need to check for changes through other names. */
export interface Trace extends TraceResult {
  /** The value is, or came from, a list or object that other code can still add to. */
  changeable: boolean;
}
