#!/usr/bin/env node
// Resolves the product-sdk packages and the truapi release a gate run requests to
// exact versions, and swaps them in for the ones the chain-tests pin.
//
//   PRODUCT_SDK='@parity/product-sdk-individuality@dev' TRUAPI=0.29.0-rc.1 \
//     node environments/client-builds.mjs resolve   → product_sdk=…, product_sdk_artifact=… and truapi=… lines
//   PRODUCT_SDK=… TRUAPI=… node environments/client-builds.mjs apply   → run-summary line
//
// `PRODUCT_SDK=artifact:<name>` takes the package tarballs a caller packed with
// `pnpm pack` and uploaded in its own run instead of npm versions. `apply` reads them
// from the directory in PRODUCT_SDK_TARBALLS, where the gate downloads that artifact.
//
// `apply` rewrites package.json files only; the caller reinstalls. Each requested
// package, truapi included, is replaced everywhere it is installed, so the truapi-host
// CLI and the truapi library inside product-sdk are the same release.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseReleaseRef } from './release-map.mjs';

const ROOT_PACKAGE = 'package.json';
const TESTS_PACKAGE = 'packages/chain-tests/package.json';
const LOCKFILE = 'pnpm-lock.yaml';
const TRUAPI = '@parity/truapi';
const SPEC = /^(@parity\/[a-z0-9][a-z0-9-]*)@(.+)$/;
const CLIENT_PACKAGE = /^@parity\/(product-sdk|bulletin-sdk|truapi$)/;

/** `artifact:<name>` → `<name>`; null for a list of npm specs. */
export function parseArtifactName(text) {
  const pin = (text ?? '').trim();
  if (!pin.startsWith('artifact:')) return null;
  const { artifact, within } = parseReleaseRef(pin);
  if (within) throw new Error(`product_sdk takes a whole artifact, without a path: "${pin}"`);
  return artifact;
}

/** `@parity/<package>` → requested version or dist-tag, from a space- or comma-separated list. */
export function parseSpecs(text) {
  const specs = new Map();
  for (const spec of (text ?? '').split(/[\s,]+/).filter(Boolean)) {
    const match = SPEC.exec(spec);
    if (!match) throw new Error(`"${spec}" is not @parity/<package>@<version or dist-tag>`);
    const [, name, requested] = match;
    if (name === TRUAPI) throw new Error(`${TRUAPI} has a field of its own`);
    if (specs.has(name)) throw new Error(`${name} appears twice`);
    specs.set(name, requested);
  }
  return specs;
}

/** The version npm resolves `name@requested` to; fails when npm has none. */
export function publishedVersion(name, requested) {
  let output;
  try {
    output = execFileSync('npm', ['view', `${name}@${requested}`, 'version', '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (/E404/.test(error.stderr ?? '')) throw new Error(`npm has no ${name}@${requested}`);
    throw new Error(`failed to look up ${name}@${requested} on npm: ${error.message}`);
  }
  const version = [output.trim() ? JSON.parse(output) : []].flat().at(-1);
  if (!version) throw new Error(`npm has no ${name}@${requested}`);
  return version;
}

/**
 * The package.json files with the requested builds pinned, and one row per @parity
 * package the tests run on. A build is `{ version }` from npm, or `{ version, tarball }`
 * from an artifact. Fails on truapi, which has a field of its own, on an npm package
 * the workspace never installs, and on an artifact whose packages it doesn't install,
 * since replacing those wouldn't test anything. An artifact package the workspace
 * doesn't install is pinned too, in case another one depends on it.
 */
export function applyBuilds({ productSdk, truapi }, { root, tests, lockfile }) {
  const nextRoot = structuredClone(root);
  const nextTests = structuredClone(tests);
  const pinned = new Map(
    [...Object.entries(tests.dependencies ?? {}), ...Object.entries(tests.devDependencies ?? {})].filter(([name]) =>
      CLIENT_PACKAGE.test(name)
    )
  );
  if (productSdk.has(TRUAPI)) throw new Error(`${TRUAPI} has a field of its own`);
  const isInstalled = (name) => lockfile.includes(`${name}@`);
  const requested = new Map([...productSdk, ...(truapi ? [[TRUAPI, { version: truapi }]] : [])]);
  for (const [name, { version, tarball }] of requested) {
    if (!tarball && !isInstalled(name)) throw new Error(`${name} is not installed here, so replacing it tests nothing`);
    const spec = tarball ? `file:${tarball}` : version;
    nextRoot.pnpm ??= {};
    nextRoot.pnpm.overrides = { ...nextRoot.pnpm.overrides, [name]: spec };
    for (const deps of [nextTests.dependencies, nextTests.devDependencies]) if (deps?.[name]) deps[name] = spec;
  }
  if (productSdk.size && ![...productSdk.keys()].some(isInstalled)) {
    const names = [...productSdk.keys()].join(', ');
    throw new Error(`the workspace doesn't install any of ${names}, so replacing them doesn't test anything`);
  }
  const rows = [...new Set([...pinned.keys(), ...[...requested.keys()].filter(isInstalled)])].sort().map((name) => {
    const build = requested.get(name);
    const source = build ? (build.tarball ? 'built by the caller' : 'requested') : null;
    return { name, pinned: pinned.get(name) ?? null, tested: build?.version ?? pinned.get(name), source };
  });
  return { root: nextRoot, tests: nextTests, rows };
}

/** The run-summary line listing every client version under test, requested ones marked. */
export function summaryLine(rows) {
  const cells = rows.map(({ name, pinned, tested, source }) =>
    source ? `\`${name}\` **${tested}** (${source}, pinned ${pinned ?? 'none'})` : `\`${name}\` ${tested}`
  );
  return `**product-sdk and truapi under test:** ${cells.join(' · ')}`;
}

/**
 * Every package tarball under `dir`, as package name → `{ version, tarball }`. Fails when
 * `dir` has no tarball or one package twice.
 */
export function readTarballBuilds(dir) {
  const tarballs = fs.readdirSync(dir, { recursive: true }).filter((file) => file.endsWith('.tgz'));
  if (!tarballs.length) throw new Error(`the product-sdk artifact in ${dir} doesn't contain any package tarballs`);
  const builds = new Map();
  for (const file of tarballs) {
    const tarball = path.resolve(dir, file);
    const manifest = execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' });
    const { name, version } = JSON.parse(manifest);
    if (builds.has(name)) throw new Error(`${name} is packed twice: ${builds.get(name).tarball} and ${tarball}`);
    builds.set(name, { version, tarball });
  }
  return builds;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const mode = process.argv[2];
  if (mode !== 'resolve' && mode !== 'apply') {
    console.error('usage: node environments/client-builds.mjs <resolve|apply>');
    process.exit(1);
  }
  try {
    const artifact = parseArtifactName(process.env.PRODUCT_SDK);
    let productSdk = new Map();
    if (!artifact) {
      const specs = [...parseSpecs(process.env.PRODUCT_SDK)];
      productSdk = new Map(specs.map(([name, requested]) => [name, { version: publishedVersion(name, requested) }]));
    } else if (mode === 'apply') {
      // The plan job has no tarballs: the gate job downloads the artifact and reads them.
      productSdk = readTarballBuilds(process.env.PRODUCT_SDK_TARBALLS);
    }
    const truapiRequested = (process.env.TRUAPI ?? '').trim().replace(`${TRUAPI}@`, '');
    const truapi = truapiRequested ? publishedVersion(TRUAPI, truapiRequested) : null;
    const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
    const next = applyBuilds(
      { productSdk, truapi },
      { root: read(ROOT_PACKAGE), tests: read(TESTS_PACKAGE), lockfile: fs.readFileSync(LOCKFILE, 'utf8') }
    );
    if (mode === 'resolve') {
      const versions = [...productSdk].map(([name, { version }]) => `${name}@${version}`).join(' ');
      console.log(`product_sdk=${artifact ? `artifact:${artifact}` : versions}`);
      console.log(`product_sdk_artifact=${artifact ?? ''}`);
      console.log(`truapi=${truapi ?? ''}`);
    } else {
      if (productSdk.size || truapi) {
        fs.writeFileSync(ROOT_PACKAGE, `${JSON.stringify(next.root, null, 2)}\n`);
        fs.writeFileSync(TESTS_PACKAGE, `${JSON.stringify(next.tests, null, 2)}\n`);
      }
      console.log(summaryLine(next.rows));
    }
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
