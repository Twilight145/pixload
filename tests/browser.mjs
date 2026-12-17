import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, readFile, realpath, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, basename} from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const path = fileURLToPath(new URL('../', import.meta.url));
const executable = process.argv[2];
if (!executable) throw new Error('Usage: node tests/browser.mjs <chrome-or-edge-executable> [screenshot-file]');
const tempRoot = await realpath(tmpdir());
const profile = await mkdtemp(join(tempRoot, 'pixload-test-'));
const browser = spawn(executable, [
  '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--remote-debugging-port=0', '--enable-unsafe-extension-debugging', '--window-size=1440,1000',
  `--user-data-dir=${profile}`, 'about:blank'
], {windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']});
let logs = '';
browser.stderr.on('data', chunk => { logs = (logs + chunk).slice(-6000); });
const exit = once(browser, 'exit');
exit.catch(() => {});

async function until(check, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await wait(125);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

let ws;
try {
  const [port, suffix] = await until(async () => {
    // Edge can hand off to another process before the debugging port is ready.
    if (browser.exitCode) throw new Error(logs || `Browser exited ${browser.exitCode}`);
    try { return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }, 'browser debugger');
  ws = new WebSocket(`ws://127.0.0.1:${port}${suffix}`);
  await once(ws, 'open', {signal: AbortSignal.timeout(10000)});
  let id = 0;
  const pending = new Map();
  const handlers = [];
  const errors = [];
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } else {
      for (const handle of handlers) Promise.resolve(handle(message)).catch(error => errors.push(error));
    }
  });
  function cdp(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const messageId = ++id;
      const timer = setTimeout(() => { pending.delete(messageId); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
      pending.set(messageId, message => {
        clearTimeout(timer);
        if (message.error) reject(new Error(`${method}: ${message.error.message}`));
        else resolve(message.result);
      });
      ws.send(JSON.stringify({id: messageId, method, params, sessionId}));
    });
  }
  async function evaluate(session, expression) {
    const result = await cdp('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, session);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  const {product} = await cdp('Browser.getVersion');
  const {id: extensionId} = await cdp('Extensions.loadUnpacked', {path});
  const extension = `chrome-extension://${extensionId}`;
  const workers = async () => (await cdp('Target.getTargets')).targetInfos
    .find(target => target.type === 'service_worker' && target.url === extension + '/src/worker.js');
  const worker = await until(workers, 'MV3 service worker');
  const {sessionId: background} = await cdp('Target.attachToTarget', {targetId: worker.targetId, flatten: true});

  const png = await readFile(join(path, 'icons', '128.png'));
  await until(async () => (await evaluate(background, 'globalThis.chrome?.declarativeNetRequest?.getDynamicRules()'))
    ?.some(rule => rule.condition.initiatorDomains.includes(extensionId)), 'scoped Pixiv image rule');
  const installMock = () => {
    const fixture = globalThis.fixture = {calls: [], secondSync: false, limited: false};
    const artwork = (id, title, tags, options = {}) => ({
      id, title, type: 'illust', user: {name: '测试绘师'}, tags: tags.map(name => ({name})),
      x_restrict: 0, image_urls: {medium: `https://i.pximg.net/test/${id}.png`}, ...options
    });
    const shared = artwork(100, '蓝色森林', ['Zebra', '森林'], {create_date: '2020-03-01T12:00:00Z'});
    const removed = artwork(99, '日落', ['日落'], {create_date: '2025-03-01T12:00:00Z'});
    const adult = artwork(102, '成人作品', ['R-18G'], {x_restrict: 2});
    const novel = artwork(100, '鲸的信', ['小说'], {image_urls: {medium: 'https://i.pximg.net/test/novel-100.png'}});
    const manga = artwork(104, '四格漫画', ['天空'], {type: 'manga'});
    globalThis.fetch = async (address, request) => {
      const url = new URL(address);
      fixture.calls.push({path: url.pathname, starts: Date.now(), query: Object.fromEntries(url.searchParams)});
      if (url.origin === 'https://www.pixiv.net') {
        if (request.credentials !== 'include') return new Response('', {status: 401});
        if (url.pathname === '/ajax/user/self') return Response.json({userData: fixture.loggedOut ? null : {id: '1', name: '一号'}});
        if (url.pathname.startsWith('/ajax/collection/')) return Response.json({body: {thumbnails: {
          collection: [{id: url.pathname.split('/').pop(), xRestrict: 0}],
          illust: [{url: 'https://i.pximg.net/safe-cover.jpg', xRestrict: 0}]
        }}});
        const scope = url.searchParams.get('rest');
        const offset = Number(url.searchParams.get('offset'));
        const shared = {id: '34561045653785515997', title: '松林珍藏册', userName: '测试绘师', xRestrict: 0,
          thumbnailImageUrl: 'https://embed.pixiv.net/next/collection/34561045653785515997/abcd/0/288x288/thumbnail'};
        const entries = url.pathname.includes('/user/1/')
          ? scope === 'hide' ? [{id: '34561045653785515999', title: '私密珍藏册', xRestrict: 0}]
            : offset ? [{id: '34561045653785515998', title: '第二页珍藏册', thumbnailImageUrl: shared.thumbnailImageUrl.replace('abcd', 'broken'), xRestrict: 0}] : [shared]
          : [shared];
        return Response.json({error: false, body: {works: entries.map(({id}) => ({id})),
          total: url.pathname.includes('/user/1/') && scope === 'show' ? 2 : 1, thumbnails: {collection: entries}}});
      }
      if (url.href === 'https://oauth.secure.pixiv.net/auth/token') {
        const token = request.body.get('refresh_token');
        const userId = {'test-one': 1, 'test-two': 2, 'renew-one': 1}[token];
        if (!userId || !request.headers['X-Client-Hash'] || request.method !== 'POST') return new Response('', {status: 400});
        return Response.json({response: {user: {id: userId, name: `账号 ${userId}`},
          access_token: `access-${userId}`, expires_in: 3600, refresh_token: token}});
      }
      if (url.origin !== 'https://app-api.pixiv.net') return new Response('', {status: 403});
      if (url.pathname === '/v1/illust/detail' && url.searchParams.get('illust_id') === '99') {
        return Response.json({error: {}}, {status: 404});
      }
      const userId = url.searchParams.get('user_id');
      if (request.headers.Authorization !== `Bearer access-${userId}`) return new Response('', {status: 401});
      const visibility = url.searchParams.get('restrict');
      if (url.pathname === '/v1/user/bookmarks/illust') {
        const next = url.searchParams.has('max_bookmark_id');
        if (visibility === 'public' && userId === '1' && !fixture.limited) {
          fixture.limited = true;
          return new Response('', {status: 429, headers: {'Retry-After': '1'}});
        }
        const entries = userId === '1' && visibility === 'public'
          ? (fixture.secondSync ? [shared, adult] : next ? [removed, adult] : [shared])
          : userId === '2' && visibility === 'private' ? [shared, manga] : [];
        return Response.json({illusts: entries, next_url: userId === '1' && visibility === 'public' && !next && !fixture.secondSync ?
          '/v1/user/bookmarks/illust?user_id=1&restrict=public&max_bookmark_id=50' : null});
      }
      if (url.pathname !== '/v1/user/bookmarks/novel') return new Response('', {status: 400});
      return Response.json({novels: userId === '1' && visibility === 'private' ? [novel] : [], next_url: null});
    };
  };
  await evaluate(background, `(${installMock})()`);
  const coverRequests = [];
  handlers.push(async message => {
    if (message.method !== 'Fetch.requestPaused') return;
    const {params: {requestId, request}, sessionId} = message;
    if (new URL(request.url).hostname === 'www.pixiv.net') {
      await cdp('Fetch.fulfillRequest', {requestId, responseCode: 200,
        responseHeaders: [{name: 'Content-Type', value: 'text/html'}],
        body: Buffer.from('<!doctype html><title>Mock Pixiv work</title>').toString('base64')}, sessionId);
      return;
    }
    if (request.url.includes('/broken/')) {
      await cdp('Fetch.fulfillRequest', {requestId, responseCode: 400}, sessionId);
      return;
    }
    coverRequests.push(request);
    await cdp('Fetch.fulfillRequest', {requestId, responseCode: 200,
      responseHeaders: [{name: 'Content-Type', value: 'image/png'}], body: png.toString('base64')}, sessionId);
  });
  const {targetId} = await cdp('Target.createTarget', {url: 'about:blank'});
  const {sessionId: page} = await cdp('Target.attachToTarget', {targetId, flatten: true});
  await cdp('Runtime.enable', {}, page);
  handlers.push(message => {
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails);
  });
  await cdp('Fetch.enable', {patterns: [{urlPattern: 'https://i.pximg.net/*'},
    {urlPattern: 'https://embed.pixiv.net/*'}]}, page);
  await cdp('Page.navigate', {url: extension + '/index.html'}, page);
  const pageEval = script => evaluate(page, script);
  const check = async (script, label, timeout) => until(async () => {
    if (errors.length) throw new Error(JSON.stringify(errors));
    return pageEval(script);
  }, label, timeout);
  const click = text => pageEval(`[...document.querySelectorAll('button')].find(node => node.textContent.trim() === ${JSON.stringify(text)}).click()`);
  async function pressWork(selector, modifiers = 0) {
    const {x, y, url} = await pageEval(`(() => {
      const link = document.querySelector(${JSON.stringify(selector)});
      link.scrollIntoView({block: 'center'});
      const box = link.getBoundingClientRect();
      return {x: box.x + box.width / 2, y: box.y + box.height / 2, url: link.href};
    })()`);
    const mouse = {x, y, button: 'left', clickCount: 1, modifiers};
    await cdp('Input.dispatchMouseEvent', {...mouse, type: 'mousePressed'}, page);
    await cdp('Input.dispatchMouseEvent', {...mouse, type: 'mouseReleased'}, page);
    return url;
  }
  async function clickWorkInNewTab(selector, modifiers = 0) {
    const source = await pageEval('chrome.tabs.getCurrent()');
    const windows = await pageEval('chrome.windows.getAll().then(result => result.map(window => window.id).sort())');
    await pageEval(`(() => {
      globalThis.originalCreateTab = chrome.tabs.create;
      globalThis.openedWorkTab = null;
      chrome.tabs.create = async options => {
        globalThis.openedWorkUrl = options.url;
        const tab = await originalCreateTab({...options, url: 'about:blank'});
        globalThis.openedWorkTab = tab.id;
        return tab;
      };
    })()`);
    try {
      const url = await pressWork(selector, modifiers);
      const id = await check('globalThis.openedWorkTab', 'new work tab');
      const item = await pageEval(`chrome.tabs.get(${id})`);
      assert.equal(await pageEval('globalThis.openedWorkUrl'), url);
      assert.equal(item.windowId, source.windowId);
      assert.equal(item.openerTabId, source.id);
      assert.ok(item.active);
      assert.deepEqual(await pageEval('chrome.windows.getAll().then(result => result.map(window => window.id).sort())'), windows);
      assert.equal(await pageEval('location.href'), extension + '/index.html');
      await pageEval(`chrome.tabs.remove(${id})`);
    } finally { await pageEval('chrome.tabs.create = originalCreateTab'); }
  }
  const dialogSave = async (name, token) => {
    await pageEval(`(() => { const form = document.querySelector('dialog form'); form.elements.name.value = ${JSON.stringify(name)};
      if (form.elements.token) form.elements.token.value = ${JSON.stringify(token)}; form.requestSubmit(); })()`);
    await check(`(() => { const error = document.querySelector('dialog [role=alert]:not([hidden])');
      if (error) throw new Error(error.textContent); return !document.getElementById('dialog').open; })()`, 'dialog save', 25000);
  };
  const artworkHome = `document.querySelector('#library-nav [aria-current=page]')?.textContent === '插画＋漫画'`;
  const select = (id, value) => pageEval(`(() => { const field = document.getElementById('${id}'); field.value = '${value}';
      field.dispatchEvent(new Event('change')); })()`);
  await check(`document.querySelectorAll("#library-nav button").length === 8 && (${artworkHome})`, 'combined artwork view selected at startup');
  await click('添加 Pixiv 账号');
  await dialogSave('一号', 'test-one');
  await click('账号与设置');
  await click('添加账号');
  await dialogSave('二号', 'test-two');
  await click('重新认证');
  await dialogSave('一号', 'renew-one');
  await click('同步收藏');
  await check(`chrome.storage.local.get('progress').then(({progress}) => progress?.length === 2 && progress.every(job => job.status === 'done'))`, 'first sync', 55000);
  await click('插画＋漫画');
  await check('document.querySelectorAll(".work-card").length === 3 && document.querySelector(".r18-toggle").getAttribute("aria-pressed") === "false"', 'R18 visible by default');
  await click('隐藏R18');
  await check('document.querySelectorAll(".work-card").length === 2 && document.querySelector(".r18-toggle").getAttribute("aria-pressed") === "true"', 'hide R18');
  assert.equal(await pageEval('document.getElementById("scope").value'), 'public');
  assert.equal(await pageEval('document.querySelectorAll(".work-card").length'), 2);
  await select('scope', '');
  assert.equal(await pageEval('document.querySelectorAll(".work-card").length'), 3);
  assert.equal(await pageEval('document.getElementById("batch-toggle").hidden'), false);
  await click('插画');
  assert.equal(await pageEval('document.querySelectorAll(".work-card").length'), 2);
  await click('漫画');
  assert.equal(await pageEval('document.querySelector(".work-title").textContent'), '四格漫画');
  await click('小说');
  assert.equal(await pageEval('document.querySelector(".work-title").textContent'), '鲸的信');
  await click('全部作品');
  await check('document.querySelectorAll(".work-card").length === 4', 'merged library and hidden R18');
  const compactTitle = `(() => {
    const parts = ['page-title', 'result-count', 'page-description'].map(id => document.getElementById(id));
    const boxes = parts.map(part => part.getBoundingClientRect());
    return parts.every(part => parseFloat(getComputedStyle(part).fontSize) <= 15)
      && boxes.every(box => Math.abs(box.bottom - boxes[0].bottom) < 5)
      && boxes[0].left < boxes[1].left && boxes[1].left < boxes[2].left;
  })()`;
  assert.ok(await pageEval(compactTitle));
  assert.equal(await pageEval('document.querySelector(".title-row").offsetHeight'), 50);
  await cdp('Emulation.setDeviceMetricsOverride', {width: 390, height: 760, deviceScaleFactor: 1, mobile: false}, page);
  await check('window.innerWidth === 390', 'narrow viewport');
  const narrow = await pageEval(`({compact: ${compactTitle}, content: document.documentElement.scrollWidth,
    viewport: document.documentElement.clientWidth})`);
  assert.deepEqual(narrow, {compact: true, content: narrow.viewport, viewport: narrow.viewport});
  await cdp('Emulation.clearDeviceMetricsOverride', {}, page);
  await clickWorkInNewTab('.work-title');
  await check('document.querySelectorAll(".work-card").length === 4', 'list retained after a normal click');
  await pageEval(`document.querySelector('.card-menu').click()`);
  await clickWorkInNewTab('#dialog a');
  await pageEval('document.getElementById("dialog").close()');
  assert.ok(await pageEval('document.getElementById("back-to-top").disabled'));
  assert.ok(await pageEval('document.getElementById("batch-toggle").parentElement === document.getElementById("sync").parentElement'));
  await pageEval(`document.querySelector('.workspace').style.minHeight = '180vh'`);
  await check('!document.getElementById("scroll-jumps").hidden && !document.getElementById("go-to-bottom").disabled', 'scroll controls visible from the top');
  await click('跳到底部');
  await check('document.getElementById("go-to-bottom").disabled && window.scrollY > 0', 'jump to page bottom');
  assert.ok(await pageEval(`(() => {
    const header = document.querySelector('.topbar').getBoundingClientRect();
    const tabs = document.getElementById('library-nav').getBoundingClientRect();
    return Math.abs(header.top) < 1 && tabs.top >= 0 && tabs.bottom <= header.bottom;
  })()`));
  await click('回到顶部');
  await check('window.scrollY === 0 && document.getElementById("back-to-top").disabled', 'return to top');
  await pageEval(`document.querySelector('.workspace').style.removeProperty('min-height')`);
  await check('document.querySelectorAll(".work-cover.loaded").length >= 4', 'cover loading');
  assert.equal(await pageEval(`[...document.querySelectorAll('.work-card')].filter(card => card.innerText.includes('蓝色森林')).length`), 1);
  const sharedCollectors = () => pageEval(`[...document.querySelectorAll('.work-card')]
    .find(card => card.querySelector('.work-title').textContent === '蓝色森林')?.querySelector('.card-accounts').textContent`);
  assert.equal(await sharedCollectors(), '一号 & 二号');
  const {calls, limited} = await evaluate(background, 'fixture');
  assert.equal(calls.filter(call => call.query.max_bookmark_id === '50').length, 1);
  assert.ok(limited);
  assert.ok(coverRequests.length >= 4);
  assert.ok(calls.slice(1).every((call, index) => call.starts - calls[index].starts >= 975));


  const cards = () => pageEval(`[...document.querySelectorAll('.work-title')].map(node => node.textContent)`);
  const firstAccount = name => `document.querySelector('.account-name strong')?.textContent === '${name}'`;
  await click('账号与设置');
  await check(firstAccount('一号'), 'initial account order');
  await pageEval(`document.getElementById('order-2--1').click()`);
  await check(firstAccount('二号'), 'account move up');
  await cdp('Page.reload', {}, page);
  await check(`(${artworkHome}) && document.querySelectorAll('.work-card').length === 2`, 'combined artwork view after reload');
  await select('scope', '');
  await click('全部作品');
  await check(`[...document.querySelectorAll('.work-title')].slice(0, 2).map(node => node.textContent).join('|') === '蓝色森林|四格漫画'`, 'persisted account priority in merged library');
  assert.equal(await sharedCollectors(), '二号 & 一号');
  await click('账号与设置');
  await check(firstAccount('二号'), 'persisted settings order');
  await pageEval(`document.getElementById('order-2-1').click()`);
  await check(firstAccount('一号'), 'account move down');
  await click('全部作品');
  await select('account-sort', 'interleave');
  await check(`[...document.querySelectorAll('.work-title')].slice(0, 2).map(node => node.textContent).join('|') === '蓝色森林|四格漫画'`, 'round robin with shared first result');
  await select('account-sort', 'priority');
  await check(`document.querySelectorAll('.work-title')[3]?.textContent === '四格漫画'`, 'account priority restored');
  assert.ok(await pageEval(`document.querySelector('.selection-bar').contains(document.getElementById('library-nav'))
    && getComputedStyle(document.getElementById('library-nav')).flexDirection === 'row'`));
  await select('scope', 'public');
  assert.equal(await sharedCollectors(), '一号 & 二号');
  await select('account-filter', '1');
  assert.equal(await sharedCollectors(), '一号');
  assert.deepEqual(await cards(), ['蓝色森林', '日落']);
  await select('sort', 'old');
  assert.deepEqual(await cards(), ['日落', '蓝色森林']);
  await select('sort', 'new');
  await select('scope', '');
  await select('account-filter', '2');
  assert.equal(await pageEval('document.querySelectorAll(".work-card").length'), 2);
  await select('account-filter', '');
  const setLayout = (name, value) => pageEval(`(() => {
    const field = document.getElementById('layout-options').elements[${JSON.stringify(name)}];
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('change'));
  })()`);
  const currentPage = page => `document.querySelector('.page-number[aria-current="page"]')?.textContent === '${page}'`;
  await setLayout('pageSize', '1');
  await setLayout('columns', '3');
  await check(`document.querySelectorAll('.work-card').length === 1
    && getComputedStyle(document.getElementById('grid')).gridTemplateColumns.split(' ').length === 3`, 'custom page size and columns');
  assert.equal(await pageEval('document.querySelectorAll(".page-number").length'), 4);
  assert.ok(await pageEval(`document.querySelector('[aria-label="跳到第一页"]').disabled`));
  const arrow = async key => {
    const options = {key, code: key, windowsVirtualKeyCode: key === 'ArrowLeft' ? 37 : 39};
    await cdp('Input.dispatchKeyEvent', {type: 'rawKeyDown', ...options}, page);
    await cdp('Input.dispatchKeyEvent', {type: 'keyUp', ...options}, page);
  };
  await arrow('ArrowLeft');
  assert.ok(await pageEval(currentPage(1)));
  await arrow('ArrowRight');
  assert.ok(await pageEval(currentPage(2)));
  await pageEval(`document.getElementById('query').focus()`);
  await arrow('ArrowLeft');
  assert.ok(await pageEval(currentPage(2)));
  await pageEval(`document.getElementById('query').blur(); document.getElementById('progress-button').click()`);
  await arrow('ArrowRight');
  assert.ok(await pageEval(currentPage(2)));
  await pageEval(`document.getElementById('dialog').close()`);
  await arrow('ArrowLeft');
  assert.ok(await pageEval(currentPage(1)));
  await click('末页');
  assert.ok(await pageEval(currentPage(4)));
  await arrow('ArrowRight');
  assert.ok(await pageEval(currentPage(4)));
  await click('上一页');
  assert.ok(await pageEval(currentPage(3)));
  await click('首页');
  assert.ok(await pageEval(currentPage(1)));
  await pageEval(`document.querySelector('.page-number[title="第 2 页"]').click()`);
  assert.ok(await pageEval(currentPage(2)));
  await pageEval(`(() => {
    const form = document.querySelector('.page-jump');
    form.querySelector('input').value = '3';
    form.requestSubmit();
  })()`);
  assert.ok(await pageEval(currentPage(3)));
  await setLayout('pageSize', '2');
  await check(currentPage(2), 'page size change retains current result range');
  await cdp('Page.reload', {}, page);
  await check(`document.querySelectorAll('.work-card').length === 2
    && document.querySelector('#layout-options [name=pageSize]').value === '2'
    && document.querySelector('#layout-options [name=columns]').value === '3'`, 'persistent layout settings');
  await select('scope', '');
  await click('全部作品');
  await setLayout('pageSize', '36');
  await setLayout('columns', '0');
  await check('document.querySelectorAll(".work-card").length === 4 && document.getElementById("pager").hidden', 'one-page library');
  await setLayout('pageSize', '2');
  await check('document.querySelectorAll(".work-card").length === 2', 'two cards for batch selection');
  await pageEval(`document.querySelector('.workspace').style.minHeight = '180vh'`);
  await check('!document.getElementById("scroll-jumps").hidden', 'scroll controls with pagination');
  await click('跳到底部');
  await check('document.activeElement.id === "pager" && document.getElementById("go-to-bottom").disabled', 'keyboard focus at pagination');
  await click('回到顶部');
  await check('window.scrollY === 0', 'return from pagination');
  await pageEval(`document.querySelector('.workspace').style.removeProperty('min-height')`);
  await click('批量添加');
  await pageEval(`document.querySelector('.batch-card .work-checkbox').click()`);
  await click('下一页');
  assert.equal(await pageEval('document.getElementById("batch-count").textContent'), '已选 1 件');
  for (const modifier of [0, 8]) {
    await clickWorkInNewTab('.batch-card .cover', modifier);
    assert.ok(await pageEval(`document.getElementById('batch-count').textContent === '已选 1 件' && (${currentPage(2)})`));
  }
  await click('全选本页');
  assert.equal(await pageEval('document.getElementById("batch-count").textContent'), '已选 3 件');
  await click('加入收藏夹');
  await dialogSave('批量测试', '');
  await click('批量测试');
  assert.equal(await pageEval('document.getElementById("result-count").textContent'), '3 件作品');
  await click('全部作品');
  await click('批量添加');
  await click('全选当前结果');
  assert.equal(await pageEval('document.getElementById("batch-count").textContent'), '已选 4 件');
  await click('加入收藏夹');
  await click('确认添加');
  await check('!document.getElementById("dialog").open', 'bulk-add to an existing folder');
  await click('批量测试');
  assert.equal(await pageEval('document.getElementById("result-count").textContent'), '4 件作品');
  await click('管理收藏夹');
  await click('删除此收藏夹');
  await click('删除收藏夹');
  await check('!document.getElementById("dialog").open && !document.querySelector(".folder-target")', 'remove test folder');
  await setLayout('pageSize', '36');
  await check('document.querySelectorAll(".work-card").length === 4', 'reset pagination');
  await click('标签总览');
  await check(`[...document.querySelectorAll('.tag-tile')].some(tile => tile.textContent === '#Zebra1')`, 'tag after C with deduplicated count');
  await pageEval(`[...document.querySelectorAll('.tag-tile')].find(tile => tile.textContent === '#Zebra1').click()`);
  assert.equal(await pageEval('document.querySelectorAll(".work-card").length'), 1);
  await pageEval(`[...document.querySelectorAll('.tag-row')].find(tile => tile.firstChild.textContent === '#森林').click()`);
  assert.equal(await pageEval('document.querySelectorAll(".filter-pill").length'), 2);
  assert.equal(await pageEval('document.querySelectorAll(".work-card").length'), 1);
  await pageEval('document.getElementById("new-folder").click()');
  await dialogSave('本地分组', '');
  await click('全部作品');
  await pageEval(`(() => {
    const card = document.querySelector('.work-card');
    const folder = document.querySelector('.folder-target');
    const dataTransfer = new DataTransfer();
    card.dispatchEvent(new DragEvent('dragstart', {dataTransfer, bubbles: true}));
    folder.dispatchEvent(new DragEvent('drop', {dataTransfer, bubbles: true, cancelable: true}));
  })()`);
  await check('document.getElementById("toast").textContent.includes("已添加")', 'drag to folder');
  await click('本地分组');
  assert.equal(await pageEval('document.querySelectorAll(".work-card").length'), 1);
  await click('账号与设置');
  await pageEval(`document.getElementById('order-2--1').click()`);
  await check(firstAccount('二号'), 'backup of reordered accounts');
  await cdp('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath: profile});
  await click('导出 JSON');
  const backupFile = join(profile, 'pixload-backup.json');
  const backupText = await until(async () => {
    try { return await readFile(backupFile, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }, 'backup download');
  const backup = JSON.parse(backupText);
  assert.deepEqual(backup.accountOrder, ['2', '1']);
  assert.equal(backup.folders[0].name, '本地分组');
  assert.equal(backup.works.length, 1);
  assert.equal(backup.items.length, 1);
  assert.doesNotMatch(backupText, /refreshToken|accessToken|renew-one/);
  await pageEval(`document.getElementById('order-2-1').click()`);
  await check(firstAccount('一号'), 'restore test order');
  await click('全部作品');
  await click('隐藏R18');
  await check('document.querySelectorAll(".work-card").length === 5', 'R18 on');
  await check('document.querySelector(".r18-toggle").getAttribute("aria-pressed") === "false"', 'R18 visible and unhighlighted');
  await click('隐藏R18');
  await check('document.querySelectorAll(".work-card").length === 4', 'R18 off');
  const originalFinish = await pageEval(`chrome.storage.local.get('progress').then(({progress}) => Math.max(...progress.map(job => job.finished)))`);
  await evaluate(background, 'fixture.secondSync = true');
  await click('同步收藏');
  await check(`chrome.storage.local.get('progress').then(({progress}) => progress?.length === 2
    && progress.every(job => job.status === 'done' && job.finished > ${originalFinish}))`, 'follow-up sync', 55000);
  await click('失效作品');
  await check(`document.querySelectorAll('.work-card').length === 1 && document.getElementById('grid').innerText.includes('日落')`, 'retained unavailable artwork');
  await check('document.querySelectorAll(".work-cover.loaded").length === 1', 'cached invalid cover');
  await cdp('Page.reload', {}, page);
  await check(`(${artworkHome}) && document.querySelectorAll('.work-card').length === 1`, 'persistent artworks after reload');
  await select('scope', '');
  await click('全部作品');
  await check('document.querySelectorAll(".work-card").length === 3', 'persistent IndexedDB after reload');
  await check('document.querySelectorAll(".work-cover.loaded").length === 3', 'persistent covers after reload');
  if (process.argv[3]) {
    const screenshot = await cdp('Page.captureScreenshot', {format: 'png'}, page);
    await writeFile(process.argv[3], Buffer.from(screenshot.data, 'base64'));
  }
  await click('本地分组');
  await click('管理收藏夹');
  await dialogSave('重命名分组', '');
  assert.equal(await pageEval('document.getElementById("page-title").textContent'), '重命名分组');
  await click('管理收藏夹');
  await click('删除此收藏夹');
  await click('删除收藏夹');
  await check(`!document.getElementById('dialog').open && !document.querySelector('.folder-target')
    && document.querySelectorAll('.work-card').length === 3`, 'folder removal preserves bookmarks');
  await click('账号与设置');
  for (const name of ['一号', '二号']) {
    await pageEval(`document.querySelector('[aria-label="删除账号 ${name}"]').click()`);
    await click('删除账号');
    await check('!document.getElementById("dialog").open', 'remove mock account before migration');
  }
  await cdp('DOM.enable', {}, page);
  const {root} = await cdp('DOM.getDocument', {}, page);
  const {nodeId} = await cdp('DOM.querySelector', {nodeId: root.nodeId, selector: '#backup-file'}, page);
  for (let attempt = 0; attempt < 2; attempt++) {
    await cdp('DOM.setFileInputFiles', {nodeId, files: [backupFile]}, page);
    await check(`document.querySelectorAll('.folder-target').length === 1
      && document.getElementById('toast').textContent.includes('已导入')`, 'idempotent backup import');
  }
  await click('本地分组');
  await check(`document.querySelectorAll('.work-card').length === 1
    && document.querySelector('.work-title')?.textContent === ${JSON.stringify(backup.works[0].title)}`, 'folder contents restored before adding accounts');
  await click('账号与设置');
  await click('添加账号');
  await dialogSave('一号', 'test-one');
  await click('添加账号');
  await dialogSave('二号', 'test-two');
  await check(firstAccount('二号'), 'imported account order applied to later logins');
  await evaluate(background, 'chrome.permissions.contains = async () => true');
  await pageEval('chrome.permissions.request = async () => true');
  await click('珍藏册');
  assert.equal(await pageEval('location.href'), extension + '/index.html');
  await select('scope', '');
  await click('同步珍藏册');
  await check(`document.getElementById('result-count').textContent === '3 本珍藏册'
    && !document.getElementById('sync').disabled`, 'synced collection cards with private and paginated results');
  await check(`Boolean(document.querySelector('.work-cover.loaded[src^="https://embed.pixiv.net/"]'))`, 'collection thumbnail rendered');
  await check('document.querySelectorAll(".work-cover.loaded").length === 3', 'missing and HTTP 400 collection covers', 20000);
  const collectionCalls = await evaluate(background, 'fixture.calls.filter(call => call.path.includes("/collections/bookmarks"))');
  assert.ok(collectionCalls.some(call => call.path.includes('/user/1/') && call.query.offset === '1'));
  assert.ok(collectionCalls.some(call => call.path.includes('/user/1/') && call.query.rest === 'hide'));
  assert.ok(collectionCalls.every(call => !call.path.includes('/user/2/') || call.query.rest === 'show'));
  const collectionLink = await pageEval(`[...document.querySelectorAll('.work-title')].find(node => node.textContent === '松林珍藏册').href`);
  assert.equal(collectionLink, 'https://www.pixiv.net/collections/34561045653785515997');
  await clickWorkInNewTab('.work-title');
  await cdp('Page.reload', {}, page);
  await check(artworkHome, 'return to default view after reload');
  await click('珍藏册');
  await check(`document.getElementById('result-count').textContent === '2 本珍藏册'`, 'persisted collection cards');
  await select('scope', 'private');
  await pageEval('document.querySelector("#home img").click()');
  await check(artworkHome, 'brand resets home');
  assert.equal(await pageEval('document.getElementById("scope").value'), 'public');
  assert.deepEqual(errors, []);
  console.log(`${product} — MV3 smoke test passed, including paginated batch selection, folder deduplication, JSON migration, and both account sorting modes.`);
  await cdp('Browser.close').catch(() => {});
} finally {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({id: 999999, method: 'Browser.close'}));
  ws?.close();
  if (browser.exitCode === null) {
    browser.kill();
    await Promise.race([exit, wait(3000)]).catch(() => {});
  }
  const resolvedProfile = await realpath(profile);
  if (dirname(resolvedProfile) === tempRoot && basename(resolvedProfile).startsWith('pixload-test-')) {
    await rm(resolvedProfile, {recursive: true, force: true, maxRetries: 5, retryDelay: 250});
  }
}
