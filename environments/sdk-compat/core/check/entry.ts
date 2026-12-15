// How well a runtime's entry fits what D expects, the way polkadot-api decides it at runtime (Rules 1 and 2).

import { entryPointsAreCompatible, type CompatibilityCache } from "@polkadot-api/metadata-compatibility";
import { LEVEL, worse } from "../level.ts";
import type MetadataView from "../../model/metadata-view/index.ts";
import type { Requirement } from "../requirements/types.ts";
import type { Level } from "../../model/types.ts";

const nodes = (view: MetadataView) => (id: number) => view.node(id);
const argumentNodes = (view: MetadataView) => (id: number) => view.argumentNode(id);

/**
 * D's expectation for one requirement against a runtime. The side graded follows who
 * encodes: the SDK encodes a call's arguments, decodes an event's or a constant's
 * value, and does both for storage and runtime calls. What it encodes is compared with the
 * call type left out (see `MetadataView.argumentNode`), so those grades get a cache of their own.
 */
export function entryLevel(
  requirement: Requirement,
  descriptor: MetadataView,
  runtime: MetadataView,
  cache: CompatibilityCache,
  argumentCache: CompatibilityCache = new Map(),
): Level {
  const actual = runtime.entry(requirement.selector);
  if (!actual) return "Missing";
  // polkadot-api rejects any read D lacks; a call only checks its args against the runtime.
  if (!requirement.expected) return requirement.direction === "encode" ? "Present" : "Incompatible";
  const { shape } = requirement.expected;
  const args = () =>
    LEVEL[entryPointsAreCompatible(shape, argumentNodes(descriptor), actual.shape, argumentNodes(runtime), argumentCache).args.level];
  const values = () => LEVEL[entryPointsAreCompatible(shape, nodes(descriptor), actual.shape, nodes(runtime), cache).values.level];
  if (requirement.direction === "encode") return args();
  if (requirement.direction === "decode") return values();
  return worse(args(), values());
}
