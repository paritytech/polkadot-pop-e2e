// Tests for environments/github.mjs — run with `pnpm test:environments`. fetch is a stub.

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findRelease, listReleases } from './github.mjs';

const realFetch = globalThis.fetch;
const answer = (status, body) => {
  globalThis.fetch = async () => ({ status, ok: status < 400, statusText: String(status), json: async () => body });
};

describe('github', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('finds nothing under a tag whose release was deleted', async () => {
    answer(404);
    assert.equal(await findRelease('paritytech/polkadot-sdk', 'polkadot-stable2612-rc3'), null);
  });

  it('fails a release lookup that GitHub fails for another reason', async () => {
    answer(503);
    await assert.rejects(findRelease('paritytech/polkadot-sdk', 'polkadot-stable2612'), /503/);
  });

  // GitHub lists drafts first, and only to accounts with push access.
  it('lists only published releases', async () => {
    answer(200, [{ tag_name: 'polkadot-stable2612-rc2', draft: true }, { tag_name: 'polkadot-stable2612', draft: false }]);
    assert.deepEqual((await listReleases('paritytech/polkadot-sdk')).map((release) => release.tag_name), ['polkadot-stable2612']);
  });
});
