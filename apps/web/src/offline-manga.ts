import { prepareOfflineApp } from './offline-app';

export interface OfflineChapterInfo {
  id: string;
  label: string;
  language: string;
  number?: string | number;
}

export interface OfflineChapterRecord {
  key: string;
  comicId: string;
  comicTitle: string;
  chapterId: string;
  chapterLabel: string;
  language: string;
  pages: { url: string; blob: Blob }[];
  totalBytes: number;
  cachedAt: number;
  chapters?: OfflineChapterInfo[];
  chapterNumber?: string | number;
}

export interface OfflineChapterMeta {
  key: string;
  comicId: string;
  comicTitle: string;
  chapterId: string;
  chapterLabel: string;
  language: string;
  pageCount: number;
  totalBytes: number;
  cachedAt: number;
  chapterNumber?: string | number;
}

export interface AutoCacheConfig {
  enabled: boolean;
  count: 3 | 5 | 10;
  evictRead: boolean;
}

const DB_NAME = 'afterframe-offline-chapters';
const DB_VERSION = 2;
const STORE_NAME = 'chapters';
const META_STORE = 'chapter-meta';
const AUTO_CACHE_KEY = 'afterframe.offlineAutoCache';

const memoryStore = new Map<string, OfflineChapterRecord>();

function chapterMeta(record: OfflineChapterRecord): OfflineChapterMeta {
  return {
    key: record.key, comicId: record.comicId, comicTitle: record.comicTitle,
    chapterId: record.chapterId, chapterLabel: record.chapterLabel, language: record.language,
    pageCount: record.pages.length, totalBytes: record.totalBytes, cachedAt: record.cachedAt,
    chapterNumber: record.chapterNumber,
  };
}

function cacheChanged() { window.dispatchEvent(new Event('afterframe-downloads-changed')); }

export function chapterCacheKey(comicId: string, chapterId: string): string {
  return `${comicId}:${chapterId}`;
}

export function readAutoCacheConfig(): AutoCacheConfig {
  try {
    const raw = JSON.parse(localStorage.getItem(AUTO_CACHE_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      const count = raw.count === 5 || raw.count === 10 ? raw.count : 3;
      return {
        enabled: Boolean(raw.enabled),
        count,
        evictRead: raw.evictRead !== false,
      };
    }
  } catch { /* ignore */ }
  return { enabled: false, count: 3, evictRead: true };
}

export function writeAutoCacheConfig(config: AutoCacheConfig): void {
  try {
    localStorage.setItem(AUTO_CACHE_KEY, JSON.stringify(config));
  } catch { /* ignore */ }
}

function openOfflineDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      let blocked = false;
      req.onblocked = () => {
        blocked = true;
        reject(new Error('Close other Afterframe tabs, then reload to update your downloads.'));
      };
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          const meta = db.createObjectStore(META_STORE, { keyPath: 'key' });
          const cursor = req.transaction!.objectStore(STORE_NAME).openCursor();
          cursor.onsuccess = () => {
            if (!cursor.result) return;
            meta.put(chapterMeta(cursor.result.value));
            cursor.result.continue();
          };
        }
      };
      req.onsuccess = () => {
        if (blocked) { req.result.close(); return; }
        req.result.onversionchange = () => req.result.close();
        resolve(req.result);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function putRecord(record: OfflineChapterRecord): Promise<void> {
  const db = await openOfflineDb();
  if (!db) {
    if (import.meta.env.PROD) throw new Error('Browser storage is unavailable. This chapter could not be saved offline.');
    memoryStore.set(record.key, record);
    cacheChanged();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, META_STORE], 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.objectStore(META_STORE).put(chapterMeta(record));
    tx.oncomplete = () => { db.close(); cacheChanged(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error('Could not store chapter offline.')); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error('Browser storage is full or unavailable.')); };
  });
}

async function getRecord(key: string): Promise<OfflineChapterRecord | null> {
  const db = await openOfflineDb();
  if (!db) return memoryStore.get(key) ?? null;
  return new Promise(resolve => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => { db.close(); resolve((req.result as OfflineChapterRecord | undefined) ?? null); };
    req.onerror = () => { db.close(); resolve(null); };
  });
}

async function getAllRecords(): Promise<OfflineChapterMeta[]> {
  const db = await openOfflineDb();
  if (!db) return [...memoryStore.values()].map(chapterMeta);
  return new Promise(resolve => {
    const tx = db.transaction(META_STORE, 'readonly');
    const req = tx.objectStore(META_STORE).getAll();
    req.onsuccess = () => { db.close(); resolve(Array.isArray(req.result) ? (req.result as OfflineChapterMeta[]) : []); };
    req.onerror = () => { db.close(); resolve([]); };
  });
}

async function deleteRecord(key: string): Promise<void> {
  const db = await openOfflineDb();
  if (!db) {
    memoryStore.delete(key);
    cacheChanged();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, META_STORE], 'readwrite');
    tx.objectStore(STORE_NAME).delete(key);
    tx.objectStore(META_STORE).delete(key);
    tx.oncomplete = () => { db.close(); cacheChanged(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error ?? new Error('Could not remove this download.')); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error('Could not remove this download.')); };
  });
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Caching aborted.')); return; }
    const onAbort = () => { clearTimeout(timer); reject(new Error('Caching aborted.')); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function cacheChapterOffline(options: {
  comicId: string;
  comicTitle: string;
  chapterId: string;
  chapterLabel: string;
  language: string;
  pages: readonly string[];
  chapters?: readonly OfflineChapterInfo[];
  signal?: AbortSignal;
  paceMs?: number;
}): Promise<OfflineChapterMeta> {
  const { comicId, comicTitle, chapterId, chapterLabel, language, pages, signal, paceMs = 0 } = options;
  if (language !== 'en') throw new Error('Only English chapters are supported.');
  if (!pages.length) throw new Error('There are no pages to download.');
  await prepareOfflineApp();
  const storedPages: { url: string; blob: Blob }[] = [];
  let totalBytes = 0;

  for (let i = 0; i < pages.length; i++) {
    const url = pages[i];
    if (signal?.aborted) throw new Error('Caching aborted.');
    if (i > 0 && paceMs > 0) await sleepWithAbort(paceMs, signal);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`Could not cache page (${response.status}).`);
    const blob = await response.blob();
    totalBytes += blob.size;
    storedPages.push({ url, blob });
  }

  const record: OfflineChapterRecord = {
    key: chapterCacheKey(comicId, chapterId),
    comicId,
    comicTitle,
    chapterId,
    chapterLabel,
    language,
    pages: storedPages,
    totalBytes,
    cachedAt: Date.now(),
    chapters: options.chapters?.filter(chapter => chapter.language === 'en').map(({ id, label, language, number }) => ({ id, label, language, number })),
    chapterNumber: options.chapters?.find(entry => entry.id === chapterId)?.number,
  };
  if (signal?.aborted) throw new Error('Caching aborted.');
  await putRecord(record);
  return chapterMeta(record);
}

export async function getOfflineChapterRecord(comicId: string, chapterId: string): Promise<OfflineChapterRecord | null> {
  const record = await getRecord(chapterCacheKey(comicId, chapterId));
  if (!record || record.language !== 'en' || !record.pages.length) return null;
  return record;
}

export async function getOfflineChapter(comicId: string, chapterId: string): Promise<{
  record: OfflineChapterRecord;
  objectUrls: string[];
  revoke: () => void;
} | null> {
  const record = await getRecord(chapterCacheKey(comicId, chapterId));
  if (!record || record.language !== 'en' || !record.pages.length) return null;
  const objectUrls = record.pages.map(entry =>
    typeof URL.createObjectURL === 'function' ? URL.createObjectURL(entry.blob) : entry.url,
  );
  return {
    record,
    objectUrls,
    revoke: () => {
      if (typeof URL.revokeObjectURL === 'function') {
        for (const url of objectUrls) {
          if (url.startsWith('blob:')) URL.revokeObjectURL(url);
        }
      }
    },
  };
}

export async function listOfflineChapters(comicId?: string): Promise<OfflineChapterMeta[]> {
  const all = await getAllRecords();
  return all
    .filter(record => record.language === 'en' && (!comicId || record.comicId === comicId))
    .sort((a, b) => b.cachedAt - a.cachedAt);
}

export async function removeOfflineChapter(comicId: string, chapterId: string): Promise<void> {
  await deleteRecord(chapterCacheKey(comicId, chapterId));
}

export async function clearOfflineChapters(comicId?: string): Promise<number> {
  const list = (await getAllRecords()).filter(record => !comicId || record.comicId === comicId);
  for (const item of list) {
    await deleteRecord(item.key);
  }
  return list.length;
}

export function formatBytesCompact(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${mb.toFixed(1)} MB`;
}

export async function runSmartAutoCache(options: {
  comicId: string;
  comicTitle: string;
  chapters: readonly OfflineChapterInfo[];
  currentIndex: number;
  config: AutoCacheConfig;
  fetchChapterPages: (chapterId: string) => Promise<string[]>;
  signal?: AbortSignal;
}): Promise<{ cached: number; evicted: number }> {
  const { comicId, comicTitle, chapters, currentIndex, config, fetchChapterPages, signal } = options;
  if (!config.enabled || currentIndex < 0) return { cached: 0, evicted: 0 };

  const existing = await listOfflineChapters(comicId);
  const existingIds = new Set(existing.map(item => item.chapterId));
  let evicted = 0;

  if (config.evictRead) {
    const readIds = new Set(chapters.slice(0, currentIndex).map(ch => ch.id));
    for (const item of existing) {
      if (readIds.has(item.chapterId)) {
        await removeOfflineChapter(comicId, item.chapterId);
        existingIds.delete(item.chapterId);
        evicted++;
      }
    }
  }

  let cached = 0;
  const upcoming = chapters.slice(currentIndex + 1, currentIndex + 1 + config.count);
  for (const next of upcoming) {
    if (signal?.aborted) break;
    if (existingIds.has(next.id)) continue;
    try {
      const pages = await fetchChapterPages(next.id);
      if (pages.length && !signal?.aborted) {
        await cacheChapterOffline({
          comicId,
          comicTitle,
          chapterId: next.id,
          chapterLabel: next.label,
          language: next.language,
          pages,
          chapters,
          signal,
          paceMs: 250,
        });
        cached++;
      }
    } catch {
      /* Stop background caching quietly if offline or upstream rate-limits. */
      break;
    }
  }
  return { cached, evicted };
}
