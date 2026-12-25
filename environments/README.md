# Environments — canonical state (X) and test targets (Y)

**`<network>.json` on the main branch is the canonical state X**: what we believe is *deployed right now* — which binaries each chain runs, which runtime, which services. **The ask (Y) is a diff against it**, arriving through any of three doors:

1. **A PR editing the manifest** — the diff *is* the ask, and the PR *is* the target's lifecycle: the gate runs on it, results accumulate on it, and **merging it is the promotion** — done only after the real network has migrated, so main always describes deployed reality. (A promotion merged too early is self-evident: its gate run shows a real upgrade executing instead of all no-ops.)
2. **Actions → Release Gate → Run workflow** — a form, one field per override: pick the environment, type the pins you want tested (`owner/repo@tag`), leave the rest empty and they stay canonical. Ephemeral, nothing recorded but the run.
3. **An issue** from the *Release gate request* template — the same fields, in an issue; a bot validates them, dispatches the gate, and comments the run link back. (This is also the hook for a future GH Pages UI: render the canonical pins, let the user pick targets, and open a prefilled issue — no tokens in the page.)

Doors 2 and 3 share one field list, [`gate-form.mjs`](./gate-form.mjs), which assembles the typed pins into the sparse overlay everything downstream consumes:

```json
{ "chains": { "bulletin": { "runtime": "paritytech/polkadot-bulletin-chain@v0.0.23-paseo" } } }
```

Pins are `owner/repo@tag`. **`@latest`** is accepted everywhere and resolves through the repo's GitHub *latest release*, with the run log naming the concrete tag — safe on `polkadot-sdk`, `release-automation`, `web3-storage` (runtimes only: its provider releases are never marked latest), `individuality-community` and `device-uniqueness-backend-community`, but a trap on two sources (verified 2026-09-03):

| Source | `@latest` resolves to | Why it bites |
|---|---|---|
| `paseo-network/runtimes` | `v2.4.3` | Behind the deployed `v2.4.4` — GitHub ranks `releases/latest` by tag `created_at`, not publish date, so the gate rejects it as a downgrade |
| `polkadot-bulletin-chain` | whichever flavor sorts first | Flavor-blind, so it can land a westend build |

Both doors also carry an **advanced** raw-overlay field for the asks no field expresses — a different `tests` list, `asset-hub` pinned apart from `people`, or a `ppn_ref` naming the previewnet-engine ref to take the engine from. When filled it *replaces* the pin fields. The two client fields, `product_sdk` and `truapi`, still apply next to it: they are not pins, they pick the product-sdk packages and truapi release the tests run on, and the gate splits them out of the overlay before it reaches the manifest (see [Testing a runtime change against an unreleased product-sdk or truapi fix](../README.md#testing-a-runtime-change-against-an-unreleased-product-sdk-or-truapi-fix)).

Whichever door: the gate forks the live network, converges X → Y — swapping/upgrading **only what differs** (identical pins byte-compare and no-op), never downgrading — runs the chain-tests, and the run summary leads with the exact transitions tested (`bulletin: runtime …v0.0.22-paseo → …v0.0.23-paseo`).

Gated networks: **previewnet** (published fork bundle) and **paseo-next-v2** (`FRESH_BITE=1` — no published bundle, the gate bites live pnv2 at run time; the engine's shared-relay fixes replan the cores onto the fork's 6 validators and endow sudo at import, full E2E proven 2026-08-19). **westend** is gated on every PR, steady-state unless the PR edits `networks/westend.json`, and polkadot-sdk's CI calls the gate with `environment: westend` and its own runtime and node builds as `artifact:` pins. It is a fresh bite of live Westend's relay, Asset Hub and People on `polkadot` and `polkadot-parachain`, with eth-rpc as its only service and `test:network-health` as its suite. Its relay and Asset Hub have sudo and converge after spawn like any other chain. People has none, so a People runtime under test goes to the bite instead (`upgradeAt: 'bite'` in `CHAINS`): the gate passes it as `UPGRADES="people=<wasm>"` to `make ensure-deps FORK=1`, the engine's `enact-upgrades` process applies it once the fork runs, and the gate waits until People reports the new `spec_version`. **devnet** is mapped but cannot be bitten yet (`NETWORK_META.gateable: false`): only the smol Paseo Asset Hub chain-spec is published (stateRootHash genesis) and doppelganger rejects it — "Genesis storage in hash format not supported", verified 2026-08-19; a full raw spec has to be sourced or generated first. Kusama and Polkadot have engine descriptors but stay out until a sudo-less enactment path exists (their converge cannot use sudo). Adding a network = one manifest + one `CHAINS`/`SERVICES`/`NETWORK_META` entry in `release-map.mjs`. The chain-tests side needs one base `NETWORKS` entry per network, named by the manifest's `network` field and exported as `NETWORK`: the fork keeps its capability flags, and its endpoints, device uniqueness backend and IPFS gateway come from the Trinity stack descriptor the fork serves (`STACK`). The engine runs the device uniqueness backend on any fork carrying People, so pnv2 forks run the attestation-dependent tests against their own DUB. devnet does not attest (truapi-host has no preset for it), so those tests skip there even though its fork runs a DUB; devnet's manifest also leaves `bulletin` unpinned — its deployed build (spec 2003001) is on no public release, so the fork keeps it as bitten.

## How a gate runs

The workflow (`.github/workflows/release-gate.yml`) **converges, it does not diff-parse**:

1. Fork the live network from the engine's published bundle and spawn it on the manifest's **binary** pins. The fork's state carries whatever runtimes production runs — the "from" side (X) is never declared in the manifest, the bundle is its source of truth, and the run summary reports the observed `X → Y` per chain.
2. For every chain, download the pinned **runtime** (Y — always the *target*, never a claim about what's there) and run the engine's `make runtime-upgrade`. Byte-identical to what the fork runs → built-in no-op (`already-installed`), which in steady state is an *assertion* that the gated record still matches production; different → a real on-chain upgrade, enacted and verified; **lower** → the gate fails, the manifest fell behind production.
3. Run the manifest's `tests:` (chain-tests scripts) with `STACK` set to the fork's Trinity stack descriptor.

So the target file *is* the test plan, with no mode flags — and a target that moves **both** dimensions fans out into a candidate matrix, one fork run each:

| candidate | configuration | answers | gates the PR? |
| --- | --- | --- | --- |
| `target` | new binaries + new runtimes, rollout order | the declared Y state | **yes** |
| `binaries-only` | new binaries × canonical runtimes | can the fleet upgrade binaries under the running runtime? | informational |
| `runtimes-only` | canonical binaries × new runtimes | does the runtime enact without the binary bump, or is binary-first mandatory? | informational |

Single-dimension targets collapse to just `target` (a binaries-only ask is then itself the mixed-version rollout test — every runtime converge no-ops; a runtimes-only ask is the pure upgrade gate). The cross terms are rollout-*ordering* findings — a red `runtimes-only` means "don't enact until every node runs the new binary", not "don't merge". One PR may carry targets for several networks; each fans out its own candidates, all in parallel.

Each candidate ends by running the manifest's `tests:` — `pnpm --filter @pop-e2e/chain-tests <script>` per entry, with `STACK` set to the fork's descriptor — against its upgraded fork; that suite is the actual verdict on the environment.

The engine's own pins are its business (per-network `networks/<name>.json`; `config/versions.env` keeps only the shared toolchain); this directory answers "what is deployed as we know it" (canonical) and "what is being asked" (target).

## Entry points

- **PR touching `environments/**`** — the normal path; review the pin bump, CI gates it.
- **Actions → Release Gate → Run workflow** — ad-hoc runs; one field per pin, two client fields for product-sdk and truapi builds, plus an advanced overlay whose `ppn_ref` key picks the engine ref (defaults to the previewnet-engine release in [`engine-ref`](./engine-ref)). A future UI needs nothing more than these two: render the manifest, write the PR or fire the dispatch.
- **`.github/actions/chain-tests`**: only the suite, against the live network or a stack the caller started. The action describes its inputs. testenv's fork gate runs it as a step after it starts each fork on env-manager, and CI's live suite runs it through `.github/workflows/chain-tests.yml`. A stack whose id doesn't end in `-fork`, such as the live network, requires the `test_mnemonic` input.
- **Locally** — resolve, then drive the engine by hand:

  ```bash
  pnpm resolve:environment overrides environments/networks/previewnet.json  # engine env (PPN_BINARIES, NETWORK, ...)
  pnpm resolve:environment runtimes environments/networks/previewnet.json   # downloads, prints chain=path
  # in a previewnet-engine checkout: make start FORK=1 → make runtime-upgrade per line
  STACK=http://127.0.0.1:8090/.well-known/trinity-stack.json pnpm --filter @pop-e2e/chain-tests test:network-health
  ```

## The runtime diff

A failing run names the tests that failed; the runtime diff says which runtime change most likely did it. The code is in [`runtime-diff/`](./runtime-diff). Before the upgrade, while the fork still runs the code it took from live, `capture.ts` reads each chain's `:code` from the fork and the candidate blob, takes both metadata with the wasm executor, and compares them on the surface the SDK depends on:

- **Entries** (`entries.ts`): calls, storage, constants, events, runtime APIs and view functions in the pinned `@parity/product-sdk-descriptors`, for the descriptor chain whose endpoint matches the release map's. Each is graded by polkadot-api's own compatibility check, descriptor against live and then against the candidate. polkadot-api checks an entry only when it is used, so only entries the scan finds the SDK's shipped code reading (★) are graded breaking. Such an entry is **breaking** when polkadot-api now refuses it outright (`Incompatible`, where live was better), and **may fail for some values** when it now checks each value (`Partial`): a new variant in a returned value, or a removed one in an argument, fails while other values still work. Everything else is **other**. The ★ scan does not follow aliases (`const query = api.query.Game`), so the SDK can read more than ★ shows.
- **Transaction extensions** (`extensions.ts`), per extension version: added, removed, reordered or retyped extensions, and extensions that moved between versions (`AsPerson, … moved from v0 to v1`). A removed pipeline, or a reordered extension, is breaking. So is an added or removed extension, unless its type and additional-signed are both empty and polkadot-api's signer fills it by itself. A retyped extension is breaking when polkadot-api no longer accepts every value of the old type (below `BackwardsCompatible`).
- **SDK surfaces the candidate no longer has** (`sdk.ts`): selectors such as `query:NetworkSuffix.NetworkSuffix`, found by scanning the installed product-sdk packages, on chains that have that pallet at all.

After the tests, `report.ts` reads the junit results and puts each failing test next to what its error names (`links.ts`): an entry or SDK surface (`Incompatible runtime entry Tx(Game.sign_up)`), or a breaking extension change when the error names the extension or says the transaction was rejected. A test is not linked to a change from a static guess at what it reaches. When the run failed and something breaks the SDK (a breaking entry, a gone SDK surface, a breaking extension change, or any entry a failing test's error names), the summary links a prefilled `runtime-break` issue on [paritytech/product-sdk](https://github.com/paritytech/product-sdk), which is the issue the Runtime Release Contract asks for. Nothing is filed automatically: a person opens the link. The report goes to the job summary, and `diff.json`, `report.json`, `report.md` and both sides' metadata go to the `release-gate-runtime-diff-<network>-<candidate>` artifact. Neither step can fail the gate.

The gate's last job, `runtime-diff-summary`, sums every candidate's runtime diff (`summary.ts`, read by `sum-reports.mjs`) and exposes two outputs to the calling workflow. `runtime_diff_breaking` counts breaking changes: breaking entries, SDK surfaces the candidate no longer has, and, on chains with an SDK descriptor, breaking transaction-extension versions and removed extrinsic versions. Failing-test links are not counted. Every candidate is summed, including non-gating cross-term candidates, so one change can count more than once. `runtime_diff_unknown` counts runtime diffs that could not be checked: a diff that was not captured, a chain that could not be diffed, every chain when the SDK could not be read, a planned candidate that uploaded no diff, and one for a plan that failed. Neither output can fail the gate. A calling workflow, such as the nightly, can alert on them.

vitest writes `test-results/junit.xml` again on every run, and the gate runs a manifest's test scripts one after another. [`run-chain-tests.sh`](./run-chain-tests.sh) renames it to `junit-<script>.xml` after each script, so no script's results replace another's.

Chains without SDK descriptors (the relay, web3-storage) get the extension comparison only. `metadata.ts` is copied from Runtime Watch ([paritytech/velocity](https://paritytech.github.io/velocity/runtime-watch/)), which has no package to call.

The code is TypeScript, run with `tsx` and checked with `pnpm typecheck:environments`. Locally, against a running fork or any RPC:

```bash
pnpm exec tsx environments/runtime-diff/capture.ts environments/networks/previewnet.json upgrades.env \
  --ports ppn/config/ports.env --out runtime-diff        # or --rpc people=https://…,asset-hub=./live.wasm
pnpm exec tsx environments/runtime-diff/report.ts runtime-diff/diff.json --junit packages/chain-tests/test-results
```

## Advisory workflow calls

Callers of `release-gate.yml` can set `with.advisory: true` to keep their workflow passing when planning or a candidate job fails. The default is `false`, so existing callers and release gates retain their blocking behavior. A failed plan skips candidate jobs when no matrix was produced.

Failed jobs still show their failures and upload the usual test results and fork logs. A caller that reports these failures must inspect the run's jobs or test artifacts, rather than rely on the overall workflow conclusion or `needs.<job>.result`. The failed job checks must not be required checks in branch protection.

For PR-only advisory runs, pass `advisory: ${{ github.event_name == 'pull_request' }}`. The caller owns notifications and needs to grant write permissions only to its separate reporting workflow.

## The env-manager engine

A dispatch or call with `engine: env-manager` runs each network as testenv's fork of it on env-manager (previewnet-fork, paseo-next-v2-fork, westend-stack-fork; testenv doesn't have a fork of devnet), then the manifest's tests against it, in one `gate (<network> · env-manager)` job per network. The baseline is testenv's definition on its main branch instead of the manifest in networks/, and testenv's baseline sync keeps it at what the live networks run. The pin fields pass through and are applied when the fork is prepared, so the run doesn't upgrade runtimes, build cross-term candidates or diff runtimes; on-chain runtime upgrades on env-manager are tracked in [testenv-manager#156](https://github.com/paritytech/testenv-manager/issues/156). `artifact:` pins, `product_sdk`, `truapi` and `advanced` fail the run. A caller passes the `ENV_MANAGER_API_KEY` secret. Pull requests run both engines on the networks they gate; the `gate (<network> · env-manager)` checks aren't required, and pull requests from forks or Dependabot skip them, since they don't get the secret.

## Binary slots and chain pins

Binaries are pinned **once per engine binary slot**; runtimes **per chain**:

```json
"binaries": {
  "polkadot":           "paritytech/release-automation@vX",
  "polkadot-omni-node": "paritytech/release-automation@vX"
},
"chains": {
  "relay":     { "runtime": "paseo-network/runtimes@vX" },
  "asset-hub": { "runtime": "paritytech/individuality-community@vY" },
  "bulletin":  { "runtime": "paritytech/polkadot-bulletin-chain@v0.0.23-paseo" }
},
"services":  { "eth-rpc": "…", "storage-provider-node": "…", "kubo": "…" }
```

**Which binary *file* a chain execs is engine wiring, not a manifest choice** — relay → `polkadot`, every previewnet parachain → `polkadot-omni-node`, westend's parachains → `polkadot-parachain`, mirrored as read-only fact in the map (`CHAINS.<network>.<chain>.node` in `release-map.mjs`). The engine keeps one file per slot, so the manifest pins the slot, not the chain: a split pin ("bulletin on X, people on Y") is inexpressible rather than merely rejected, and if the engine ever rewires a chain to a different binary, no manifest changes — only the map does. On kusama/polkadot, where parachains genuinely run different node binaries (`polkadot-parachain` vs omni-node), the slots differ per chain in the map and each slot gets its own pin.

A slot may come from **any repo in its allow-list**: polkadot-sdk and release-automation both publish `polkadot` (+ its ABI-coupled PVF workers, which always travel with it), `polkadot-omni-node`, `polkadot-parachain` and `eth-rpc` under the same asset-name convention, so `"polkadot-omni-node": "paritytech/polkadot-sdk@polkadot-stable2606-1"` is a legal manifest change. Whether that source can actually *drive* the network (host functions, features) is what the gate run answers — that's the point. (release-automation caveat: some of its releases are partial re-publishes — pin a complete tag, never `latest`.)

A workflow call may also pin a slot to a build from its own run, `artifact:<name>[/<path>]`. The gate downloads the artifact, takes the file called after the slot (or the path given) and hands it to the engine as `PPN_BINARIES=<slot>=file:<absolute path>`. The engine makes it executable and, for `polkadot`, copies `polkadot-execute-worker` and `polkadot-prepare-worker` from the same directory, failing before the bite when either is missing. The `storage-provider-node` service takes the same two forms; its `artifact:` pin takes the file called `storage-provider-node`.

**Delivery is declared, not smuggled**: slot, eth-rpc and storage-provider-node pins become `PPN_BINARIES` overrides (`resolve.mjs overrides`), applied inside the engine's loader so `fetch`, `start` and `ppn show --json` cannot disagree; the gate asserts the resolved `show --json` against the manifest (`assert-engine.mjs`) before spawning — every pin must come back marked `overridden`, and the chain→binary wiring we mirror in the map for ask-time validation is checked against the engine's own answer on every run.

Runtimes are allow-listed the same way, with the asset name looked up **per repo** (naming conventions differ): previewnet's people and asset-hub runtimes may pin `paritytech/individuality-community` (the public nightlies) or `paritytech/individuality` (the upstream source of the next-* runtimes, `.compact.compressed.wasm`). Every chain now pins the repo that builds its runtime. Westend's runtimes carry their spec version in the asset name (`westend_runtime-v1025004.compact.compressed.wasm`), so the map names them with one `*` (`westend_runtime-v*.compact.compressed.wasm`); a pattern has to match exactly one asset of the pinned release, and two matches fail the resolution. They come from release-automation's weekly releases or from polkadot-sdk's stable and rc releases; polkadot-sdk's patch releases carry no runtimes.

`device-uniqueness-backend` names DUB, the device uniqueness backend (one `dub` binary: attestation API, chain writer, registration queue, username indexer), shipped on `paritytech/device-uniqueness-backend-community`'s releases. A manifest that doesn't pin it runs the engine's default tag (previewnet-engine `config/versions.env`). DUB's testnet build contains one People runtime's metadata, and its attester exits on a People runtime with another `attest` shape, so a network whose People runtime differs from the one the engine's default build targets pins the matching build (`networks/paseo-next-v2.json`). A pin, or a candidate override naming it, makes the resolver's `overrides` mode emit the engine's `DUB_TAG` env var alongside `PPN_BINARIES`.

Deliberately **not** pinnable: the engine's own machinery — `zombie-cli`, doppelganger (bite-time only), the portable Postgres DUB uses, `chain-spec-builder` (genesis mode only; a fork uses the bundle's specs). Those version the *engine*, not the environment under test, and stay pinned in previewnet-engine's `versions.env`.

## Baseline scan — the record stays true without a human chasing production

The networks these manifests describe upgrade on their own schedule; a pin that was true on Monday is a lie by Friday, and the gate's downgrade guard turns that lie into a red run (observed five times in one month before this existed). `pnpm scan:baseline` closes the loop: for every pinned chain it reads the LIVE runtime — spec version, block, and the raw `:code` bytes — and attributes it to a release by **byte equality** with the release asset. Attribution is proof, never a tag-name guess. With `--write` it rewrites drifted pins; the scheduled workflow (`baseline-scan.yml`, every 6h) commits those to `baseline/bump` and keeps one auto-PR open, whose own release-gate run validates the new baseline before a human merges it. A later scan that reads every chain and node and finds production matching main closes that PR.

Two honest exceptions: the public Paseo relay is upstream-operated and its deployed blob byte-matches no published asset (same declared spec, different build), and Westend is upgraded with builds no release publishes byte for byte. Chains marked `scanPolicy: 'spec'` in the map are compared by the RuntimeVersion the pinned artifact declares (parsed from the wasm itself — `wasm-spec.mjs`) instead of bytes, and render as `[spec]` in the summary.

Binary pins follow the nodes. Every chain's `system_version` ends in the polkadot-sdk commit its node was built from, and the scan maps that commit to the polkadot-sdk tags at it. When all chains a binary slot runs agree on a commit, the slot is pinned to a release under a tag at that commit that carries every linux file of the slot (`polkadot` with its two PVF workers), from the pinned repo first and else the slot's other allowed repo. A final release wins over a release candidate at the same commit, because polkadot-sdk deletes a candidate's release once the final one is out. A slot whose chains run different builds, or a build without a tag, stays as pinned and doesn't fail the scan. eth-rpc pins don't move this way yet. The scan's own PR gates only the target candidate: it records what production already runs in both dimensions, so the rollout-order cross terms don't apply.

The storage provider's pin follows the live provider. From v0.5.3-provider on, its `GET /health` reports `<version>-<commit>`, and every scan pins `storage-provider-node` to the Web3 Storage release that has the provider archive and whose tag is at that commit (`liveBuild` in `SERVICES`). An older provider reports `0.1.0`, which identifies no release, so the pin stays as it is. It also stays when no recent release is at the commit. A read failure leaves the scan incomplete.

A runtime pin whose release was deleted counts as drift and is attributed again. A runtime pin to a release candidate moves to the final release once one carries the same runtime. The scan skips draft releases, since GitHub doesn't serve a draft under its tag.

The scan goes red only when a human is needed: **unattributed** (production runs bytes/spec no allow-listed release carries — someone deployed unpublished code), a binary slot whose pinned tag is at the live commit while the releases at that commit don't carry the slot, or a scan endpoint that fails twice, 15 s apart. Drift alone is not a failure; the auto-PR is the fix. The gate never uses the scan's endpoints — forks get state from the engine's bite; the pre-existing downgrade guard stays as the backstop for the hours between scans.

## Current limitations

- Only `base: fork` and only previewnet. The `kubo` pin is recorded but not yet deliverable (a per-platform tarball the engine self-extracts); the engine uses its own default for it.
- Non-chain components beyond the pinned services (dotli, the host apps) are not gateable yet; the map's shape is where they will go.

## How the gate drives the engine

The engine builds nothing itself — binaries come from `paritytech/release-automation` (weekly cuts from polkadot-sdk master), runtimes from their upstreams, DUB from `paritytech/device-uniqueness-backend-community` — and the engine is driven through the `ppn` CLI. What that means here:

- Canonical pins point at the real sources: binaries + eth-rpc from release-automation, relay runtime from `paseo-network/runtimes`, asset-hub/people from `individuality-community`, bulletin/web3-storage from their repos; device-uniqueness-backend from `device-uniqueness-backend-community`, at the engine's default tag unless the manifest pins one. Westend pins its binaries, eth-rpc and relay runtime to the polkadot-sdk releases live Westend runs, and its Asset Hub and People runtimes to release-automation weeklies.
- Binary delivery = `PPN_BINARIES` overrides + the `assert-engine.mjs` pre-spawn check (see "Delivery is declared" above). The gate doesn't pre-seed any files: the engine fetches DUB itself, at `DUB_TAG` when the manifest pins one.
- [`engine-ref`](./engine-ref) names a released engine tag, so an engine merge cannot change what a rerun does. The daily Engine Bump workflow opens a PR moving it to the engine's latest release. It is a file outside `.github/workflows/` because the workflow token cannot push changes to workflow files. A dispatch can pin `ppn_ref` via the advanced overlay to run against a branch.
- Still deliberately ours: the **downgrade guard** (`ppn upgrade` reports and applies downgrades without refusing) and per-chain runtime asset names (`ppn upgrade` does not check a blob belongs to the chain it's fed to).
- Later: `@parity/ppn-network-config` is on npm now, so the map's mirrored wiring can read from it instead of restating it (the runtime drift assert keeps the mirror honest until it does); publish pnv2 fork bundles so its gate stops biting live; a full raw Paseo Asset Hub spec to unblock devnet.
