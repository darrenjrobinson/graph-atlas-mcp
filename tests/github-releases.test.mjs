// fetchLatestDataRelease() must find the newest CALENDAR-tagged release, never whatever
// published most recently. Selecting a semver server release instead is the incident in
// CLAUDE.md ("Two release channels"): those carry no database asset. Runs against the built
// dist/ (pretest runs tsc) with fetch stubbed, so no network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchLatestDataRelease, GITHUB_REPO } from '../dist/github-releases.js';

const PAGE_SIZE = 30;
const asset = { name: 'graph-atlas.db.gz', browser_download_url: 'https://example.invalid/graph-atlas.db.gz' };
const data = (tag, extra = {}) => ({ tag_name: tag, published_at: '2026-12-13T02:10:00Z', draft: false, assets: [asset], ...extra });
const server = (tag) => ({ tag_name: tag, published_at: '2026-12-13T09:00:00Z', draft: false, assets: [] });

/** Replace fetch for one test with pages keyed by page number; records every URL asked for. */
function stubFetch(t, pages, { status = 200, body } = {}) {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    const page = Number(new URL(url).searchParams.get('page'));
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body ?? pages[page] ?? [],
    };
  });
  return urls;
}

test('a newer semver server release does not hide the data release beneath it', async (t) => {
  stubFetch(t, { 1: [server('v0.4.0'), data('v2026.12.13'), data('v2026.12.12')] });
  const release = await fetchLatestDataRelease();
  assert.equal(release.tag, 'v2026.12.13');
  assert.equal(release.date, '2026-12-13', 'tag is normalised to a snapshot date');
  assert.deepEqual(release.assets, [asset]);
});

test('asks the release list, never /releases/latest', async (t) => {
  const urls = stubFetch(t, { 1: [data('v2026.12.13')] });
  await fetchLatestDataRelease();
  assert.equal(urls.length, 1);
  assert.ok(urls[0].startsWith(`https://api.github.com/repos/${GITHUB_REPO}/releases?`), urls[0]);
  assert.ok(!urls[0].includes('/releases/latest'));
});

test('a draft data release is skipped', async (t) => {
  stubFetch(t, { 1: [data('v2026.12.13', { draft: true }), data('v2026.12.12')] });
  assert.equal((await fetchLatestDataRelease()).tag, 'v2026.12.12');
});

test('only an exact calendar tag counts', async (t) => {
  stubFetch(t, {
    1: [server('v2026.8.11'), server('v2026.08.11-rc1'), server('2026.08.11'), server('v0.3.1'), data('v2026.08.10')],
  });
  assert.equal((await fetchLatestDataRelease()).tag, 'v2026.08.10');
});

test('a full page of server releases makes it look at the next page', async (t) => {
  const full = Array.from({ length: PAGE_SIZE }, (_, i) => server(`v0.9.${i}`));
  const urls = stubFetch(t, { 1: full, 2: [data('v2026.11.30')] });
  assert.equal((await fetchLatestDataRelease()).tag, 'v2026.11.30');
  assert.equal(urls.length, 2);
});

test('a short page with no data release means there is none', async (t) => {
  const urls = stubFetch(t, { 1: [server('v0.4.0'), server('v0.3.2')] });
  assert.equal(await fetchLatestDataRelease(), null);
  assert.equal(urls.length, 1, 'a short page is the last page');
});

test('paging stops at the backstop instead of walking the whole history', async (t) => {
  const full = Array.from({ length: PAGE_SIZE }, (_, i) => server(`v0.9.${i}`));
  const urls = stubFetch(t, new Proxy({}, { get: () => full }));
  assert.equal(await fetchLatestDataRelease(), null);
  assert.equal(urls.length, 10);
});

test('an unreachable GitHub throws rather than reading as "no data release yet"', async (t) => {
  stubFetch(t, {}, { status: 503 });
  await assert.rejects(fetchLatestDataRelease(), /HTTP 503/);
});

test('a 404 names the repository', async (t) => {
  stubFetch(t, {}, { status: 404 });
  await assert.rejects(fetchLatestDataRelease(), new RegExp(`${GITHUB_REPO} not found`));
});

test('a payload that is not a list throws', async (t) => {
  stubFetch(t, {}, { body: { message: 'API rate limit exceeded' } });
  await assert.rejects(fetchLatestDataRelease(), /unexpected payload/);
});
