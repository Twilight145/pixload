import * as db from './db.js';
import {DEFAULTS, filterLibrary, LAYOUT_LIMITS, originalUrl, TYPES} from './model.js';
import {parseBackup} from './backup.js';
import {icon} from './icons.js';
import {observeCover, resetCovers} from './covers.js';
import {COLLECTION_ORIGIN, collectionUrl, PIXIV_EMBED, visibleCollections} from './collections.js';

const $ = id => document.getElementById(id);
const emptyLibrary = {works: [], relations: [], items: [], folders: [], accounts: []};
const state = {data: emptyLibrary, settings: DEFAULTS, progress: [], view: 'artworks',
  folder: '', account: '', scope: 'public', query: '', sort: 'new', tags: new Set(), page: 1, tagLimit: 120,
  collections: [], collectionProgress: null};
const selectedWorks = new Set();
let batchMode = false;
let batchKeys = [];
const TAG_COLORS = 8;
const navIcons = {artworks: 'grid', all: 'grid', illust: 'image', manga: 'manga', novel: 'book', invalid: 'broken', tags: 'tag'};
const mainLibraryViews = new Set(['artworks', 'all']);
const dateFormat = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'medium', timeStyle: 'short'});
const count = value => Number(value).toLocaleString('zh-CN');
const timestamp = value => value ? dateFormat.format(new Date(value)) : '未知';
const normalizeSearch = value => value.trim().normalize('NFKC').toLocaleLowerCase();
const accountName = id => state.data.accounts.find(account => account.id === id)?.name || id;

function element(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, handler, cls = 'button', glyph, label) {
  const node = element('button', cls);
  node.type = 'button';
  if (glyph) node.append(icon(glyph));
  if (text) node.append(document.createTextNode(text));
  if (label) {
    node.setAttribute('aria-label', label);
    node.title = label;
  }
  node.addEventListener('click', handler);
  return node;
}

async function send(type, data = {}) {
  const response = await chrome.runtime.sendMessage({type, ...data});
  if (!response?.ok) throw new Error(response?.error || '扩展后台暂时无法连接，请重新打开 pixload。');
  return response.value;
}

let toastTimer;
function toast(message, error = false) {
  const node = $('toast');
  node.textContent = message;
  node.classList.toggle('error', error);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, error ? 7000 : 3200);
}

function report(error) {
  toast(error.message || '操作失败，请重试。', true);
}

function pickView(view, folder = '', reset = false) {
  if (!reset && view === state.view && folder === state.folder) return;
  batchMode = false;
  selectedWorks.clear();
  batchKeys = [];
  state.view = view;
  if (view !== 'collections' && state.account && !state.data.accounts.some(account => account.id === state.account)) {
    state.account = '';
  }
  state.folder = folder;
  state.page = 1;
  state.tags.clear();
  state.query = '';
  state.tagLimit = 120;
  $('query').value = '';
  render();
  scrollTo(0, 0);
  if (view === 'collections' && !state.collectionProgress && !state.collections.length) {
    chrome.permissions.contains(COLLECTION_ORIGIN).then(granted => {
      if (granted) return send('syncCollections');
    }).catch(report);
  }
}

function renderNavigation() {
  const nav = Object.entries({...TYPES, tags: '标签总览'}).map(([id, name]) => {
    const node = button(name, () => pickView(id), 'nav-button', navIcons[id]);
    if (state.view === id) node.setAttribute('aria-current', 'page');
    return node;
  });
  const collections = button('珍藏册', () => pickView('collections'), 'nav-button collections-tab', 'folder');
  if (state.view === 'collections') collections.setAttribute('aria-current', 'page');
  nav.push(collections);
  $('library-nav').replaceChildren(...nav);
  const folders = [...state.data.folders].sort((a, b) => a.name.localeCompare(b.name)).map(folder => {
    const node = button(folder.name, () => pickView('folder', folder.id), 'nav-button folder-target', 'folder');
    node.title = folder.name;
    if (state.folder === folder.id) node.setAttribute('aria-current', 'page');
    node.addEventListener('dragover', event => {
      if (!event.dataTransfer.types.includes('application/x-pixload-work')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      node.classList.add('drop-target');
    });
    node.addEventListener('dragleave', () => node.classList.remove('drop-target'));
    node.addEventListener('drop', async event => {
      event.preventDefault();
      node.classList.remove('drop-target');
      const key = event.dataTransfer.getData('application/x-pixload-work');
      if (!key) return;
      try {
        await db.setItem(folder.id, key, true);
        await refresh();
        toast(`已添加到「${folder.name}」`);
      } catch (error) { report(error); }
    });
    return node;
  });
  $('folders').replaceChildren(...(folders.length ? folders : [element('p', 'side-empty', '暂无本地收藏夹')]));
  if (state.view === 'settings') $('settings-nav').setAttribute('aria-current', 'page');
  else $('settings-nav').removeAttribute('aria-current');
}

function renderAccounts() {
  const accountsById = new Map(state.data.accounts.map(({id, name}) => [id, name]));
  if (state.view === 'collections') {
    for (const {owner} of state.collections) {
      if (!accountsById.has(owner.id)) accountsById.set(owner.id, owner.name);
    }
  }
  const options = [new Option('全部账号', ''), ...[...accountsById].map(([id, name]) => new Option(name, id))];
  $('account-filter').replaceChildren(...options);
  $('account-filter').value = state.account;
  const rows = state.data.accounts.map((account, index, accounts) => {
    const row = element('div', 'account-row');
    const avatar = element('div', 'account-icon');
    avatar.append(icon('user'));
    const identity = element('div', 'account-name');
    identity.append(element('strong', '', account.name), element('small', '', `优先级 ${index + 1} · Pixiv ID ${account.id}`));
    row.append(avatar, identity);
    if (accounts.length > 1) {
      const ordering = element('div', 'account-order');
      for (const [direction, title, glyph] of [[-1, '上移', 'up'], [1, '下移', 'down']]) {
        const action = button('', () => moveAccount(account.id, direction), 'icon-button', glyph, `${title} ${account.name}`);
        action.id = `order-${account.id}-${direction}`;
        action.disabled = index + direction < 0 || index + direction >= accounts.length;
        ordering.append(action);
      }
      row.append(ordering);
    }
    row.append(
      button('编辑', () => accountDialog(account), 'button small'),
      button('重新认证', () => accountDialog(account, true), 'button small'),
      button('', () => deleteAccountDialog(account), 'icon-button', 'close', `删除账号 ${account.name}`));
    return row;
  });
  $('account-list').replaceChildren(...(rows.length ? rows : [element('p', 'muted account-empty', '暂无账号。添加 refresh_token 后即可同步公开与私有收藏。')]));
}

async function moveAccount(id, direction) {
  try {
    await send('moveAccount', {id, direction});
    await refresh();
    const action = $(`order-${id}-${direction}`);
    const fallback = $(`order-${id}-${-direction}`);
    (action?.disabled ? fallback : action)?.focus();
  } catch (error) { report(error); }
}

function libraryFilters(overrides = {}) {
  return {type: state.view, folder: state.folder, account: state.account, scope: state.scope,
    adult: !state.settings.hideAdult, accountSort: state.settings.accountSort,
    query: state.query, sort: state.sort, tags: [...state.tags], ...overrides};
}

function changeTag(tag, fromOverview = false) {
  if (fromOverview) {
    state.view = 'all';
    state.folder = '';
    state.query = '';
    state.tags.clear();
    $('query').value = '';
    state.tags.add(tag);
    scrollTo(0, 0);
  } else if (state.tags.has(tag)) state.tags.delete(tag);
  else state.tags.add(tag);
  state.page = 1;
  render();
}

function sidebarTags(tags) {
  const query = normalizeSearch($('sidebar-tag-search').value);
  const match = tags.filter(([tag]) => normalizeSearch(tag).includes(query));
  const visible = match.slice(0, state.sideTagLimit ?? 75);
  const nodes = visible.map(([tag, value]) => {
    const node = button('', () => changeTag(tag), 'tag-row');
    node.setAttribute('aria-pressed', String(state.tags.has(tag)));
    node.title = tag;
    node.append(element('span', '', `#${tag}`), element('small', '', count(value)));
    return node;
  });
  if (match.length > visible.length) {
    nodes.push(button(`加载更多（${count(match.length - visible.length)}）`, () => {
      state.sideTagLimit = (state.sideTagLimit ?? 75) + 100;
      sidebarTags(tags);
    }, 'plain more-tags'));
  }
  $('clear-tags').hidden = !state.tags.size;
  $('side-tag-list').replaceChildren(...(nodes.length ? nodes : [element('p', 'side-empty', '无匹配标签')]));
}

function tagOverview(tags) {
  const query = normalizeSearch($('tag-query').value);
  const match = tags.filter(([tag]) => normalizeSearch(tag).includes(query));
  const nodes = match.slice(0, state.tagLimit).map(([tag, value]) => {
    const tile = button('', () => changeTag(tag, true), 'tag-tile');
    const hue = [...tag].reduce((value, character) => (value * 31 + character.codePointAt(0)) % TAG_COLORS, 0);
    tile.dataset.color = hue;
    tile.append(element('span', 'tag-hash', '#'), element('strong', '', tag), element('span', 'tag-count', count(value)));
    tile.title = `${tag} · ${count(value)} 件作品`;
    return tile;
  });
  if (!nodes.length) nodes.push(empty('tag', '没有找到标签', '标签来自当前可见的收藏作品。'));
  if (match.length > nodes.length) nodes.push(button(`加载更多标签（剩余 ${count(match.length - nodes.length)}）`, () => {
    state.tagLimit += 120;
    tagOverview(tags);
  }, 'button tag-load'));
  $('result-count').textContent = `${count(match.length)} 个标签`;
  $('tag-grid').replaceChildren(...nodes);
}

function empty(glyph, title, description, action, label) {
  const wrapper = element('div', 'empty');
  const ornament = element('div', 'empty-icon');
  ornament.append(icon(glyph));
  wrapper.append(ornament, element('h2', '', title), element('p', '', description));
  if (action) wrapper.append(button(label, action, 'button primary', 'plus'));
  return wrapper;
}

async function openWorkInNewTab(url) {
  try {
    const source = await chrome.tabs.getCurrent();
    if (typeof source?.id !== 'number') throw new Error('无法确认 pixload 所在的标签页。');
    await chrome.tabs.create({url, windowId: source.windowId, openerTabId: source.id,
      index: source.index + 1, active: true});
  } catch (error) {
    report(error);
  }
}

function bindWorkLink(link) {
  link.addEventListener('click', event => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    openWorkInNewTab(link.href);
  });
}

function bindCardSurface(card, link) {
  card.addEventListener('click', event => {
    if (event.button !== 0 || event.defaultPrevented || event.target.closest('a, button, input, label')) return;
    openWorkInNewTab(link.href);
  });
}

function workCard(work) {
  const card = element('article', 'work-card');
  card.draggable = true;
  card.addEventListener('dragstart', event => {
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('application/x-pixload-work', work.key);
  });
  const link = element('a', 'cover');
  link.href = originalUrl(work);
  bindWorkLink(link);
  link.setAttribute('aria-label', `在 Pixiv 打开 ${work.title || work.id}`);
  const fallback = element('div', 'cover-fallback');
  fallback.append(icon(navIcons[work.type]), element('span', '', work.unavailable ? '封面不可用' : TYPES[work.type]));
  link.append(fallback);
  if (work.cover) {
    const img = element('img', 'work-cover');
    img.alt = '';
    img.decoding = 'async';
    img.loading = 'lazy';
    link.append(img);
    observeCover(img, work.cover);
  }
  const type = element('span', 'cover-type', work.unavailable ? '失效' : TYPES[work.type]);
  link.append(type);
  if (work.adult) link.append(element('span', 'cover-adult', 'R18'));
  const info = element('div', 'card-info');
  const heading = element('div', 'card-heading');
  const title = link.cloneNode(false);
  title.className = 'work-title';
  bindWorkLink(title);
  title.textContent = work.title || '作品信息不可用';
  title.title = title.textContent;
  heading.append(title, button('', () => workDialog(work), 'icon-button card-menu', 'more', '作品详情与收藏夹'));
  const byline = element('div', 'byline');
  byline.append(element('span', '', work.author || '作者未知'), element('span', 'work-id', `#${work.id}`));
  const dates = element('div', 'dates');
  dates.append(element('span', '', `收藏 ${timestamp(work.bookmarkedAt)}`), element('span', '', `首同步 ${timestamp(work.firstSeen)}`));
  const names = work.collectorIds.map(accountName).join(' & ');
  const accounts = element('span', 'card-accounts', names || '本地收藏');
  if (names) accounts.title = names;
  const tags = element('div', 'card-tags');
  for (const tag of work.tags.slice(0, 2)) tags.append(button(`#${tag}`, () => changeTag(tag), 'mini-tag'));
  if (work.tags.length > 2) tags.append(button(`+${work.tags.length - 2}`, () => workDialog(work), 'mini-tag'));
  info.append(heading, byline, dates, accounts, tags);
  card.append(link, info);
  if (batchMode) {
    card.classList.add('batch-card');
    const label = element('label', 'work-select');
    const input = element('input', 'work-checkbox');
    input.type = 'checkbox';
    input.value = work.key;
    input.checked = selectedWorks.has(work.key);
    input.setAttribute('aria-label', `选择 ${work.title || work.id}`);
    input.addEventListener('change', () => {
      if (input.checked) selectedWorks.add(work.key);
      else selectedWorks.delete(work.key);
      updateBatchSelection();
    });
    label.append(input);
    card.append(label);
  }
  bindCardSurface(card, link);
  return card;
}

let previewQueue = Promise.resolve();
const previews = new IntersectionObserver(entries => {
  for (const {isIntersecting, target: img} of entries) {
    if (!isIntersecting) continue;
    previews.unobserve(img);
    previewQueue = previewQueue.then(async () => {
      if (!img.isConnected) return;
      const {id, original} = img.dataset;
      const adult = !state.settings.hideAdult;
      const key = `preview:${id}:${Number(adult)}`;
      const cached = (await chrome.storage.local.get(key))[key];
      let url = cached?.original === original ? cached.url : '';
      if (!url) {
        url = await send('collectionPreview', {id, adult});
        if (!url || url === original) return;
        await chrome.storage.local.set({[key]: {original, url}});
      }
      if (!img.isConnected) return;
      img.addEventListener('error', () => chrome.storage.local.remove(key), {once: true});
      showCollectionCover(img, url);
    }).catch(() => {}); // Keep the folder placeholder if the detail endpoint is unavailable.
  }
}, {rootMargin: '200px'});

function showCollectionCover(img, url) {
  if (url.startsWith(`${PIXIV_EMBED}/`)) {
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('load', () => img.classList.add('loaded'), {once: true});
    img.src = url;
  } else {
    img.removeAttribute('src');
    observeCover(img, url);
  }
}

function collectionCard(collection) {
  const card = element('article', 'work-card');
  const cover = element('a', 'cover');
  cover.href = collectionUrl(collection.id);
  cover.setAttribute('aria-label', `打开 ${collection.title}`);
  bindWorkLink(cover);
  const fallback = element('div', 'cover-fallback');
  fallback.append(icon('folder'), element('span', '', '珍藏册'));
  cover.append(fallback);
  const img = element('img', 'work-cover');
  img.alt = '';
  img.decoding = 'async';
  img.loading = 'lazy';
  img.dataset.id = collection.id;
  img.dataset.original = collection.cover || '';
  cover.append(img);
  if (collection.cover) {
    img.addEventListener('error', () => { if (img.isConnected) previews.observe(img); }, {once: true});
    showCollectionCover(img, collection.cover);
  } else {
    previews.observe(img);
  }
  const info = element('div', 'card-info');
  const title = element('a', 'work-title', collection.title);
  title.href = cover.href;
  title.title = collection.title;
  bindWorkLink(title);
  const heading = element('div', 'card-heading');
  heading.append(title);
  info.append(heading, element('div', 'byline', collection.author),
    element('span', 'card-accounts', [...collection.owners].join(' & ')));
  card.append(cover, info);
  bindCardSurface(card, cover);
  return card;
}

function updateBatchSelection() {
  const pageInputs = [...$('grid').querySelectorAll('.work-checkbox')];
  let checkedOnPage = 0;
  for (const input of pageInputs) {
    input.checked = selectedWorks.has(input.value);
    checkedOnPage += Number(input.checked);
  }
  const selected = selectedWorks.size;
  $('batch-count').textContent = `已选 ${count(selected)} 件`;
  $('batch-page').disabled = checkedOnPage === pageInputs.length;
  $('batch-all').disabled = selected === batchKeys.length;
  $('batch-clear').disabled = $('batch-add').disabled = selected === 0;
}

function renderWorks(results) {
  resetCovers();
  if (batchMode) {
    batchKeys = results.map(work => work.key);
    if (selectedWorks.size) {
      const eligible = new Set(batchKeys);
      for (const key of selectedWorks) if (!eligible.has(key)) selectedWorks.delete(key);
    }
  }
  const {pageSize, columns} = state.settings;
  const pages = Math.max(1, Math.ceil(results.length / pageSize));
  state.page = Math.min(state.page, pages);
  const records = results.slice((state.page - 1) * pageSize, state.page * pageSize);
  const nodes = records.map(state.view === 'collections' ? collectionCard : workCard);
  if (!nodes.length) {
    if (!state.data.accounts.length && mainLibraryViews.has(state.view) && !state.data.works.length) {
      nodes.push(empty('grid', '开始同步 Pixiv 收藏', '添加一个 Pixiv 账号，即可在这里浏览它的公开与私有收藏。',
        () => accountDialog(), '添加 Pixiv 账号'));
    } else if (state.view === 'collections') {
      nodes.push(empty('folder', '暂无可显示的珍藏册', '点击「同步珍藏册」读取收藏列表。'));
    } else if (state.view === 'folder') {
      nodes.push(empty('folder', '这个收藏夹里没有匹配的作品', '将作品拖到左侧收藏夹，或在作品菜单中添加。'));
    } else if (state.view === 'invalid') {
      nodes.push(empty('broken', '没有匹配的失效作品', '经同步识别的失效收藏会保留在此处。'));
    } else {
      nodes.push(empty('image', '没有匹配的作品', '可以调整搜索条件、切换账号或同步收藏。'));
    }
  }
  const grid = $('grid');
  grid.classList.toggle('fixed-columns', Boolean(columns && records.length));
  if (columns) grid.style.setProperty('--columns', columns);
  else grid.style.removeProperty('--columns');
  grid.replaceChildren(...nodes);
  $('batch-bar').hidden = !batchMode;
  if (batchMode) updateBatchSelection();
  renderPager(results, pages);
}

function renderPager(results, pages) {
  const pager = $('pager');
  pager.hidden = pages <= 1;
  if (pager.hidden) {
    pager.replaceChildren();
    return;
  }
  const current = state.page;
  const navigate = page => {
    if (!Number.isInteger(page) || page < 1 || page > pages || page === current) return;
    state.page = page;
    renderWorks(results);
    scrollTo(0, 0);
    $('page-title').setAttribute('tabindex', '-1');
    $('page-title').focus({preventScroll: true});
  };
  const controls = element('div', 'pager-controls');
  const first = button('首页', () => navigate(1), 'button', 'first', '跳到第一页');
  const previous = button('上一页', () => navigate(current - 1), 'button', 'left');
  const next = button('下一页', () => navigate(current + 1), 'button', 'right');
  previous.id = 'previous-page';
  previous.setAttribute('aria-keyshortcuts', 'ArrowLeft');
  next.id = 'next-page';
  next.setAttribute('aria-keyshortcuts', 'ArrowRight');
  const last = button('末页', () => navigate(pages), 'button', 'last', '跳到最后一页');
  first.disabled = previous.disabled = current === 1;
  next.disabled = last.disabled = current === pages;
  const numbers = element('div', 'page-numbers');
  const start = Math.max(1, Math.min(current - 2, pages - 4));
  for (let page = start; page <= Math.min(pages, start + 4); page++) {
    const node = button(count(page), () => navigate(page), 'button page-number', undefined, `第 ${count(page)} 页`);
    if (page === current) node.setAttribute('aria-current', 'page');
    numbers.append(node);
  }
  controls.append(first, previous, numbers, next, last);
  const jump = element('form', 'page-jump');
  const input = element('input', 'input compact');
  Object.assign(input, {type: 'number', min: 1, max: pages, step: 1, required: true, placeholder: String(current), inputMode: 'numeric'});
  input.setAttribute('aria-label', '要跳转的页码');
  const submit = element('button', 'button small', '跳转');
  submit.type = 'submit';
  jump.append(input, submit);
  jump.addEventListener('submit', event => {
    event.preventDefault();
    navigate(input.valueAsNumber);
  });
  const details = element('div', 'pager-details');
  details.append(element('span', '', `第 ${count(current)} / ${count(pages)} 页`), jump);
  pager.replaceChildren(controls, details);
}

function applyTheme() {
  document.documentElement.dataset.theme = state.settings.theme;
  const dark = state.settings.theme === 'dark' || (state.settings.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  $('theme').replaceChildren(icon(dark ? 'sun' : 'moon'));
}

function render() {
  previews.disconnect();
  applyTheme();
  renderAccounts();
  renderNavigation();
  const inTags = state.view === 'tags';
  const inCollections = state.view === 'collections';
  const inSettings = state.view === 'settings';
  const folder = state.data.folders.find(candidate => candidate.id === state.folder);
  $('page-title').textContent = folder?.name || TYPES[state.view] || ({tags: '标签总览', collections: '珍藏册'}[state.view] || '账号与设置');
  $('page-title').title = $('page-title').textContent;
  $('page-description').textContent = folder ? '浏览保存在此本地收藏夹的作品。' : ({
    artworks: '浏览各账号收藏的插画和漫画。',
    invalid: '查看同步时确认不可访问的收藏作品。',
    tags: '按标签查看收藏，点击任意标签进入作品列表。',
    collections: '查看从 Pixiv 同步的珍藏册。',
    settings: '管理 Pixiv 账号、同步频率和显示偏好。'
  }[state.view] || '浏览并管理各账号的 Pixiv 收藏。');
  $('page-description').title = $('page-description').textContent;
  $('toolbar').hidden = inSettings;
  $('search-field').hidden = inTags;
  $('sort').hidden = inTags || inCollections;
  $('sidebar-tags').hidden = inSettings || inTags || inCollections;
  $('browser').hidden = inTags || inSettings;
  $('tags-page').hidden = !inTags;
  $('settings-page').hidden = !inSettings;
  const currentSelection = [...state.tags].map(tag => button(`#${tag} ×`, () => changeTag(tag), 'filter-pill'));
  if (folder) currentSelection.push(button('管理收藏夹', () => folderDialog(folder), 'button small', 'settings'));
  if (!inSettings && !inTags) {
    const toggle = button('隐藏R18', () => updateSettings({hideAdult: !state.settings.hideAdult}), 'button small r18-toggle');
    toggle.setAttribute('aria-pressed', String(state.settings.hideAdult));
    currentSelection.push(toggle);
  }
  const batchToggle = $('batch-toggle');
  batchToggle.hidden = !mainLibraryViews.has(state.view);
  batchToggle.textContent = batchMode ? '退出批量添加' : '批量添加';
  batchToggle.setAttribute('aria-pressed', String(batchMode));
  $('layout-options').hidden = inTags || inSettings;
  $('account-sort-field').hidden = Boolean(state.account) || inCollections;
  $('sync').lastChild.textContent = inCollections ? '同步珍藏册' : '同步收藏';
  $('sync').disabled = inCollections && Boolean(state.collectionProgress?.running);
  const status = $('collection-status');
  status.hidden = !inCollections || !state.collectionProgress;
  status.textContent = state.collectionProgress?.text || '';
  status.classList.toggle('has-error', Boolean(state.collectionProgress?.error));
  $('active-filters').replaceChildren(...currentSelection);
  if (inSettings) $('result-count').textContent = '';
  else if (inTags) {
    resetCovers();
    tagOverview(filterLibrary(state.data, libraryFilters({type: 'all', tags: [], query: ''})).tags);
  } else if (inCollections) {
    const results = visibleCollections(state.collections, libraryFilters());
    $('result-count').textContent = `${count(results.length)} 本珍藏册`;
    renderWorks(results);
  } else {
    const {results, tags} = filterLibrary(state.data, libraryFilters());
    $('result-count').textContent = `${count(results.length)} 件作品`;
    sidebarTags(tags);
    renderWorks(results);
  }
  renderProgress();
}

function showDialog(title, content) {
  const dialog = $('dialog');
  const heading = element('div', 'dialog-heading');
  const label = element('h2', '', title);
  label.id = 'dialog-title';
  heading.append(label, button('', () => dialog.close(), 'icon-button', 'close', '关闭弹窗'));
  dialog.replaceChildren(heading, content);
  if (!dialog.open) dialog.showModal();
}

function showForm(title, submitText, fields, onSubmit) {
  const form = element('form', 'dialog-form');
  const error = element('p', 'field-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const actions = element('div', 'dialog-actions');
  const submit = element('button', 'button primary', submitText);
  submit.type = 'submit';
  actions.append(button('取消', () => $('dialog').close()), submit);
  form.append(...fields, error, actions);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    error.hidden = true;
    submit.disabled = true;
    try {
      await onSubmit(new FormData(form));
      $('dialog').close();
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally { submit.disabled = false; }
  });
  showDialog(title, form);
  form.querySelector('input')?.focus();
}

function field(title, name, value, options = {}) {
  const label = element('label', 'dialog-field');
  const input = element('input', 'input');
  Object.assign(input, {name, value, maxLength: 80, ...options});
  label.append(element('span', '', title), input);
  return label;
}

function accountDialog(account, reauth = false) {
  const fields = [field('账号显示名称', 'name', account?.name || '', {placeholder: '留空使用 Pixiv 昵称'}),
    field('refresh_token', 'token', '', {type: 'password', autocomplete: 'off', spellcheck: false,
      maxLength: 2048, required: !account || reauth, placeholder: account && !reauth ? '留空保留当前认证' : '粘贴该账号的 refresh_token'}),
    element('p', 'muted', '令牌仅保存在当前浏览器中，认证请求直接发给 Pixiv。')];
  showForm(reauth ? '重新认证' : account ? '编辑 Pixiv 账号' : '添加 Pixiv 账号', '保存账号', fields, async values => {
    await send('saveAccount', {id: account?.id, name: values.get('name'), refreshToken: values.get('token')});
    await refresh();
    toast('账号已保存，可以开始同步收藏。');
  });
}

function deleteAccountDialog(account) {
  showForm('删除 Pixiv 账号', '删除账号', [
    element('p', 'muted', `将从此浏览器移除「${account.name}」的认证和收藏关系，已加入本地收藏夹的作品会保留。`)
  ], async () => {
    await send('deleteAccount', {id: account.id});
    await refresh();
    toast('账号已删除。');
  });
}

function folderDialog(folder) {
  const fields = [field('收藏夹名称', 'name', folder?.name || '', {required: true})];
  if (folder) fields.push(button('删除此收藏夹', () => {
    showForm('删除本地收藏夹', '删除收藏夹', [
      element('p', 'muted', `将删除「${folder.name}」及其中的本地归类。Pixiv 上的收藏会保留。`)
    ], async () => {
      await db.removeFolder(folder.id);
      state.view = 'all';
      state.folder = '';
      await refresh();
      toast('收藏夹已删除。');
    });
  }, 'button danger'));
  showForm(folder ? '管理本地收藏夹' : '新建本地收藏夹', '保存收藏夹', fields, async values => {
    const name = String(values.get('name')).trim();
    if (!name) throw new Error('请输入收藏夹名称。');
    const id = folder?.id || crypto.randomUUID();
    await db.put('folders', {id, name});
    await refresh();
    if (!folder) pickView('folder', id);
    toast('收藏夹已保存。');
  });
}

function batchFolderDialog() {
  const keys = [...selectedWorks];
  if (!keys.length) return;
  const label = element('label', 'dialog-field', '本地收藏夹');
  const select = element('select', 'input');
  select.name = 'folder';
  const folders = [...state.data.folders].sort((a, b) => a.name.localeCompare(b.name));
  select.append(...folders.map(folder => new Option(folder.name, folder.id)), new Option('新建收藏夹', ''));
  label.append(select);
  const name = field('收藏夹名称', 'name', '');
  const input = name.querySelector('input');
  const showName = () => {
    name.hidden = Boolean(select.value);
    input.required = !select.value;
  };
  select.addEventListener('change', showName);
  showName();
  showForm(`将 ${count(keys.length)} 件作品加入收藏夹`, '确认添加', [label, name], async values => {
    const folderId = values.get('folder');
    const newName = String(values.get('name')).trim();
    if (!folderId && !newName) throw new Error('请输入收藏夹名称。');
    const folder = await db.addFolderItems(folderId, keys, folderId ? '' : newName);
    selectedWorks.clear();
    await refresh();
    toast(`${count(keys.length)} 件所选作品已归入「${folder.name}」。`);
  });
  if (select.value) select.focus();
}

function workDialog(work) {
  const content = element('div', 'dialog-body');
  const metadata = element('p', 'muted', `${work.author || '作者未知'} · Pixiv ID ${work.id} · 首次同步 ${timestamp(work.firstSeen)}`);
  const related = element('ul', 'relation-list');
  for (const relation of work.relations) {
    const visibility = relation.scope.endsWith('/public') ? '公开' : '私有';
    related.append(element('li', '', `${accountName(relation.account)} · ${visibility} · 收藏时间 ${timestamp(relation.bookmarkedAt)}`));
  }
  const tags = element('div', 'detail-tags');
  for (const tag of work.tags) {
    tags.append(button(`#${tag}`, () => {
      $('dialog').close();
      if (!state.tags.has(tag)) changeTag(tag);
    }, 'mini-tag'));
  }
  const folders = element('section', 'dialog-folders');
  folders.append(element('h3', '', '加入本地收藏夹'));
  const saved = new Set(state.data.items.filter(item => item.work === work.key).map(item => item.folder));
  for (const folder of state.data.folders) {
    const label = element('label', 'folder-check');
    const input = element('input', '');
    input.type = 'checkbox';
    input.checked = saved.has(folder.id);
    input.addEventListener('change', async () => {
      const checked = input.checked;
      input.disabled = true;
      try {
        await db.setItem(folder.id, work.key, checked);
        await refresh();
      } catch (error) {
        input.checked = !checked;
        report(error);
      } finally { input.disabled = false; }
    });
    label.append(input, element('span', '', folder.name));
    folders.append(label);
  }
  if (!state.data.folders.length) folders.append(button('新建收藏夹', () => folderDialog(), 'button', 'plus'));
  const link = element('a', 'button', '在 Pixiv 打开');
  link.href = originalUrl(work);
  bindWorkLink(link);
  link.append(icon('external'));
  content.append(metadata, related, tags, folders, link);
  showDialog(work.title || `作品 #${work.id}`, content);
}

const STATUS = {queued: '排队中', running: '同步中', waiting: '等待重试', done: '已完成', error: '同步失败'};
const activeSync = job => ['queued', 'running', 'waiting'].includes(job.status);
function progressText(job) {
  const steps = `${count(job.pages)} 页 · ${count(job.count)} 条 · ${job.index}/4 类收藏`;
  const status = job.toCheck ? ` · 核对移除记录 ${job.checked}/${job.toCheck}` : '';
  return `${steps}${status}`;
}

function progressBody() {
  const body = element('div', 'dialog-body progress-list');
  body.id = 'progress-body';
  if (!state.progress.length) body.append(element('p', 'muted', '尚无同步任务。'));
  for (const job of state.progress) {
    const row = element('div', 'progress-row');
    row.append(element('strong', '', accountName(job.account)),
      element('span', job.status === 'error' ? 'error-text' : 'muted', STATUS[job.status]),
      element('small', '', progressText(job)));
    if (job.message) row.append(element('p', 'progress-error', job.message));
    if (job.retryAt) row.append(element('small', '', `预计重试 ${timestamp(job.retryAt)}`));
    if (job.finished) row.append(element('small', '', `完成于 ${timestamp(job.finished)}`));
    body.append(row);
  }
  return body;
}

function renderProgress() {
  const active = state.progress.filter(activeSync);
  const issue = state.progress.find(job => job.status === 'error');
  const job = active[0] || issue;
  const banner = $('sync-banner');
  banner.hidden = !job;
  if (job) {
    banner.classList.toggle('has-error', job.status === 'error');
    const title = `${accountName(job.account)} · ${STATUS[job.status]}`;
    const hint = job.message || progressText(job);
    const iconNode = icon(job.status === 'error' ? 'broken' : 'sync');
    if (job.status === 'running') iconNode.classList.add('rotating');
    banner.replaceChildren(iconNode, element('strong', '', title), element('span', '', hint),
      button('查看进度', () => showDialog('同步进度', progressBody()), 'plain'));
  }
  $('progress-body')?.replaceWith(progressBody());
  $('progress-button').classList.toggle('has-progress', Boolean(job));
}

function renderPreferences() {
  const fields = $('preferences').elements;
  fields.theme.value = state.settings.theme;
  fields.hideAdult.checked = state.settings.hideAdult;
  fields.autoSync.checked = state.settings.autoSync;
  fields.interval.value = state.settings.interval;
  const layout = $('layout-options').elements;
  layout.pageSize.value = state.settings.pageSize;
  layout.columns.value = state.settings.columns;
  $('account-sort').value = state.settings.accountSort;
}

async function exportBackup() {
  try {
    const data = await db.exportBackup();
    const blob = new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'});
    const url = URL.createObjectURL(blob);
    const link = element('a');
    link.href = url;
    link.download = 'pixload-backup.json';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (error) { report(error); }
}

async function importBackup(file) {
  if (!file) return;
  const action = $('import-backup');
  action.disabled = true;
  try {
    const backup = parseBackup(await file.text());
    await db.importBackup(backup);
    await refresh();
    toast('已导入本地收藏夹和账号顺序。');
  } catch (error) { report(error); }
  finally { action.disabled = false; }
}

async function updateSettings(value) {
  try {
    await send('settings', {value});
  } catch (error) {
    renderPreferences();
    report(error);
  }
}

let refreshVersion = 0;
async function refresh() {
  const id = ++refreshVersion;
  const data = await db.library();
  if (id !== refreshVersion) return;
  state.data = data;
  if (state.account && !data.accounts.some(account => account.id === state.account)
    && !(state.view === 'collections' && state.collections.some(snapshot => snapshot.owner.id === state.account))) state.account = '';
  if (state.folder && !data.folders.some(folder => folder.id === state.folder)) {
    state.view = 'all';
    state.folder = '';
  }
  render();
}

function bindPageJumps() {
  const buttons = $('scroll-jumps');
  const topButton = $('back-to-top');
  const bottomButton = $('go-to-bottom');
  const scroller = document.scrollingElement;
  topButton.prepend(icon('up'));
  bottomButton.prepend(icon('down'));
  const updateJumps = () => {
    const end = scroller.scrollHeight - scroller.clientHeight;
    buttons.hidden = end <= 1;
    topButton.disabled = scroller.scrollTop <= 1;
    bottomButton.disabled = end - scroller.scrollTop <= 1;
  };
  window.addEventListener('scroll', updateJumps, {passive: true});
  window.addEventListener('resize', updateJumps);
  new ResizeObserver(updateJumps).observe(document.body);
  updateJumps();
  const jump = toBottom => {
    const focusTarget = toBottom ? $('pager') : $('page-title');
    if (!focusTarget.hidden && (!toBottom || !$('browser').hidden)) {
      focusTarget.tabIndex = -1;
      focusTarget.focus({preventScroll: true});
    }
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({top: toBottom ? scroller.scrollHeight : 0, behavior: reduceMotion ? 'auto' : 'smooth'});
  };
  topButton.addEventListener('click', () => jump(false));
  bottomButton.addEventListener('click', () => jump(true));
}

function bind() {
  $('home').addEventListener('click', () => {
    state.account = '';
    state.scope = $('scope').value = 'public';
    state.sort = $('sort').value = 'new';
    $('sidebar-tag-search').value = $('tag-query').value = '';
    pickView('artworks', '', true);
  });
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  document.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey
      || event.ctrlKey || event.metaKey || event.shiftKey || $('dialog').open || $('browser').hidden || $('pager').hidden) return;
    const focused = document.activeElement;
    if (focused?.isContentEditable || focused?.closest('input, textarea, select')) return;
    const control = $(event.key === 'ArrowLeft' ? 'previous-page' : 'next-page');
    if (!control || control.disabled) return;
    event.preventDefault();
    control.click();
  });
  const topbar = document.querySelector('.topbar');
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--topbar-height', `${topbar.offsetHeight + 8}px`);
  }).observe(topbar);
  window.addEventListener('pageshow', event => {
    if (event.persisted && history.state?.pixloadReturn) history.replaceState(null, '');
  });
  bindPageJumps();
  $('batch-toggle').addEventListener('click', () => {
    batchMode = !batchMode;
    selectedWorks.clear();
    batchKeys = [];
    render();
  });
  for (const [id, glyph] of Object.entries({'new-folder': 'plus', 'progress-button': 'activity',
    'search-icon': 'search', 'tag-search-icon': 'search', sync: 'sync', 'settings-nav': 'settings', 'add-account': 'plus'})) {
    $(id).append(icon(glyph));
  }
  $('sync').append('同步收藏');
  $('settings-nav').append('账号与设置');
  $('add-account').append('添加账号');
  $('new-folder').addEventListener('click', () => folderDialog());
  $('batch-page').addEventListener('click', () => {
    for (const input of $('grid').querySelectorAll('.work-checkbox')) selectedWorks.add(input.value);
    updateBatchSelection();
  });
  $('batch-all').addEventListener('click', () => {
    for (const key of batchKeys) selectedWorks.add(key);
    updateBatchSelection();
  });
  $('batch-clear').addEventListener('click', () => {
    selectedWorks.clear();
    updateBatchSelection();
  });
  $('batch-add').addEventListener('click', batchFolderDialog);
  $('settings-nav').addEventListener('click', () => pickView('settings'));
  $('add-account').addEventListener('click', () => accountDialog());
  $('export-backup').addEventListener('click', exportBackup);
  $('import-backup').addEventListener('click', () => $('backup-file').click());
  $('backup-file').addEventListener('change', event => {
    const file = event.target.files[0];
    event.target.value = '';
    importBackup(file);
  });
  $('progress-button').addEventListener('click', () => showDialog('同步进度', progressBody()));
  $('sync').addEventListener('click', async () => {
    if (state.view === 'collections') {
      try {
        if (await chrome.permissions.request(COLLECTION_ORIGIN)) await send('syncCollections');
      } catch (error) { report(error); }
      return;
    }
    if (!state.data.accounts.length) return accountDialog();
    try {
      await send('sync', {account: state.view === 'settings' ? '' : state.account});
      toast('已请求同步收藏。');
    } catch (error) { report(error); }
  });
  $('theme').addEventListener('click', () => {
    const dark = state.settings.theme === 'dark' || (state.settings.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    updateSettings({theme: dark ? 'light' : 'dark'});
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  $('clear-tags').addEventListener('click', () => { state.tags.clear(); state.page = 1; render(); });
  const filtersChanged = () => {
    state.page = 1;
    state.tagLimit = 120;
    render();
  };
  for (const [id, key] of Object.entries({'account-filter': 'account', scope: 'scope', sort: 'sort'})) {
    $(id).addEventListener('change', event => { state[key] = event.target.value; filtersChanged(); });
  }
  let searchTimer;
  $('query').addEventListener('input', event => {
    state.query = event.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(filtersChanged, 120);
  });
  $('sidebar-tag-search').addEventListener('input', () => { state.sideTagLimit = 75; render(); });
  $('tag-query').addEventListener('input', filtersChanged);
  $('preferences').addEventListener('submit', async event => {
    event.preventDefault();
    const fields = event.currentTarget.elements;
    await updateSettings({theme: fields.theme.value, hideAdult: fields.hideAdult.checked,
      interval: Number(fields.interval.value), autoSync: fields.autoSync.checked});
  });
  const layout = $('layout-options');
  const {pageSize, columns} = layout.elements;
  pageSize.max = LAYOUT_LIMITS.pageSize;
  columns.append(new Option('自动', '0'));
  for (let value = 1; value <= LAYOUT_LIMITS.columns; value++) columns.append(new Option(`${value} 列`, value));
  const savePageSize = () => {
    if (pageSize.reportValidity() && pageSize.valueAsNumber !== state.settings.pageSize) {
      updateSettings({pageSize: pageSize.valueAsNumber});
    }
  };
  pageSize.addEventListener('change', savePageSize);
  columns.addEventListener('change', () => updateSettings({columns: Number(columns.value)}));
  $('account-sort').addEventListener('change', event => updateSettings({accountSort: event.target.value}));
  layout.addEventListener('submit', event => {
    event.preventDefault();
    savePageSize();
  });
  let refreshTimer;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.collectionLibrary || changes.collectionProgress) {
      if (changes.collectionLibrary) state.collections = changes.collectionLibrary.newValue || [];
      if (changes.collectionProgress) state.collectionProgress = changes.collectionProgress.newValue;
      if (state.view === 'collections') render();
    }
    if (changes.settings) {
      const updated = {...DEFAULTS, ...changes.settings.newValue};
      if (state.settings.hideAdult !== updated.hideAdult) {
        state.page = 1;
        state.tags.clear();
      } else if (state.settings.accountSort !== updated.accountSort) {
        state.page = 1;
      } else if (state.settings.pageSize !== updated.pageSize) {
        state.page = Math.floor((state.page - 1) * state.settings.pageSize / updated.pageSize) + 1;
      }
      state.settings = updated;
      renderPreferences();
      render();
    }
    if (!changes.progress) return;
    state.progress = changes.progress.newValue;
    renderProgress();
    if (!state.progress.some(activeSync)) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
      refresh().catch(report);
    } else if (!refreshTimer) {
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        refresh().catch(report);
      }, 3000);
    }
  });
}

async function start() {
  bind();
  const {settings, progress, collectionLibrary, collectionProgress} = await chrome.storage.local.get([
    'settings', 'progress', 'collectionLibrary', 'collectionProgress'
  ]);
  state.settings = {...DEFAULTS, ...settings};
  state.progress = progress || [];
  state.collections = collectionLibrary || [];
  state.collectionProgress = collectionProgress;
  const saved = history.state?.pixloadReturn;
  if (saved) {
    history.replaceState(null, '');
    const {view, folder, account, scope, query, sort, page, tags, selected} = saved;
    Object.assign(state, {view, folder, account, scope, query, sort, page, tags: new Set(tags)});
    $('scope').value = scope;
    $('query').value = query;
    $('sort').value = sort;
    batchMode = saved.batchMode;
    for (const key of selected) selectedWorks.add(key);
  }
  renderPreferences();
  await refresh();
  if (saved) window.scrollTo(0, saved.scroll);
  await send('ping');
}

start().catch(report);
