// Shared GitHub release plumbing for the gate's resolver and the baseline scan.
// Auth comes from GITHUB_TOKEN when set, only to lift the anonymous rate limit:
// every pinned repo is public.

const API = 'https://api.github.com';

export function ghHeaders(accept) {
  const h = { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' };
  if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return h;
}

// CI egress drops connections mid-transfer now and then (ECONNRESET); a 4xx is an
// answer, a socket error is not — retry only the latter, briefly.
export async function fetchWithRetry(url, opts, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fetch(url, opts);
    } catch (err) {
      if (i >= attempts) throw err;
      console.error(`fetch ${url} failed (${err.cause?.code ?? err.message}), retry ${i}/${attempts - 1}`);
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}

export async function getRelease(repo, tag) {
  const url =
    tag === 'latest'
      ? `${API}/repos/${repo}/releases/latest`
      : `${API}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const res = await fetchWithRetry(url, { headers: ghHeaders('application/vnd.github+json') });
  if (res.status === 404) {
    throw Object.assign(new Error(`GET ${url} -> 404. ${repo} has no release ${tag}, or the repo is misspelt or private`), { status: 404 });
  }
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
  return res.json();
}

/** The release, or null when the repo has no release under the tag. */
export const findRelease = (repo, tag) => getRelease(repo, tag).catch((err) => (err.status === 404 ? null : Promise.reject(err)));

/**
 * Newest-first published releases of a repo (one page — the scan only walks recent history).
 * Drafts are left out: GitHub doesn't serve a draft under its tag, so a pin to one fails.
 */
export async function listReleases(repo, perPage = 15) {
  const url = `${API}/repos/${repo}/releases?per_page=${perPage}`;
  const res = await fetchWithRetry(url, { headers: ghHeaders('application/vnd.github+json') });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
  return (await res.json()).filter((release) => !release.draft);
}

/** The full SHA of the commit a tag or branch of a repo is at. */
export async function getCommitSha(repo, ref) {
  const url = `${API}/repos/${repo}/commits/${encodeURIComponent(ref)}`;
  const res = await fetchWithRetry(url, { headers: ghHeaders('application/vnd.github.sha') });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
  return (await res.text()).trim();
}

// The asset API endpoint + octet-stream, not browser_download_url: the latter 404s on
// private repos.
// The retry covers the BODY, not just the request: a runtime blob is megabytes
// and a reset part-way through throws from arrayBuffer(), outside fetchWithRetry.
export async function downloadAssetBytes(asset, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(asset.url, {
        headers: ghHeaders('application/octet-stream'),
        redirect: 'follow',
      });
      if (!res.ok) throw new Error(`download ${asset.name} -> ${res.status} ${res.statusText}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (i >= attempts) throw err;
      console.error(
        `download ${asset.name} failed (${err.cause?.code ?? err.message}), retry ${i}/${attempts - 1}`
      );
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}
