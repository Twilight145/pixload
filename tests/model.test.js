import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectionPreview, collectionUrl, fetchBookmarkedCollections, signedInUser, visibleCollections} from '../src/collections.js';

test('collection previews respect both ratings and reject external thumbnails', async () => {
  const thumbnails = {collection: [{id: '123', xRestrict: 0}], illust: [
    {url: 'https://i.pximg.net/restricted.jpg', xRestrict: 1},
    {url: 'https://example.org/image.jpg', xRestrict: 0},
    {url: 'https://i.pximg.net/safe.jpg', xRestrict: 0}
  ]};
  const web = async () => ({body: {thumbnails}});
  assert.equal(await collectionPreview(web, '123', false), 'https://i.pximg.net/safe.jpg');
  assert.equal(await collectionPreview(web, '123', true), 'https://i.pximg.net/restricted.jpg');
  thumbnails.collection[0].xRestrict = 1;
  assert.equal(await collectionPreview(web, '123', false), '');
  assert.equal(await collectionPreview(web, '124', true), '');
});
import {parseBackup} from '../src/backup.js';
import {filterLibrary, mergeWork, normalize, originalUrl} from '../src/model.js';

function record(id, values = {}, scope = 'illust/public') {
  return normalize({id, title: `作品 ${id}`, x_restrict: 0, tags: [], ...values}, scope, 100);
}

function relation(work, account = 'one', scope = 'illust/public', options = {}) {
  return {work: work.key, account, scope, active: true, unavailable: work.invalid, ...options};
}

test('work IDs use separate namespaces for illustrations and novels', () => {
  const {work: manga} = record(123, {type: 'manga'});
  const {work: novel} = record(123, {}, 'novel/public');
  assert.equal(manga.type, 'manga');
  assert.notEqual(manga.key, novel.key);
  assert.equal(originalUrl(manga), 'https://www.pixiv.net/artworks/123');
  assert.equal(originalUrl(novel), 'https://www.pixiv.net/novel/show.php?id=123');
});

test('artworks combines illustrations and manga while preserving single-type views', () => {
  const works = [record(1).work, record(2, {type: 'manga'}).work, record(3, {}, 'novel/public').work];
  const data = {works, items: [], relations: works.map(work => relation(work, 'one',
    work.type === 'novel' ? 'novel/public' : 'illust/public'))};
  const typesFor = type => filterLibrary(data, {type}).results.map(work => work.type);
  assert.deepEqual(typesFor('artworks'), ['illust', 'manga']);
  assert.deepEqual(typesFor('illust'), ['illust']);
  assert.deepEqual(typesFor('manga'), ['manga']);
  assert.deepEqual(typesFor('novel'), ['novel']);
  assert.equal(typesFor('all').length, 3);
});

test('publication date never substitutes for bookmark date', () => {
  assert.equal(record(1, {create_date: '2025-01-01T00:00:00Z'}).bookmarkedAt, null);
  assert.equal(record(1, {bookmark_date: '2025-01-01T09:00:00+09:00'}).bookmarkedAt, '2025-01-01T00:00:00.000Z');
  assert.equal(record(1, {bookmark_date: 'bad'}).bookmarkedAt, null);
});

test('unavailable placeholders preserve earlier metadata and known ratings', () => {
  const {work} = record(2, {user: {name: '绘师'}, tags: [{name: '水彩'}],
    image_urls: {medium: 'https://i.pximg.net/img/2.jpg'}});
  const replacement = normalize({id: 2, title: '-----', user: {name: '-----'},
    image_urls: {medium: 'https://s.pximg.net/common/images/limit_unknown_360.png'}}, 'illust/public', 200).work;
  const merged = mergeWork(work, replacement);
  assert.equal(merged.invalid, true);
  for (const key of ['title', 'firstSeen', 'author', 'cover', 'tags', 'adult']) {
    assert.deepEqual(merged[key], work[key]);
  }
});

test('merged view deduplicates, excludes restricted/unknown ratings and counts all matching tags', () => {
  const {work: first} = record(1, {tags: ['森林', '天空', '森林']});
  const tagNames = Array.from({length: 900}, (_, i) => `${i > 100 ? 'Z' : 'C'}${i}`);
  const {work: many} = record(2, {tags: [...tagNames, '森林']});
  const {work: restricted} = record(3, {title: '年龄限制测试', tags: ['Ｒ‐１８Ｇ', '天空']});
  const unknown = normalize({id: 4, tags: ['天空']}, 'illust/public', 100).work;
  const data = {works: [first, many, restricted, unknown], items: [],
    relations: [relation(first), relation(first, 'two', 'illust/private'), relation(many), relation(restricted), relation(unknown)]};
  const publicView = filterLibrary(data, {type: 'all', adult: false});
  assert.equal(publicView.results.length, 2);
  assert.equal(publicView.results.find(work => work.key === first.key).relations.length, 2);
  assert.equal(new Map(publicView.tags).get('森林'), 2);
  assert.equal(new Map(publicView.tags).get('Z899'), 1);
  assert.equal(filterLibrary(data, {type: 'all', tags: ['森林', '天空']}).results.length, 1);
  assert.equal(filterLibrary(data, {type: 'all', account: 'two', scope: 'private'}).results.length, 1);
  assert.equal(filterLibrary(data, {type: 'all', query: '年龄限制测试'}).results.length, 0);
  assert.equal(filterLibrary(data, {type: 'all', adult: true}).results.length, 4);
});

test('invalid entries stay separate and local folders can retain unbookmarked works', () => {
  const {work: first} = record(1);
  const {work: other} = record(2);
  const data = {works: [first, other], items: [{folder: 'A', work: other.key}, {folder: 'B', work: other.key}],
    relations: [relation(first, 'one', 'illust/public', {unavailable: true}), relation(first, 'two'),
      relation(other, 'one', 'illust/public', {active: false})]};
  assert.equal(filterLibrary(data, {type: 'all'}).results.length, 1);
  assert.equal(filterLibrary(data, {type: 'invalid', account: 'one'}).results[0].key, first.key);
  assert.equal(filterLibrary(data, {type: 'invalid'}).results.length, 0);
  for (const folder of ['A', 'B']) assert.equal(filterLibrary(data, {type: 'folder', folder}).results[0].key, other.key);
});

test('the merged card lists each current collector once across public and private bookmarks', () => {
  const {work} = record(1);
  const relations = [
    relation(work, 'one', 'illust/public'),
    relation(work, 'one', 'illust/private'),
    relation(work, 'two', 'illust/private'),
    relation(work, 'former', 'illust/public', {active: false})
  ];
  const data = {works: [work], relations, items: []};
  assert.deepEqual(filterLibrary(data, {type: 'all'}).results[0].collectorIds, ['one', 'two']);
  const publicView = filterLibrary(data, {type: 'all', scope: 'public'}).results[0];
  assert.deepEqual(publicView.collectorIds, ['one', 'two']);
  assert.deepEqual(publicView.relations.map(link => link.account), ['one']);
  assert.deepEqual(filterLibrary(data, {type: 'all', account: 'two'}).results[0].collectorIds, ['two']);
});

test('unknown dates sort after confirmed dates in both directions', () => {
  const works = [record(1).work, record(2).work, record(3).work];
  const relations = [
    relation(works[0]), relation(works[1], 'one', 'illust/public', {bookmarkedAt: '2025-01-02T00:00:00.000Z'}),
    relation(works[2], 'one', 'illust/public', {bookmarkedAt: '2025-01-01T00:00:00.000Z'})
  ];
  assert.deepEqual(filterLibrary({works, relations, items: []}, {}).results.map(work => work.id), ['2', '3', '1']);
  assert.deepEqual(filterLibrary({works, relations, items: []}, {sort: 'old'}).results.map(work => work.id), ['3', '2', '1']);
});

test('a single Pixiv list keeps its server order in both directions without inventing dates', () => {
  const works = [record(90).work, record(10).work, record(55).work];
  const relations = [
    relation(works[0], 'one', 'illust/public', {position: 0}),
    relation(works[1], 'one', 'illust/public', {position: 1, bookmarkedAt: '2025-01-01T00:00:00.000Z'}),
    relation(works[2], 'one', 'illust/public', {position: 2})
  ];
  const data = {works, relations, items: []};
  assert.deepEqual(filterLibrary(data, {}).results.map(work => work.id), ['90', '10', '55']);
  assert.deepEqual(filterLibrary(data, {sort: 'old'}).results.map(work => work.id), ['55', '10', '90']);
  assert.equal(filterLibrary(data, {}).results[0].bookmarkedAt, null);
});

test('merged order prefers known dates and then the best visible list position', () => {
  const works = [record(90).work, record(10).work, record(55).work, record(80).work];
  const relations = [
    relation(works[0], 'one', 'illust/public', {position: 7}),
    relation(works[0], 'two', 'illust/private', {position: 0}),
    relation(works[1], 'one', 'illust/public', {position: 3}),
    relation(works[2], 'one', 'illust/public', {position: 10, bookmarkedAt: '2025-01-01T00:00:00.000Z'}),
    relation(works[3], 'two', 'illust/private')
  ];
  const data = {works, relations, items: []};
  assert.deepEqual(filterLibrary(data, {}).results.map(work => work.id), ['55', '90', '10', '80']);
  assert.deepEqual(filterLibrary(data, {account: 'one'}).results.map(work => work.id), ['10', '90', '55']);
});

test('account priority groups the library and gives shared works the first account’s position', () => {
  const works = [
    record(50, {title: 'Y shared'}).work, record(21, {title: 'Z first'}).work,
    record(15, {title: 'A second'}).work, record(40, {title: 'X third'}).work
  ];
  const newer = '2026-01-01T00:00:00.000Z';
  const relations = [
    relation(works[0], 'one', 'illust/public', {position: 4}),
    relation(works[0], 'two', 'illust/private', {position: 0, bookmarkedAt: newer}),
    relation(works[1], 'one', 'illust/public', {position: 2}),
    relation(works[2], 'two', 'illust/private', {position: 1}),
    relation(works[3], 'three', 'illust/public', {position: 0})
  ];
  const accounts = [{id: 'one'}, {id: 'two'}, {id: 'three'}];
  const data = {works, relations, accounts, items: []};
  const newest = filterLibrary(data, {}).results;
  assert.deepEqual(newest.map(work => work.id), ['21', '50', '15', '40']);
  assert.equal(newest[1].bookmarkedAt, null);
  assert.deepEqual(newest[1].collectorIds, ['one', 'two']);
  assert.deepEqual(filterLibrary(data, {sort: 'title'}).results.map(work => work.id), ['50', '21', '15', '40']);
  assert.deepEqual(filterLibrary(data, {account: 'two'}).results.map(work => work.id), ['50', '15']);
  const reordered = filterLibrary({...data, accounts: [accounts[1], accounts[0], accounts[2]]}, {}).results;
  assert.deepEqual(reordered.map(work => work.id), ['50', '15', '21', '40']);
  assert.equal(reordered[0].bookmarkedAt, newer);
  assert.deepEqual(reordered[0].collectorIds, ['two', 'one']);
});

test('account round robin advances past duplicates and keeps going when an account runs out', () => {
  const works = [1, 2, 3, 4, 5, 6].map(id => record(id).work);
  const relations = [
    relation(works[0], 'one', 'illust/public', {position: 0}),
    relation(works[1], 'one', 'illust/public', {position: 1}),
    relation(works[2], 'one', 'illust/public', {position: 2}),
    relation(works[0], 'two', 'illust/public', {position: 0}),
    relation(works[3], 'two', 'illust/public', {position: 1}),
    relation(works[2], 'two', 'illust/public', {position: 2}),
    relation(works[4], 'two', 'illust/public', {position: 3}),
    relation(works[5], 'three', 'illust/private', {position: 0})
  ];
  const data = {works, relations, items: [], accounts: [{id: 'one'}, {id: 'two'}, {id: 'three'}]};
  const results = filterLibrary(data, {accountSort: 'interleave'}).results;
  assert.deepEqual(results.map(work => work.id), ['1', '4', '6', '2', '3', '5']);
  assert.deepEqual(results[0].collectorIds, ['one', 'two']);
  assert.deepEqual(filterLibrary(data, {accountSort: 'interleave', account: 'two'}).results.map(work => work.id), ['1', '4', '3', '5']);
});

test('backup parser validates references and carries only local folder data and account IDs', () => {
  const {work} = record(10, {title: 'local'});
  const backup = {format: 'pixload-backup', version: 1, accountOrder: ['2', '1', '2'],
    folders: [{id: 'saved-folder', name: '我的收藏'}], works: [{...work, refreshToken: 'ignored'}],
    items: [{folder: 'saved-folder', work: work.key}]};
  const restored = parseBackup(JSON.stringify(backup));
  assert.deepEqual(restored.accountOrder, ['2', '1']);
  assert.deepEqual(restored.works, [work]);
  assert.deepEqual(restored.items, backup.items);
  assert.throws(() => parseBackup(JSON.stringify({...backup, works: []})), /格式无效/);
  assert.throws(() => parseBackup(JSON.stringify({...backup, version: 2})), /受支持/);
});
test('collection bookmarks preserve long IDs, paginate and use the Pixiv thumbnail schema', async () => {
  const id = '34561045653785515997';
  const thumb = `https://embed.pixiv.net/next/collection/${id}/ee10d78ef74b013d/0/288x288/thumbnail`;
  const calls = [];
  const entries = await fetchBookmarkedCollections(async (path, authenticated) => {
    const offset = new URL(path, 'https://www.pixiv.net').searchParams.get('offset');
    calls.push([offset, authenticated]);
    const row = offset === '0' ? {id, title: '公开珍藏册', xRestrict: 0, thumbnailImageUrl: thumb}
      : {id: '34561045653785515998', title: '年龄限制', xRestrict: 2};
    return {error: false, body: {works: [{id: row.id}], thumbnails: {collection: [row]}, total: 2}};
  }, '1', {scope: 'show', authenticated: true, onPage() {}});
  assert.deepEqual(calls, [['0', true], ['1', true]]);
  assert.equal(collectionUrl(entries[0].id), `https://www.pixiv.net/collections/${id}`);
  assert.equal(entries[0].cover, thumb);
  const owner = signedInUser({userData: {id: '1', name: '一号'}});
  const snapshots = [{owner, scope: 'show', entries}, {owner: {id: '2', name: '二号'}, scope: 'show', entries}];
  const result = visibleCollections(snapshots, {adult: false, query: ''});
  assert.equal(result.length, 1);
  assert.deepEqual([...result[0].owners], ['一号', '二号']);
});

