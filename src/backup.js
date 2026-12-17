import {coverUrl} from './model.js';

export const BACKUP_FORMAT = 'pixload-backup';
const pixivId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const folderId = value => typeof value === 'string' && /^[a-z0-9-]{1,80}$/i.test(value);
const badBackup = () => new Error('备份文件内容不完整或格式无效。');

export function backupWork(work) {
  const {key, id, type, title, author, tags, cover, invalid, adult, firstSeen} = work ?? {};
  if (!pixivId(id) || !['illust', 'manga', 'novel'].includes(type)
    || key !== `${type === 'novel' ? 'novel' : 'artwork'}:${id}`
    || typeof title !== 'string' || typeof author !== 'string'
    || !Array.isArray(tags) || !tags.every(tag => typeof tag === 'string')
    || typeof invalid !== 'boolean' || ![null, true, false].includes(adult)
    || !Number.isFinite(firstSeen) || firstSeen < 0 || !Number.isFinite(new Date(firstSeen).getTime())) {
    throw badBackup();
  }
  return {key, id, type, title, author, tags: [...new Set(tags)], cover: coverUrl(cover), invalid, adult, firstSeen};
}

export function parseBackup(text) {
  let input;
  try { input = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error('无法读取 JSON 备份文件。'); }
  if (input?.format !== BACKUP_FORMAT || input.version !== 1) {
    throw new Error('请选择受支持的 pixload JSON 备份。');
  }
  const {accountOrder, folders, works, items} = input;
  if (!Array.isArray(accountOrder) || !accountOrder.every(pixivId)
    || !Array.isArray(folders) || !Array.isArray(works) || !Array.isArray(items)) throw badBackup();

  const folderKeys = new Set();
  const cleanFolders = folders.map(folder => {
    if (!folderId(folder?.id) || folderKeys.has(folder.id)
      || typeof folder.name !== 'string' || !folder.name.trim() || folder.name.length > 80) throw badBackup();
    folderKeys.add(folder.id);
    return {id: folder.id, name: folder.name};
  });
  const workByKey = new Map();
  for (const record of works) {
    const work = backupWork(record);
    if (workByKey.has(work.key)) throw badBackup();
    workByKey.set(work.key, work);
  }
  const usedWorks = new Set();
  const cleanItems = items.map(item => {
    if (!folderKeys.has(item?.folder) || !workByKey.has(item.work)) throw badBackup();
    usedWorks.add(item.work);
    return {folder: item.folder, work: item.work};
  });
  return {accountOrder: [...new Set(accountOrder)], folders: cleanFolders,
    works: [...usedWorks].map(key => workByKey.get(key)), items: cleanItems};
}
