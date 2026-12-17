import {mergeWork} from './model.js';
import {BACKUP_FORMAT, backupWork} from './backup.js';

const TABLES = ['accounts', 'works', 'relations', 'folders', 'items', 'jobs', 'metadata'];
const ACCOUNT_ORDER = 'account-order';
let connection;

function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

function open() {
  connection ??= new Promise((resolve, reject) => {
    const operation = indexedDB.open('pixload', 2);
    operation.onupgradeneeded = ({oldVersion}) => {
      const db = operation.result;
      db.createObjectStore('metadata');
      if (oldVersion !== 0) return;
      db.createObjectStore('accounts', {keyPath: 'id'});
      db.createObjectStore('works', {keyPath: 'key'});
      const relations = db.createObjectStore('relations', {keyPath: ['account', 'scope', 'work']});
      relations.createIndex('scope', ['account', 'scope']);
      relations.createIndex('work', 'work');
      db.createObjectStore('folders', {keyPath: 'id'});
      const items = db.createObjectStore('items', {keyPath: ['folder', 'work']});
      items.createIndex('folder', 'folder');
      db.createObjectStore('jobs', {keyPath: 'account'});
    };
    operation.onsuccess = () => {
      const db = operation.result;
      db.onversionchange = () => {
        db.close();
        connection = undefined;
      };
      resolve(db);
    };
    operation.onerror = () => {
      connection = undefined;
      reject(operation.error);
    };
  });
  return connection;
}

async function transaction(names, mode, run) {
  const db = await open();
  const tx = db.transaction(names, mode);
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('本地数据库操作已中止。'));
  });
  try {
    const result = await run(Object.fromEntries(names.map(name => [name, tx.objectStore(name)])));
    await done;
    return result;
  } catch (error) {
    try { tx.abort(); } catch {}
    await done.catch(() => {});
    throw error;
  }
}

export const get = (table, key) => transaction([table], 'readonly', stores => request(stores[table].get(key)));
export const list = table => transaction([table], 'readonly', stores => request(stores[table].getAll()));
export const put = (table, value) => transaction([table], 'readwrite', stores => request(stores[table].put(value)));

const byAccountOrder = accounts => accounts.sort((a, b) => (a.order ?? -1) - (b.order ?? -1));
const orderedIds = (accounts, saved = []) => [...new Set([...saved, ...byAccountOrder(accounts).map(({id}) => id)])];

export async function library() {
  const names = TABLES.filter(table => table !== 'jobs');
  return transaction(names, 'readonly', async stores => {
    const [accounts, works, relations, folders, items, savedOrder] = await Promise.all([
      request(stores.accounts.getAll()), request(stores.works.getAll()), request(stores.relations.getAll()),
      request(stores.folders.getAll()), request(stores.items.getAll()), request(stores.metadata.get(ACCOUNT_ORDER))
    ]);
    const names = new Map(accounts.map(({id, name}) => [id, name]));
    const visibleAccounts = orderedIds(accounts, savedOrder).filter(id => names.has(id)).map(id => ({id, name: names.get(id)}));
    return {works, relations, folders, items, accounts: visibleAccounts};
  });
}

export function moveAccount(id, direction) {
  return transaction(['accounts', 'metadata'], 'readwrite', async ({accounts, metadata}) => {
    const actual = await request(accounts.getAll());
    const order = orderedIds(actual, await request(metadata.get(ACCOUNT_ORDER)));
    const visible = order.filter(id => actual.some(account => account.id === id));
    const index = visible.indexOf(id);
    if (index === -1) throw new Error('该账号已不存在。');
    const neighbor = visible[index + direction];
    if (!neighbor) return;
    const from = order.indexOf(id);
    const to = order.indexOf(neighbor);
    [order[from], order[to]] = [order[to], order[from]];
    metadata.put(order, ACCOUNT_ORDER);
  });
}

export function exportBackup() {
  return transaction(['accounts', 'metadata', 'folders', 'items', 'works'], 'readonly', async stores => {
    const [accounts, saved, folders, items, works] = await Promise.all([
      request(stores.accounts.getAll()), request(stores.metadata.get(ACCOUNT_ORDER)),
      request(stores.folders.getAll()), request(stores.items.getAll()), request(stores.works.getAll())
    ]);
    const workKeys = new Set(items.map(item => item.work));
    return {format: BACKUP_FORMAT, version: 1, accountOrder: orderedIds(accounts, saved),
      folders: folders.map(({id, name}) => ({id, name})), items: items.map(({folder, work}) => ({folder, work})),
      works: works.filter(work => workKeys.has(work.key)).map(backupWork)};
  });
}

export function importBackup(backup) {
  return transaction(['accounts', 'metadata', 'folders', 'items', 'works'], 'readwrite', async stores => {
    const accounts = await request(stores.accounts.getAll());
    const saved = await request(stores.metadata.get(ACCOUNT_ORDER));
    const order = [...new Set([...backup.accountOrder, ...orderedIds(accounts, saved)])];
    stores.metadata.put(order, ACCOUNT_ORDER);
    for (const folder of backup.folders) {
      if (!(await request(stores.folders.get(folder.id)))) stores.folders.add(folder);
    }
    for (const work of backup.works) {
      if (!(await request(stores.works.get(work.key)))) stores.works.add(work);
    }
    for (const item of backup.items) stores.items.put(item);
  });
}

export function rotateRefreshToken(id, refreshToken) {
  return transaction(['accounts'], 'readwrite', async ({accounts}) => {
    const account = await request(accounts.get(id));
    if (account) accounts.put({...account, refreshToken});
  });
}

export function writePage(job, scope, entries, next) {
  return transaction(['works', 'relations', 'jobs'], 'readwrite', async ({works, relations, jobs}) => {
    for (const {work, bookmarkedAt, position} of entries) {
      const previous = await request(works.get(work.key));
      // An unavailable response for one account must not hide a work available to another.
      const updated = mergeWork(previous, previous && !previous.invalid && work.invalid
        ? {...work, invalid: false, title: '', author: '', tags: previous.tags, adult: previous.adult, type: previous.type}
        : work);
      if (JSON.stringify(updated) !== JSON.stringify(previous)) works.put(updated);
      const relationKey = [job.account, scope, work.key];
      const existing = await request(relations.get(relationKey));
      relations.put({
        account: job.account, scope, work: work.key, generation: job.generation,
        active: true, unavailable: work.invalid,
        position: existing?.generation === job.generation ? Math.min(existing.position ?? position, position) : position,
        bookmarkedAt: bookmarkedAt ?? (existing?.active ? existing.bookmarkedAt : null) ?? null
      });
    }
    if (!next) {
      const scopeRelations = await request(relations.index('scope').getAll([job.account, scope]));
      for (const relation of scopeRelations) {
        if (!relation.active || relation.generation === job.generation) continue;
        relations.put({...relation, active: false, needsCheck: true});
      }
    }
    jobs.put(job);
  });
}

export function missingForAccount(account) {
  return transaction(['relations'], 'readonly', async ({relations}) => {
    const all = await request(relations.getAll(IDBKeyRange.bound([account], [account, []])));
    return [...new Set(all.filter(link => link.needsCheck).map(link => link.work))];
  });
}

export function finishCheck(job, key, confirmed) {
  return transaction(['works', 'relations', 'jobs'], 'readwrite', async ({works, relations, jobs}) => {
    const links = await request(relations.index('work').getAll(key));
    const work = await request(works.get(key));
    const available = confirmed && !confirmed.invalid;
    const otherAvailable = links.some(link => link.active && !link.unavailable);
    for (const link of links) {
      if (link.account !== job.account || !link.needsCheck) continue;
      const updated = {...link, unavailable: !available && !otherAvailable};
      delete updated.needsCheck;
      relations.put(updated);
    }
    // A detail request can also reflect account-specific access restrictions.
    if (work && !available && !otherAvailable) works.put({...work, invalid: true});
    if (work && available) works.put(mergeWork(work, confirmed));
    jobs.put(job);
  });
}

export function removeAccount(id) {
  return transaction(['accounts', 'relations', 'jobs', 'works', 'items', 'metadata'], 'readwrite',
    async ({accounts, relations, jobs, works, items, metadata}) => {
      const own = await request(relations.getAll(IDBKeyRange.bound([id], [id, []])));
      const savedItems = new Set((await request(items.getAll())).map(item => item.work));
      accounts.delete(id);
      const order = await request(metadata.get(ACCOUNT_ORDER));
      if (order?.includes(id)) metadata.put(order.filter(account => account !== id), ACCOUNT_ORDER);
      jobs.delete(id);
      for (const link of own) relations.delete([id, link.scope, link.work]);
      for (const key of new Set(own.map(link => link.work))) {
        if (!savedItems.has(key) && !(await request(relations.index('work').count(key)))) works.delete(key);
      }
    });
}

export function removeFolder(id) {
  return transaction(['folders', 'items'], 'readwrite', async ({folders, items}) => {
    const keys = await request(items.index('folder').getAllKeys(id));
    folders.delete(id);
    for (const key of keys) items.delete(key);
  });
}

export function setItem(folder, work, included) {
  return transaction(['folders', 'works', 'items'], 'readwrite', async ({folders, works, items}) => {
    if (!(await request(folders.get(folder))) || !(await request(works.get(work)))) {
      throw new Error('收藏夹或作品不存在。');
    }
    if (included) items.put({folder, work});
    else items.delete([folder, work]);
  });
}

export function addFolderItems(folderId, workKeys, newName) {
  return transaction(['folders', 'works', 'items'], 'readwrite', async ({folders, works, items}) => {
    const folder = newName ? {id: crypto.randomUUID(), name: newName} : await request(folders.get(folderId));
    if (!folder) throw new Error('该收藏夹已不存在，请重新选择。');
    const keys = [...new Set(workKeys)];
    const found = await Promise.all(keys.map(key => request(works.getKey(key))));
    if (found.some(key => key === undefined)) throw new Error('部分作品已不在本地库中，请重新选择。');
    if (newName) folders.add(folder);
    for (const work of keys) items.put({folder: folder.id, work});
    return folder;
  });
}
