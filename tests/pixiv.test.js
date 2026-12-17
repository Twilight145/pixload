import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {md5} from '../src/md5.js';
import {bookmarkUrl, PixivClient, retryAfter} from '../src/pixiv.js';

test('legacy client hash matches the platform MD5 implementation', () => {
  for (const value of ['', 'abc', '收藏'.repeat(40), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(129)]) {
    assert.equal(md5(value), createHash('md5').update(value).digest('hex'));
  }
});

test('pagination preserves cursor and rejects another origin, scope or account', () => {
  const url = new URL(bookmarkUrl('12', 'novel/private', '/v1/user/bookmarks/novel?max_bookmark_id=110'));
  assert.equal(url.searchParams.get('max_bookmark_id'), '110');
  assert.equal(url.searchParams.get('filter'), 'for_ios');
  assert.equal(url.searchParams.get('restrict'), 'private');
  for (const next of ['https://example.com/v1/user/bookmarks/novel', '/v1/user/bookmarks/illust',
    '/v1/user/bookmarks/novel?user_id=13', '/v1/user/bookmarks/novel?restrict=public']) {
    assert.throws(() => bookmarkUrl('12', 'novel/private', next));
  }
});

test('Retry-After accepts delay and HTTP-date forms', () => {
  const now = Date.parse('2025-01-01T00:00:00Z');
  assert.equal(retryAfter('3', now), now + 3000);
  assert.equal(retryAfter('Wed, 01 Jan 2025 00:01:00 GMT', now), now + 60000);
  assert.equal(retryAfter(null, now), 0);
});

test('a shared request schedule enforces pacing and honors a 429 across clients', async () => {
  const values = {};
  const session = {get: async () => values, set: async data => Object.assign(values, data)};
  const starts = [];
  const options = {session, settings: async () => ({interval: 1}), fetcher: async () => {
    starts.push(Date.now());
    return starts.length === 1
      ? Response.json({illusts: [], next_url: null})
      : new Response('', {status: 429, headers: {'Retry-After': '60'}});
  }};
  const client = new PixivClient(options);
  await client.page('12', 'illust/public', null, 'fake-access');
  await assert.rejects(client.page('12', 'illust/public', null, 'fake-access'), {status: 429});
  assert.ok(starts[1] - starts[0] >= 990);
  await assert.rejects(new PixivClient(options).page('12', 'illust/private', null, 'fake-access'), {status: 429});
  assert.equal(starts.length, 2);
  assert.ok(values.pixivRetryAt >= starts[1] + 60000);
});
