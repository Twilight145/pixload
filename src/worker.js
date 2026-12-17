import * as db from './db.js';
import {DEFAULTS, LAYOUT_LIMITS, normalize, SCOPES} from './model.js';
import {bookmarkUrl, PixivClient} from './pixiv.js';
import {COLLECTION_ORIGIN, collectionPreview, fetchBookmarkedCollections, signedInUser} from './collections.js';

const settings = async () => ({...DEFAULTS, ...(await chrome.storage.local.get('settings')).settings});
const client = new PixivClient({session: chrome.storage.local, settings});
const tokens = new Map();
const WORK_ALARM = 'pixload-sync';
const AUTO_ALARM = 'pixload-auto';
let working;
let collectionsWorking;
let wakeAgain = false;
let control = Promise.resolve();

function exclusive(run) {
  const result = control.then(run);
  control = result.catch(() => {});
  return result;
}

const pending = job => ['queued', 'running', 'waiting'].includes(job?.status);
const newJob = account => ({
  account, status: 'queued', generation: crypto.randomUUID(), start: Date.now(),
  index: 0, pages: 0, count: 0, checked: 0, unconfirmed: 0, toCheck: null,
  next: null, visited: [], attempts: 0, scopeOffset: 0
});
const publish = async () => {
  const jobs = await db.list('jobs');
  await chrome.storage.local.set({progress: jobs.map(({
    account, status, pages, count, index, checked, toCheck, message, retryAt, finished
  }) => ({account, status, pages, count, index, checked, toCheck: toCheck?.length, message, retryAt, finished})),
  revision: Date.now()});
};

async function auth(account, attempt, force = false) {
  const cached = tokens.get(account.id);
  if (!force && cached?.expires > Date.now() + 60000) return cached.accessToken;
  const login = await client.authenticate(account.refreshToken, attempt);
  if (account.id !== login.id) throw new Error('该 refresh_token 属于其他 Pixiv 账号。');
  if (login.refreshToken !== account.refreshToken) await db.rotateRefreshToken(account.id, login.refreshToken);
  tokens.set(login.id, login);
  return login.accessToken;
}

async function authorized(account, attempt, request) {
  try { return await request(await auth(account, attempt)); }
  catch (error) {
    if (error.status !== 401 || !tokens.has(account.id)) throw error;
    return request(await auth(await db.get('accounts', account.id), attempt, true));
  }
}

async function queueSync(accountId) {
  const accounts = accountId ? [await db.get('accounts', accountId)].filter(Boolean) : await db.list('accounts');
  if (!accounts.length) throw new Error('请先添加 Pixiv 账号。');
  for (const {id} of accounts) {
    if (pending(await db.get('jobs', id))) continue;
    await db.put('jobs', newJob(id));
  }
  await publish();
  kick();
}

async function syncCollections() {
  await chrome.storage.local.set({collectionProgress: {running: true, text: '正在检查 Pixiv 网页登录状态…'}});
  let login;
  const errors = [];
  try {
    login = signedInUser(await client.webJson('/ajax/user/self?lang=zh', true));
  } catch (error) {
    if (![401, 403].includes(error.status)) throw new Error('无法确认 Pixiv 网页登录状态。请检查连接后重试。');
  }
  if (!login) throw new Error('请先在同一个浏览器登录 Pixiv 网页版，再同步珍藏册。');
  const configured = (await db.list('accounts')).map(({id, name}) => ({id, name}));
  if (!configured.some(account => account.id === login.id)) configured.unshift(login);
  const {collectionLibrary = []} = await chrome.storage.local.get('collectionLibrary');
  const snapshots = [...collectionLibrary];
  let succeeded = 0;
  for (const owner of configured) {
    for (const scope of login.id === owner.id ? ['show', 'hide'] : ['show']) {
      const label = scope === 'hide' ? '私密' : '公开';
      try {
        const entries = await fetchBookmarkedCollections(client.webJson.bind(client), owner.id, {
          scope, authenticated: true, onPage: (count, total) => chrome.storage.local.set({
            collectionProgress: {running: true, text: `正在同步 ${owner.name} 的${label}珍藏册（${count}/${total}）`}
          })
        });
        const previous = snapshots.findIndex(snapshot => snapshot.owner.id === owner.id && snapshot.scope === scope);
        if (previous >= 0) snapshots.splice(previous, 1);
        snapshots.push({owner, scope, entries});
        await chrome.storage.local.set({collectionLibrary: snapshots});
        succeeded++;
      } catch (error) {
        errors.push(`${owner.name}的${label}珍藏册同步失败。 ${error.message}`);
      }
    }
  }
  const parts = succeeded ? ['已同步珍藏册。'] : [];
  parts.push(...errors);
  await chrome.storage.local.set({collectionProgress: {running: false, error: errors.length > 0, text: parts.join(' ')}});
}

async function syncStep(job) {
  const account = await db.get('accounts', job.account);
  if (!account) return;
  try {
    const updated = {...job, status: 'running', attempts: 0, retryAt: 0, message: ''};
    if (job.index === SCOPES.length) {
      const missing = job.toCheck === null ? await db.missingForAccount(job.account) : job.toCheck;
      updated.toCheck = missing;
      if (job.checked < missing.length) {
        const key = missing[job.checked];
        const item = await authorized(account, job.attempts, token => client.detail(key, token, job.attempts));
        const scope = key.startsWith('novel:') ? 'novel/public' : 'illust/public';
        const confirmed = item == null ? item : normalize(item, scope, job.start).work;
        updated.checked++;
        if (confirmed === undefined) {
          updated.unconfirmed = (job.unconfirmed || 0) + 1;
          await db.put('jobs', updated);
        } else {
          await db.finishCheck(updated, key, confirmed);
        }
        return;
      } else {
        Object.assign(updated, {status: 'done', finished: Date.now(), toCheck: null});
        if (job.unconfirmed) updated.message = `有 ${job.unconfirmed} 件作品的状态暂未确认，将在下次同步时重查。`;
      }
      await db.put('jobs', updated);
      return;
    }
    const scope = SCOPES[job.index];
    const pageUrl = bookmarkUrl(account.id, scope, job.next);
    const {entries, next} = await authorized(account, job.attempts,
      token => client.page(account.id, scope, pageUrl, token, job.attempts));
    if (next && (next === pageUrl || job.visited.includes(next))) {
      throw new Error('Pixiv 返回了重复的分页游标，已保留同步进度。');
    }
    const now = Date.now();
    const records = entries.map((item, index) => ({
      ...normalize(item, scope, now), position: job.scopeOffset + index
    }));
    Object.assign(updated, {
      index: job.index + Number(!next), next,
      pages: job.pages + 1, count: job.count + entries.length, scopeOffset: next ? job.scopeOffset + entries.length : 0,
      visited: next ? [...job.visited, pageUrl] : []
    });
    await db.writePage(updated, scope, records, next);
  } catch (error) {
    const attempts = job.attempts + 1;
    const waiting = error.retryable && (error.status === 429 || attempts <= 6);
    await db.put('jobs', {...job, attempts, status: waiting ? 'waiting' : 'error',
      message: error.message || '同步失败。',
      retryAt: waiting ? (error.retryAt || Date.now() + Math.min(300000, 5000 * 2 ** job.attempts)) : 0});
  }
}

async function runJobs() {
  if (!(await chrome.alarms.get(WORK_ALARM))) await chrome.alarms.create(WORK_ALARM, {periodInMinutes: 0.5});
  while (true) {
    const jobs = (await db.list('jobs')).filter(pending).sort((a, b) => a.start - b.start);
    if (!jobs.length) {
      await chrome.alarms.clear(WORK_ALARM);
      return;
    }
    const job = jobs.find(entry => !entry.retryAt || entry.retryAt <= Date.now());
    if (!job) {
      const delay = Math.min(...jobs.map(entry => entry.retryAt)) - Date.now();
      if (delay > 15000) return;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, delay)));
      continue;
    }
    if (job.scopeOffset === undefined) {
      // Older checkpoints have no list position. Re-read the lists to assign positions consistently.
      await db.put('jobs', newJob(job.account));
      continue;
    }
    if (job.status === 'queued' || job.status === 'waiting') {
      job.status = 'running';
      job.message = '';
      await db.put('jobs', job);
      await publish();
    }
    await syncStep(job);
    await publish();
  }
}

function kick() {
  if (working) {
    wakeAgain = true;
    return;
  }
  working = runJobs().catch(error => console.error('pixload sync:', error.message)).finally(() => {
    working = undefined;
    if (wakeAgain) {
      wakeAgain = false;
      kick();
    }
  });
}

async function configure() {
  const rule = {
    id: 1, priority: 1,
    action: {type: 'modifyHeaders', requestHeaders: [
      {header: 'Referer', operation: 'set', value: 'https://www.pixiv.net/'}
    ]},
    condition: {urlFilter: '|https://i.pximg.net/', initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest']}
  };
  await chrome.declarativeNetRequest.updateDynamicRules({removeRuleIds: [1], addRules: [rule]});
  await configureAuto();
  if ((await db.list('jobs')).some(pending)) kick();
}

async function configureAuto() {
  if ((await settings()).autoSync) {
    if (!(await chrome.alarms.get(AUTO_ALARM))) await chrome.alarms.create(AUTO_ALARM, {periodInMinutes: 360});
  } else {
    await chrome.alarms.clear(AUTO_ALARM);
  }
}

async function saveAccount({id, name, refreshToken}) {
  name = String(name || '').trim().slice(0, 80);
  refreshToken = String(refreshToken || '').trim();
  const existing = id ? await db.get('accounts', id) : null;
  if (id && !existing) throw new Error('该账号已不存在。');
  if (id && pending(await db.get('jobs', id))) throw new Error('请在当前账号同步结束后再修改账号。');
  if (!refreshToken) {
    if (!existing) throw new Error('请输入 refresh_token。');
    await db.put('accounts', {...existing, name: name || existing.pixivName});
    return;
  }
  if (refreshToken.length > 2048) throw new Error('refresh_token 长度异常。');
  const login = await client.authenticate(refreshToken);
  if (id && login.id !== id) throw new Error('该 refresh_token 属于其他 Pixiv 账号。');
  if (!id && (await db.get('accounts', login.id))) throw new Error('此账号已添加，请使用编辑或重新认证。');
  const order = existing ? existing.order : (await db.list('accounts'))
    .reduce((highest, account) => Math.max(highest, account.order ?? -1), -1) + 1;
  await db.put('accounts', {
    id: login.id, name: name || login.pixivName, pixivName: login.pixivName, refreshToken: login.refreshToken, order
  });
  tokens.set(login.id, login);
}

const commands = {
  async collectionPreview({id, adult}) {
    if (!(await chrome.permissions.contains(COLLECTION_ORIGIN))) return '';
    return collectionPreview(client.webJson.bind(client), id, adult === true);
  },
  sync: ({account}) => queueSync(account),
  async syncCollections() {
    if (!(await chrome.permissions.contains(COLLECTION_ORIGIN))) throw new Error('请允许 pixload 读取 Pixiv 网页版珍藏册。');
    if (collectionsWorking) return;
    collectionsWorking = syncCollections().catch(error =>
      chrome.storage.local.set({collectionProgress: {running: false, error: true, text: error.message}})
    ).finally(() => { collectionsWorking = undefined; });
  },
  saveAccount,
  async moveAccount({id, direction}) {
    if (direction !== -1 && direction !== 1) throw new Error('无效的排序操作。');
    await db.moveAccount(id, direction);
  },
  async deleteAccount({id}) {
    if (pending(await db.get('jobs', id))) throw new Error('请在当前账号同步结束后再删除。');
    await db.removeAccount(id);
    tokens.delete(id);
    await publish();
  },
  async settings({value}) {
    const previous = await settings();
    const updated = {...previous, ...value};
    const interval = Math.max(1000, Math.min(10000, Math.round(Number(updated.interval)) || 1000));
    const pageSize = Number(updated.pageSize);
    const columns = Number(updated.columns);
    await chrome.storage.local.set({settings: {
      theme: ['system', 'light', 'dark'].includes(updated.theme) ? updated.theme : 'system',
      hideAdult: updated.hideAdult === true, autoSync: updated.autoSync === true, interval,
      accountSort: updated.accountSort === 'interleave' ? 'interleave' : DEFAULTS.accountSort,
      pageSize: Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= LAYOUT_LIMITS.pageSize ? pageSize : DEFAULTS.pageSize,
      columns: Number.isInteger(columns) && columns >= 0 && columns <= LAYOUT_LIMITS.columns ? columns : DEFAULTS.columns
    }});
    if (updated.autoSync !== previous.autoSync) await configureAuto();
  },
  async ping() {
    if ((await db.list('jobs')).some(pending)) kick();
    const {collectionProgress} = await chrome.storage.local.get('collectionProgress');
    if (collectionProgress?.running && !collectionsWorking) {
      await chrome.storage.local.set({collectionProgress: {running: false, error: true, text: '上次同步已中断，可以重新同步珍藏册。'}});
    }
  }
};

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.url?.split('#')[0] !== chrome.runtime.getURL('index.html') || !Object.hasOwn(commands, message?.type)) return false;
  const run = () => commands[message.type](message);
  const task = message.type === 'collectionPreview' ? run() : exclusive(run);
  task.then(value => reply({ok: true, value: message.type === 'collectionPreview' ? value : undefined}),
    error => reply({ok: false, error: error.message || '操作失败。'}));
  return true;
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === WORK_ALARM) kick();
  if (alarm.name === AUTO_ALARM) {
    exclusive(async () => {
      if ((await db.list('accounts')).length) await queueSync();
    }).catch(error => console.error('pixload auto:', error.message));
  }
});
chrome.runtime.onInstalled.addListener(() => configure().catch(error => console.error(error.message)));
chrome.runtime.onStartup.addListener(() => configure().catch(error => console.error(error.message)));
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('index.html');
  const [existing] = await chrome.tabs.query({url});
  if (existing) {
    await chrome.tabs.update(existing.id, {active: true});
    await chrome.windows.update(existing.windowId, {focused: true});
  } else await chrome.tabs.create({url});
});
