// Tests for environments/node-scan.mjs — run with `pnpm test:environments`. Every endpoint
// is a stub: no RPC, no HTTP, and git is a canned ls-remote listing.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommit, parseLsRemoteTags, scanNodes, sdkTagLoader } from './node-scan.mjs';

const STABLE2509_COMMIT = 'a'.repeat(40);
const STABLE2512_COMMIT = 'b'.repeat(40);
const LS_REMOTE = [
  `${STABLE2509_COMMIT}\trefs/tags/polkadot-stable2509`,
  `${'c'.repeat(40)}\trefs/tags/polkadot-stable2512`, // annotated: the tag object, then its commit
  `${STABLE2512_COMMIT}\trefs/tags/polkadot-stable2512^{}`,
].join('\n');
const TAGS = parseLsRemoteTags(LS_REMOTE);

const manifest = {
  network: 'previewnet',
  chains: { relay: {}, people: {} },
  binaries: { polkadot: 'paritytech/polkadot-sdk@polkadot-stable2509' },
  services: {
    'eth-rpc': 'paritytech/polkadot-sdk@polkadot-stable2509',
    'storage-provider-node': 'paritytech/web3-storage@v0.5.3-provider',
    kubo: 'ipfs/kubo@v0.30.0',
  },
};
const versions = { relay: `1.20.0-${STABLE2509_COMMIT.slice(0, 11)}`, people: `1.21.0-weekly2026w38-${STABLE2512_COMMIT.slice(0, 7)}` };
const rpc = async (url, method) => {
  assert.equal(method, 'system_version');
  const chain = url.includes('people') ? 'people' : 'relay';
  return versions[chain];
};
const ethOk = async (_url, init) => {
  assert.equal(JSON.parse(init.body).method, 'web3_clientVersion');
  return { ok: true, json: async () => ({ result: 'eth-rpc/HEAD-deadbee/x86_64-unknown-linux-gnu/rustc1.93.0' }) };
};
// A release publishes the slot only when it carries every file the engine delivers for it.
const release = (...missing) => async (repo, tag) => ({
  tag_name: tag,
  assets: ['polkadot', 'polkadot-execute-worker', 'polkadot-prepare-worker', 'polkadot-omni-node']
    .filter((name) => !missing.includes(name))
    .map((name) => ({ name })),
});
const scan = (io = {}) => scanNodes(manifest, { rpc, loadTags: async () => TAGS, fetch: ethOk, releaseOf: release(), ...io });

describe('node-scan', () => {
  it('parses the commit from node and eth-rpc versions', () => {
    for (const [version, commit] of [
      ['1.24.3-weekly2026w38-EEB597F61B9', 'eeb597f61b9'],
      ['1.25.1-6ab53982513', '6ab53982513'],
      ['eth-rpc/HEAD-eeb597f/x86_64-unknown-linux-gnu/rustc1.93.0', 'eeb597f'],
      ['eth-rpc/mr/eth-rpc-avoid-state-call-fe2ecd3/x86_64-unknown-linux-gnu/rustc1.93.0', 'fe2ecd3'],
      ['1.24.3', null],
      ['parity-polkadot', null],
      [undefined, null],
    ]) {
      assert.equal(parseCommit(version), commit, String(version));
    }
  });

  it('maps an annotated tag to the commit it points at', () => {
    assert.deepEqual([...TAGS], [[STABLE2509_COMMIT, ['polkadot-stable2509']], [STABLE2512_COMMIT, ['polkadot-stable2512']]]);
  });

  it('runs one ls-remote per run', async () => {
    let calls = 0;
    const load = sdkTagLoader(async () => (calls++, { stdout: LS_REMOTE }));
    await Promise.all([load(), load()]);
    assert.equal(calls, 1);
  });

  it('reports match, drift, untagged and the services it cannot read', async () => {
    const { lines, pins } = await scan();
    assert.deepEqual(lines, [
      `- relay (polkadot): pinned paritytech/polkadot-sdk@polkadot-stable2509, live ${versions.relay}, match`,
      `- people (polkadot-omni-node): pinned nothing, live polkadot-stable2512 (${versions.people})`,
      '- eth-rpc: pinned paritytech/polkadot-sdk@polkadot-stable2509, live eth-rpc/HEAD-deadbee/x86_64-unknown-linux-gnu/rustc1.93.0, no polkadot-sdk tag has commit deadbee',
      '- not scanned: kubo',
    ]);
    assert.deepEqual(pins, {});
  });

  it('turns a failed or unreadable reply into its own line', async () => {
    const { lines } = await scan({
      rpc: async (url) => (url.includes('people') ? 'parity-polkadot' : Promise.reject(new Error('refused'))),
      fetch: async () => ({ ok: false, status: 502 }),
    });
    assert.match(lines[0], /relay .*unreachable: refused$/);
    assert.match(lines[1], /people .*unrecognised version "parity-polkadot"$/);
    assert.match(lines[2], /eth-rpc: .*unreachable: HTTP 502$/);
  });

  const stable2512 = `1.21.0-${STABLE2512_COMMIT.slice(0, 11)}`;
  const pinScan = (chainVersions, releaseOf, pinnedTag = 'polkadot-stable2509', tags = TAGS) =>
    scanNodes(
      {
        network: 'previewnet',
        chains: Object.fromEntries(Object.keys(chainVersions).map((chain) => [chain, {}])),
        binaries: {
          polkadot: `paritytech/release-automation@${pinnedTag}`,
          'polkadot-omni-node': `paritytech/release-automation@${pinnedTag}`,
        },
      },
      {
        rpc: async (url) => chainVersions[Object.keys(chainVersions).find((chain) => url.includes(chain))],
        loadTags: async () => tags,
        releaseOf,
      },
    );
  // The candidate and the final release of 2512 are tags of one commit, the candidate listed first.
  const candidateTags = new Map([...TAGS, [STABLE2512_COMMIT, ['polkadot-stable2512-rc3', 'polkadot-stable2512']]]);

  it('pins each slot to the release its nodes run, from the pinned repo', async () => {
    const { pins } = await pinScan({ relay: stable2512, people: stable2512 }, release());
    assert.deepEqual(pins, {
      polkadot: 'paritytech/release-automation@polkadot-stable2512',
      'polkadot-omni-node': 'paritytech/release-automation@polkadot-stable2512',
    });
  });

  it('leaves the pin when the release lacks a file of the slot', async () => {
    const { pins } = await pinScan({ relay: stable2512, people: stable2512 }, release('polkadot-prepare-worker'));
    assert.deepEqual(pins, { 'polkadot-omni-node': 'paritytech/release-automation@polkadot-stable2512' });
  });

  it('leaves a pin unchanged when the nodes run its release', async () => {
    const { pins } = await pinScan({ relay: stable2512, people: stable2512 }, release(), 'polkadot-stable2512');
    assert.deepEqual(pins, {});
  });

  it('moves a pin whose release was deleted to the release of another tag at the live commit', async () => {
    const withoutCandidate = async (repo, tag) => (tag.endsWith('-rc3') ? null : release()(repo, tag));
    const { pins, lines } = await pinScan({ relay: stable2512 }, withoutCandidate, 'polkadot-stable2512-rc3', candidateTags);
    assert.deepEqual(pins, { polkadot: 'paritytech/release-automation@polkadot-stable2512' });
    assert.doesNotMatch(lines[0], /match$/);
  });

  it('reports a slot whose pinned release was deleted when no release at the live commit replaces it', async () => {
    const onlyCandidate = new Map([...TAGS, [STABLE2512_COMMIT, ['polkadot-stable2512-rc3']]]);
    const { pins, slotsWithoutRelease } = await pinScan({ relay: stable2512 }, async () => null, 'polkadot-stable2512-rc3', onlyCandidate);
    assert.deepEqual(pins, {});
    assert.deepEqual(slotsWithoutRelease, ['polkadot']);
  });

  it('pins the final release over a candidate at the same commit', async () => {
    const { pins } = await pinScan({ relay: stable2512 }, release(), 'polkadot-stable2512-rc3', candidateTags);
    assert.deepEqual(pins, { polkadot: 'paritytech/release-automation@polkadot-stable2512' });
  });

  it("takes the release from the slot's other repo when the pinned repo doesn't publish it", async () => {
    const onlySdk = async (repo, tag) => (repo === 'paritytech/polkadot-sdk' ? release()(repo, tag) : null);
    const { pins } = await pinScan({ relay: stable2512 }, onlySdk);
    assert.deepEqual(pins, { polkadot: 'paritytech/polkadot-sdk@polkadot-stable2512' });
  });

  // A lookup error other than a missing release says nothing about the slot, so the scan must
  // not report it as complete.
  it('fails when a release lookup fails for a reason other than a missing release', async () => {
    const limited = async () => Promise.reject(new Error('GET https://api.github.com/x -> 403 rate limit exceeded'));
    await assert.rejects(pinScan({ relay: stable2512 }, limited), /403 rate limit/);
  });

  it("leaves the pin when the slot's chains run different releases", async () => {
    const { pins } = await pinScan({ people: stable2512, 'asset-hub': versions.relay }, release());
    assert.deepEqual(pins, {});
  });
});
