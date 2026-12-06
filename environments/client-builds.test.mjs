// What a gate run tests when it requests product-sdk or truapi builds.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyBuilds, parseArtifactName, parseSpecs, readTarballBuilds, summaryLine } from './client-builds.mjs';

const root = { name: 'pop-e2e', pnpm: { overrides: { '@polkadot-api/json-rpc-provider': '^0.2.0' } } };
const tests = {
  dependencies: {
    '@parity/product-sdk': '0.43.0',
    '@parity/product-sdk-individuality': '0.11.5',
    '@parity/trinity-stack': '^0.2.0',
    viem: '^2.57.13',
  },
  devDependencies: { '@parity/truapi': '0.28.0', vitest: '^5.0.5' },
};
const lockfile = [
  "  '@parity/product-sdk@0.43.0':",
  "  '@parity/product-sdk-descriptors@0.14.0':",
  "  '@parity/product-sdk-individuality@0.11.5':",
  "  '@parity/truapi@0.28.0':",
].join('\n');

describe('requesting product-sdk builds', () => {
  it('takes specs separated by spaces or commas', () => {
    assert.deepEqual(
      [...parseSpecs('@parity/product-sdk@0.39.0-dev.453.0, @parity/product-sdk-individuality@dev')],
      [
        ['@parity/product-sdk', '0.39.0-dev.453.0'],
        ['@parity/product-sdk-individuality', 'dev'],
      ]
    );
  });

  it('rejects anything that is not a versioned @parity package', () => {
    assert.throws(() => parseSpecs('@parity/product-sdk'), /not @parity\/<package>@/);
    assert.throws(() => parseSpecs('viem@2.0.0'), /not @parity\/<package>@/);
  });

  // truapi has its own field because its version also selects the CLI binary.
  it('rejects truapi in the product-sdk list', () => {
    assert.throws(() => parseSpecs('@parity/truapi@0.29.0'), /field of its own/);
    const productSdk = new Map([['@parity/truapi', { version: '0.29.0', tarball: '/tmp/build/truapi.tgz' }]]);
    assert.throws(() => applyBuilds({ productSdk, truapi: null }, { root, tests, lockfile }), /field of its own/);
  });

  it('rejects a package listed twice', () => {
    assert.throws(() => parseSpecs('@parity/product-sdk@1.0.0 @parity/product-sdk@2.0.0'), /appears twice/);
  });

  it('takes `artifact:<name>` as a build uploaded in the calling run', () => {
    assert.equal(parseArtifactName(' artifact:pr-packages '), 'pr-packages');
    assert.equal(parseArtifactName('@parity/product-sdk@1.0.0'), null);
    assert.throws(() => parseArtifactName('artifact:pr-packages/sdk.tgz'), /whole artifact/);
  });
});

describe('applying the requested builds', () => {
  it('replaces a package everywhere it is installed, not only in the chain-tests dependencies', () => {
    const next = applyBuilds(
      { productSdk: new Map([['@parity/product-sdk-individuality', { version: '0.10.1-dev.453.0' }]]), truapi: null },
      { root, tests, lockfile }
    );
    assert.deepEqual(next.root.pnpm.overrides, {
      '@polkadot-api/json-rpc-provider': '^0.2.0',
      '@parity/product-sdk-individuality': '0.10.1-dev.453.0',
    });
    assert.equal(next.tests.dependencies['@parity/product-sdk-individuality'], '0.10.1-dev.453.0');
  });

  // A fix can live in a package the tests only install through another one.
  it('replaces a package the tests only install through the SDK', () => {
    const next = applyBuilds(
      { productSdk: new Map([['@parity/product-sdk-descriptors', { version: '0.0.0-dev.457.0' }]]), truapi: null },
      { root, tests, lockfile }
    );
    assert.equal(next.root.pnpm.overrides['@parity/product-sdk-descriptors'], '0.0.0-dev.457.0');
    assert.equal(next.tests.dependencies['@parity/product-sdk-descriptors'], undefined);
  });

  it('rejects a package the workspace never installs', () => {
    assert.throws(
      () =>
        applyBuilds(
          { productSdk: new Map([['@parity/product-sdk-nft', { version: '1.0.0' }]]), truapi: null },
          { root, tests, lockfile }
        ),
      /not installed here/
    );
  });

  // The CLI install and the suite read the devDependency; product-sdk-host and
  // product-sdk-renderer carry their own copy of the library.
  it('replaces truapi for the CLI and inside product-sdk', () => {
    const next = applyBuilds({ productSdk: new Map(), truapi: '0.29.0-rc.1' }, { root, tests, lockfile });
    assert.equal(next.tests.devDependencies['@parity/truapi'], '0.29.0-rc.1');
    assert.equal(next.root.pnpm.overrides['@parity/truapi'], '0.29.0-rc.1');
  });

  it('lists every client version under test and marks the requested ones', () => {
    const { rows } = applyBuilds(
      { productSdk: new Map([['@parity/product-sdk-individuality', { version: '0.10.1-dev.453.0' }]]), truapi: '0.29.0-rc.1' },
      { root, tests, lockfile }
    );
    assert.equal(
      summaryLine(rows),
      '**product-sdk and truapi under test:** `@parity/product-sdk` 0.43.0 · ' +
        '`@parity/product-sdk-individuality` **0.10.1-dev.453.0** (requested, pinned 0.11.5) · ' +
        '`@parity/truapi` **0.29.0-rc.1** (requested, pinned 0.28.0)'
    );
  });

  // A build may add a package the pinned SDK doesn't depend on yet; npm has no
  // version of it to fall back to, so it comes from the artifact as well.
  it('installs every package of a caller build from its tarball, and lists the ones the tests install', () => {
    const productSdk = new Map([
      ['@parity/product-sdk-individuality', { version: '0.11.5', tarball: '/tmp/build/individuality.tgz' }],
      ['@parity/product-sdk-nft', { version: '0.1.0', tarball: '/tmp/build/nft.tgz' }],
    ]);
    const next = applyBuilds({ productSdk, truapi: null }, { root, tests, lockfile });
    assert.equal(next.root.pnpm.overrides['@parity/product-sdk-individuality'], 'file:/tmp/build/individuality.tgz');
    assert.equal(next.root.pnpm.overrides['@parity/product-sdk-nft'], 'file:/tmp/build/nft.tgz');
    assert.equal(next.tests.dependencies['@parity/product-sdk-individuality'], 'file:/tmp/build/individuality.tgz');
    assert.equal(
      summaryLine(next.rows),
      '**product-sdk and truapi under test:** `@parity/product-sdk` 0.43.0 · ' +
        '`@parity/product-sdk-individuality` **0.11.5** (built by the caller, pinned 0.11.5) · ' +
        '`@parity/truapi` 0.28.0'
    );
  });

  it("rejects a caller build whose packages the workspace doesn't install", () => {
    const productSdk = new Map([['@parity/product-sdk-nft', { version: '0.1.0', tarball: '/tmp/build/nft.tgz' }]]);
    assert.throws(() => applyBuilds({ productSdk, truapi: null }, { root, tests, lockfile }), /doesn't test anything/);
  });
});

describe('reading a caller build', () => {
  const createTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'client-builds-'));
  // A tarball laid out as `pnpm pack` writes it: package/package.json at the top.
  const pack = (dir, file, manifest) => {
    const source = createTempDir();
    fs.mkdirSync(path.join(source, 'package'));
    fs.writeFileSync(path.join(source, 'package', 'package.json'), JSON.stringify(manifest));
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    execFileSync('tar', ['-czf', path.join(dir, file), '-C', source, 'package']);
  };

  // The file name is whatever the caller wrote; the version comes from the manifest inside.
  it('takes each package name and version from its tarball, in nested directories too', () => {
    const dir = createTempDir();
    pack(dir, 'sdk.tgz', { name: '@parity/product-sdk', version: '0.48.0-local.1' });
    pack(dir, 'nested/individuality.tgz', { name: '@parity/product-sdk-individuality', version: '0.12.0-local.1' });
    assert.deepEqual(
      readTarballBuilds(dir),
      new Map([
        ['@parity/product-sdk-individuality', { version: '0.12.0-local.1', tarball: path.join(dir, 'nested/individuality.tgz') }],
        ['@parity/product-sdk', { version: '0.48.0-local.1', tarball: path.join(dir, 'sdk.tgz') }],
      ])
    );
  });

  it('rejects an artifact without tarballs or with a package packed twice', () => {
    assert.throws(() => readTarballBuilds(createTempDir()), /doesn't contain any package tarballs/);
    const duplicateDir = createTempDir();
    pack(duplicateDir, 'a.tgz', { name: '@parity/product-sdk', version: '0.48.0' });
    pack(duplicateDir, 'old/a.tgz', { name: '@parity/product-sdk', version: '0.47.0' });
    assert.throws(() => readTarballBuilds(duplicateDir), /packed twice/);
  });
});
