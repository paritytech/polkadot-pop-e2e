import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { metadata } from "@polkadot-api/substrate-bindings";
import SdkDescriptor from "../../inputs/descriptor/index.ts";
import buildRequirements from "../requirements/index.ts";
import type { Requirements } from "../requirements/types.ts";
import Runtime from "../../inputs/runtime/index.ts";
import RuntimeAccesses from "../../inputs/runtime-access/index.ts";
import MetadataView from "../../model/metadata-view/index.ts";
import type { Selector } from "../../model/types.ts";
import type { Requirement } from "../requirements/types.ts";
import { entryLevel } from "./entry.ts";
import { pipelineLevel } from "./pipeline.ts";
import check from "./index.ts";

// ── Hand-encoded metadata: one v0 pipeline and the types its extensions use ──

type V14 = Extract<Parameters<typeof metadata.enc>[0]["metadata"], { tag: "v14" }>["value"];
type Def = V14["lookup"][number]["def"];

// Type ids. A compact needs a value; the others encode without one.
const [COMPACT, NONE, FLAG, U32, STR] = [0, 1, 2, 3, 4];
const DEFS: Def[] = [
  { tag: "compact", value: U32 },
  { tag: "tuple", value: [] },
  { tag: "primitive", value: { tag: "bool", value: undefined } },
  { tag: "primitive", value: { tag: "u32", value: undefined } },
  { tag: "primitive", value: { tag: "str", value: undefined } },
];
const LOOKUP = DEFS.map((def, id) => ({ id, path: [], params: [], def, docs: [] }));

/** An extension: its name, then the types of its explicit and implicit values. */
type Extension = [identifier: string, type?: number, additionalSigned?: number];

/** Metadata whose v0 pipeline is `extensions`. By default an extension needs a value. */
const view = (...extensions: Extension[]) => {
  const signedExtensions = extensions.map(([identifier, type = COMPACT, additionalSigned = NONE]) => ({ identifier, type, additionalSigned }));
  const value: V14 = { lookup: LOOKUP, pallets: [], extrinsic: { type: NONE, version: 4, signedExtensions }, type: NONE, apis: [] };
  return new MetadataView(metadata.enc({ magicNumber: 0x6174656d, metadata: { tag: "v14", value } }));
};

describe("pipelineLevel", () => {
  const level = (descriptor: MetadataView, runtime: MetadataView) => {
    const { level, retyped } = pipelineLevel(0, descriptor, runtime, new Map());
    return { level, retyped };
  };

  it("leaves the order out, as polkadot-api takes it from the runtime", () => {
    assert.deepEqual(level(view(["A"], ["B"]), view(["A"], ["B"])), { level: "Identical", retyped: [] });
    assert.deepEqual(level(view(["A"], ["B"]), view(["B"], ["A"])), { level: "BackwardsCompatible", retyped: [] });
  });

  it("takes an added extension polkadot-api fills: a built-in one, or one whose values encode without a value", () => {
    for (const added of [["CheckMetadataHash"], ["Empty", NONE], ["Flag", FLAG, NONE], ["Count", U32, U32]] satisfies Extension[]) {
      assert.equal(level(view(["A"]), view(["A"], added)).level, "BackwardsCompatible", added[0]);
    }
  });

  it("calls an added extension Incompatible when either of its values needs one", () => {
    assert.equal(level(view(["A"]), view(["A"], ["Proof"])).level, "Incompatible");
    assert.equal(level(view(["A"]), view(["A"], ["Proof", NONE, COMPACT])).level, "Incompatible");
  });

  it("calls a dropped extension Partial, as the SDK may still pass a value for it", () => {
    assert.equal(level(view(["A"], ["B"]), view(["A"])).level, "Partial");
  });

  it("grades the types of an extension both have, wherever the runtime puts it", () => {
    assert.deepEqual(level(view(["A", U32], ["B"]), view(["B"], ["A", STR])), { level: "Incompatible", retyped: ["A"] });
  });
});

/**
 * Metadata with two pallets: `A.go(x)`, and `W`, whose `wrap(call)` and `wrap_as(who, call)`
 * take any call of the runtime. `x` and `who` have the types given.
 */
const withCalls = ({ x = U32, who = U32 } = {}) => {
  const [A_CALLS, W_CALLS, CALL, EXTRINSIC] = [5, 6, 7, 8];
  const field = (type: number, name?: string) => ({ name, type, typeName: undefined, docs: [] });
  const variants = (...list: [name: string, fields: ReturnType<typeof field>[]][]): Def => ({
    tag: "variant",
    value: list.map(([name, fields], index) => ({ name, fields, index, docs: [] })),
  });
  const defs: [id: number, def: Def][] = [
    [A_CALLS, variants(["go", [field(x, "x")]])],
    [W_CALLS, variants(["wrap", [field(CALL, "call")]], ["wrap_as", [field(who, "who"), field(CALL, "call")]])],
    [CALL, variants(["A", [field(A_CALLS)]], ["W", [field(W_CALLS)]])],
    [EXTRINSIC, { tag: "tuple", value: [] }],
  ];
  // The extrinsic type names the call type, as its `Call` parameter.
  const params = (id: number) => (id === EXTRINSIC ? [{ name: "Call", type: CALL }] : []);
  const lookup = [...LOOKUP, ...defs.map(([id, def]) => ({ id, path: [], params: params(id), def, docs: [] }))];
  const pallet = (name: string, calls: number, index: number) => ({
    name,
    storage: undefined,
    calls,
    events: undefined,
    constants: [],
    errors: undefined,
    index,
    docs: [],
  });
  const value: V14 = {
    lookup,
    pallets: [pallet("A", A_CALLS, 0), pallet("W", W_CALLS, 1)],
    extrinsic: { type: EXTRINSIC, version: 4, signedExtensions: [] },
    type: NONE,
    apis: [],
  };
  return new MetadataView(metadata.enc({ magicNumber: 0x6174656d, metadata: { tag: "v14", value } }));
};

describe("entryLevel on a call that takes a call", () => {
  const level = (selector: Selector, descriptor: MetadataView, runtime: MetadataView) => {
    const requirement = { selector, direction: "encode", expected: descriptor.entry(selector) ?? null } as Requirement;
    return entryLevel(requirement, descriptor, runtime, new Map());
  };

  it("leaves the call inside out: a changed call breaks its own entry, not the one it is passed in", () => {
    const [descriptor, runtime] = [withCalls(), withCalls({ x: STR })];
    assert.equal(descriptor.callType, 7);
    assert.equal(level("tx:A.go", descriptor, runtime), "Incompatible");
    assert.equal(level("tx:W.wrap", descriptor, runtime), "Identical");
    assert.equal(level("tx:W.wrap_as", descriptor, runtime), "Identical");
  });

  it("still grades the outer call's own fields", () => {
    const [descriptor, runtime] = [withCalls(), withCalls({ who: STR })];
    assert.equal(level("tx:W.wrap_as", descriptor, runtime), "Incompatible");
    assert.equal(level("tx:W.wrap", descriptor, runtime), "Identical");
  });
});

// People fixtures for SDK 0.42.0. Upgrade comparisons are in core/report/test.ts.
const FIXTURES = path.join(import.meta.dirname, "..", "..", "fixtures");
const skip = fs.existsSync(FIXTURES) ? false : "fixtures/ not downloaded";

describe("check on the fixtures", { skip }, () => {
  const packages = path.join(FIXTURES, "product-sdk-0.42.0", "product-sdk", "packages");
  const people = (release: string) =>
    new Runtime(fs.readFileSync(path.join(FIXTURES, `runtime-${release}`, "next_people_paseo_runtime.compact.compressed.wasm")));

  /** People's requirements for the accesses found: by default, everything the SDK reads. */
  const requirementsOf = async (runtimeAccesses = RuntimeAccesses.scan(packages)): Promise<Requirements> => {
    const descriptor = await SdkDescriptor.load(path.join(packages, "descriptors", "chains", "paseo-individuality"));
    const [requirements] = buildRequirements({ individuality: descriptor }, runtimeAccesses).chains;
    assert.ok(requirements);
    return requirements;
  };

  it("grades one runtime on its own, without live to compare against", async () => {
    const r = check(await requirementsOf(), people("0.3.1"));
    assert.equal(r.runtime.specVersion, 3001000);
    assert.deepEqual(
      r.entries.filter((e) => e.level === "Missing").map((e) => e.requirement.selector),
      ["constants:Score.Suffix"],
    );
    // D signs with v1, which v0.3.1 does not have yet. Its v0 adds VerifyMultiSignature,
    // which polkadot-api does not fill.
    assert.deepEqual(
      r.pipelines.map((p) => `v${p.version} ${p.level} ${p.actual === null ? "absent" : "present"}`),
      ["v0 Incompatible present", "v1 Missing absent"],
    );
  });

  it("grades an entry D lacks Incompatible, as polkadot-api rejects the read; a call is only Present", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@x/app" }));
    fs.writeFileSync(
      path.join(dir, "src", "read.ts"),
      "chain.individuality.query.Game.Players;\nchain.individuality.constants.System.BlockHashCount;\nchain.individuality.tx.System.remark(x);",
    );
    const requirements = await requirementsOf(RuntimeAccesses.scan(dir));
    for (const requirement of requirements.entries) requirement.expected = null;
    assert.deepEqual(
      check(requirements, people("0.3.4")).entries.map((e) => `${e.requirement.selector} ${e.level}`),
      ["constants:System.BlockHashCount Incompatible", "query:Game.Players Incompatible", "tx:System.remark Present"],
    );
  });

  it("grades People's highest version against D's highest when D lacks it", async () => {
    // SDK 0.28.0's D has only v0. People 0.3.4's v1 is that list plus CheckMetadataHash, which polkadot-api fills.
    const old = path.join(FIXTURES, "product-sdk-0.28.0", "product-sdk", "packages", "descriptors", "chains", "paseo-individuality");
    const descriptor = await SdkDescriptor.load(old);
    const runtime = people("0.3.4");
    const grade = (signsWithHighest: boolean) => pipelineLevel(1, descriptor, runtime, new Map(), signsWithHighest);
    assert.deepEqual(grade(true), { level: "BackwardsCompatible", retyped: [], expected: descriptor.pipelines[0] });
    // Other chains sign with v0 or the lowest version that fits: nothing to compare.
    assert.deepEqual(grade(false), { level: "Present", retyped: [], expected: null });
  });

  it("skips the pipelines on a chain the SDK uses no transactions on", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@x/reader" }));
    fs.writeFileSync(path.join(dir, "src", "read.ts"), "chain.individuality.query.Game.Players;");
    const r = check(await requirementsOf(RuntimeAccesses.scan(dir)), people("0.3.4"));
    assert.deepEqual(r.pipelines, []);
    assert.deepEqual(
      r.entries.map((e) => `${e.requirement.selector} ${e.level}`),
      ["query:Game.Players Identical"],
    );
  });
});
