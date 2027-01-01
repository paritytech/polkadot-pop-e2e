// Tests use the descriptors the chain tests install and small SDK packages written for each test.
// The last test also needs fixtures/: see Testing in sdk-compat/README.md.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import SdkDescriptor from "../../inputs/descriptor/index.ts";
import type { ChainKey } from "../../model/types.ts";
import RuntimeAccesses from "../../inputs/runtime-access/index.ts";
import locateSdk from "../../inputs/sdk/index.ts";
import buildRequirements from "./index.ts";
import type { RequirementSet } from "./types.ts";

const CHAIN_TESTS = path.join(import.meta.dirname, "..", "..", "..", "..", "packages", "chain-tests");
const FIXTURES = path.join(import.meta.dirname, "..", "..", "fixtures");
const skip = fs.existsSync(FIXTURES) ? false : "fixtures/ not downloaded";

describe("buildRequirements", () => {
  /** The Paseo descriptors of a descriptors package: by default the one the chain tests install, which CI has. */
  const paseo = async (descriptors = locateSdk(CHAIN_TESTS).descriptors): Promise<Record<ChainKey, SdkDescriptor>> => {
    const load = (chain: string) => SdkDescriptor.load(path.join(descriptors, "chains", chain));
    return { individuality: await load("paseo-individuality"), assetHub: await load("paseo-asset-hub"), bulletin: await load("paseo-bulletin") };
  };

  /** Runtime accesses of one package whose src/read.ts is `source`. */
  const accessesOf = (source: string): RuntimeAccesses => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "requirements-"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@x/app" }));
    fs.writeFileSync(path.join(dir, "src", "read.ts"), source);
    return RuntimeAccesses.scan(dir);
  };

  /** Each chain's requirements as `selector placedBy`. */
  const placement = (set: RequirementSet) =>
    Object.fromEntries(set.chains.map((c) => [c.chain, c.entries.map((e) => `${e.selector} ${e.placedBy}`)]));

  it("puts a read on the chain the code names", async () => {
    const set = buildRequirements(await paseo(), accessesOf(`chain.individuality.query.Game.Players;`));
    assert.deepEqual(placement(set), {
      individuality: ["query:Game.Players chain"],
      assetHub: [],
      bulletin: [],
    });
    const [requirement] = set.chains[0]?.entries ?? [];
    assert.equal(requirement?.expected?.selector, "query:Game.Players");
    assert.equal(requirement?.direction, "both");
    assert.ok(requirement);
    requirement.selector = "tx:Game.report";
    assert.equal(requirement.direction, "encode");
  });

  it("puts a read with no chain on every chain whose descriptor has the pallet", async () => {
    const set = buildRequirements(await paseo(), accessesOf(`api.tx.Coinage.transfer(x);\napi.query.System.Number;`));
    assert.deepEqual(placement(set), {
      individuality: ["query:System.Number pallet", "tx:Coinage.transfer pallet"],
      assetHub: ["query:System.Number pallet"],
      bulletin: ["query:System.Number pallet"],
    });
  });

  describe("a call that is given calls", () => {
    const AUTHORIZE = `api.tx.TransactionStorage.authorize_account(x)`;

    it("goes where the calls it wraps go, not wherever its own pallet is", async () => {
      const set = buildRequirements(await paseo(), accessesOf(`api.tx.Sudo.sudo({ call: ${AUTHORIZE}.decodedCall });`));
      assert.deepEqual(placement(set), {
        individuality: [],
        assetHub: [],
        bulletin: ["tx:Sudo.sudo wrapped", "tx:TransactionStorage.authorize_account pallet"],
      });
      // On People: only People has Coinage. On every chain: all of them have System.
      const onPeople = buildRequirements(await paseo(), accessesOf(`api.tx.Sudo.sudo({ call: api.tx.Coinage.transfer(x).decodedCall });`));
      assert.deepEqual(placement(onPeople).individuality, ["tx:Coinage.transfer pallet", "tx:Sudo.sudo wrapped"]);
      assert.deepEqual([placement(onPeople).assetHub, placement(onPeople).bulletin], [[], []]);
      const anywhere = buildRequirements(await paseo(), accessesOf(`api.tx.Sudo.sudo({ call: api.tx.System.remark(x).decodedCall });`));
      assert.deepEqual(placement(anywhere).assetHub, ["tx:Sudo.sudo wrapped", "tx:System.remark pallet"]);
    });

    it("is not placed when the calls it wraps are on a chain this run does not check", async () => {
      const { individuality, assetHub } = await paseo();
      const set = buildRequirements({ individuality, assetHub }, accessesOf(`api.tx.Sudo.sudo({ call: ${AUTHORIZE}.decodedCall });`));
      assert.deepEqual(placement(set), { individuality: [], assetHub: [] });
      assert.deepEqual(set.unplaced.map((u) => u.selector), ["tx:Sudo.sudo", "tx:TransactionStorage.authorize_account"]);
    });

    it("follows a call inside a call inside a call, and a helper as bulletin-sdk's", async () => {
      const nested = `api.tx.Sudo.sudo({ call: api.tx.Utility.batch({ calls: [${AUTHORIZE}.decodedCall] }).decodedCall });`;
      assert.deepEqual(placement(buildRequirements(await paseo(), accessesOf(nested))), {
        individuality: [],
        assetHub: [],
        bulletin: ["tx:Sudo.sudo wrapped", "tx:TransactionStorage.authorize_account pallet", "tx:Utility.batch wrapped"],
      });
      const helper = `class Client {
        maybeSudo(tx) { return this.api.tx.Sudo.sudo({ call: tx.decodedCall }); }
        authorize(x) { return this.maybeSudo(this.${AUTHORIZE}); }
      }`;
      assert.deepEqual(placement(buildRequirements(await paseo(), accessesOf(helper))), {
        individuality: [],
        assetHub: [],
        bulletin: ["tx:Sudo.sudo wrapped", "tx:TransactionStorage.authorize_account pallet"],
      });
    });

    it("goes to every chain of a list of calls, also a call that a helper in the file adds", async () => {
      // Coinage is only on People and TransactionStorage only on Bulletin, so the batch is checked on both.
      const batch = `function addAuthorization(api, list) { list.push(${AUTHORIZE}.decodedCall); }
        const calls = [];
        if (onPeople) calls.push(api.tx.Coinage.transfer(x).decodedCall);
        else addAuthorization(api, calls);
        api.tx.Utility.batch_all({ calls });`;
      assert.deepEqual(placement(buildRequirements(await paseo(), accessesOf(batch))), {
        individuality: ["tx:Coinage.transfer pallet", "tx:Utility.batch_all wrapped"],
        assetHub: [],
        bulletin: ["tx:TransactionStorage.authorize_account pallet", "tx:Utility.batch_all wrapped"],
      });
    });

    it("keeps the chain its code names", async () => {
      const set = buildRequirements(await paseo(), accessesOf(`chain.assetHub.tx.Sudo.sudo({ call: api.tx.Coinage.transfer(x).decodedCall });`));
      assert.deepEqual(placement(set).assetHub, ["tx:Sudo.sudo chain"]);
      assert.deepEqual(placement(set).individuality, ["tx:Coinage.transfer pallet"]);
    });

    it("goes by its pallet, as before, when the calls it wraps could not all be followed", async () => {
      const everywhere = { individuality: ["tx:Sudo.sudo pallet"], assetHub: ["tx:Sudo.sudo pallet"], bulletin: ["tx:Sudo.sudo pallet"] };
      const imported = `import { inner } from "./other";\napi.tx.Sudo.sudo({ call: inner.decodedCall });`;
      assert.deepEqual(placement(buildRequirements(await paseo(), accessesOf(imported))), everywhere);
      const noCaller = `export const wrap = (api, tx) => api.tx.Sudo.sudo({ call: tx.decodedCall });`;
      assert.deepEqual(placement(buildRequirements(await paseo(), accessesOf(noCaller))), everywhere);
    });

    it("puts an entry that is only referred to with the calls of that entry in its file", async () => {
      const probe = `if (!api.tx.Sudo?.sudo) throw new Error("no sudo");`;
      const set = buildRequirements(await paseo(), accessesOf(`${probe}\napi.tx.Sudo.sudo({ call: ${AUTHORIZE}.decodedCall });`));
      assert.deepEqual(placement(set).individuality, []);
      assert.deepEqual(set.chains[2]?.entries.find((e) => e.selector === "tx:Sudo.sudo")?.accesses.map((a) => a.line), [1, 2]);
      // With no such call to go with: by its pallet.
      assert.deepEqual(placement(buildRequirements(await paseo(), accessesOf(probe))).individuality, ["tx:Sudo.sudo pallet"]);
    });

    /** The chains a selector was placed on. */
    const chainsWith = (set: RequirementSet, selector: string) =>
      set.chains.filter((c) => c.entries.some((e) => e.selector === selector)).map((c) => c.chain);

    it("stays off a chain that lacks its own pallet when the call it wraps was placed by pallet", async () => {
      // System is on every chain and Proxy is not on Bulletin. Both go out on one chain, so that chain has both.
      const proxy = (inner: string) => `api.tx.Proxy.proxy({ real, force_proxy_type: undefined, call: ${inner}.decodedCall });`;
      const guessed = buildRequirements(await paseo(), accessesOf(proxy(`api.tx.System.remark(x)`)));
      assert.deepEqual(chainsWith(guessed, "tx:System.remark"), ["individuality", "assetHub", "bulletin"]);
      assert.deepEqual(chainsWith(guessed, "tx:Proxy.proxy"), ["individuality", "assetHub"]);
      // When the code names the chain, the wrapper stays there, so the missing pallet gets reported.
      const named = buildRequirements(await paseo(), accessesOf(proxy(`chain.bulletin.tx.System.remark(x)`)));
      assert.deepEqual(chainsWith(named, "tx:Proxy.proxy"), ["bulletin"]);
    });

    it("goes by its pallet when the entry is also handed on and called where the scanner cannot see", async () => {
      const everywhere = ["individuality", "assetHub", "bulletin"];
      const throughName = `import { imported } from "./other";
        api.tx.Utility.batch({ calls: [api.tx.Coinage.transfer(x).decodedCall] });
        const entry = strict ? api.tx.Utility.batch_all : api.tx.Utility.batch;
        entry({ calls: imported });`;
      assert.deepEqual(chainsWith(buildRequirements(await paseo(), accessesOf(throughName)), "tx:Utility.batch"), everywhere);
      const asArgument = `import { imported, submit } from "./other";
        api.tx.Sudo.sudo({ call: api.tx.Coinage.transfer(x).decodedCall });
        submit(api.tx.Sudo.sudo, { call: imported });`;
      assert.deepEqual(chainsWith(buildRequirements(await paseo(), accessesOf(asArgument)), "tx:Sudo.sudo"), everywhere);
    });

    it("follows only a field that takes a call: bytes made from a call may be for another chain, as in XCM", async () => {
      const set = buildRequirements(await paseo(), accessesOf(`api.tx.System.remark({ remark: ${AUTHORIZE}.getEncodedData() });`));
      assert.deepEqual(placement(set).individuality, ["tx:System.remark pallet"]);
    });
  });

  it("keeps the reads no chain takes", async () => {
    const set = buildRequirements(await paseo(), accessesOf(`api.tx.NoSuchPallet.go(x);`));
    assert.deepEqual(set.unplaced.map((u) => u.selector), ["tx:NoSuchPallet.go"]);
  });

  it("leaves out chains without a descriptor, and keeps their reads as unplaced", async () => {
    const { individuality } = await paseo();
    const set = buildRequirements({ individuality }, accessesOf(`chain.bulletin.query.TransactionStorage.ByteFee;`));
    assert.deepEqual(set.chains.map((c) => c.chain), ["individuality"]);
    assert.deepEqual(set.unplaced.map((u) => `${u.chain} ${u.selector}`), ["bulletin query:TransactionStorage.ByteFee"]);
  });

  it("collects every access of a selector into one requirement", async () => {
    const set = buildRequirements(
      await paseo(),
      accessesOf(`chain.individuality.query.Game.Players;\nconst q = chain.individuality.query.Game;\nq.Players;`),
    );
    const entries = set.chains[0]?.entries ?? [];
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0]?.accesses.map((access) => access.line), [1, 3]);
  });

  it("has no expected type for an entry the descriptor lacks", async () => {
    const set = buildRequirements(await paseo(), accessesOf(`chain.individuality.query.Game.NoSuchEntry;`));
    const [requirement] = set.chains[0]?.entries ?? [];
    assert.equal(requirement?.selector, "query:Game.NoSuchEntry");
    assert.equal(requirement?.expected, null);
  });

  it("is optional only when every access is", async () => {
    const optional = async (source: string) => buildRequirements(await paseo(), accessesOf(source)).chains[0]?.entries[0]?.optional;
    assert.equal(await optional(`chain.individuality.query.Game?.Players;`), true);
    assert.equal(await optional(`chain.individuality.query.Game?.Players;\nchain.individuality.query.Game.Players;`), false);
  });

  it("derives optionality from the current accesses", async () => {
    const set = buildRequirements(await paseo(), accessesOf(`chain.individuality.query.Game?.Players;`));
    const requirement = set.chains[0]?.entries[0];
    assert.ok(requirement);
    assert.equal(requirement.optional, true);
    requirement.accesses = requirement.accesses.map((access) => ({ ...access, optional: false }));
    assert.equal(requirement.optional, false);
  });

  it("uses transactions on a chain with a tx requirement", async () => {
    const set = buildRequirements(await paseo(), accessesOf(`chain.individuality.tx.Game.report(x);\nchain.assetHub.query.System.Number;`));
    assert.deepEqual(
      set.chains.map((c) => `${c.chain} ${c.usesTransactions}`),
      ["individuality true", "assetHub false", "bulletin false"],
    );
    const people = set.chains[0];
    assert.ok(people);
    people.entries = [];
    assert.equal(people.usesTransactions, false);
  });

  it("builds R for the fixture SDKs", { skip }, async () => {
    const packages = path.join(FIXTURES, "product-sdk-0.42.0", "product-sdk", "packages");
    const set = buildRequirements(await paseo(path.join(packages, "descriptors")), RuntimeAccesses.scan(packages));
    assert.deepEqual(
      set.chains.map((c) => `${c.chain} ${c.entries.length}`),
      ["individuality 52", "assetHub 17", "bulletin 6"],
    );
    assert.deepEqual(set.unplaced, []);
    // cloud-storage wraps a Bulletin call in Sudo.sudo: a requirement on Bulletin only.
    const sudo = set.chains.map((c) => c.entries.find((e) => e.selector === "tx:Sudo.sudo")?.placedBy);
    assert.deepEqual(sudo, [undefined, undefined, "wrapped"]);
    const people = set.chains[0]?.entries ?? [];
    // Read with `?.`, which guards nothing: the typed API is a Proxy.
    assert.equal(people.find((e) => e.selector === "query:NetworkSuffix.NetworkSuffix")?.optional, true);
    // Read by the SDK, but not in its own descriptor: polkadot-api rejects it on any runtime.
    assert.equal(people.find((e) => e.selector === "constants:Score.Suffix")?.expected, null);
  });
});
