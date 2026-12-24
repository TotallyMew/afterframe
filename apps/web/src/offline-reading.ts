import type { Reading } from './library';

const OWNER_KEY = 'afterframe.offlineReaderOwner';
const suffix = (owner: number | null) => owner === null ? 'guest' : String(owner);

export function offlineReadingOwner(): number | null {
  try {
    const raw = localStorage.getItem(OWNER_KEY);
    return raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : null;
  } catch { return null; }
}

export function rememberReadingOwner(owner: number | null) {
  try { localStorage.setItem(OWNER_KEY, suffix(owner)); } catch { /* Storage may be disabled. */ }
}

function readEntries(owner: number | null): Record<string, Reading> {
  try {
    const entries = JSON.parse(localStorage.getItem(`afterframe.offlineReading.${suffix(owner)}`) || '{}');
    return entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {};
  }
  catch { return {}; }
}

export function readOfflineReading(key: string, owner = offlineReadingOwner()): Reading | undefined {
  const entry = readEntries(owner)[key];
  return entry?.item?.key === key && Number.isFinite(entry.page) && entry.page >= 1 ? entry : undefined;
}

function mergeReading(entries: Record<string, Reading>, entry: Reading) {
  const previous = entries[entry.item.key];
  if ((previous?.updated ?? 0) > entry.updated) return undefined;
  if (previous?.chapterMarks || entry.chapterMarks) entry = { ...entry, chapterMarks: { ...previous?.chapterMarks, ...entry.chapterMarks } };
  entries[entry.item.key] = entry;
  return entry;
}

/** Mirror a verified library in one pass without touching pending device edits. */
export function mirrorOfflineReading(readings: Reading[], owner: number | null) {
  if (!readings.length) return;
  const entries = readEntries(owner);
  let changed = false;
  for (const entry of readings) {
    if (mergeReading(entries, entry)) changed = true;
  }
  if (!changed) return;
  try {
    localStorage.setItem(`afterframe.offlineReading.${suffix(owner)}`, JSON.stringify(entries));
  } catch {
    // On devices close to quota, keep the individual updates that still fit.
    for (const entry of readings) saveOfflineReading(entry, owner, false);
  }
}

/** Device-only journal; account writes are replayed only after session verification. */
export function saveOfflineReading(reading: Reading, owner: number | null, pending = true) {
  const entries = readEntries(owner);
  const entry = mergeReading(entries, reading);
  if (!entry) return true;
  try {
    localStorage.setItem(`afterframe.offlineReading.${suffix(owner)}`, JSON.stringify(entries));
    if (pending && owner !== null) {
      const key = `afterframe.pendingPlayback.${owner}`;
      const queue = JSON.parse(localStorage.getItem(key) || '{}');
      queue[`reading/${entry.item.key}`] = { value: entry, at: entry.updated };
      localStorage.setItem(key, JSON.stringify(queue));
    }
    return true;
  } catch { return false; }
}

export function acknowledgeOfflineReading(owner: number, key: string, at: number) {
  try {
    const storageKey = `afterframe.pendingPlayback.${owner}`;
    const queue = JSON.parse(localStorage.getItem(storageKey) || '{}');
    if (queue[`reading/${key}`]?.at === at) {
      delete queue[`reading/${key}`];
      localStorage.setItem(storageKey, JSON.stringify(queue));
    }
  } catch { /* A later verified refresh can reconcile the queue. */ }
}

export function removeOfflineReading(owner: number | null, key: string) {
  try {
    const entries = readEntries(owner);
    if (key in entries) {
      delete entries[key];
      localStorage.setItem(`afterframe.offlineReading.${suffix(owner)}`, JSON.stringify(entries));
    }
    if (owner !== null) {
      const storageKey = `afterframe.pendingPlayback.${owner}`;
      const queue = JSON.parse(localStorage.getItem(storageKey) || '{}');
      if (`reading/${key}` in queue) {
        delete queue[`reading/${key}`];
        localStorage.setItem(storageKey, JSON.stringify(queue));
      }
    }
  } catch { /* Storage may be disabled. */ }
}

export function clearPendingPlayback(owner: number | null) {
  if (owner === null) return;
  try {
    localStorage.removeItem(`afterframe.pendingPlayback.${owner}`);
  } catch { /* Storage may be disabled. */ }
}

export function clearOfflineReading(owner: number | null) {
  try {
    localStorage.removeItem(`afterframe.offlineReading.${suffix(owner)}`);
    if (offlineReadingOwner() === owner) localStorage.removeItem(OWNER_KEY);
  } catch { /* Storage may be disabled. */ }
}
