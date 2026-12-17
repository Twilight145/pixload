import {coverUrl} from './model.js';

export const PIXIV_WEB = 'https://www.pixiv.net';
export const PIXIV_EMBED = 'https://embed.pixiv.net';
export const COLLECTION_ORIGIN = {origins: [`${PIXIV_WEB}/*`]};
const idOf = value => {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return '';
  return /^[1-9]\d*$/.test(String(value)) ? String(value) : '';
};

export function signedInUser(response) {
  const user = response?.userData ?? response?.body?.userData;
  const id = idOf(user?.id ?? user?.userId);
  return id ? {id, name: user.name || user.userName || id} : null;
}

export function collectionUrl(id) {
  return `${PIXIV_WEB}/collections/${idOf(id)}`;
}

function thumbnailUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === PIXIV_EMBED && !url.username && !url.password
      && /^\/next\/collection\/[1-9]\d*\/[\w/.-]+\/thumbnail\/?$/.test(url.pathname)) return url.href;
  } catch {}
  return coverUrl(value);
}

function ratingOf(item) {
  const rating = item.xRestrict ?? item.x_restrict;
  if (item.isR18 === true || [1, 2, '1', '2'].includes(rating)) return true;
  return rating === 0 || rating === '0' || item.isR18 === false ? false : null;
}

export async function collectionPreview(webJson, id, adult) {
  if (!idOf(id)) return '';
  const response = await webJson(`/ajax/collection/${id}?lang=zh`, true);
  const thumbs = response?.body?.thumbnails;
  if (response?.error || !thumbs) return '';
  const item = Object.values(thumbs.collection || {}).find(row => idOf(row?.id) === id);
  if (!item || (!adult && ratingOf(item) !== false)) return '';
  for (const type of ['illust', 'novel']) {
    for (const work of Object.values(thumbs[type] || {})) {
      if (!work || (!adult && ratingOf(work) !== false)) continue;
      const url = coverUrl(work.url) || coverUrl(work.coverUrl);
      if (url) return url;
    }
  }
  return thumbnailUrl(item.thumbnailImageUrl);
}

function bookmarkPage(response) {
  const body = response?.body;
  if (response?.error || !Array.isArray(body?.works) || !Number.isSafeInteger(body.total) || body.total < 0) {
    throw new Error('Pixiv 未返回可识别的珍藏册列表。请检查网页端是否已登录。');
  }
  const thumbnails = body.thumbnails?.collection ?? [];
  const details = new Map(Object.entries(thumbnails).map(([key, item]) => [idOf(item?.id ?? item?.collectionId ?? key), item]));
  const users = new Map(Object.values(body.users || {}).map(user => [idOf(user.userId ?? user.id), user.name ?? user.userName]));
  const entries = body.works.map(record => {
    const id = idOf(record?.collectionId ?? record?.id ?? record);
    if (!id) throw new Error('Pixiv 返回的珍藏册编号格式无法识别。');
    const item = typeof record === 'object' ? {...details.get(id), ...record} : details.get(id) ?? {};
    const cover = [item.thumbnailImageUrl, item.coverImageUrl, item.coverUrl, item.thumbnailUrl, item.coverImage?.url, item.url]
      .map(thumbnailUrl).find(Boolean) || '';
    const adult = ratingOf(item);
    return {id, title: item.title || item.name || `珍藏册 #${id}`,
      author: item.userName || item.user?.name || users.get(idOf(item.userId)) || '',
      cover, adult};
  });
  return {entries, total: body.total};
}

export async function fetchBookmarkedCollections(webJson, id, {scope, authenticated, onPage}) {
  const owner = idOf(id);
  if (!owner) throw new Error('Pixiv 账号编号无效。');
  const limit = 30;
  const entries = new Map();
  let offset = 0;
  while (true) {
    const query = new URLSearchParams({offset, limit, rest: scope, lang: 'zh'});
    const result = bookmarkPage(await webJson(`/ajax/user/${owner}/collections/bookmarks?${query}`, authenticated));
    const size = entries.size;
    for (const item of result.entries) entries.set(item.id, item);
    offset += result.entries.length;
    await onPage(entries.size, result.total);
    if (offset >= result.total) return [...entries.values()];
    if (entries.size === size) throw new Error('Pixiv 珍藏册翻页重复，已保留上次同步的结果。');
  }
}

export function visibleCollections(snapshots, {account, scope, adult, query}) {
  const collected = new Map();
  const search = query.trim().toLocaleLowerCase();
  for (const snapshot of snapshots) {
    if (account && account !== snapshot.owner.id) continue;
    if (scope && snapshot.scope !== (scope === 'private' ? 'hide' : 'show')) continue;
    for (const item of snapshot.entries) {
      if (!adult && item.adult === true) continue;
      if (search && ![item.title, item.author, item.id].join(' ').toLocaleLowerCase().includes(search)) continue;
      const found = collected.get(item.id);
      if (found) found.owners.add(snapshot.owner.name);
      else collected.set(item.id, {...item, cover: adult || item.adult === false ? item.cover : '',
        owners: new Set([snapshot.owner.name])});
    }
  }
  return [...collected.values()];
}
