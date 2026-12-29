// Baseline scan — keeps environments/networks/*.json true to production.
//
//   node environments/baseline-scan.mjs [--write] [manifest.json ...]
//
// For every chain a manifest pins, the scan reads the LIVE chain's runtime
// (spec version, block, and the raw `:code` bytes) and byte-compares it against
// the pinned release's asset. Three verdicts per chain:
//
//   match         — the record is true; nothing to do.
//   drift         — production moved. The scan walks the chain's allow-listed
//                   repos' recent releases and byte-matches the live `:code`
//                   to an asset; with --write it rewrites the manifest pin.
//                   Attribution is proof (byte equality), never a tag-name guess.
//   unattributed  — production runs bytes NO allow-listed release carries.
//                   Someone deployed unpublished code; the scan exits 1 and
//                   says exactly what it observed (spec, block, hash prefix).
//
// The gate itself never uses these endpoints — its forks get state from the
// engine's bite. The scan exists so the manifests (and the downgrade guard
// that trusts them) stop rotting between human edits. It reads only public
// endpoints and GitHub releases; GITHUB_TOKEN is needed for private pinned repos.

import fs from 'node:fs';
import { CHAINS, SERVICES, findAsset, isReleaseCandidate, runtimePlan, validateManifest } from './release-map.mjs';
import { getCommitSha, findRelease, listReleases, downloadAssetBytes } from './github.mjs';
import { runtimeSpecOf } from './wasm-spec.mjs';
import { parseCommit, scanNodes, renderNodeSummary, sdkTagLoader } from './node-scan.mjs';

const CODE_KEY = '0x3a636f6465'; // ":code"
const RPC_TIMEOUT_MS = 20_000;
const RELEASE_WALK = 15; // newest-first releases per repo a scan walk inspects
const READ_RETRY_MS = 15_000;

/** One JSON-RPC call over a fresh WebSocket (public endpoints often cap sessions). */
export async function rpc(url, method, params = []) {
  const ws = new WebSocket(url);
  try {
    return await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${method} timed out after ${RPC_TIMEOUT_MS}ms`)), RPC_TIMEOUT_MS);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }));
      ws.onmessage = (m) => {
        clearTimeout(t);
        // A malformed frame must reject this call. Thrown from the socket callback it
        // would crash the scan: later chains go unreported and --write skips later manifests.
        try {
          const body = JSON.parse(m.data);
          if (body.error) reject(new Error(`${method}: ${JSON.stringify(body.error)}`));
          else if (body.result === undefined) reject(new Error(`${method}: malformed response: no result`));
          else resolve(body.result);
        } catch (err) {
          reject(new Error(`${method}: malformed response: ${err.message}`));
        }
      };
      ws.onerror = () => {
        clearTimeout(t);
        reject(new Error(`${method}: connection failed`));
      };
    });
  } finally {
    ws.close();
  }
}

/** What production runs right now: spec, block (evidence), and the raw :code bytes. */
export async function observeChain(ws) {
  const [version, header, codeHex] = await Promise.all([
    rpc(ws, 'state_getRuntimeVersion'),
    rpc(ws, 'chain_getHeader'),
    rpc(ws, 'state_getStorage', [CODE_KEY]),
  ]);
  return {
    specName: version.specName,
    specVersion: version.specVersion,
    block: parseInt(header.number, 16),
    code: Buffer.from(codeHex.slice(2), 'hex'),
  };
}

/** `read(url)`, read once more after a pause when it fails: public endpoints drop single connections. */
export async function readWithRetry(url, read, pauseMs = READ_RETRY_MS) {
  try {
    return await read(url);
  } catch (err) {
    console.error(`${url}: ${err.message}, reading again in ${pauseMs / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    return read(url);
  }
}

/**
 * Attribute a live runtime to a release: walk the chain's allow-listed repos
 * newest-first and compare each release's runtime asset to the live chain.
 * Under 'bytes' the comparison is byte equality with the live :code (the gold
 * standard — proof, not a tag-name guess); under 'spec' it is the RuntimeVersion
 * the artifact declares vs what the chain reports (for upstream-operated chains
 * whose deployed blob byte-matches no published asset). Returns { repo, tag }
 * or null. Injected fetchers keep this testable without the network.
 */
export async function attribute(sources, live, policy = 'bytes', io = { listReleases, downloadAssetBytes }) {
  for (const [repo, assetName] of Object.entries(sources)) {
    const releases = await io.listReleases(repo, RELEASE_WALK);
    for (const release of releases) {
      const asset = findAsset(release, assetName);
      if (!asset) continue;
      if (policy === 'bytes' && asset.size !== live.code.length) continue; // cheap pre-filter, exact check below
      const bytes = await io.downloadAssetBytes(asset);
      if (policy === 'bytes' ? bytes.equals(live.code) : specMatches(bytes, live)) {
        return { repo, tag: release.tag_name };
      }
    }
  }
  return null;
}

function specMatches(artifact, live) {
  try {
    const spec = runtimeSpecOf(artifact);
    return spec.specName === live.specName && spec.specVersion === live.specVersion;
  } catch {
    return false; // an artifact we cannot parse cannot be attributed
  }
}

/** Scan one manifest against production. Returns per-chain verdicts; mutates nothing. */
export async function scanManifest(
  manifest,
  io = { observeChain: (ws) => readWithRetry(ws, observeChain), findRelease, downloadAssetBytes, attribute }
) {
  const known = CHAINS[manifest.network];
  const results = [];
  for (const entry of runtimePlan(manifest)) {
    const ws = known[entry.chain].ws;
    if (!ws) {
      results.push({ chain: entry.chain, verdict: 'no-endpoint', pin: `${entry.repo}@${entry.tag}` });
      continue;
    }
    let live;
    try {
      live = await io.observeChain(ws);
    } catch (err) {
      results.push({
        chain: entry.chain,
        verdict: 'unreachable',
        pin: `${entry.repo}@${entry.tag}`,
        error: `${ws}: ${err.message}`,
      });
      continue;
    }
    const policy = known[entry.chain].scanPolicy ?? 'bytes';
    const release = await io.findRelease(entry.repo, entry.tag);
    const asset = release && findAsset(release, entry.asset);
    const pinned = asset ? await io.downloadAssetBytes(asset) : null;
    const base = {
      chain: entry.chain,
      policy,
      pin: `${entry.repo}@${entry.tag}`,
      pinMissing: !release,
      observed: { specName: live.specName, specVersion: live.specVersion, block: live.block },
    };
    const pinIsCurrent =
      pinned && (policy === 'bytes' ? pinned.equals(live.code) : specMatches(pinned, live));
    const attributed =
      pinIsCurrent && !isReleaseCandidate(entry.tag) ? null : await io.attribute(known[entry.chain].runtime, live, policy);
    // A final release replaces a current candidate pin, since polkadot-sdk deletes the
    // candidate's release once the final one is out.
    if (pinIsCurrent && (!attributed || isReleaseCandidate(attributed.tag))) {
      results.push({ ...base, verdict: 'match' });
      continue;
    }
    results.push(
      attributed
        ? { ...base, verdict: 'drift', attributed: `${attributed.repo}@${attributed.tag}` }
        : { ...base, verdict: 'unattributed' }
    );
  }
  return results;
}

/** Rewrite drifted pins in the manifest object. Returns the changed chain names. */
export function applyDrift(manifest, results) {
  const changed = [];
  for (const r of results) {
    if (r.verdict !== 'drift') continue;
    manifest.chains[r.chain].runtime = r.attributed;
    changed.push(r.chain);
  }
  return changed;
}

/** The `version` field of a service's `GET /health` response. */
async function readHealthVersion(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const version = (await res.json())?.version;
  if (typeof version !== 'string') throw new Error('the response has no version');
  return version;
}

async function releaseAtCommit(repos, asset, commit, io) {
  for (const repo of repos) {
    for (const release of await io.listReleases(repo, RELEASE_WALK)) {
      if (!findAsset(release, asset)) continue;
      if ((await io.getCommitSha(repo, release.tag_name)).startsWith(commit)) return `${repo}@${release.tag_name}`;
    }
  }
  return null;
}

/**
 * One summary line per manifest service with a SERVICES `liveBuild`, and in `pins` the release
 * of the live build when the manifest pins another one. The pin stays when the live version
 * ends in no commit, when no recent release is at that commit, and when the read fails;
 * `hasReadFailure` is true in the last case.
 */
export async function resolveServicePins(
  manifest,
  io = { readVersion: (url) => readWithRetry(url, readHealthVersion), listReleases, getCommitSha }
) {
  const pins = {};
  const lines = [];
  let hasReadFailure = false;
  for (const [name, { liveBuild, repos }] of Object.entries(SERVICES[manifest.network] ?? {})) {
    const currentPin = manifest.services?.[name];
    if (!liveBuild || !currentPin) continue;
    let version;
    try {
      version = await io.readVersion(liveBuild.healthUrl);
    } catch (err) {
      hasReadFailure = true;
      lines.push(`  ? ${name}: GET ${liveBuild.healthUrl} fails: ${err.message}; the pin stays at ${currentPin}`);
      continue;
    }
    const commit = parseCommit(version);
    const livePin = commit && (await releaseAtCommit(repos, liveBuild.asset, commit, io));
    if (!commit) {
      lines.push(`  - ${name}: live version "${version}" ends in no commit; the pin stays at ${currentPin}`);
    } else if (!livePin) {
      lines.push(`  ! ${name}: no recent release with ${liveBuild.asset} is at commit ${commit} (live: ${version}); the pin stays at ${currentPin}`);
    } else if (livePin === currentPin) {
      lines.push(`  ✓ ${name}: ${currentPin} (live: ${version})`);
    } else {
      lines.push(`  ↻ ${name}: ${currentPin} → ${livePin} (live: ${version})`);
      pins[name] = livePin;
    }
  }
  return { pins, lines, hasReadFailure };
}

export function renderSummary(network, results) {
  const mark = { match: '✓', drift: '↻', unattributed: '✗', unreachable: '?', 'no-endpoint': '-' };
  const lines = [`${network}:`];
  for (const r of results) {
    const obs = r.observed ? ` (live: ${r.observed.specName}/${r.observed.specVersion} @ #${r.observed.block})` : '';
    const how = r.policy === 'spec' ? ' [spec]' : '';
    const missingNote = r.pinMissing ? ' (the pinned release no longer exists)' : '';
    if (r.verdict === 'match') lines.push(`  ${mark.match} ${r.chain}: ${r.pin}${how}${obs}`);
    else if (r.verdict === 'drift') lines.push(`  ${mark.drift} ${r.chain}: ${r.pin}${missingNote} → ${r.attributed}${obs}`);
    else if (r.verdict === 'unattributed')
      lines.push(`  ${mark.unattributed} ${r.chain}: production runs bytes NO allow-listed release carries${obs} — pinned ${r.pin}${missingNote}`);
    else if (r.verdict === 'unreachable') lines.push(`  ${mark.unreachable} ${r.chain}: endpoint unreachable — ${r.error}`);
    else lines.push(`  ${mark['no-endpoint']} ${r.chain}: no scan endpoint mapped (release-map.mjs)`);
  }
  return lines.join('\n');
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (isMain) {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const paths = args.filter((a) => a !== '--write');
  const manifests = paths.length
    ? paths
    : fs
        .readdirSync(new URL('./networks/', import.meta.url))
        .filter((f) => f.endsWith('.json'))
        .map((f) => new URL(`./networks/${f}`, import.meta.url).pathname);

  let sawDrift = false;
  let sawBroken = false;
  let hasReadFailure = false;
  let nodeTags; // one polkadot-sdk tag listing per run, loaded on first use (#53)
  for (const p of manifests) {
    const manifest = validateManifest(JSON.parse(fs.readFileSync(p, 'utf8')));
    const results = await scanManifest(manifest);
    console.log(renderSummary(manifest.network, results));
    const unreachable = results.some((r) => r.verdict === 'unreachable');
    if (unreachable || results.some((r) => r.verdict === 'unattributed')) sawBroken = true;
    if (unreachable) hasReadFailure = true;
    const changed = applyDrift(manifest, results);
    const services = await resolveServicePins(manifest);
    for (const line of services.lines) console.log(line);
    if (services.hasReadFailure) hasReadFailure = true;
    Object.assign(manifest.services ?? {}, services.pins);
    changed.push(...Object.keys(services.pins));
    if (changed.length) {
      sawDrift = true;
      if (write) {
        fs.writeFileSync(p, `${JSON.stringify(manifest, null, 2)}\n`);
        console.log(`  wrote ${p} (${changed.join(', ')})`);
      }
    }
    // A failed tag listing leaves the binary pins as they are and doesn't fail the scan.
    try {
      nodeTags ??= sdkTagLoader();
      const nodes = await scanNodes(manifest, {
        rpc: (url, method) => readWithRetry(url, (endpoint) => rpc(endpoint, method)),
        loadTags: nodeTags,
      });
      console.log(renderNodeSummary(manifest.network, nodes.lines));
      if (nodes.hasReadFailure) hasReadFailure = true;
      for (const slot of nodes.slotsWithoutRelease) {
        sawBroken = true;
        console.log(`  ✗ ${slot}: the releases at the live commit, ${manifest.binaries[slot]} among them, don't carry every file of the slot`);
      }
      const slots = Object.keys(nodes.pins);
      for (const slot of slots) console.log(`  ↻ ${slot}: ${manifest.binaries[slot]} → ${nodes.pins[slot]}`);
      if (slots.length) {
        sawDrift = true;
        if (write) {
          Object.assign(manifest.binaries, nodes.pins);
          fs.writeFileSync(p, `${JSON.stringify(manifest, null, 2)}\n`);
          console.log(`  wrote ${p} (${slots.join(', ')})`);
        }
      }
    } catch (err) {
      hasReadFailure = true;
      console.log(`- ${manifest.network} nodes: skipped (${err?.message ?? err})`);
    }
  }
  // complete=false when a runtime read, a node read or a release lookup failed; the workflow
  // closes the bump PR only after a complete scan without drift.
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `complete=${!hasReadFailure}\n`);
  // Exit contract for the workflow: 0 = record is true (or was just rewritten),
  // 1 = something needs a human (unpublished code on production, dead endpoint).
  // Drift alone is not a failure when --write ran — the auto-PR is the fix.
  if (sawBroken) process.exit(1);
  if (sawDrift && !write) process.exit(2);
}
