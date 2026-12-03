// Tests for environments/release-map.mjs — run with `pnpm test:environments`.
//
// The failure modes pinned here are all silent-pass shaped: a manifest pointing a
// chain at the wrong repo (would gate the wrong artifact), chains sharing the
// engine's single binary file while pinning different releases (a promise no spawn
// can honor), unknown chains/networks (would converge nothing and read as green),
// and candidate fan-out that under- or over-produces.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CHAINS,
  NODE_BINARIES,
  SERVICES,
  allowedSources,
  binaryPlan,
  candidateMatrix,
  findAsset,
  mergeTarget,
  envTagPins,
  parseReleaseRef,
  assertNoLocalPins,
  platformAssetSuffix,
  ppnOverrides,
  runtimePlan,
  transitions,
  validateManifest,
} from './release-map.mjs';

// A bulletin pin production can never catch up to. The fan-out and transition
// fixtures below need a runtime that DIFFERS from the canonical manifest; they
// used to hardcode a real tag, so when the baseline scan bumped the manifest to
// that same tag (2026-08-24) the "bump" quietly became a no-op and three tests
// started asserting the collapsed shape instead of the fan-out. A tag no release
// will ever carry keeps the fixture honest whatever production does.
const UNREACHABLE_BULLETIN = 'paritytech/polkadot-bulletin-chain@v9.9.9-paseo';

const previewnet = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'networks', 'previewnet.json'), 'utf8')
);

const withChain = (m, chain, patch) => ({
  ...m,
  chains: { ...m.chains, [chain]: { ...m.chains[chain], ...patch } },
});

describe('parseReleaseRef', () => {
  it('splits owner/repo@tag, accepting "latest" and dotted tags', () => {
    assert.deepEqual(parseReleaseRef('paritytech/polkadot-bulletin-chain@v0.0.22-paseo'), {
      repo: 'paritytech/polkadot-bulletin-chain',
      tag: 'v0.0.22-paseo',
    });
    assert.equal(parseReleaseRef('ipfs/kubo@latest').tag, 'latest');
  });

  it('rejects refs without a repo or tag', () => {
    assert.throws(() => parseReleaseRef('preview-net-v1@v1'), /expected owner\/repo@tag/);
    assert.throws(() => parseReleaseRef('paritytech/repo'), /expected owner\/repo@tag/);
  });
});

describe('the checked-in previewnet manifest', () => {
  it('validates and produces a full runtime plan', () => {
    validateManifest(previewnet);
    const plan = runtimePlan(previewnet);
    assert.deepEqual(
      plan.map((p) => p.chain).sort(),
      Object.keys(CHAINS.previewnet).sort()
    );
  });

  it('emits every slot and override-service pin as comma-separated PPN_BINARIES entries', () => {
    const entries = ppnOverrides(previewnet).split(',');
    assert.deepEqual(
      entries.map((e) => e.split('=')[0]).sort(),
      ['eth-rpc', 'polkadot', 'polkadot-omni-node', 'storage-provider-node']
    );
    assert.ok(entries.every((e) => /^[\w-]+=[\w.-]+\/[\w.-]+@\S+$/.test(e)), entries.join(','));
    assert.equal(entries.find((e) => e.startsWith('polkadot=')).split('=')[1], previewnet.binaries.polkadot);
  });

  it('downloads nothing itself — every pin is engine-delivered (overrides or env tags)', () => {
    const { plan } = binaryPlan(previewnet, '');
    assert.deepEqual(plan, []);
    assert.deepEqual(Object.keys(envTagPins(previewnet)), ['DUB_TAG']);
    const { 'device-uniqueness-backend': _pin, ...services } = previewnet.services;
    const previewnetWithoutDub = { ...previewnet, services };
    assert.deepEqual(envTagPins(previewnetWithoutDub), {});
    const overridden = mergeTarget(previewnetWithoutDub, {
      services: { 'device-uniqueness-backend': 'paritytech/device-uniqueness-backend-community@v0.4.0' },
    });
    assert.deepEqual(envTagPins(overridden), { DUB_TAG: 'v0.4.0' });
    assert.deepEqual(transitions(previewnetWithoutDub, overridden), [
      'device-uniqueness-backend: (engine default) → paritytech/device-uniqueness-backend-community@v0.4.0',
    ]);
  });

  it('reports the not-yet-deliverable service pins instead of dropping them silently', () => {
    const { recorded } = binaryPlan(previewnet, '');
    assert.deepEqual(recorded, ['kubo']);
  });
});

describe('candidateMatrix', () => {
  const bumpBinaries = {
    ...previewnet,
    binaries: {
      ...previewnet.binaries,
      'polkadot-omni-node': 'paritytech/polkadot-sdk@polkadot-stable2606-1',
    },
  };
  const bumpRuntimes = withChain(previewnet, 'bulletin', {
    runtime: UNREACHABLE_BULLETIN,
  });
  const bumpBoth = withChain(bumpBinaries, 'bulletin', {
    runtime: UNREACHABLE_BULLETIN,
  });

  it('a both-dimensions PR fans out into target plus two informational cross terms', () => {
    const matrix = candidateMatrix(previewnet, bumpBoth);
    assert.deepEqual(matrix.map((c) => [c.id, c.gating]), [
      ['target', true],
      ['binaries-only', false],
      ['runtimes-only', false],
    ]);
    const binariesOnly = matrix.find((c) => c.id === 'binaries-only').manifest;
    assert.equal(binariesOnly.binaries['polkadot-omni-node'], bumpBoth.binaries['polkadot-omni-node']);
    assert.equal(binariesOnly.chains.bulletin.runtime, previewnet.chains.bulletin.runtime);
    const runtimesOnly = matrix.find((c) => c.id === 'runtimes-only').manifest;
    assert.equal(runtimesOnly.binaries['polkadot-omni-node'], previewnet.binaries['polkadot-omni-node']);
    assert.equal(runtimesOnly.chains.bulletin.runtime, bumpBoth.chains.bulletin.runtime);
  });

  it('a single-dimension PR collapses to one gating run', () => {
    assert.deepEqual(candidateMatrix(previewnet, bumpBinaries).map((c) => c.id), ['target']);
    assert.deepEqual(candidateMatrix(previewnet, bumpRuntimes).map((c) => c.id), ['target']);
  });

  it("a baseline bump moving both dimensions gates the target alone, with the record's transitions", () => {
    const [target, ...rest] = candidateMatrix(previewnet, bumpBoth, { targetOnly: true });
    assert.equal(target.id, 'target');
    assert.deepEqual(rest, []);
    assert.ok(target.transitions.length > 0);
  });

  it('no base (dispatch), no pin movement, and chain-set changes all mean a single run', () => {
    assert.deepEqual(candidateMatrix(null, previewnet).map((c) => c.id), ['target']);
    assert.deepEqual(candidateMatrix(previewnet, { ...previewnet }).map((c) => c.id), ['target']);
    const { relay, ...fewerChains } = bumpBoth.chains;
    assert.deepEqual(
      candidateMatrix(previewnet, { ...bumpBoth, chains: fewerChains }).map((c) => c.id),
      ['target']
    );
  });

  it('a service-only bump counts as the binaries dimension', () => {
    const bumpService = {
      ...previewnet,
      services: { ...previewnet.services, 'eth-rpc': 'paritytech/polkadot-sdk@polkadot-stable2606-1' },
    };
    assert.deepEqual(candidateMatrix(previewnet, bumpService).map((c) => c.id), ['target']);
    const matrix = candidateMatrix(previewnet, {
      ...bumpService,
      chains: bumpRuntimes.chains,
    });
    assert.deepEqual(matrix.map((c) => c.id), ['target', 'binaries-only', 'runtimes-only']);
    assert.deepEqual(matrix.find((c) => c.id === 'runtimes-only').manifest.services, previewnet.services);
  });

  it('every candidate carries a purpose and its tested transitions for the run summary', () => {
    for (const c of candidateMatrix(previewnet, bumpBoth)) {
      assert.ok(c.purpose.length > 10, c.id);
      assert.ok(c.transitions.length >= 1, c.id);
    }
    const steady = candidateMatrix(previewnet, { ...previewnet });
    assert.match(steady[0].transitions[0], /steady state/);
    assert.equal(steady[0].steady, true);
    assert.ok(candidateMatrix(previewnet, bumpBoth).every((c) => !c.steady || c.id !== 'target'));
  });
});

describe('target overlays (X = canonical, Y = canonical ⊕ target)', () => {
  it('merges a sparse ask onto the canonical, leaving everything else untouched', () => {
    const effective = mergeTarget(previewnet, {
      chains: { bulletin: { runtime: UNREACHABLE_BULLETIN } },
    });
    assert.equal(effective.chains.bulletin.runtime, UNREACHABLE_BULLETIN);
    assert.deepEqual(effective.binaries, previewnet.binaries);
    assert.deepEqual(effective.chains.relay, previewnet.chains.relay);
    assert.deepEqual(effective.services, previewnet.services);
    validateManifest(effective);
  });

  it('patches a binary slot once, for every chain that execs it', () => {
    const effective = mergeTarget(previewnet, {
      binaries: { 'polkadot-omni-node': 'paritytech/polkadot-sdk@polkadot-stable2606-1' },
    });
    assert.equal(effective.binaries['polkadot-omni-node'], 'paritytech/polkadot-sdk@polkadot-stable2606-1');
    assert.equal(effective.binaries.polkadot, previewnet.binaries.polkadot);
    validateManifest(effective);
    assert.throws(
      () => mergeTarget(previewnet, { binaries: { 'polkadot-parachain': 'a/b@v1' } }),
      /target names binary slot "polkadot-parachain"/
    );
    assert.throws(
      () => mergeTarget(previewnet, { chains: { bulletin: { binary: 'a/b@v1' } } }),
      /binaries are pinned per slot/
    );
  });

  it('no target means the effective manifest IS the canonical — a steady-state run', () => {
    assert.deepEqual(mergeTarget(previewnet, null), previewnet);
    assert.deepEqual(candidateMatrix(previewnet, mergeTarget(previewnet, null)).map((c) => c.id), ['target']);
  });

  it('rejects a target naming unknown chains or services', () => {
    assert.throws(
      () => mergeTarget(previewnet, { chains: { coretime: { runtime: 'a/b@v1' } } }),
      /target names chain "coretime"/
    );
    assert.throws(
      () => mergeTarget(previewnet, { services: { smoldot: 'a/b@v1' } }),
      /target names service "smoldot"/
    );
  });

  it('reports exactly the moved pins as transitions', () => {
    const effective = mergeTarget(previewnet, {
      chains: { bulletin: { runtime: UNREACHABLE_BULLETIN } },
      services: { 'eth-rpc': 'paritytech/polkadot-sdk@polkadot-stable2606-1' },
    });
    assert.deepEqual(transitions(previewnet, effective), [
      `bulletin: runtime ${previewnet.chains.bulletin.runtime} → ${UNREACHABLE_BULLETIN}`,
      `eth-rpc: ${previewnet.services['eth-rpc']} → paritytech/polkadot-sdk@polkadot-stable2606-1`,
    ]);
  });
});

describe('guard rails', () => {
  it('rejects an unknown network, non-fork base, and empty tests', () => {
    assert.throws(() => validateManifest({ ...previewnet, network: 'kusama' }), /unknown network/);
    assert.throws(() => validateManifest({ ...previewnet, base: 'genesis' }), /only "fork"/);
    assert.throws(() => validateManifest({ ...previewnet, tests: [] }), /non-empty array/);
  });

  it('rejects a chain the network does not have, and a chain missing its runtime pin', () => {
    assert.throws(
      () => validateManifest({ ...previewnet, chains: { ...previewnet.chains, coretime: previewnet.chains.relay } }),
      /unknown chain "coretime"/
    );
    assert.throws(
      () => validateManifest(withChain(previewnet, 'relay', { runtime: undefined })),
      /must pin a "runtime"/
    );
  });

  it('rejects per-chain binary pins and unpinned or unknown slots', () => {
    assert.throws(
      () => validateManifest(withChain(previewnet, 'bulletin', { binary: 'a/b@v1' })),
      /binaries are pinned once per engine binary slot/
    );
    const { polkadot, ...missingRelay } = previewnet.binaries;
    assert.throws(
      () => validateManifest({ ...previewnet, binaries: missingRelay }),
      /must pin "polkadot"/
    );
    assert.throws(
      () => validateManifest({ ...previewnet, binaries: { ...previewnet.binaries, 'polkadot-parachain': 'a/b@v1' } }),
      /unknown slot "polkadot-parachain"/
    );
  });

  it('rejects a runtime pointed at a repo outside the chain allow-list', () => {
    assert.throws(
      () => runtimePlan(withChain(previewnet, 'bulletin', { runtime: 'paritytech/web3-storage@v1' })),
      /bulletin runtime must come from paritytech\/polkadot-bulletin-chain/
    );
  });

  it('renders the allow-lists for testers, straight from the enforced tables', () => {
    const text = allowedSources('previewnet');
    assert.match(text, /binary polkadot \(runs relay\) from paritytech\/polkadot-sdk or paritytech\/release-automation/);
    assert.match(text, /binary polkadot-omni-node \(runs asset-hub, people, bulletin, web3-storage\) from paritytech\/polkadot-sdk or paritytech\/release-automation/);
    assert.match(text, /people: runtime from paritytech\/individuality-community/);
    assert.match(text, /device-uniqueness-backend: from paritytech\/device-uniqueness-backend-community/);
    assert.match(text, /kubo: from ipfs\/kubo \(pin recorded, not yet swapped\)/);
    assert.throws(() => allowedSources('nonexistent'), /unknown network/);
  });

  it('the issue template names every repo the map allows (drift check)', () => {
    const tpl = fs.readFileSync(
      new URL('../.github/ISSUE_TEMPLATE/release-gate.yml', import.meta.url),
      'utf8'
    );
    const repos = new Set();
    for (const chains of Object.values(CHAINS)) {
      for (const entry of Object.values(chains)) {
        for (const r of NODE_BINARIES[entry.node].repos) repos.add(r);
        for (const r of Object.keys(entry.runtime)) repos.add(r);
      }
    }
    for (const services of Object.values(SERVICES)) {
      // recordedOnly pins are not askable through the form — their repos need no mention.
      for (const svc of Object.values(services)) {
        if (!svc.recordedOnly) for (const r of svc.repos) repos.add(r);
      }
    }
    for (const repo of repos) {
      assert.ok(tpl.includes(repo), `issue template must mention allowed source ${repo}`);
    }
  });

  it("resolves each chain's asset name from its own source table", () => {
    // Pin every probed chain explicitly: the canonical manifest's repo choices are
    // the baseline scan's to rewrite, and this test is about the MAP's per-repo
    // asset resolution, not about what production happens to run today.
    const m = withChain(
      withChain(
        withChain(previewnet, 'people', { runtime: 'paritytech/individuality-community@v0.11.2' }),
        'asset-hub',
        { runtime: 'paritytech/individuality-community@v0.11.2' }
      ),
      'relay',
      { runtime: 'paseo-network/runtimes@v2.4.4' }
    );
    const plan = runtimePlan(m);
    const byChain = Object.fromEntries(plan.map((p) => [p.chain, p]));
    assert.equal(byChain.people.asset, 'next_people_paseo_runtime.compact.compressed.wasm');
    assert.equal(byChain['asset-hub'].asset, 'next_asset_hub_paseo_runtime.compact.compressed.wasm');
    assert.equal(byChain.relay.asset, 'paseo_runtime.compressed.wasm');
  });

  it('catches disallowed repos at validate time, not in the gate job', () => {
    // The issue/dispatch flow only runs validateManifest(mergeTarget(...)) before
    // dispatching — a bad ask must die there, not on a beefy runner mid-run.
    assert.throws(
      () =>
        validateManifest(
          mergeTarget(previewnet, {
            binaries: { 'polkadot-omni-node': 'paritytech/individuality-community@v0.11.2' },
          })
        ),
      /polkadot-omni-node may come from/
    );
    assert.throws(
      () =>
        validateManifest(
          mergeTarget(previewnet, {
            chains: { relay: { runtime: 'paritytech/individuality-community@v0.11.2' } },
          })
        ),
      /relay runtime must come from paseo-network\/runtimes/
    );
  });

  it('accepts a slot from any repo in its allow-list', () => {
    const m = {
      ...previewnet,
      binaries: { ...previewnet.binaries, 'polkadot-omni-node': 'paritytech/polkadot-sdk@polkadot-stable2606-1' },
    };
    assert.ok(
      ppnOverrides(m).split(',').includes('polkadot-omni-node=paritytech/polkadot-sdk@polkadot-stable2606-1')
    );
  });

  it('rejects a binary or service pinned outside its allow-list', () => {
    assert.throws(
      () =>
        binaryPlan({ ...previewnet, binaries: { ...previewnet.binaries, polkadot: 'paritytech/web3-storage@v1' } }, ''),
      /polkadot may come from/
    );
    assert.throws(
      () =>
        binaryPlan(
          { ...previewnet, services: { ...previewnet.services, smoldot: 'a/b@v1' } },
          ''
        ),
      /unknown service "smoldot"/
    );
  });

  it('refuses a build for a service the engine cannot override, instead of fetching and then ignoring it', () => {
    const withService = (name, pin) => ({ ...previewnet, services: { ...previewnet.services, [name]: pin } });
    assert.throws(() => binaryPlan(withService('kubo', 'artifact:kubo-build'), ''), /kubo takes a release pin/);
    assert.throws(
      () => binaryPlan(withService('device-uniqueness-backend', 'artifact:dub'), ''),
      /device-uniqueness-backend takes a release pin/
    );
    assert.doesNotThrow(() => binaryPlan(withService('storage-provider-node', 'artifact:provider'), ''));
    assert.doesNotThrow(() => binaryPlan(withService('eth-rpc', 'file:/tmp/eth-rpc'), ''));
  });

  it('knows the release-asset platform convention', () => {
    assert.equal(platformAssetSuffix('linux', 'x64'), '');
    assert.equal(platformAssetSuffix('darwin', 'arm64'), '-aarch64-apple-darwin');
    assert.throws(() => platformAssetSuffix('win32', 'x64'), /no release assets/);
  });

  it('assert-engine: agrees on a faithful show, names each kind of drift otherwise', async () => {
    const { assertEngineAgrees } = await import('./assert-engine.mjs');
    const ref = (pin) => {
      const at = pin.lastIndexOf('@');
      return { repo: pin.slice(0, at), tag: pin.slice(at + 1) };
    };
    const faithful = () => ({
      chains: Object.entries(CHAINS.previewnet).map(([key, e]) => ({
        key,
        binary: { name: e.node, ...ref(previewnet.binaries[e.node]), overridden: true },
      })),
      services: Object.fromEntries(
        ['eth-rpc', 'storage-provider-node'].map((name) => [
          name,
          { enabled: true, binary: { name, ...ref(previewnet.services[name]), overridden: true } },
        ])
      ),
    });

    assert.equal(assertEngineAgrees(previewnet, faithful()).errors.length, 0);

    const wiring = faithful();
    wiring.chains.find((c) => c.key === 'bulletin').binary.name = 'polkadot-bulletin-chain';
    assert.match(assertEngineAgrees(previewnet, wiring).errors[0], /wiring drift.*bulletin/);

    const stale = faithful();
    stale.chains.find((c) => c.key === 'relay').binary.tag = 'someother';
    assert.match(assertEngineAgrees(previewnet, stale).errors[0], /engine will run .*someother/);

    const unapplied = faithful();
    delete unapplied.chains.find((c) => c.key === 'relay').binary.overridden;
    assert.match(assertEngineAgrees(previewnet, unapplied).errors[0], /not via our override/);

    const extra = faithful();
    extra.chains.push({ key: 'coretime', binary: { name: 'polkadot-omni-node' } });
    assert.match(assertEngineAgrees(previewnet, extra).errors[0], /chain "coretime" the map does not know/);

    const svc = faithful();
    svc.services = {};
    assert.match(assertEngineAgrees(previewnet, svc).errors[0], /engine runs no binary for service eth-rpc/);

    const serviceUnapplied = faithful();
    delete serviceUnapplied.services['storage-provider-node'].binary.overridden;
    assert.match(
      assertEngineAgrees(previewnet, serviceUnapplied).errors[0],
      /storage-provider-node: engine runs .* but not via our override/
    );

    // A provider build from the calling run reaches the engine as a file: pin, which the
    // engine reports as repo `file:<path>`, tag `local`.
    const build = { ...previewnet, services: { ...previewnet.services, 'storage-provider-node': 'file:/tmp/storage-provider-node' } };
    const local = faithful();
    local.services['storage-provider-node'].binary = {
      name: 'storage-provider-node',
      repo: 'file:/tmp/storage-provider-node',
      tag: 'local',
      overridden: true,
    };
    assert.equal(assertEngineAgrees(build, local).errors.length, 0);
  });

  it('map integrity: every chain has a node slot and exact runtime assets per repo', () => {
    for (const [network, chains] of Object.entries(CHAINS)) {
      for (const [chain, entry] of Object.entries(chains)) {
        assert.ok(NODE_BINARIES[entry.node], `${network}/${chain} node slot`);
        const sources = Object.entries(entry.runtime);
        assert.ok(sources.length > 0, `${network}/${chain} has a runtime source`);
        for (const [repo, asset] of sources) {
          assert.match(repo, /^[\w.-]+\/[\w.-]+$/, `${network}/${chain} runtime repo`);
          assert.match(asset, /\.wasm$/, `${network}/${chain} runtime asset for ${repo}`);
        }
      }
      assert.ok(SERVICES[network], `${network} has services`);
      for (const [name, source] of Object.entries(SERVICES[network])) {
        assert.ok(source.repos?.length, `${network}/${name} has an allow-list`);
        assert.ok(
          source.recordedOnly || source.override || source.envTag || source.files?.length,
          `${network}/${name} has a delivery kind`
        );
        if (source.pairing) {
          assert.ok(chains[source.pairing.chain], `${network}/${name} pairs with a chain of ${network}`);
          assert.ok(source.pairing.asset, `${network}/${name} has a pairing.asset pattern`);
        }
      }
    }
  });
});

describe('artifact: pins', () => {
  it('parses an artifact name', () => {
    assert.deepEqual(parseReleaseRef('artifact:e2e-runtime-wasm'), {
      artifact: 'e2e-runtime-wasm',
    });
  });

  it('parses a file named inside the artifact', () => {
    assert.deepEqual(parseReleaseRef('artifact:build/out/people.wasm'), {
      artifact: 'build',
      within: 'out/people.wasm',
    });
  });

  it('rejects an empty artifact name', () => {
    assert.throws(() => parseReleaseRef('artifact:'), /needs an artifact name/);
  });

  // Same reason file: is refused: the artifact dies with the run that made it,
  // so nothing can re-fetch it to check the manifest later.
  it('is refused in a manifest we commit', () => {
    assert.throws(
      () =>
        assertNoLocalPins({
          chains: { people: { runtime: 'artifact:e2e-runtime-wasm' } },
        }),
      /may not use file: or artifact: pins/
    );
  });
});

describe('file: pins', () => {
  const local = (m) => ({
    ...m,
    chains: { ...m.chains, 'asset-hub': { runtime: 'file:./incoming/ah.wasm' } },
  });

  it('parses to a path, with no repo or tag to look up', () => {
    assert.deepEqual(parseReleaseRef('file:./incoming/ah.wasm'), {
      local: true,
      file: './incoming/ah.wasm',
    });
  });

  it('leaves the release form exactly as it was', () => {
    assert.deepEqual(parseReleaseRef('owner/repo@v1.2.3'), { repo: 'owner/repo', tag: 'v1.2.3' });
  });

  it('rejects an empty path rather than resolving to the current directory', () => {
    assert.throws(() => parseReleaseRef('file:'), /needs a path/);
  });

  it('reaches runtimePlan as a path, skipping the asset lookup', () => {
    const entry = runtimePlan(local(previewnet)).find((e) => e.chain === 'asset-hub');
    assert.equal(entry.local, true);
    assert.equal(entry.file, './incoming/ah.wasm');
    assert.equal(entry.repo, undefined, 'a local pin has no repo to fetch from');
  });

  it('is allowed in a merged manifest — that is the whole feature', () => {
    assert.doesNotThrow(() => validateManifest(local(previewnet)));
  });

  it('is refused in a manifest we commit', () => {
    // The baseline scan re-downloads the pinned release every few hours to check
    // the manifest still describes production. A path points at a file on a CI
    // runner that no longer exists, so nothing can be checked.
    assert.throws(() => assertNoLocalPins(local(previewnet)), /may not use file: or artifact: pins/);
    assert.throws(() => assertNoLocalPins(local(previewnet)), /chains.asset-hub.runtime/);
  });

  it('names every offending field, not just the first', () => {
    const many = {
      ...previewnet,
      chains: { ...previewnet.chains, people: { runtime: 'file:./p.wasm' } },
      binaries: { ...previewnet.binaries, polkadot: 'file:./polkadot' },
    };
    const err = (() => { try { assertNoLocalPins(many); } catch (e) { return e.message; } })();
    assert.match(err, /chains.people.runtime/);
    assert.match(err, /binaries.polkadot/);
  });

  it('passes a manifest with no local pins straight through', () => {
    assert.equal(assertNoLocalPins(previewnet), previewnet);
  });

  it('every checked-in manifest is free of them', () => {
    for (const net of ['previewnet', 'paseo-next-v2', 'devnet', 'westend']) {
      const m = JSON.parse(
        fs.readFileSync(path.join(import.meta.dirname, 'networks', `${net}.json`), 'utf8')
      );
      assert.doesNotThrow(() => assertNoLocalPins(m), net);
    }
  });
});

const westend = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'networks', 'westend.json'), 'utf8'));

// Westend runtimes are published with the spec version in the asset name, and one
// release carries a runtime per Westend chain whose names share that suffix.
describe('asset name patterns', () => {
  const release = (...names) => ({ tag_name: 'polkadot-weekly2026w46-rc1', assets: names.map((name) => ({ name })) });
  const relay = 'westend_runtime-v*.compact.compressed.wasm';

  it("finds the one asset a pattern matches, not another chain's", () => {
    const asset = findAsset(
      release('asset-hub-westend_runtime-v1025006.compact.compressed.wasm', 'westend_runtime-v1025004.compact.compressed.wasm'),
      relay
    );
    assert.equal(asset.name, 'westend_runtime-v1025004.compact.compressed.wasm');
  });

  it('finds nothing in a release without the runtime', () => {
    assert.equal(findAsset(release('polkadot', 'eth-rpc'), relay), null);
  });

  it('fails when a pattern matches two assets', () => {
    assert.throws(
      () =>
        findAsset(
          release('westend_runtime-v1025004.compact.compressed.wasm', 'westend_runtime-v1025005.compact.compressed.wasm'),
          relay
        ),
      /polkadot-weekly2026w46-rc1 carries 2 assets matching westend_runtime-v\*/
    );
  });

  it('matches an exact name exactly', () => {
    const paseo = release('paseo_runtime.compressed.wasm', 'paseo_fast_runtime.compressed.wasm');
    assert.equal(findAsset(paseo, 'paseo_runtime.compressed.wasm').name, 'paseo_runtime.compressed.wasm');
    assert.equal(findAsset(paseo, 'paseo.wasm'), null);
  });
});

describe('westend', () => {
  it('validates the checked-in manifest and resolves every chain to a pattern', () => {
    validateManifest(westend);
    assert.deepEqual(
      Object.fromEntries(runtimePlan(westend).map((entry) => [entry.chain, entry.asset])),
      {
        relay: 'westend_runtime-v*.compact.compressed.wasm',
        'asset-hub': 'asset-hub-westend_runtime-v*.compact.compressed.wasm',
        people: 'people-westend_runtime-v*.compact.compressed.wasm',
      }
    );
  });
});

// polkadot-sdk gates its unreleased node binaries: the build arrives as an artifact,
// becomes a file on the runner, and goes to the engine as a file: override.
describe('binary builds from the calling run', () => {
  const buildWestendManifest = (pin) => validateManifest(mergeTarget(westend, { binaries: { polkadot: pin } }));

  it('pass validation without a release allow-list', () => {
    assert.doesNotThrow(() => buildWestendManifest('artifact:node-binaries'));
  });

  it('go to the engine as a file: override once resolved', () => {
    assert.ok(ppnOverrides(buildWestendManifest('file:/work/incoming/node/polkadot')).split(',').includes('polkadot=file:/work/incoming/node/polkadot'));
  });

  it('never go to the engine unresolved', () => {
    assert.throws(() => ppnOverrides(buildWestendManifest('artifact:node-binaries')), /binaries\.polkadot still pins artifact:node-binaries/);
  });

  // The shape `ppn show --json` reports for a file: override.
  it('are what the engine is checked against', async () => {
    const { assertEngineAgrees } = await import('./assert-engine.mjs');
    const manifest = buildWestendManifest('file:/work/incoming/node/polkadot');
    // Tags come from the manifest: the baseline sync bumps them, and a hardcoded
    // tag here would drift and fail the agreement check.
    const sdkAt = (pin) => ({ repo: 'paritytech/polkadot-sdk', tag: pin.split('@')[1], overridden: true });
    const parachain = sdkAt(westend.binaries['polkadot-parachain']);
    const ethRpc = sdkAt(westend.services['eth-rpc']);
    const show = {
      chains: [
        { key: 'relay', binary: { name: 'polkadot', repo: 'file:/work/incoming/node/polkadot', tag: 'local', overridden: true } },
        { key: 'asset-hub', binary: { name: 'polkadot-parachain', ...parachain } },
        { key: 'people', binary: { name: 'polkadot-parachain', ...parachain } },
      ],
      services: { 'eth-rpc': { enabled: true, binary: { name: 'eth-rpc', ...ethRpc } } },
    };
    assert.deepEqual(assertEngineAgrees(manifest, show).errors, []);
  });
});
