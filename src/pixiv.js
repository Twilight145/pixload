import {md5} from './md5.js';
import {DEFAULTS} from './model.js';
import {PIXIV_WEB} from './collections.js';

const API = 'https://app-api.pixiv.net';
const OAUTH = 'https://oauth.secure.pixiv.net/auth/token';
const CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT';
const CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj';
const HASH_SALT = '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c';
const APP_HEADERS = {'App-OS': 'ios', 'App-OS-Version': '14.6', 'App-Version': '7.13.3'};
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export class PixivError extends Error {
  constructor(message, {status = 0, retryAt = 0, retryable = false} = {}) {
    super(message);
    Object.assign(this, {status, retryAt, retryable});
  }
}

export function retryAfter(value, now = Date.now()) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(now, date) : 0;
}

export function bookmarkUrl(account, scope, next) {
  const [kind, restrict] = scope.split('/');
  const route = `/v1/user/bookmarks/${kind}`;
  const url = new URL(next || route, API);
  if (url.origin !== API || url.pathname !== route || url.username || url.password || url.hash) {
    throw new PixivError('Pixiv 返回了无效的分页地址，已停止同步。');
  }
  if (next && ((url.searchParams.has('user_id') && url.searchParams.get('user_id') !== account)
    || (url.searchParams.has('restrict') && url.searchParams.get('restrict') !== restrict))) {
    throw new PixivError('Pixiv 分页地址与当前账号或可见性不匹配。');
  }
  url.searchParams.set('user_id', account);
  url.searchParams.set('restrict', restrict);
  if (!url.searchParams.has('filter')) url.searchParams.set('filter', 'for_ios');
  url.searchParams.sort();
  return url.href;
}

export class PixivClient {
  #queue = Promise.resolve();
  #session;
  #fetch;

  constructor({session, fetcher = (...args) => fetch(...args), settings}) {
    this.#session = session;
    this.#fetch = fetcher;
    this.settings = settings;
  }

  #request(url, options, attempt = 0) {
    const run = this.#queue.then(async () => {
      const {pixivLastStart = 0, pixivRetryAt = 0} = await this.#session.get(['pixivLastStart', 'pixivRetryAt']);
      const interval = Math.max(DEFAULTS.interval, (await this.settings()).interval);
      if (pixivRetryAt > Date.now()) {
        throw new PixivError('Pixiv 请求受限，等待后自动继续。', {status: 429, retryAt: pixivRetryAt, retryable: true});
      }
      const wait = pixivLastStart + interval - Date.now();
      if (wait > 0) await sleep(wait);
      await this.#session.set({pixivLastStart: Date.now()});
      let response;
      try {
        response = await this.#fetch(url, {
          credentials: 'omit', redirect: 'error', cache: 'no-store',
          signal: AbortSignal.timeout(20000), ...options,
          headers: {...(url.startsWith(`${PIXIV_WEB}/`) ? {} : APP_HEADERS), ...options.headers}
        });
      } catch {
        throw new PixivError('无法连接 Pixiv，请检查网络。', {retryable: true});
      }
      if (response.status === 429) {
        const limit = retryAfter(response.headers.get('Retry-After')) || Date.now() + Math.min(300000, 5000 * 2 ** attempt);
        await this.#session.set({pixivRetryAt: limit});
        throw new PixivError('Pixiv 请求受限，等待后自动继续。', {status: 429, retryAt: limit, retryable: true});
      }
      if (!response.ok) {
        const {status} = response;
        if (status === 400 && /\/v[12]\/(?:illust|novel)\/detail\?/.test(url)) {
          const body = await response.json().catch(() => null);
          const detail = [body?.error?.message, body?.error?.user_message].filter(Boolean).join(' ');
          if (/not found|has been deleted|does not exist|見つかりません|削除され|不存在|已删除/i.test(detail)) {
            throw new PixivError('Pixiv 作品已失效。', {status: 404});
          }
        }
        const deniedToken = url === OAUTH && [400, 401, 403].includes(status);
        const message = deniedToken || status === 401
          ? 'Pixiv 拒绝了认证。请检查 refresh_token 或重新认证。'
          : `Pixiv 请求失败（HTTP ${status}）。`;
        throw new PixivError(message, {status, retryable: status >= 500 || status === 408});
      }
      try { return await response.json(); }
      catch { throw new PixivError('Pixiv 返回的内容无法解析。', {retryable: true}); }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async authenticate(refreshToken, attempt) {
    const time = new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
    const data = await this.#request(OAUTH, {
      method: 'POST',
      headers: {'X-Client-Time': time, 'X-Client-Hash': md5(time + HASH_SALT)},
      body: new URLSearchParams({
        client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'refresh_token',
        refresh_token: refreshToken, get_secure_url: '1', include_policy: 'true'
      })
    }, attempt);
    const auth = data.response || data;
    const id = String(auth.user?.id ?? '');
    if (typeof auth.access_token !== 'string' || !auth.access_token || !/^[1-9]\d*$/.test(id)) {
      throw new PixivError('Pixiv 未接受该 refresh_token，或认证响应格式已变化。');
    }
    return {
      id, pixivName: auth.user.name || auth.user.account || id,
      refreshToken: auth.refresh_token || refreshToken, accessToken: auth.access_token,
      expires: Date.now() + (Number(auth.expires_in) || 3600) * 1000
    };
  }

  async webJson(path, authenticated) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#request(PIXIV_WEB + path, {
          credentials: authenticated ? 'include' : 'omit', headers: {Accept: 'application/json'}
        }, attempt);
      } catch (error) {
        const delay = error.retryAt - Date.now();
        if (error.status !== 429) throw error;
        if (attempt >= 2 || delay > 15000) throw new Error('Pixiv 限制了请求频率，请稍后再同步珍藏册。');
        await sleep(Math.max(1000, delay));
      }
    }
  }

  async page(account, scope, url, accessToken, attempt) {
    const result = await this.#request(bookmarkUrl(account, scope, url), {
      headers: {Authorization: `Bearer ${accessToken}`}
    }, attempt);
    const entries = result[scope.startsWith('novel/') ? 'novels' : 'illusts'];
    if (!Array.isArray(entries) || !Object.hasOwn(result, 'next_url')
      || (result.next_url !== null && typeof result.next_url !== 'string')) {
      throw new PixivError('Pixiv 未返回完整的收藏分页数据，已保留原有记录。');
    }
    return {entries, next: result.next_url ? bookmarkUrl(account, scope, result.next_url) : null};
  }

  async detail(key, accessToken, attempt) {
    const [kind, id] = key.split(':');
    const novel = kind === 'novel';
    const url = novel ? `${API}/v2/novel/detail?novel_id=${id}` : `${API}/v1/illust/detail?illust_id=${id}`;
    try {
      const data = await this.#request(url, {headers: {Authorization: `Bearer ${accessToken}`}}, attempt);
      const item = novel ? data.novel : data.illust;
      if (!item || String(item.id) !== id) throw new PixivError('Pixiv 未返回可核实的作品状态。');
      return item;
    } catch (error) {
      if (error.status === 404 || error.status === 410) return null;
      if (error.status === 400 || error.status === 403) return undefined;
      throw error;
    }
  }
}
