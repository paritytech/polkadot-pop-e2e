import type * as ts from "typescript/ast";
import type { Symbol } from "typescript/sync";
import type { Carried, RuntimeAccess } from "../types.ts";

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

/** A trace in progress. `changeable`: the value is, or came out of, a list or object that code can still add to. */
export interface Trace extends Carried {
  changeable: boolean;
}
