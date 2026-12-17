export const TYPES = {artworks: '插画＋漫画', all: '全部作品', illust: '插画', manga: '漫画', novel: '小说', invalid: '失效作品'};
const viewTypes = {artworks: ['illust', 'manga'], illust: ['illust'], manga: ['manga'], novel: ['novel']};
export const SCOPES = Object.freeze(['illust/public', 'illust/private', 'novel/public', 'novel/private']);
export const DEFAULTS = {theme: 'system', hideAdult: false, interval: 1000, autoSync: false, pageSize: 36, columns: 0,
  accountSort: 'priority'};
export const LAYOUT_LIMITS = {pageSize: 200, columns: 8};
const adultTag = /^r[\s\-‐‑–—_]*18(?:[\s\-‐‑–—_]*g)?$/i;

export function coverUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://i.pximg.net' && !url.username && !url.password) return url.href;
  } catch {}
  return '';
}

function isPlaceholder(value) {
  return /(?:^|[/_])(?:limit[_-](?:unknown|mypixiv|sanity|deleted)[^/]*|common\/images\/limit[^/]*)/i.test(value);
}

export function normalize(raw, scope, now) {
  const id = String(raw?.id ?? '');
  if (!/^[1-9]\d*$/.test(id)) throw new Error('收藏分页包含无法识别的作品 ID。');
  const novel = scope.startsWith('novel/');
  const tags = [...new Set((Array.isArray(raw.tags) ? raw.tags : [])
    .map(tag => typeof tag === 'string' ? tag : tag?.name)
    .filter(tag => typeof tag === 'string' && tag.trim()))];
  const cover = [raw.image_urls?.square_medium, raw.image_urls?.medium, raw.image_urls?.large]
    .map(coverUrl).find(url => url && !isPlaceholder(url)) || '';
  const placeholder = Object.values(raw.image_urls || {}).some(value => isPlaceholder(String(value)));
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const invalid = raw.visible === false || raw.is_deleted === true || placeholder || title === '-----';
  const restriction = raw.x_restrict;
  const adult = Number(restriction) > 0 || tags.some(tag => adultTag.test(tag.normalize('NFKC').trim()));
  const knownRating = [0, 1, 2, '0', '1', '2'].includes(restriction) || adult;
  const date = raw.bookmark_date ?? raw.bookmark_create_date ?? raw.bookmark?.create_date;
  return {
    work: {
      key: `${novel ? 'novel' : 'artwork'}:${id}`, id,
      type: novel ? 'novel' : raw.type === 'manga' ? 'manga' : 'illust',
      title: title === '-----' ? '' : title,
      author: typeof raw.user?.name === 'string' && raw.user.name !== '-----' ? raw.user.name : '',
      tags, cover, invalid, adult: adult || (knownRating && !invalid ? false : null), firstSeen: now
    },
    bookmarkedAt: typeof date === 'string' && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : null
  };
}

export function mergeWork(previous, incoming) {
  if (!previous) return incoming;
  return {
    ...incoming,
    firstSeen: previous.firstSeen,
    title: incoming.title || previous.title,
    author: incoming.author || previous.author,
    cover: incoming.cover || previous.cover,
    tags: incoming.invalid && !incoming.tags.length ? previous.tags : incoming.tags,
    adult: incoming.adult ?? previous.adult,
    type: incoming.invalid ? previous.type : incoming.type
  };
}

export const originalUrl = work => work.type === 'novel'
  ? `https://www.pixiv.net/novel/show.php?id=${work.id}`
  : `https://www.pixiv.net/artworks/${work.id}`;

const fold = value => String(value).normalize('NFKC').toLocaleLowerCase();
const collator = new Intl.Collator(['zh-CN', 'ja'], {numeric: true});

function rankedWork(work, links, listKeys, oldestFirst) {
  let bookmarkedAt = null;
  let position = null;
  for (const link of links) {
    listKeys.add(`${link.account}/${link.scope}`);
    if (link.bookmarkedAt && (!bookmarkedAt || link.bookmarkedAt > bookmarkedAt)) bookmarkedAt = link.bookmarkedAt;
    if (Number.isInteger(link.position)) {
      position = position === null ? link.position
        : oldestFirst ? Math.max(position, link.position) : Math.min(position, link.position);
    }
  }
  return {...work, bookmarkedAt, position};
}

function interleave(groups) {
  const results = [];
  const seen = new Set();
  let active = groups.map(entries => ({entries, next: 0}));
  while (active.length) {
    const remaining = [];
    for (const group of active) {
      while (group.next < group.entries.length && seen.has(group.entries[group.next].key)) group.next++;
      if (group.next === group.entries.length) continue;
      const work = group.entries[group.next++];
      seen.add(work.key);
      results.push(work);
      if (group.next < group.entries.length) remaining.push(group);
    }
    active = remaining;
  }
  return results;
}

export function filterLibrary({works, relations, items, accounts = []}, filters) {
  const memberships = new Map();
  for (const relation of relations) {
    if (filters.account && relation.account !== filters.account) continue;
    const entries = memberships.get(relation.work) || [];
    entries.push(relation);
    memberships.set(relation.work, entries);
  }
  const folderWorks = filters.folder
    ? new Set(items.filter(item => item.folder === filters.folder).map(item => item.work))
    : null;
  const localInvalid = filters.type === 'invalid' && !filters.account && !filters.scope
    ? new Set(items.map(item => item.work)) : null;
  const words = fold(filters.query || '').trim().split(/\s+/).filter(Boolean);
  const selected = filters.tags || [];
  const tagCounts = new Map();
  const ranks = new Map(accounts.map(({id}, index) => [id, index]));
  const rankOf = id => ranks.get(id) ?? Infinity;
  const sortByAccount = !filters.account && ranks.size > 1;
  const roundRobin = sortByAccount && filters.accountSort === 'interleave';
  const groups = new Map();
  const oldestFirst = filters.sort === 'old';
  for (const work of works) {
    const allLinks = memberships.get(work.key) || [];
    const links = filters.scope ? allLinks.filter(link => link.scope.endsWith(`/${filters.scope}`)) : allLinks;
    const active = links.filter(link => link.active);
    const unavailable = work.invalid || (active.length
      ? active.every(link => link.unavailable) : links.some(link => link.unavailable));
    if (!filters.adult && work.adult !== false) continue;
    if (folderWorks) {
      if (!folderWorks.has(work.key) || ((filters.account || filters.scope) && !links.length)) continue;
    } else if (filters.type === 'invalid' ? !(links.length || localInvalid?.has(work.key)) : !active.length) continue;
    if (filters.type === 'invalid' ? !unavailable : unavailable) continue;
    if (Object.hasOwn(viewTypes, filters.type) && !viewTypes[filters.type].includes(work.type)) continue;
    if (words.length) {
      const searchable = fold([work.title, work.author, work.id, ...work.tags].join(' '));
      if (!words.every(word => searchable.includes(word))) continue;
    }
    if (!selected.every(tag => work.tags.includes(tag))) continue;
    for (const tag of work.tags) tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    const displayedLinks = unavailable ? links : active;
    const collectors = filters.scope ? allLinks.filter(link => unavailable || link.active) : displayedLinks;
    const collectorIds = [...new Set(collectors.map(link => link.account))]
      .sort((a, b) => rankOf(a) === rankOf(b) ? 0 : rankOf(a) - rankOf(b));
    const entry = {...work, unavailable, relations: displayedLinks, collectorIds};
    const candidates = sortByAccount ? [...new Set(displayedLinks.map(link => rankOf(link.account)))] : [Infinity];
    const workRanks = roundRobin && candidates.length ? candidates : [Math.min(...candidates)];
    for (const rank of workRanks) {
      const ownLinks = Number.isFinite(rank) ? displayedLinks.filter(link => rankOf(link.account) === rank) : displayedLinks;
      const group = groups.get(rank) || {lists: new Set(), entries: []};
      group.entries.push(rankedWork(entry, ownLinks, group.lists, oldestFirst));
      groups.set(rank, group);
    }
  }
  const compare = (a, b, singleList) => {
    if (filters.sort === 'title') return collator.compare(a.title, b.title) || a.key.localeCompare(b.key);
    if (filters.sort === 'first') return b.firstSeen - a.firstSeen || a.key.localeCompare(b.key);
    const positionOrder = a.position !== null && b.position !== null
      ? (oldestFirst ? b.position - a.position : a.position - b.position)
      : Number(a.position === null) - Number(b.position === null);
    if (singleList && positionOrder) return positionOrder;
    if (a.bookmarkedAt && b.bookmarkedAt) {
      const difference = a.bookmarkedAt.localeCompare(b.bookmarkedAt);
      if (difference) return oldestFirst ? difference : -difference;
    }
    if (!a.bookmarkedAt || !b.bookmarkedAt) {
      const knownFirst = Number(Boolean(b.bookmarkedAt)) - Number(Boolean(a.bookmarkedAt));
      if (knownFirst) return knownFirst;
    }
    return positionOrder || a.key.localeCompare(b.key, undefined, {numeric: true});
  };
  const sortedGroups = [...groups.keys()].filter(Number.isFinite).sort((a, b) => a - b).map(rank => groups.get(rank));
  const unassigned = groups.get(Infinity);
  for (const group of [...sortedGroups, unassigned].filter(Boolean)) {
    group.entries.sort((a, b) => compare(a, b, group.lists.size === 1));
  }
  const ordered = sortedGroups.map(group => group.entries);
  const results = roundRobin ? interleave(ordered) : ordered.flat();
  if (unassigned) {
    const seen = new Set(results.map(work => work.key));
    for (const work of unassigned.entries) if (!seen.has(work.key)) results.push(work);
  }
  const tags = [...tagCounts].sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]));
  return {results, tags};
}
