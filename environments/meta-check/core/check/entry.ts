// How well a runtime's entry fits what D expects, the way polkadot-api decides it at runtime (Rules 1 and 2).

import { entryPointsAreCompatible, type CompatibilityCache } from "@polkadot-api/metadata-compatibility";
import { LEVEL, worse } from "../level.ts";
import type MetadataView from "../../model/metadata-view/index.ts";
import type { Requirement } from "../requirements/types.ts";
import type { Level } from "../../model/types.ts";

const nodes = (view: MetadataView) => (id: number) => view.node(id);

/**
 * D's expectation for one requirement against a runtime. The side graded follows who
 * encodes: the SDK encodes a call's arguments, decodes an event's or a constant's
 * value, and does both for storage and runtime calls.
 */
export function entryLevel(
  requirement: Requirement,
  descriptor: MetadataView,
  runtime: MetadataView,
  cache: CompatibilityCache,
): Level {
  const actual = runtime.entry(requirement.selector);
  if (!actual) return "Missing";
  // polkadot-api rejects any read D lacks; a call only checks its args against the runtime.
  if (!requirement.expected) return requirement.direction === "encode" ? "Present" : "Incompatible";
  const { args, values } = entryPointsAreCompatible(
    requirement.expected.shape,
    nodes(descriptor),
    actual.shape,
    nodes(runtime),
    cache,
  );
  if (requirement.direction === "encode") return LEVEL[args.level];
  if (requirement.direction === "decode") return LEVEL[values.level];
  return worse(LEVEL[args.level], LEVEL[values.level]);
}
