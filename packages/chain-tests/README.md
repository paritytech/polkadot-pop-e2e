# @pop-e2e/chain-tests

Vitest suite that hits the testnet chains directly — Asset Hub, People, Bulletin — plus the device uniqueness backend. Used by CI on a schedule (Network Health, Ring Health workflows) and locally for debugging.

## Quick start

```
pnpm install
pnpm --filter @pop-e2e/chain-tests test            # full network-health on paseo-next-v2
NETWORK=previewnet pnpm --filter @pop-e2e/chain-tests test    # switch network
```

Attestation, the statement-store and PGAS claims and Honour votes run through the `truapi-host` CLI at the version `package.json` pins for `@parity/truapi`, which is released with it; the suite fails at once on any other version. Put that release on `PATH`, or point `TRUAPI_HOST_BIN` at it. Honour votes run as a product script, which needs `bun` on `PATH`:

```bash
export TRUAPI_HOST_VERSION=$(node -p "require('./packages/chain-tests/package.json').devDependencies['@parity/truapi']")
curl -fsSL -o /tmp/truapi-host-installer.sh "https://raw.githubusercontent.com/paritytech/trinity-user-agents/refs/tags/@parity/truapi@$TRUAPI_HOST_VERSION/scripts/truapi-host-installer.sh" \
  && bash /tmp/truapi-host-installer.sh
```

## Scripts

| Script | What it does |
|---|---|
| `test` | Full network functional health suite (core, allowances, statement, storage, dotns, DUB health probe) |
| `test:ring-health` | People-chain ring-builder rebuild-latency probe only |
| `test:dub-health` | Device uniqueness backend attestation probe only |
| `deploy-counter` | Idempotently deploy the counter contract used by the PGAS-paid Revive test; does nothing on networks without PGAS |
| `papi` | Re-generate PAPI descriptors from committed `.scale` metadata |

## Network selection

`NETWORK` env var selects which entry from `src/config/networks.ts` to use:

- `paseo-next-v2` (default) — public testnet on Polkadot.io endpoints
- `previewnet` — dev testnet on substrate.dev, Alice-funded
- `devnet` — the community-operated Polkadot Products Devnet on the Paseo system chains
- `westend` — Westend relay, Asset Hub and People; no Bulletin and no Individuality pallets, so only the chain-level tests and the system flows (`accounts`, `teleport`) run

## Tests

| File | What it tests |
|---|---|
| `core.test.ts` | Asset Hub is producing finalised blocks, test account funded, `System.remark` includes |
| `accounts.test.ts` | On Asset Hub: a balance transfer between two accounts derived from the test account, a call made through a proxy, and a call a 2-of-3 multisig executes (networks with `features.systemFlows`: westend) |
| `teleport.test.ts` | The native token teleported from the relay arrives on Asset Hub (networks with `features.systemFlows`: westend) |
| `allowances.test.ts` | PGAS claim → Revive contract call paid in PGAS |
| `statement.test.ts` | Statement Store write + read against People chain after DUB attestation |
| `storage.test.ts` | LTS allowance claim on People → XCM to Bulletin → upload + IPFS retrieve |
| `bulletin-allowance-reads.test.ts` | product-sdk reads a fresh and an existing account's Bulletin allowance (read-only, no attestation) |
| `dotns.test.ts` | DotNS resolution on Asset Hub |
| `dotns-reads.test.ts` | product-sdk DotNS reads on Asset Hub: availability, reverse resolution, address discovery and verification |
| `game-signup.test.ts` | product-sdk reads the Game draw event ids, a fresh account's sign-up requirement, and a past game's draws and winners on People |
| `game-signup-flow.test.ts` | Fork only (`//Alice` sudo): schedules one game with one prize draw, signs a fresh funded account up through `registerForGame`, and reads the seat back as registered. On a People runtime after v0.3.6 (individuality-community#284 removed the deposit sign-up) it checks instead that the account ends `ineligible` without signing |
| `honour.test.ts` | Fork only (`//Alice` sudo): makes a fresh mnemonic's key a full person, casts an Up and a Down vote through truapi-host's `honour.vote`, then moves the Up vote's point past its one-day freeze with a root storage write and clears it through `honour.clear`, and checks the `Honour` events and the scores product-sdk's reputation reads back |
| `person-alias.test.ts` | Fork only (`//Alice` sudo): as the personhood product in truapi-host, binds its account 0 to the full person's Resources alias through `People.set_alias_account` with a host-made proof, then sends `People.unset_alias_account` as that alias from the bound account, and checks `People.AccountToAlias` and `AliasToAccount` after each |
| `map-account-flow.test.ts` | Fork only: a fresh funded account is mapped through `ensureContractAccountMapped` (AutoMap or `Revive.map_account`) and named in `Revive.OriginalAccount` |
| `personhood-reads.test.ts` | product-sdk reads a fresh account's personhood state and registration standing, watches its Score participant, and reads an enrolled participant's personhood state on People |
| `usernames-reads.test.ts` | product-sdk reads a fresh account's usernames, an unowned username's personhood state, and one registered username back to its owner on People |
| `account-mapping-reads.test.ts` | product-sdk reads Revive account mapping: a fresh account is not mapped, a mapped account is |
| `probes/dub-health.test.ts` | truapi-host attests a fresh account and the backend's search lists it (gates everything else) |
| `probes/ring-health.test.ts` | People-chain ring-builder produced rebuilds in last 200 blocks |

The DUB health probe runs first; if it fails, dependent suites short-circuit via the cascade marker in `src/lib/attested-fixture.ts`. Same shape for ring failures in `src/lib/ring.ts`.

## Reporting

`scripts/render-summary.py` produces the GitHub Actions step summary and the Matrix notification body. Defensive against empty / malformed junit (so a vitest SIGKILL still results in a notification).

`scripts/parse-ring-health.py` + `scripts/diff-ring-health.py` drive the ring-health probe's state-change detection — only notifies the Matrix room when the verdict changes (with a consecutive-fail debounce to absorb RPC flakes).

## Test results

`test-results/junit.xml` is consumed by CI. `test-results/curr-state.json` (ring-health) carries the probe state across cron runs via the GitHub Actions cache.
