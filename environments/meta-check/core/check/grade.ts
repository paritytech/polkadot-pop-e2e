// How well a runtime fits what D expects, the way polkadot-api decides it at runtime:
// per entry (Rules 1 and 2) and per extension pipeline (Rule 3).

import {
  CompatibilityLevel,
  entryPointsAreCompatible,
  voidEntryPointNode,
  type CompatibilityCache,
  type EntryPoint,
} from "@polkadot-api/metadata-compatibility";
import { worse } from "../level.ts";
import type MetadataView from "../../model/metadata-view/index.ts";
import type { Requirement } from "../requirements/types.ts";
import type { Level } from "../../model/types.ts";

const LEVEL: Record<CompatibilityLevel, Level> = {
  [CompatibilityLevel.Incompatible]: "Incompatible",
  [CompatibilityLevel.Partial]: "Partial",
  [CompatibilityLevel.BackwardsCompatible]: "BackwardsCompatible",
  [CompatibilityLevel.Identical]: "Identical",
};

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

type Extension = MetadataView["metadata"]["extrinsic"]["extensionsByVersion"][number][number];

/** The signer encodes both an extension's explicit value and its implicit (additional signed) one. */
const encodes = (typeId: number): EntryPoint => ({
  args: { type: "lookup", value: typeId },
  values: voidEntryPointNode,
});

// Extensions polkadot-api fills by itself: CheckNonce, and the rest in
// @polkadot-api/signers-common's common enhancer.
const FILLED: ReadonlySet<string> = new Set([
  "ChargeAssetTxPayment",
  "ChargeTransactionPayment",
  "CheckGenesis",
  "CheckMetadataHash",
  "CheckMortality",
  "CheckNonce",
  "CheckSpecVersion",
  "CheckTxVersion",
]);

const highest = (view: MetadataView) => Math.max(...Object.keys(view.pipelines).map(Number));

// D's list for a version. Where the SDK signs with the runtime's highest version and D lacks it, that's D's highest.
// Not modelled: an SDK that refuses any version but v0, as 0.28.0 does.
function expectedList(version: number, descriptor: MetadataView, runtime: MetadataView, signsWithHighest: boolean) {
  const lists = descriptor.metadata.extrinsic.extensionsByVersion;
  if (lists[version] || !signsWithHighest) return lists[version];
  const pastD = version === highest(runtime) && version > highest(descriptor);
  return pastD ? lists[highest(descriptor)] : undefined;
}

/**
 * D's pipeline for one extension version against a runtime's. polkadot-api takes the
 * order from the runtime and finds each extension by name, so the order is not graded.
 * An extension D lacks is Incompatible unless polkadot-api fills it, and one the runtime
 * dropped is Partial. Each extension on both is graded like a call's arguments.
 * `retyped` names the extensions whose types are not Identical.
 * `expected`: the identifiers of D's list it was graded against; null when there is none.
 */
export function pipelineLevel(
  version: number,
  descriptor: MetadataView,
  runtime: MetadataView,
  cache: CompatibilityCache,
  signsWithHighest = false,
): { level: Level; retyped: string[]; expected: string[] | null } {
  const expected = expectedList(version, descriptor, runtime, signsWithHighest);
  const actual = runtime.metadata.extrinsic.extensionsByVersion[version];
  if (!expected) return { level: actual ? "Present" : "Missing", retyped: [], expected: null };
  const ids = (list: Extension[]) => list.map((extension) => extension.identifier);
  const expectedIds = ids(expected);
  if (!actual) return { level: "Missing", retyped: [], expected: expectedIds };
  const actualIds = ids(actual);

  let level: Level = expectedIds.join() === actualIds.join() ? "Identical" : "BackwardsCompatible";
  // The SDK may still pass a value for it, which the host signer refuses when no version takes it.
  if (expectedIds.some((id) => !actualIds.includes(id))) level = worse(level, "Partial");
  const filled = (extension: Extension) =>
    FILLED.has(extension.identifier) ||
    (runtime.encodesWithoutValue(extension.type) && runtime.encodesWithoutValue(extension.additionalSigned));
  if (!actual.every((extension) => expectedIds.includes(extension.identifier) || filled(extension))) {
    level = "Incompatible";
  }

  const grade = (from: number, to: number) =>
    LEVEL[entryPointsAreCompatible(encodes(from), nodes(descriptor), encodes(to), nodes(runtime), cache).args.level];
  const retyped: string[] = [];
  for (const extension of expected) {
    const other = actual.find((candidate) => candidate.identifier === extension.identifier);
    if (!other) continue;
    const extensionLevel = worse(grade(extension.type, other.type), grade(extension.additionalSigned, other.additionalSigned));
    if (extensionLevel !== "Identical") retyped.push(extension.identifier);
    level = worse(level, extensionLevel);
  }
  return { level, retyped, expected: expectedIds };
}
