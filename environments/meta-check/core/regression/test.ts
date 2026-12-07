import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EntryCheck, PipelineCheck, RuntimeCheck } from "../check/types.ts";
import type { PipelineChange } from "../diff/types.ts";
import type { Requirement } from "../requirements/types.ts";
import type { Level, Selector } from "../../model/types.ts";
import regression, { verdict, violatesVersionLock } from "./index.ts";

describe("verdict", () => {
  const cases: [Level, Level, string][] = [
    ["Identical", "BackwardsCompatible", "ok"],
    ["Identical", "Present", "ok"],
    ["Partial", "Identical", "ok"],
    ["BackwardsCompatible", "Partial", "breaking"], // a new Partial breaks
    ["Partial", "Partial", "pre-existing"], // an old one does not
    ["Identical", "Incompatible", "breaking"],
    ["Present", "Missing", "breaking"],
    ["Incompatible", "Missing", "pre-existing"],
    ["Incompatible", "Partial", "pre-existing"],
    ["Missing", "Missing", "pre-existing"],
  ];
  for (const [before, after, expected] of cases) {
    it(`${before} -> ${after} is ${expected}`, () => assert.equal(verdict(before, after), expected));
  }
});

describe("violatesVersionLock", () => {
  /** One extension version's change as diff reports it: both runtimes' lists, null where one lacks the version. */
  const change = (status: PipelineChange["status"]): PipelineChange => ({
    version: 0,
    status,
    live: status === "added" ? null : ["A", "B"],
    candidate: status === "removed" ? null : ["A"],
    added: [],
    removed: status === "added" ? [] : ["B"],
    reordered: false,
    retyped: [],
  });

  it("holds a version both runtimes have to the lock: a change in it violates", () => {
    assert.equal(violatesVersionLock(change("changed")), true);
  });

  it("lets the candidate add or remove a version, and leave one as it is", () => {
    assert.equal(violatesVersionLock(change("added")), false);
    assert.equal(violatesVersionLock(change("removed")), false);
    // diff reports no change for a version both runtimes have alike.
    assert.equal(violatesVersionLock(null), false);
  });
});

// ── Hand-built checks ────────────────────────────────────

const requirement = (selector: Selector, optional = false): Requirement => ({
  selector,
  direction: "both",
  expected: null,
  accesses: [],
  placedBy: "chain",
  optional,
});

const pipelineCheck = (version: number, level: Level, overrides: Partial<PipelineCheck> = {}): PipelineCheck => ({
  version,
  expected: ["A", "B"],
  actual: ["A", "B"],
  level,
  retyped: [],
  ...overrides,
});

const runtimeCheck = (specVersion: number, entries: EntryCheck[], pipelines: PipelineCheck[] = []): RuntimeCheck => ({
  chain: "individuality",
  descriptor: { chain: "paseo-individuality", codeHash: "0x00" },
  runtime: { specName: "people", specVersion, transactionVersion: 1, codeHash: `0x${specVersion}` },
  entries,
  pipelines,
});

describe("regression", () => {
  const players = requirement("query:Game.Players");
  const suffix = requirement("constants:Score.Suffix", true);
  const versions = (onLive: RuntimeCheck, onCandidate: RuntimeCheck) =>
    regression(onLive, onCandidate).pipelines.map((p) => `v${p.version} ${p.before}->${p.after} ${p.verdict}`);

  it("pairs each requirement's grade on live with its grade on the candidate", () => {
    const { entries } = regression(
      runtimeCheck(1, [
        { requirement: suffix, level: "Identical" },
        { requirement: players, level: "Identical" },
      ]),
      runtimeCheck(2, [
        { requirement: suffix, level: "Missing" },
        { requirement: players, level: "Partial" },
      ]),
    );
    assert.deepEqual(
      entries.map((e) => `${e.requirement.selector} ${e.before}->${e.after} ${e.verdict}`),
      ["constants:Score.Suffix Identical->Missing breaking", "query:Game.Players Identical->Partial breaking"],
    );
  });

  it("gives a read written with ?. no pass: the typed API is a Proxy, so a missing entry throws", () => {
    const { entries } = regression(
      runtimeCheck(1, [{ requirement: suffix, level: "Identical" }]),
      runtimeCheck(2, [{ requirement: suffix, level: "Missing" }]),
    );
    assert.equal(suffix.optional, true);
    assert.equal(entries[0]?.verdict, "breaking");
  });

  it("grades a version only one runtime has as Missing on the other", () => {
    // The candidate drops v0, which D signs with, and adds v1, which D lacks and hosts now sign with.
    const onLive = runtimeCheck(1, [], [pipelineCheck(0, "Identical")]);
    const onCandidate = runtimeCheck(2, [], [pipelineCheck(1, "Present", { expected: null, actual: ["C"] })]);
    assert.deepEqual(versions(onLive, onCandidate), ["v0 Identical->Missing breaking", "v1 Missing->Present breaking"]);
  });

  it("holds People's new highest version to D: person-origin transactions sign with it", () => {
    const onLive = runtimeCheck(1, [], [pipelineCheck(0, "Identical"), pipelineCheck(1, "Missing", { actual: null })]);
    const adds = (level: Level) => runtimeCheck(2, [], [pipelineCheck(0, "Identical"), pipelineCheck(1, level)]);
    assert.deepEqual(versions(onLive, adds("Identical")), ["v0 Identical->Identical ok", "v1 Missing->Identical ok"]);
    assert.deepEqual(versions(onLive, adds("Partial")), ["v0 Identical->Identical ok", "v1 Missing->Partial breaking"]);
    // check found no list of D's to grade it against: breaking by default.
    const lacks = runtimeCheck(2, [], [pipelineCheck(0, "Identical"), pipelineCheck(1, "Present", { expected: null })]);
    assert.deepEqual(versions(runtimeCheck(1, [], [pipelineCheck(0, "Identical")]), lacks), [
      "v0 Identical->Identical ok",
      "v1 Missing->Present breaking",
    ]);
  });

  it("lets a new highest version D lacks pass on other chains: they sign with v0 or the lowest that fits", () => {
    const onAssetHub = (check: RuntimeCheck): RuntimeCheck => ({ ...check, chain: "assetHub" });
    const onLive = onAssetHub(runtimeCheck(1, [], [pipelineCheck(0, "Identical")]));
    const onCandidate = onAssetHub(
      runtimeCheck(2, [], [pipelineCheck(0, "Identical"), pipelineCheck(1, "Present", { expected: null })]),
    );
    assert.deepEqual(versions(onLive, onCandidate), ["v0 Identical->Identical ok", "v1 Missing->Present ok"]);
  });

  it("lets a new version below the highest pass when D lacks it", () => {
    const onLive = runtimeCheck(1, [], [pipelineCheck(0, "Identical"), pipelineCheck(2, "Missing", { actual: null })]);
    const onCandidate = runtimeCheck(2, [], [
      pipelineCheck(0, "Identical"),
      pipelineCheck(1, "Present", { expected: null }),
      pipelineCheck(2, "Identical"),
    ]);
    assert.deepEqual(versions(onLive, onCandidate), [
      "v0 Identical->Identical ok",
      "v1 Missing->Present ok",
      "v2 Missing->Identical ok",
    ]);
  });

  it("lets a version D does not sign with disappear", () => {
    const onLive = runtimeCheck(1, [], [pipelineCheck(0, "Present", { expected: null })]);
    assert.deepEqual(versions(onLive, runtimeCheck(2, [])), ["v0 Present->Missing ok"]);
  });

  it("orders the versions, whichever runtime has them", () => {
    const onLive = runtimeCheck(1, [], [pipelineCheck(1, "Identical")]);
    const onCandidate = runtimeCheck(2, [], [pipelineCheck(1, "Identical"), pipelineCheck(0, "Present", { expected: null })]);
    assert.deepEqual(versions(onLive, onCandidate), ["v0 Missing->Present ok", "v1 Identical->Identical ok"]);
  });

  it("refuses checks of different requirements or chains", () => {
    const onLive = runtimeCheck(1, [{ requirement: players, level: "Identical" }]);
    const different = /checked against different requirements/;
    assert.throws(() => regression(onLive, runtimeCheck(2, [])), different);
    assert.throws(() => regression(onLive, runtimeCheck(2, [{ requirement: suffix, level: "Identical" }])), different);
    assert.throws(() => regression(onLive, { ...onLive, chain: "assetHub" }), different);
    const longer = runtimeCheck(2, [
      { requirement: players, level: "Identical" },
      { requirement: suffix, level: "Identical" },
    ]);
    assert.throws(() => regression(onLive, longer), different);
  });
});
