import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { readsIn } from "./reads.ts";
import RuntimeAccesses from "./index.ts";

/** The reads in a snippet, as `selector chain line`. */
const reads = (source: string): string[] =>
  readsIn("snippet.ts", source).map((r) => `${r.selector} ${r.chain ?? "-"} ${r.line}`);

describe("readsIn", () => {
  it("reads a direct access, with or without optional chaining", () => {
    assert.deepEqual(
      reads(`
        chain.individuality.query.Game.Players.getValue(key);
        chain.individuality.query?.NetworkSuffix?.NetworkSuffix;
        chain.assetHub.apis.NftsApi.owner();
      `),
      [
        "query:Game.Players individuality 2",
        "query:NetworkSuffix.NetworkSuffix individuality 3",
        "apis:NftsApi.owner assetHub 4",
      ],
    );
  });

  it("maps each API word to its kind", () => {
    assert.deepEqual(
      reads(`
        api.tx.Coinage.transfer(args);
        api.constants.Resources.MaxUsernameLength;
        api.event.System.ExtrinsicSuccess.watch();
        api.view.Assets.balance_of(who);
      `),
      ["tx:Coinage.transfer - 2", "constants:Resources.MaxUsernameLength - 3", "event:System.ExtrinsicSuccess - 4", "view:Assets.balance_of - 5"],
    );
  });

  it("does not read a chain whose access stops before the entry", () => {
    assert.deepEqual(reads(`const query = chain.individuality.query.Game;`), []);
  });

  it("follows const aliases", () => {
    assert.deepEqual(
      reads(`
        const query = chain.individuality.query.Game;
        query.Players.getValue(key);
        const api = chain.individuality;
        const q = api.query;
        q.Score.Participants;
      `),
      ["query:Game.Players individuality 3", "query:Score.Participants individuality 6"],
    );
  });

  it("follows destructuring, renamed and nested", () => {
    assert.deepEqual(
      reads(`
        const { query } = chain.individuality;
        query.Game.Players;
        const { constants: c } = chain.individuality;
        c.Resources.MaxUsernameLength;
        const { individuality: { tx } } = chain;
        tx.Game.sign_up(args);
      `),
      [
        "query:Game.Players individuality 3",
        "constants:Resources.MaxUsernameLength individuality 5",
        "tx:Game.sign_up individuality 7",
      ],
    );
  });

  it("follows only the alias in scope", () => {
    assert.deepEqual(
      reads(`
        function people() {
          const query = chain.individuality.query;
          return query.Game.Players;
        }
        function assets() {
          const query = chain.assetHub.query;
          return query.Assets.Asset;
        }
      `),
      ["query:Game.Players individuality 4", "query:Assets.Asset assetHub 8"],
    );
  });

  it("does not follow a let, which can be reassigned: the read stays, without its chain", () => {
    assert.deepEqual(
      reads(`
        let query = chain.individuality.query;
        query.Game.Players;
      `),
      ["query:Game.Players - 3"],
    );
  });

  it("marks a read optional when the pallet or the entry is reached with ?.", () => {
    const optional = (source: string) => readsIn("snippet.ts", source).map((r) => `${r.selector} ${r.optional}`);
    assert.deepEqual(
      optional(`
        chain.individuality.query.Game.Players;
        chain.individuality.query?.NetworkSuffix?.NetworkSuffix;
        chain.individuality.query.Score?.Participants;
        chain?.individuality?.query.Game.Rounds;
        const stored = chain.individuality.query?.NetworkSuffix;
        stored.NetworkSuffix.getValue();
      `),
      [
        "query:Game.Players false",
        "query:NetworkSuffix.NetworkSuffix true",
        "query:Score.Participants true",
        // `?.` before the API word guards the client, not the entry.
        "query:Game.Rounds false",
        "query:NetworkSuffix.NetworkSuffix true",
      ],
    );
  });

  it("reads through casts and parentheses", () => {
    assert.deepEqual(reads(`(chain as GameChain).individuality.query.Game.Players;`), [
      "query:Game.Players individuality 1",
    ]);
  });

  it("reads through `this`, as a class that keeps its client on a field does", () => {
    assert.deepEqual(
      reads(`
        class Bulletin {
          store(data) { return this.api.tx.TransactionStorage.store({ data }); }
          renew(x) { const renewal = this.api.tx.DataRenewal; return renewal.renew(x); }
        }
      `),
      ["tx:TransactionStorage.store - 3", "tx:DataRenewal.renew - 4"],
    );
  });

  it("skips comments, strings and in-source tests", () => {
    assert.deepEqual(
      reads(`
        // chain.individuality.query.Game.Players
        /** chain.individuality.tx.Game.sign_up */
        const text = "chain.individuality.query.Game.Players";
        if (import.meta.vitest) {
          chain.individuality.query.Game.Players;
        }
      `),
      [],
    );
  });

  it("reads plain JavaScript, as dist/ ships it", () => {
    assert.deepEqual(
      readsIn("index.js", `const query = chain.individuality.query.Game;\nquery.Players.getValue();`).map((r) => r.selector),
      ["query:Game.Players"],
    );
  });
});

// Accesses the scanner misses today. Each test states the detection we want; all fail until fixed.
const NOT_DETECTED_YET = "follow-up: the scanner does not detect these accesses yet";

describe("readsIn: accesses it does not detect yet", { skip: NOT_DETECTED_YET }, () => {
  it("1. reads a bracket access with a string literal or a const string key as a dot access", () => {
    const found = (source: string) => readsIn("snippet.ts", source).map((r) => `${r.selector} ${r.chain ?? "-"} ${r.optional}`);
    assert.deepEqual(
      found(`
        chain.individuality.query.Game?.["Players"].getValue();
        chain.individuality.query.Game['Players'];
        chain.individuality.tx.Utility[\`batch_all\`](calls);
        chain["individuality"].query.Score.Participants;
        const entry = "Rounds";
        chain.individuality.query.Game[entry];
      `),
      [
        "query:Game.Players individuality true",
        "query:Game.Players individuality false",
        "tx:Utility.batch_all individuality false",
        "query:Score.Participants individuality false",
        "query:Game.Rounds individuality false",
      ],
    );
  });

  it("2. reads an access that starts at a call or an await, with the chain unknown", () => {
    assert.deepEqual(
      reads(`
        getApi().query.Game.Players.getValue();
        (await getApi()).tx.Coinage.transfer(args);
        client.getTypedApi(people).query.Score.Participants;
      `),
      ["query:Game.Players - 2", "tx:Coinage.transfer - 3", "query:Score.Participants - 4"],
    );
  });

  it("3. reads through `satisfies` and `<T>` casts, like `as`", () => {
    assert.deepEqual(
      reads(`
        (chain satisfies Chains).individuality.query.Game.Players;
        (<GameChain>chain).individuality.query.Game.Players;
      `),
      ["query:Game.Players individuality 2", "query:Game.Players individuality 3"],
    );
  });

  // The entry cannot be known, so the access is recorded with `*` for it instead of being
  // dropped. `*` is a proposal: the report does not know this form yet.
  it("4. records a bracket access with a variable key as a dynamic access to the pallet", () => {
    assert.deepEqual(
      reads(`
        const mode = options?.mode ?? "batch_all";
        api.tx.Utility[mode]({ calls });
        function read(entry: string) {
          return chain.individuality.query.Game[entry].getValue();
        }
      `),
      ["tx:Utility.* - 3", "query:Game.* individuality 5"],
    );
  });
});

describe("RuntimeAccesses.scan", () => {
  const packagesWith = (files: Record<string, string>): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-access-"));
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    return dir;
  };
  const manifest = (name: string, devDependencies: Record<string, string> = {}) =>
    JSON.stringify({ name, devDependencies });
  const DESCRIPTORS = { "@parity/product-sdk-descriptors": "workspace:*" };

  it("records each read with its root-relative file and line, and skips tests and the descriptors", () => {
    const dir = packagesWith({
      "game/package.json": manifest("@x/game", DESCRIPTORS),
      "game/src/read.ts": "\nchain.individuality.query.Game.Players;",
      "game/src/read.test.ts": "chain.individuality.query.Game.Rounds;",
      "descriptors/package.json": manifest("@parity/product-sdk-descriptors"),
      "descriptors/src/x.ts": "api.query.System.Account;",
    });
    assert.deepEqual(RuntimeAccesses.scan(dir).accesses, [
      { selector: "query:Game.Players", chain: "individuality", optional: false, line: 2, file: "game/src/read.ts" },
    ]);
  });

  it("distinguishes same-named files within and across packages by their paths", () => {
    const dir = packagesWith({
      "packages/a/package.json": manifest("@x/a"),
      "packages/a/src/read.ts": "chain.individuality.query.Game.Players;",
      "packages/a/src/nested/read.ts": "chain.individuality.query.Game.Players;",
      "packages/b/package.json": manifest("@x/b"),
      "packages/b/src/read.ts": "chain.individuality.query.Game.Players;",
    });
    assert.deepEqual(
      RuntimeAccesses.scan(dir).accesses.map((access) => access.file),
      ["packages/a/src/nested/read.ts", "packages/a/src/read.ts", "packages/b/src/read.ts"],
    );
  });

  it("prefixes files with package names when scanning multiple roots", () => {
    const dir = packagesWith({
      "a/package.json": manifest("@x/a"),
      "a/src/read.ts": "chain.individuality.query.Game.Players;",
      "b/package.json": manifest("@x/b"),
      "b/src/read.ts": "chain.individuality.query.Game.Players;",
    });
    assert.deepEqual(
      RuntimeAccesses.scan(path.join(dir, "a", "src"), path.join(dir, "b", "src")).accesses,
      [
        { selector: "query:Game.Players", chain: "individuality", optional: false, line: 1, file: "@x/a/src/read.ts" },
        { selector: "query:Game.Players", chain: "individuality", optional: false, line: 1, file: "@x/b/src/read.ts" },
      ],
    );
  });

  it("throws when a package that depends on the descriptors reads nothing", () => {
    const dir = packagesWith({
      "game/package.json": manifest("@x/game", DESCRIPTORS),
      "game/src/read.ts": "export const nothing = 1;",
    });
    assert.throws(() => RuntimeAccesses.scan(dir), /@x\/game depends on @parity\/product-sdk-descriptors/);
  });

  it("scans one package's src/, using paths relative to that root", () => {
    const dir = packagesWith({
      "game/package.json": manifest("@x/game", DESCRIPTORS),
      "game/src/read.ts": "chain.individuality.query.Game.Players;",
    });
    assert.deepEqual(RuntimeAccesses.scan(path.join(dir, "game", "src")).accesses, [
      { selector: "query:Game.Players", chain: "individuality", optional: false, line: 1, file: "read.ts" },
    ]);
  });

  it("skips test folders", () => {
    const dir = packagesWith({
      "game/package.json": manifest("@x/game"),
      "game/src/read.ts": "chain.individuality.query.Game.Players;",
      "game/manual-tests/try.mjs": "api.tx.System.remark(x);",
      "game/src/__tests__/read.ts": "chain.individuality.query.Game.Rounds;",
      "game/test/helpers.ts": "chain.individuality.query.Game.Seats;",
    });
    assert.deepEqual(
      RuntimeAccesses.scan(dir).accesses.map((access) => access.file),
      ["game/src/read.ts"],
    );
  });

  it("reads dist/ past a nameless package.json, and skips node_modules", () => {
    const dir = packagesWith({
      "game/package.json": manifest("@x/game", DESCRIPTORS),
      "game/dist/package.json": JSON.stringify({ type: "module" }),
      "game/dist/index.js": "chain.individuality.query.Game.Players;",
      "game/node_modules/dep/package.json": manifest("dep"),
      "game/node_modules/dep/index.js": "chain.individuality.query.Game.Rounds;",
    });
    assert.deepEqual(
      RuntimeAccesses.scan(path.join(dir, "game")).accesses.map((access) => `${access.file} ${access.selector}`),
      ["dist/index.js query:Game.Players"],
    );
  });

  it("throws for a file with no package.json above it", () => {
    const dir = packagesWith({ "loose/read.ts": "chain.individuality.query.Game.Players;" });
    assert.throws(() => RuntimeAccesses.scan(dir), /no package\.json above it/);
  });

  it("accepts a package without the descriptors that reads nothing", () => {
    const dir = packagesWith({
      "logger/package.json": manifest("@x/logger"),
      "logger/src/log.ts": "export const log = console.log;",
    });
    assert.deepEqual(RuntimeAccesses.scan(dir).accesses, []);
  });
});

// Fixture setup: see Testing in sdk-compat/README.md.
const FIXTURES = path.join(import.meta.dirname, "..", "..", "fixtures");
const skip = fs.existsSync(FIXTURES) ? false : "fixtures/ not downloaded";

describe("RuntimeAccesses on the fixture SDKs", { skip }, () => {
  const scan = (sdk: string) => RuntimeAccesses.scan(path.join(FIXTURES, `product-sdk-${sdk}`, "product-sdk", "packages"));

  it("finds the reads, with where they are", () => {
    const runtimeAccesses = scan("0.42.0");
    assert.equal(runtimeAccesses.accesses.length, 112);
    assert.equal(runtimeAccesses.selectors().size, 71);
    assert.ok(
      runtimeAccesses.accesses.some(
        (u) =>
          u.selector === "query:NetworkSuffix.NetworkSuffix" &&
          u.chain === "individuality" &&
          u.file === "individuality/src/rings.ts" &&
          u.line === 284,
      ),
    );
  });

  it("splits the reads by chain", () => {
    const runtimeAccesses = scan("0.42.0");
    assert.equal(runtimeAccesses.forChain("individuality").length, 79);
    assert.equal(runtimeAccesses.forChain("assetHub").length, 12);
    assert.equal(runtimeAccesses.unattributed().length, 21);
    assert.ok(runtimeAccesses.forChain("assetHub").every((access) => access.file.startsWith("nfts/")));
  });

  it("scans one package's src/ the same as it is found in the whole tree", () => {
    const individuality = path.join(FIXTURES, "product-sdk-0.42.0", "product-sdk", "packages", "individuality", "src");
    const alone = RuntimeAccesses.scan(individuality).accesses;
    const inTree = scan("0.42.0").accesses.filter((access) => access.file.startsWith("individuality/"));
    assert.equal(alone.length, 74);
    assert.deepEqual(
      alone.map((u) => `${u.selector} individuality/src/${u.file}:${u.line}`),
      inTree.map((u) => `${u.selector} ${u.file}:${u.line}`),
    );
  });

  it("tells the two SDK versions apart", () => {
    const old = scan("0.28.0");
    const current = scan("0.42.0");
    assert.equal(old.selectors().size, 45);
    assert.ok(!old.selectors().has("tx:PeopleAirdrops.register"));
    assert.ok(current.selectors().has("tx:PeopleAirdrops.register"));
    // 0.42.0 reads everything 0.28.0 did, and more.
    assert.ok([...old.selectors()].every((s) => current.selectors().has(s)));
  });

  // Fails today: `api.tx.Utility[mode](...)` in tx/src/batch.ts is not recorded at all.
  it("records the batch call product-sdk-tx makes with a dynamic entry name", { skip: NOT_DETECTED_YET }, () => {
    assert.ok(
      scan("0.42.0").accesses.some((access) => access.selector === "tx:Utility.*" && access.file === "tx/src/batch.ts" && access.line === 123),
    );
  });
});

describe("readsIn: the calls a built call is given", () => {
  /** Each field a built call reaches, as `outer@line field: inner@line, ...`, with `(not followed)` where the trace is not complete. */
  const wraps = (source: string, file = "snippet.ts"): string[] =>
    readsIn(file, source).flatMap((read) =>
      Object.entries(read.wraps ?? {})
        .filter(([, result]) => result.calls.length > 0)
        .map(([field, { calls, complete }]) => {
          const inner = calls.map((call) => `${call.selector}@${call.line}`).join(", ");
          return `${read.selector}@${read.line} ${field}: ${inner}${complete ? "" : " (not followed)"}`;
        }),
    );
  /** Whether each `Sudo.sudo` in the snippet had its `call` followed to the end. */
  const followed = (source: string): boolean[] =>
    readsIn("snippet.ts", source)
      .filter((read) => read.selector === "tx:Sudo.sudo")
      .map((read) => read.wraps?.["call"]?.complete ?? false);

  it("finds a call passed in directly, through a name, or as `{ call }`", () => {
    assert.deepEqual(
      wraps(`
        api.tx.Sudo.sudo({ call: api.tx.Coinage.transfer(x).decodedCall });
        const inner = api.tx.System.remark(y);
        api.tx.Sudo.sudo({ call: inner.decodedCall });
        const call = chain.individuality.tx.Game.report(z).decodedCall;
        chain.individuality.tx.Sudo.sudo({ call });
      `),
      ["tx:Sudo.sudo@2 call: tx:Coinage.transfer@2", "tx:Sudo.sudo@4 call: tx:System.remark@3", "tx:Sudo.sudo@6 call: tx:Game.report@5"],
    );
  });

  it("follows a helper's parameter to what its callers pass: a method, as bulletin-sdk's maybeSudo, or a function", () => {
    assert.deepEqual(
      wraps(
        `
        class Client {
          maybeSudo(tx, sudo) {
            if (!sudo) return tx;
            return this.api.tx.Sudo.sudo({ call: tx.decodedCall });
          }
          authorize(who) {
            const authTx = this.api.tx.TransactionStorage.authorize_account({ who });
            return this.maybeSudo(authTx, true);
          }
          refresh(who) {
            return this.maybeSudo(this.api.tx.TransactionStorage.refresh_account_authorization({ who }), true);
          }
        }
        function wrap(api, tx) {
          return api.tx.Sudo.sudo({ call: tx.decodedCall });
        }
        wrap(api, api.tx.System.remark(x));
      `,
        "index.js",
      ),
      [
        "tx:Sudo.sudo@5 call: tx:TransactionStorage.authorize_account@8, tx:TransactionStorage.refresh_account_authorization@12",
        "tx:Sudo.sudo@16 call: tx:System.remark@18",
      ],
    );
  });

  it("keeps the traces of two parameters independent when they share the same callers", () => {
    assert.deepEqual(
      wraps(`
        import { other } from "./other";
        function wrap(first, second) {
          api.tx.Sudo.sudo({ call: first.decodedCall });
          api.tx.Sudo.sudo({ call: second.decodedCall });
        }
        wrap(api.tx.Coinage.transfer(x), api.tx.System.remark(y));
        wrap(api.tx.Game.report(z), other);
      `),
      [
        "tx:Sudo.sudo@4 call: tx:Coinage.transfer@7, tx:Game.report@8",
        "tx:Sudo.sudo@5 call: tx:System.remark@7 (not followed)",
      ],
    );
  });

  it("follows arrays, a list built up later, `?:`, and a call inside a call inside a call", () => {
    assert.deepEqual(
      wraps(`
        const calls = [api.tx.Coinage.transfer(a)];
        calls.push(api.tx.System.remark(b));
        api.tx.Utility.batch({ calls: calls.map((tx) => tx.decodedCall) });
        api.tx.Sudo.sudo({ call: (flag ? api.tx.Game.report(c) : api.tx.Game.claim_airdrop(d)).decodedCall });
        api.tx.Sudo.sudo({ call: api.tx.Utility.batch_all({ calls: [api.tx.Score.reset(e).decodedCall] }).decodedCall });
      `),
      [
        "tx:Utility.batch@4 calls: tx:Coinage.transfer@2, tx:System.remark@3",
        "tx:Sudo.sudo@5 call: tx:Game.report@5, tx:Game.claim_airdrop@5",
        "tx:Sudo.sudo@6 call: tx:Utility.batch_all@6",
        "tx:Utility.batch_all@6 calls: tx:Score.reset@6",
      ],
    );
  });

  it("follows a call entry kept in a const, and an argument not written out field by field", () => {
    assert.deepEqual(
      wraps(`
        const sudo = api.tx.Sudo.sudo;
        sudo({ call: api.tx.System.remark(x).decodedCall });
        const args = { call: api.tx.Coinage.transfer(y).decodedCall };
        api.tx.Sudo.sudo(args);
      `),
      ["tx:Sudo.sudo@2 call: tx:System.remark@3", "tx:Sudo.sudo@5 *: tx:Coinage.transfer@4"],
    );
  });

  it("says when it could not follow: another file's value, a helper with no caller here, or one also passed on as a value", () => {
    assert.deepEqual(
      followed(`
        import { inner } from "./other";
        api.tx.Sudo.sudo({ call: api.tx.System.remark(x).decodedCall });
        api.tx.Sudo.sudo({ call: inner.decodedCall });
        export function exported(api, tx) {
          return api.tx.Sudo.sudo({ call: tx.decodedCall });
        }
        function passedOn(api, tx) {
          return api.tx.Sudo.sudo({ call: tx.decodedCall });
        }
        passedOn(api, api.tx.System.remark(y));
        list.map(passedOn);
        api.tx.Sudo.sudo({ call: flag ? api.tx.System.remark(z).decodedCall : inner.decodedCall });
      `),
      [true, false, false, false, false],
    );
  });

  it("marks a built call, and leaves an entry that is only referred to unmarked", () => {
    const marked = (source: string) => readsIn("snippet.ts", source).map((read) => `${read.selector} ${read.wraps !== undefined}`);
    assert.deepEqual(
      marked(`
        if (!api.tx.Sudo?.sudo) throw new Error("no sudo");
        api.tx.System.remark({ remark: "plain" });
        api.query.System.Number.getValue();
      `),
      ["tx:Sudo.sudo false", "tx:System.remark true", "query:System.Number false"],
    );
  });

  it("distinguishes a known whole argument from a builder passed to other code", () => {
    const [remark, named, whole, handedOn] = readsIn("snippet.ts", `
      const tx = api.tx.System.remark({ remark: "hello" });
      api.tx.Sudo.sudo({ call: tx.decodedCall });
      const args = { call: tx.decodedCall };
      api.tx.Sudo.sudo(args);
      submit(api.tx.Sudo.sudo);
    `);

    assert.deepEqual(remark?.wraps, {});
    assert.deepEqual(named?.wraps, { call: { calls: [remark], complete: true } });
    assert.deepEqual(whole?.wraps, { "*": { calls: [remark], complete: true } });
    assert.deepEqual(handedOn?.wraps, { "*": { calls: [], complete: false } });
  });

  it("follows a value taken out by destructuring, from a name or from a helper's parameter", () => {
    assert.deepEqual(
      wraps(`
        const options = { call: api.tx.System.remark(x).decodedCall };
        const { call } = options;
        api.tx.Sudo.sudo({ call });
        function wrap({ tx }) {
          return api.tx.Sudo.sudo({ call: tx.decodedCall });
        }
        wrap({ tx: api.tx.Coinage.transfer(y) });
      `),
      ["tx:Sudo.sudo@4 call: tx:System.remark@2", "tx:Sudo.sudo@6 call: tx:Coinage.transfer@8"],
    );
  });

  it("follows writes to a destructured variable", () => {
    const source = (replacement: string) => `
      import { other } from "./other";
      const options = { call: api.tx.TransactionStorage.authorize_account(x).decodedCall };
      let { call } = options;
      call = ${replacement}.decodedCall;
      api.tx.Sudo.sudo({ call });
    `;
    assert.deepEqual(wraps(source("api.tx.Coinage.transfer(y)")), [
      "tx:Sudo.sudo@6 call: tx:TransactionStorage.authorize_account@3, tx:Coinage.transfer@5",
    ]);
    assert.deepEqual(wraps(source("other")), [
      "tx:Sudo.sudo@6 call: tx:TransactionStorage.authorize_account@3 (not followed)",
    ]);
  });

  it("follows writes to a parameter as well as the argument passed by the caller", () => {
    const source = (replacement: string) => `
      import { other } from "./other";
      function wrap(tx) {
        tx = ${replacement};
        return api.tx.Sudo.sudo({ call: tx.decodedCall });
      }
      wrap(api.tx.TransactionStorage.authorize_account(x));
    `;
    assert.deepEqual(wraps(source("api.tx.Coinage.transfer(y)")), [
      "tx:Sudo.sudo@5 call: tx:TransactionStorage.authorize_account@7, tx:Coinage.transfer@4",
    ]);
    assert.deepEqual(wraps(source("other")), [
      "tx:Sudo.sudo@5 call: tx:TransactionStorage.authorize_account@7 (not followed)",
    ]);
  });

  it("follows a destructuring assignment to an existing variable", () => {
    const source = (options: string) => `
      import { other } from "./other";
      let call = api.tx.TransactionStorage.authorize_account(x).decodedCall;
      ({ call } = ${options});
      api.tx.Sudo.sudo({ call });
    `;
    assert.deepEqual(wraps(source("{ call: api.tx.Coinage.transfer(y).decodedCall }")), [
      "tx:Sudo.sudo@5 call: tx:TransactionStorage.authorize_account@3, tx:Coinage.transfer@4",
    ]);
    assert.deepEqual(wraps(source("other")), [
      "tx:Sudo.sudo@5 call: tx:TransactionStorage.authorize_account@3 (not followed)",
    ]);
  });

  it("includes the default value of a destructuring assignment", () => {
    assert.deepEqual(
      wraps(`
        import { other } from "./other";
        let call = api.tx.System.remark(x).decodedCall;
        ({ call = other.decodedCall } = {});
        api.tx.Sudo.sudo({ call });
      `),
      ["tx:Sudo.sudo@5 call: tx:System.remark@3 (not followed)"],
    );
  });

  it("follows a for...of loop that writes to an existing variable", () => {
    const source = (list: string) => `
      import { other } from "./other";
      let tx = api.tx.TransactionStorage.authorize_account(x);
      for (tx of ${list}) {
        api.tx.Sudo.sudo({ call: tx.decodedCall });
      }
    `;
    assert.deepEqual(wraps(source("[api.tx.Coinage.transfer(y)]")), [
      "tx:Sudo.sudo@5 call: tx:TransactionStorage.authorize_account@3, tx:Coinage.transfer@4",
    ]);
    assert.deepEqual(wraps(source("other")), [
      "tx:Sudo.sudo@5 call: tx:TransactionStorage.authorize_account@3 (not followed)",
    ]);
  });

  it("matches the target of a nested pattern, ignoring property keys and shadowed names", () => {
    assert.deepEqual(
      wraps(`
        import { other } from "./other";
        let tx = api.tx.System.remark(x);
        let unused;
        ({ tx: unused } = other);
        { let tx; ({ tx } = other); }
        for (const tx of other) {}
        for ({ items: [tx] } of [{ items: [api.tx.Coinage.transfer(y)] }]) {}
        api.tx.Sudo.sudo({ call: tx.decodedCall });
      `),
      ["tx:Sudo.sudo@9 call: tx:System.remark@3, tx:Coinage.transfer@8"],
    );
  });

  it("includes the default value of a destructured variable, parameter or loop variable", () => {
    const source = (fallback: string) => `
      import { other } from "./other";
      const { call = ${fallback}.decodedCall } = flag ? { call: api.tx.System.remark(a).decodedCall } : {};
      api.tx.Sudo.sudo({ call });
      function wrap({ tx = ${fallback} }) {
        return api.tx.Sudo.sudo({ call: tx.decodedCall });
      }
      wrap({ tx: api.tx.Game.report(b) });
      for (const { tx = ${fallback} } of [{ tx: api.tx.Score.reset(c) }, {}]) {
        api.tx.Sudo.sudo({ call: tx.decodedCall });
      }
    `;
    assert.deepEqual(wraps(source("api.tx.Coinage.transfer(y)")), [
      "tx:Sudo.sudo@4 call: tx:System.remark@3, tx:Coinage.transfer@3",
      "tx:Sudo.sudo@6 call: tx:Game.report@8, tx:Coinage.transfer@5",
      "tx:Sudo.sudo@10 call: tx:Score.reset@9, tx:Coinage.transfer@9",
    ]);
    assert.deepEqual(wraps(source("other")), [
      "tx:Sudo.sudo@4 call: tx:System.remark@3 (not followed)",
      "tx:Sudo.sudo@6 call: tx:Game.report@8 (not followed)",
      "tx:Sudo.sudo@10 call: tx:Score.reset@9 (not followed)",
    ]);
  });

  it("includes the default for an inline callback's parameter", () => {
    const source = (fallback: string) => `
      import { other } from "./other";
      const txs = [api.tx.TransactionStorage.authorize_account(x), undefined];
      txs.map((tx = ${fallback}) => api.tx.Sudo.sudo({ call: tx.decodedCall }));
    `;
    assert.deepEqual(wraps(source("api.tx.Coinage.transfer(y)")), [
      "tx:Sudo.sudo@4 call: tx:TransactionStorage.authorize_account@3, tx:Coinage.transfer@4",
    ]);
    assert.deepEqual(wraps(source("other")), [
      "tx:Sudo.sudo@4 call: tx:TransactionStorage.authorize_account@3 (not followed)",
    ]);
  });

  it("gives up on a variable declared more than once", () => {
    const sudo = (declarations: string) =>
      followed(`
        import { other } from "./other";
        ${declarations}
        api.tx.Sudo.sudo({ call: tx.decodedCall });
      `);
    assert.deepEqual(
      [sudo("var tx = api.tx.System.remark(a);"), sudo("var tx = api.tx.System.remark(a); var tx = other;")],
      [[true], [false]],
    );
  });

  for (const change of ["var build = other", "build = other"]) {
    it(`marks the builder or helper as unknown after ${change}`, () => {
      const source = (initial: string) => `
        import { other } from "./other";
        const known = api.tx.System.remark(x);
        var build = ${initial};
        ${change};
        api.tx.Sudo.sudo({ call: (flag ? known : build(y)).decodedCall });
      `;
      const expected = ["tx:Sudo.sudo@6 call: tx:System.remark@3 (not followed)"];
      assert.deepEqual(wraps(source("api.tx.TransactionStorage.authorize_account")), expected);
      assert.deepEqual(wraps(source("() => api.tx.Coinage.transfer(y)")), expected);
    });
  }

  it("gives up on a variable that gets its value elsewhere, as in `declare const`", () => {
    const sudo = (declaration: string) =>
      followed(`
        ${declaration}
        api.tx.Sudo.sudo({ call: (flag ? api.tx.System.remark(a) : pending).decodedCall });
      `);
    // A plain `let` that is never assigned holds nothing; a declared one holds something we cannot see.
    assert.deepEqual(
      [sudo("let pending;"), sudo("declare const pending: Tx;"), sudo("export {}; declare global { var pending: Tx; }")],
      [[true], [false], [false]],
    );
  });

  it("follows what a name is given after its declaration, and a `for...of` over a list", () => {
    assert.deepEqual(
      wraps(`
        const list = [api.tx.System.remark(a)];
        list.unshift(api.tx.Coinage.transfer(b));
        list[2] = api.tx.Game.report(c);
        for (const tx of list) api.tx.Sudo.sudo({ call: tx.decodedCall });
        let later;
        later = api.tx.Score.reset(d);
        later ??= api.tx.Game.claim_airdrop(e);
        api.tx.Sudo.sudo({ call: later.decodedCall });
      `),
      [
        "tx:Sudo.sudo@5 call: tx:System.remark@2, tx:Game.report@4, tx:Coinage.transfer@3",
        "tx:Sudo.sudo@9 call: tx:Score.reset@7, tx:Game.claim_airdrop@8",
      ],
    );
  });

  it("follows the parameter of an arrow function, kept in a const or on a class field", () => {
    assert.deepEqual(
      wraps(`
        const wrap = (tx) => api.tx.Sudo.sudo({ call: tx.decodedCall });
        wrap(api.tx.System.remark(a));
        class Client {
          wrapIt = (tx) => this.api.tx.Sudo.sudo({ call: tx.decodedCall });
          run() {
            return this.wrapIt(this.api.tx.Score.reset(b));
          }
        }
      `),
      ["tx:Sudo.sudo@2 call: tx:System.remark@3", "tx:Sudo.sudo@5 call: tx:Score.reset@7"],
    );
  });

  it("follows what a helper returns: an arrow function, a function, or a method of the same class", () => {
    assert.deepEqual(
      wraps(`
        const build = () => api.tx.Coinage.transfer(a);
        function make() {
          return api.tx.Game.claim_airdrop(b);
        }
        api.tx.Sudo.sudo({ call: (flag ? build() : make()).decodedCall });
        class Client {
          inner() {
            return this.api.tx.Game.report(c);
          }
          run() {
            return this.api.tx.Sudo.sudo({ call: this.inner().decodedCall });
          }
        }
      `),
      ["tx:Sudo.sudo@6 call: tx:Coinage.transfer@2, tx:Game.claim_airdrop@4", "tx:Sudo.sudo@12 call: tx:Game.report@9"],
    );
  });

  const helpers = {
    method: "build() { return api.tx.Game.report(x); }",
    field: "build = () => api.tx.Game.report(x);",
  };
  for (const [kind, member] of Object.entries(helpers)) {
    it(`stops following a replaced class ${kind}`, () => {
      const source = (write: string) => `
        import { other } from "./other";
        class Client {
          ${member}
          run() {
            ${write}
            const tx = flag ? api.tx.System.remark(y) : this.build();
            return api.tx.Sudo.sudo({ call: tx.decodedCall });
          }
        }
      `;
      assert.deepEqual(wraps(source("this.label = other;")), [
        "tx:Sudo.sudo@8 call: tx:System.remark@7, tx:Game.report@4",
      ]);
      const incomplete = ["tx:Sudo.sudo@8 call: tx:System.remark@7 (not followed)"];
      assert.deepEqual(wraps(source("this.build = other;")), incomplete);
      assert.deepEqual(wraps(source("client.build = other;")), incomplete);
      assert.deepEqual(wraps(source('this["build"] = other;')), incomplete);
      assert.deepEqual(wraps(source("({ build: this.build } = other);")), incomplete);
      assert.deepEqual(wraps(source("for (this.build of other) {}")), incomplete);
    });
  }

  it("follows the single implementation of an overloaded class method", () => {
    assert.deepEqual(
      wraps(`
        class Client {
          build(a: string): Tx;
          build(a: number): Tx;
          build(a: unknown) { return this.api.tx.System.remark(a); }
          run() { return this.api.tx.Sudo.sudo({ call: this.build(1).decodedCall }); }
        }
      `),
      ["tx:Sudo.sudo@6 call: tx:System.remark@5"],
    );
  });

  it("leaves a class method unresolved when static and instance members share a name", () => {
    assert.deepEqual(
      wraps(`
        class Client {
          static build() { return api.tx.Game.report(x); }
          build() { return api.tx.Coinage.transfer(y); }
          run() {
            const tx = flag ? api.tx.System.remark(z) : this.build();
            return api.tx.Sudo.sudo({ call: tx.decodedCall });
          }
        }
      `),
      ["tx:Sudo.sudo@7 call: tx:System.remark@6 (not followed)"],
    );
  });

  it("leaves generator output unknown even when the return value is a known call", () => {
    assert.deepEqual(
      wraps(`
        import { other } from "./other";
        function* calls() {
          yield other.decodedCall;
          return api.tx.Game.report(x).decodedCall;
        }
        api.tx.Utility.batch({ calls: [api.tx.System.remark(y).decodedCall, ...calls()] });
      `),
      ["tx:Utility.batch@7 calls: tx:System.remark@7 (not followed)"],
    );
  });

  it("follows a rest parameter, a parameter's default, and a call that spreads a list", () => {
    assert.deepEqual(
      wraps(`
        function group(api, ...txs) {
          return api.tx.Utility.batch({ calls: txs.map((tx) => tx.decodedCall) });
        }
        group(api, api.tx.System.remark(a), api.tx.Coinage.transfer(b));
        function wrap(api, tx = api.tx.Game.report(c)) {
          return api.tx.Sudo.sudo({ call: tx.decodedCall });
        }
        wrap(api);
        const pair = [api.tx.Score.reset(d), api.tx.Game.claim_airdrop(e)];
        function second(first, tx) {
          return api.tx.Sudo.sudo({ call: tx.decodedCall });
        }
        second(...pair);
      `),
      [
        "tx:Utility.batch@3 calls: tx:System.remark@5, tx:Coinage.transfer@5",
        "tx:Sudo.sudo@7 call: tx:Game.report@6",
        // Spread: either of the pair may land on `tx`.
        "tx:Sudo.sudo@12 call: tx:Score.reset@10, tx:Game.claim_airdrop@10",
      ],
    );
  });

  it("looks through `await`, `as` and `!`, takes both sides of `??`, and follows an argument spread from a name", () => {
    assert.deepEqual(
      wraps(`
        const build = async () => api.tx.System.remark(a);
        const first = (await build()) as Tx;
        const second = api.tx.Coinage.transfer(b);
        api.tx.Sudo.sudo({ call: (first ?? second)!.decodedCall });
        const args = { call: api.tx.Game.report(c).decodedCall };
        api.tx.Sudo.sudo({ ...args });
      `),
      ["tx:Sudo.sudo@5 call: tx:System.remark@2, tx:Coinage.transfer@4", "tx:Sudo.sudo@7 *: tx:Game.report@6"],
    );
  });

  it("stops at a value that leads back to itself", () => {
    assert.deepEqual(
      wraps(`
        let tx = api.tx.System.remark(a);
        for (const round of rounds) tx = api.tx.Sudo.sudo({ call: tx.decodedCall });
        function nested(depth) {
          return depth > 0 ? nested(depth - 1) : api.tx.Coinage.transfer(b);
        }
        api.tx.Sudo.sudo({ call: nested(3).decodedCall });
      `),
      // The first wraps what it built the round before, so it is among its own calls.
      ["tx:Sudo.sudo@3 call: tx:System.remark@2, tx:Sudo.sudo@3", "tx:Sudo.sudo@7 call: tx:Coinage.transfer@5"],
    );
  });

  it("gives up on a value too many steps away", () => {
    /** A built call handed from name to name `names` times before it is wrapped. */
    const handedOn = (names: number): string =>
      [
        "const t0 = api.tx.System.remark(x);",
        ...Array.from({ length: names }, (_, i) => `const t${i + 1} = t${i};`),
        `api.tx.Sudo.sudo({ call: t${names}.decodedCall });`,
      ].join("\n");
    assert.deepEqual([followed(handedOn(3)), followed(handedOn(30))], [[true], [false]]);
  });

  it("marks the parameter trace incomplete when a helper is also used as a value", () => {
    const source = (use: string) => `
      import { other } from "./other";
      function wrap(tx) {
        return api.tx.Sudo.sudo({ call: tx.decodedCall });
      }
      wrap(api.tx.System.remark(x));
      ${use}
    `;
    assert.deepEqual(wraps(source("")), ["tx:Sudo.sudo@4 call: tx:System.remark@6"]);
    for (const use of [
      "const alias = wrap; alias(other);",
      "wrap.call(null, other);",
      "wrap.apply(null, [other]);",
      "const handlers = { wrap }; handlers.wrap(other);",
      "function pick() { return wrap; }",
    ]) {
      assert.deepEqual(followed(source(use)), [false], use);
    }
  });

  it("does not follow the parameter of an exported helper: other files can call it too", () => {
    const helper = `function wrap(tx) {
        return api.tx.Sudo.sudo({ call: tx.decodedCall });
      }
      wrap(api.tx.System.remark(x));
    `;
    assert.deepEqual(wraps(helper), ["tx:Sudo.sudo@2 call: tx:System.remark@4"]);
    assert.deepEqual(followed(`export ${helper}`), [false], "export function wrap");
    assert.deepEqual(followed(`export default ${helper}`), [false], "export default function wrap");
    for (const exported of ["export { wrap };", "export { wrap as sudo };", "export default wrap;", "export = wrap;"]) {
      assert.deepEqual(followed(helper + exported), [false], exported);
    }
    const arrow = `export const wrap = (tx) => api.tx.Sudo.sudo({ call: tx.decodedCall });\nwrap(api.tx.System.remark(x));`;
    assert.deepEqual(followed(arrow), [false], "export const wrap");
    // What an exported helper returns does not depend on who calls it.
    const returned = `export function build() { return api.tx.System.remark(x); }\napi.tx.Sudo.sudo({ call: build().decodedCall });`;
    assert.deepEqual(wraps(returned), ["tx:Sudo.sudo@2 call: tx:System.remark@1"]);
  });

  it("does not follow a helper found by its name when it is also reached another way", () => {
    const object = (use: string) => `
      import { other } from "./other";
      const wrappers = { sudo: (tx) => api.tx.Sudo.sudo({ call: tx.decodedCall }) };
      wrappers.sudo(api.tx.System.remark(x));
      ${use}
    `;
    assert.deepEqual(wraps(object("")), ["tx:Sudo.sudo@3 call: tx:System.remark@4"]);
    for (const use of ["wrappers[kind](other);", `wrappers["sudo"](other);`, "const { sudo } = wrappers; sudo(other);"]) {
      assert.deepEqual(followed(object(use)), [false], use);
    }

    const method = (use: string) => `
      import { other } from "./other";
      class Client {
        wrap(tx) { return this.api.tx.Sudo.sudo({ call: tx.decodedCall }); }
        run() { return this.wrap(this.api.tx.System.remark(x)); }
        also(kind) { ${use} }
      }
    `;
    assert.deepEqual(wraps(method("")), ["tx:Sudo.sudo@4 call: tx:System.remark@5"]);
    for (const use of ["this[kind](other);", `this["wrap"](other);`, "const { wrap } = this; wrap(other);"]) {
      assert.deepEqual(followed(method(use)), [false], use);
    }
  });

  it("does not follow a function inside an object that is handed to other code", () => {
    // `subscribe` decides what `next` gets. `subject.next(...)` is a call on another object.
    const observer = `
      source.subscribe({ next: (tx) => api.tx.Sudo.sudo({ call: tx.decodedCall }) });
      subject.next(api.tx.System.remark(x));
    `;
    assert.deepEqual(followed(observer), [false]);
  });

  it("takes either side of `??=`, `||=` and `&&=` when the assignment is used as a value", () => {
    for (const operator of ["??=", "||=", "&&="]) {
      assert.deepEqual(
        wraps(`
          import { loadCalls } from "./calls";
          let cached;
          const extra = () => (cached ${operator} loadCalls());
          api.tx.Utility.batch({ calls: [api.tx.System.remark(x).decodedCall, ...extra()] });
        `),
        ["tx:Utility.batch@5 calls: tx:System.remark@5 (not followed)"],
        operator,
      );
    }
  });

  it("recognizes direct calls through parentheses and assertions, ignoring shadowed names", () => {
    assert.deepEqual(
      wraps(`
        const wrap = (tx) => api.tx.Sudo.sudo({ call: tx.decodedCall });
        (wrap as Wrapper)(api.tx.System.remark(x));
        function pick(wrap) { return { wrap }; }
        class Client {
          send(tx) { return this.api.tx.Sudo.sudo({ call: tx.decodedCall }); }
          run() { (this.send!)(this.api.tx.Coinage.transfer(y)); }
        }
      `),
      ["tx:Sudo.sudo@2 call: tx:System.remark@3", "tx:Sudo.sudo@6 call: tx:Coinage.transfer@7"],
    );
  });

  it("ignores uses of a helper inside in-source tests", () => {
    assert.deepEqual(
      wraps(`
        function wrap(tx) { return api.tx.Sudo.sudo({ call: tx.decodedCall }); }
        wrap(api.tx.Game.report(x));
        if (import.meta.vitest) {
          wrap(other);
          const alias = wrap;
        }
      `),
      ["tx:Sudo.sudo@2 call: tx:Game.report@3"],
    );
  });

  it("does not follow a method's parameter when the method is also handed on as a value", () => {
    const client = (alsoHandedOn: string): string => `
      class Client {
        wrap(tx) {
          return this.api.tx.Sudo.sudo({ call: tx.decodedCall });
        }
        run(list) {
          this.wrap(this.api.tx.System.remark(x));
          ${alsoHandedOn}
        }
      }
    `;
    // Bound and passed to `map`, `wrap` gets arguments no call in the file shows.
    assert.deepEqual([followed(client("")), followed(client("list.map(this.wrap.bind(this));"))], [[true], [false]]);
  });

  it("follows a list into a helper of the same file that adds to it", () => {
    // The helper's call goes to another chain, so the batch must not be placed by the one call found.
    assert.deepEqual(
      wraps(`
        function addAuthorization(api, list, who) {
          list.push(api.tx.TransactionStorage.authorize_account({ who }).decodedCall);
        }
        const calls = [];
        if (onPeople) calls.push(api.tx.Coinage.transfer(x).decodedCall);
        else addAuthorization(api, calls, who);
        api.tx.Utility.batch_all({ calls });
      `),
      ["tx:Utility.batch_all@8 calls: tx:Coinage.transfer@6, tx:TransactionStorage.authorize_account@3"],
    );
  });

  const REMARK = "api.tx.System.remark(y).decodedCall";
  /** A batch of one transfer, with a helper before the list and a use of the list after it. */
  const batchOf = (use: string, helper = ""): string => `
    import { addMore, other } from "./other";
    ${helper}
    const calls = [api.tx.Coinage.transfer(x).decodedCall];
    ${use}
    api.tx.Utility.batch_all({ calls });
  `;
  const TRANSFER_ONLY = "tx:Utility.batch_all@6 calls: tx:Coinage.transfer@4";

  it("follows the list into any helper it can read: an arrow function, a method, an exported one, one that hands it on", () => {
    for (const [helper, use] of [
      [`const add = (list) => { list.push(${REMARK}); };`, "add(calls);"],
      [`export function add(list) { list.push(${REMARK}); }`, "add(calls);"],
      [`function add(list) { last(list); } function last(same) { same.push(${REMARK}); }`, "add(calls);"],
      [`function add(list, times) { list.push(${REMARK}); if (times) add(list, times - 1); }`, "add(calls, 3);"],
      [`function add(this: Client, list) { list.push(${REMARK}); }`, "add(calls);"],
      [`function add(list) { return () => list.push(${REMARK}); }`, "add(calls)();"],
      [`function add(list, tx) { list.push(tx); }`, `add(calls, api.tx.System.remark(y).decodedCall);`],
    ] as const) {
      const remark = helper.includes("remark") ? 3 : 5;
      assert.deepEqual(wraps(batchOf(use, helper)), [`${TRANSFER_ONLY}, tx:System.remark@${remark}`], helper);
    }
    const method = `
      class Client {
        add(list) { list.push(${REMARK}); }
        run() {
          const calls = [this.api.tx.Coinage.transfer(x).decodedCall];
          this.add(calls);
          return this.api.tx.Utility.batch_all({ calls });
        }
      }
    `;
    assert.deepEqual(wraps(method), ["tx:Utility.batch_all@7 calls: tx:Coinage.transfer@5, tx:System.remark@3"]);
  });

  it("skips the TypeScript `this` parameter when tracing the call a helper pushes", () => {
    const helper = "function add(this: void, list, tx) { list.push(tx); }";
    assert.deepEqual(wraps(batchOf(`add(calls, ${REMARK});`, helper)), [`${TRANSFER_ONLY}, tx:System.remark@5`]);
  });

  it("marks the list incomplete when a helper has a declaration but no body", () => {
    const helper = "declare function add(list: unknown[]): void;";
    assert.deepEqual(wraps(batchOf("add(calls);", helper)), [`${TRANSFER_ONLY} (not followed)`]);
  });

  it("does not follow the list into a helper where it cannot tell the parameter, or where the list goes on out of sight", () => {
    for (const [helper, use] of [
      [`function add(list) { arguments[0].push(other); }`, "add(calls);"],
      [`function add(...lists) { lists[0].push(${REMARK}); }`, "add(calls);"],
      [`function add({ list }) { list.push(other); }`, "add({ list: calls });"],
      [`function add(first, list) { list.push(${REMARK}); }`, "add(...rest, calls);"],
      [`function add(list) { list.push(${REMARK}); }`, "add.call(null, calls);"],
      [`let add = (list) => { list.push(${REMARK}); }; add = other;`, "add(calls);"],
      [`function add(list) { addMore(list); }`, "add(calls);"],
      [`function add(list) { this.kept = list; }`, "add(calls);"],
      // Another file can call an exported helper with a call of its own.
      [`export function add(list, tx) { list.push(tx); }`, `add(calls, ${REMARK});`],
    ] as const) {
      assert.deepEqual(wraps(batchOf(use, helper)), [`${TRANSFER_ONLY} (not followed)`], helper);
    }
  });

  it("follows a list that a helper hands back, while each caller keeps it in sight", () => {
    const fill = `function fill(list) { list.push(${REMARK}); return list; }`;
    const both = `${TRANSFER_ONLY}, tx:System.remark@3`;
    for (const use of ["fill(calls);", "if (fill(calls).length > 9) throw new Error();"]) {
      assert.deepEqual(wraps(batchOf(use, fill)), [both], use);
    }
    assert.deepEqual(wraps(batchOf("await fill(calls);", `async ${fill}`)), [both]);
    const kept = "const all = fill(calls); all.push(api.tx.Game.report(z).decodedCall);";
    assert.deepEqual(wraps(batchOf(kept, fill)), [`${both}, tx:Game.report@5`]);

    for (const use of ["fill(calls).push(other);", "addMore(fill(calls));"]) {
      assert.deepEqual(wraps(batchOf(use, fill)), [`${both} (not followed)`], use);
    }
    // Callers of an exported helper, or of a generator, are not all in this file or get something else.
    assert.deepEqual(wraps(batchOf("fill(calls);", `export ${fill}`)), [`${both} (not followed)`]);
    assert.deepEqual(wraps(batchOf("gen(calls);", "function* gen(list) { return list; }")), [`${TRANSFER_ONLY} (not followed)`]);
  });

  it("follows a list under a second name, and stops when that name goes out of sight", () => {
    for (const use of [
      `const more = calls; more.push(${REMARK});`,
      `let more; more = calls; more.unshift(${REMARK});`,
      `const more = calls; const third = more; third.push(${REMARK});`,
      `let more; if ((more = calls)) more[0] = ${REMARK};`,
    ]) {
      assert.deepEqual(wraps(batchOf(use)), [`${TRANSFER_ONLY}, tx:System.remark@5`], use);
    }
    for (const use of [
      "const more = calls; addMore(more);",
      "let more; addMore((more = calls));",
      "export const more = calls;",
      "declare let shared: unknown[]; shared = calls;",
      "undeclared = calls;",
      "const [first] = calls;",
    ]) {
      assert.deepEqual(wraps(batchOf(use)), [`${TRANSFER_ONLY} (not followed)`], use);
    }
  });

  it("follows what `splice`, `fill` and `Object.assign` add, while what they give back is not kept", () => {
    // `at` is no value of the list: only what comes after the start and the count is.
    for (const use of [`calls.splice(at, 0, ${REMARK});`, `calls.fill(${REMARK});`, `if (calls.fill(${REMARK}).length) run();`]) {
      assert.deepEqual(wraps(batchOf(use)), [`${TRANSFER_ONLY}, tx:System.remark@5`], use);
    }
    for (const use of [`const removed = calls.splice(0, 1, ${REMARK});`, `const same = calls.fill(${REMARK});`]) {
      assert.deepEqual(wraps(batchOf(use)), [`${TRANSFER_ONLY}, tx:System.remark@5 (not followed)`], use);
    }
    // Removing items adds no new calls, but the removed items can still escape.
    assert.deepEqual(wraps(batchOf("calls.splice(0, 1);")), [TRANSFER_ONLY]);
    assert.deepEqual(wraps(batchOf("const removed = calls.splice(0, 1);")), [`${TRANSFER_ONLY} (not followed)`]);

    const options = (use: string): string => `
      const options = { call: api.tx.Coinage.transfer(x).decodedCall };
      ${use}
      api.tx.Sudo.sudo(options);
    `;
    assert.deepEqual(wraps(options(`Object.assign(options, { call: ${REMARK} });`)), [
      "tx:Sudo.sudo@4 *: tx:Coinage.transfer@2, tx:System.remark@3",
    ]);
    assert.deepEqual(wraps(options(`const merged = Object.assign(options, { call: ${REMARK} });`)), [
      "tx:Sudo.sudo@4 *: tx:Coinage.transfer@2, tx:System.remark@3 (not followed)",
    ]);
    // A local `Object` is not the built-in one.
    assert.deepEqual(wraps(options(`const Object = { assign: keep }; Object.assign(options, { call: ${REMARK} });`)), [
      "tx:Sudo.sudo@4 *: tx:Coinage.transfer@2 (not followed)",
    ]);
  });

  it("follows the first value passed to `fill` past empty spreads, ignoring the start and end", () => {
    const both = `${TRANSFER_ONLY}, tx:System.remark@5`;
    assert.deepEqual(wraps(batchOf(`const empty: [] = []; calls.fill(...empty, ${REMARK}, start, end);`)), [both]);
    assert.deepEqual(wraps(batchOf(`calls.fill(...[], ...[${REMARK}]);`)), [both]);
    assert.deepEqual(wraps(batchOf(`calls.fill(...other, ${REMARK});`)), [`${both} (not followed)`]);
  });

  it("does not follow a list that other code can add to", () => {
    const list = (use: string): string => `
      import { addMore, other } from "./other";
      const calls = [api.tx.Coinage.transfer(x).decodedCall];
      ${use}
      api.tx.Utility.batch_all({ calls });
    `;
    assert.deepEqual(wraps(list("")), ["tx:Utility.batch_all@5 calls: tx:Coinage.transfer@3"]);
    for (const use of [
      "addMore(calls);",
      "const more = calls; more.push(other);",
      "calls.splice(0, 0, other);",
      "calls.fill(other);",
      "calls.push.apply(calls, [other]);",
      `calls["push"](other);`,
      "const job = { calls }; job.calls.push(other);",
      "this.calls = calls;",
      "others.forEach((who) => addMore(calls, who));",
      "function all() { return calls; }",
      "export { calls };",
    ]) {
      assert.deepEqual(wraps(list(use)), ["tx:Utility.batch_all@5 calls: tx:Coinage.transfer@3 (not followed)"], use);
    }
    const exported = `export const calls = [api.tx.Coinage.transfer(x).decodedCall];\napi.tx.Utility.batch_all({ calls });`;
    assert.deepEqual(wraps(exported), ["tx:Utility.batch_all@2 calls: tx:Coinage.transfer@1 (not followed)"]);
  });

  it("reuses writes across batches while keeping shadowed lists separate", () => {
    assert.deepEqual(
      wraps(`
        const calls = [];
        calls[0] = api.tx.Coinage.transfer(x).decodedCall;
        api.tx.Utility.batch({ calls });
        {
          const calls = [];
          calls.push(api.tx.System.remark(y).decodedCall);
          api.tx.Utility.batch({ calls });
        }
        api.tx.Utility.batch_all({ calls });
      `),
      [
        "tx:Utility.batch@4 calls: tx:Coinage.transfer@3",
        "tx:Utility.batch@8 calls: tx:System.remark@7",
        "tx:Utility.batch_all@10 calls: tx:Coinage.transfer@3",
      ],
    );
  });

  it("watches every name of a list, also one that reaches it a second time", () => {
    assert.deepEqual(
      wraps(`
        import { addMore } from "./other";
        const shared = [api.tx.Coinage.transfer(x).decodedCall];
        const first = shared;
        const second = shared;
        addMore(second);
        api.tx.Utility.batch_all({ calls: [...first, ...second] });
      `),
      ["tx:Utility.batch_all@7 calls: tx:Coinage.transfer@3 (not followed)"],
    );
  });

  it("does not follow an object that other code can add to, or one a part was taken out of", () => {
    const object = (use: string): string => `
      import { other } from "./other";
      const options = { call: api.tx.Coinage.transfer(x).decodedCall };
      ${use}
      api.tx.Sudo.sudo(options);
    `;
    assert.deepEqual(wraps(object("")), ["tx:Sudo.sudo@5 *: tx:Coinage.transfer@3"]);
    for (const use of [
      "Object.assign(options, { call: other });",
      "const { ...rest } = options; rest.call = other;",
      "const inner = options.call; inner.value = other;",
    ]) {
      assert.deepEqual(wraps(object(use)), ["tx:Sudo.sudo@5 *: tx:Coinage.transfer@3 (not followed)"], use);
    }
  });

  it("follows a list when it accounts for every mention: a write, a test, or another built call", () => {
    assert.deepEqual(
      wraps(`
        const calls = [];
        for (const item of items) calls.push(api.tx.System.remark(item).decodedCall);
        calls.unshift(api.tx.Coinage.transfer(a).decodedCall);
        if (!calls || calls.length === 0 || calls.length > 10) throw new Error("nothing to send");
        const tx = atomic ? api.tx.Utility.batch_all({ calls }) : api.tx.Utility.batch({ calls: [...calls] });
      `),
      [
        "tx:Utility.batch_all@6 calls: tx:System.remark@3, tx:Coinage.transfer@4",
        "tx:Utility.batch@6 calls: tx:System.remark@3, tx:Coinage.transfer@4",
      ],
    );
  });

  it("follows a list through a second name and a helper's parameter when the trace goes that way", () => {
    assert.deepEqual(
      wraps(`
        function wrap(list) { return api.tx.Utility.batch({ calls: list }); }
        const calls = [api.tx.Coinage.transfer(a).decodedCall];
        const more = calls;
        more.push(api.tx.System.remark(b).decodedCall);
        wrap(more);
      `),
      ["tx:Utility.batch@2 calls: tx:Coinage.transfer@3, tx:System.remark@5"],
    );
  });

  it("follows the name that an assignment used as a value writes to", () => {
    assert.deepEqual(
      wraps(`
        const calls = [api.tx.Coinage.transfer(a).decodedCall];
        let kept;
        api.tx.Utility.batch({ calls: (kept = calls) });
        kept.push(api.tx.System.remark(b).decodedCall);
      `),
      ["tx:Utility.batch@4 calls: tx:Coinage.transfer@2, tx:System.remark@5"],
    );
  });

  it("does not follow a list a helper returns when another caller of the helper can add to it", () => {
    const helper = (use: string): string => `
      import { other } from "./other";
      const queue = [api.tx.Coinage.transfer(x).decodedCall];
      function pending() { return queue; }
      ${use}
      api.tx.Utility.batch_all({ calls: pending() });
    `;
    assert.deepEqual(wraps(helper("")), ["tx:Utility.batch_all@6 calls: tx:Coinage.transfer@3"]);
    // Read by another built call, or only tested, the list stays as it is.
    assert.deepEqual(wraps(helper("if (pending().length > 0) api.tx.Utility.batch({ calls: pending() });")), [
      "tx:Utility.batch@5 calls: tx:Coinage.transfer@3",
      "tx:Utility.batch_all@6 calls: tx:Coinage.transfer@3",
    ]);
    for (const use of ["pending().push(other);", "const same = pending(); same.push(other);", "const get = pending; get().push(other);"]) {
      assert.deepEqual(wraps(helper(use)), ["tx:Utility.batch_all@6 calls: tx:Coinage.transfer@3 (not followed)"], use);
    }
    // Kept under a name, the list is followed there.
    assert.deepEqual(wraps(helper("const same = pending(); same.push(api.tx.System.remark(y).decodedCall);")), [
      "tx:Utility.batch_all@6 calls: tx:Coinage.transfer@3, tx:System.remark@5",
    ]);
    // A helper that hands back its argument gives each caller the caller's own list.
    const same = `
      import { other } from "./other";
      const calls = [api.tx.Coinage.transfer(x).decodedCall];
      function same(list) { return list; }
      same(calls).push(other);
      api.tx.Utility.batch_all({ calls: same(calls) });
    `;
    assert.deepEqual(wraps(same), ["tx:Utility.batch_all@6 calls: tx:Coinage.transfer@3 (not followed)"]);
  });

  it("follows a built call however it is handed around: it is not changed once built", () => {
    assert.deepEqual(
      wraps(`
        import { submit } from "./submit";
        const authorize = api.tx.TransactionStorage.authorize_account({ who });
        const tx = useSudo ? api.tx.Sudo.sudo({ call: authorize.decodedCall }) : authorize;
        submit(tx, authorize);
      `),
      ["tx:Sudo.sudo@4 call: tx:TransactionStorage.authorize_account@3"],
    );
  });
});
