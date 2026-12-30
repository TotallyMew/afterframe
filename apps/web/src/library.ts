import { isAnimeTitle, matchesVideoCategory } from '@afterframe/shared/discover';
import { hasUnwatchedRelease, isSpecialEpisodeKey, regularSeriesCounts } from '@afterframe/shared/library';
import { withGuestLibraryLock, writeGuestRecords } from '@afterframe/shared/guest-storage';
import { watchedSeconds, type preferenceDefaults } from '@afterframe/shared/playback';
import { useCallback, useEffect, useRef, useState } from 'react';
import { canMarkCompleted, episodeKey, isAired, post, request, RequestError, type Comic, type Details, type Episode, type EpisodePosition, type Season, type Title } from './catalog';
import type { ConfirmFn } from './ConfirmDialog';
import type { MalEntry } from './library/mal-import';
import { acknowledgeOfflineReading, clearOfflineReading, mirrorOfflineReading, offlineReadingOwner, rememberReadingOwner, removeOfflineReading, saveOfflineReading } from './offline-reading';

export const watchStatuses = {
  watching: 'Watching',
  completed: 'Completed',
  hold: 'On-Hold',
  dropped: 'Dropped',
  planned: 'Plan to Watch',
} as const;

export const readingStatuses = {
  watching: 'Reading',
  completed: 'Completed',
  hold: 'On-Hold',
  dropped: 'Dropped',
  planned: 'Plan to Read',
} as const;

export const folderColors = ['ember', 'gold', 'sage', 'steel', 'slate'] as const;
export type FolderColor = typeof folderColors[number];
export type Folder = {
  id: string;
  name: string;
  color: FolderColor;
  items: string[];
  ranked?: boolean;
  created: number;
  updated: number;
};

export type PersonalNote = {
  key: string;
  title: string;
  text: string;
  spoiler?: boolean;
  updated: number;
};

export type RewatchRun = {
  runNumber: number;
  startedAt: number;
  episodes: string[];
};

export type RewatchRecord = {
  itemKey: string;
  title: string;
  count: number;
  activeRun?: RewatchRun;
  history: { runNumber: number; startedAt: number; completedAt: number }[];
  updated: number;
};

export type SmartFolderRules = {
  mode: 'video' | 'reading';
  mediaType?: '' | 'movie' | 'tv' | 'anime';
  status?: '' | 'active' | WatchStatus;
  minRating?: number;
  maxRuntime?: number;
  genre?: string;
  format?: string;
};

export type SmartFolder = {
  id: string;
  name: string;
  color: FolderColor;
  rules: SmartFolderRules;
  created: number;
  updated: number;
};

export type WatchStatus = keyof typeof watchStatuses;
export type SavedTitle = (Title | Comic) & { added: number; updated?: number; watchStatus?: WatchStatus; completedAt?: number; malEntries?: MalEntry[] };
type WatchedEntry = { item: Title; updated: number };
type PersonalRating = { item: Title | Comic; score: number; scale?: number; updated: number };
export type Progress = {
  item: Title;
  episode?: EpisodePosition;
  time: number;
  duration: number;
  updated: number;
  ranges?: [number, number][];
  skipped?: [number, number][];
  provider?: string;
};

export type BooleanPreference = keyof typeof preferenceDefaults;
export type Preferences = Partial<
  Record<BooleanPreference, boolean>
  & {
    captions: boolean;
    muted: boolean;
    subtitleLanguage: string;
    audioLanguage: string;
    quality: string;
    level: number;
    readerLayout: 'single' | 'double' | 'scroll';
    readerDirection: 'rtl' | 'ltr';
    readerFit: 'page' | 'width' | 'height' | 'original';
    readerProgress: 'left' | 'bottom' | 'right' | 'off';
    readerDim: number;
    readerGrayscale: boolean;
    readerOled: boolean;
    captionSize: 'small' | 'medium' | 'large';
    captionBg: 'box' | 'shadow' | 'translucent';
    libraryViewMode: 'grid' | 'list';
  }
>;
export type Reading = {
  item: Comic;
  chapter: string;
  label: string;
  page: number;
  language: string;
  listPage: number;
  updated: number;
  readSeconds?: number;
  pagesRead?: number;
  chaptersRead?: number;
  chapterNumber?: number;
  chapterMarks?: Record<string, boolean>;
};

export function readingChapterKey(number: string | number | null | undefined, id: string): string {
  const parsed = number == null || String(number).trim() === '' ? NaN : Number(number);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100000 ? `n:${parsed}` : `id:${id}`;
}
export type History = {
  item: Title;
  episode?: EpisodePosition;
  mediaKey: string;
  started?: number;
  updated: number;
  duration: number;
  time: number;
  coverage: number;
  completed: boolean;
};
export type Notification = {
  kind?: 'tv' | 'comic';
  category?: 'episode' | 'premiere' | 'announcement';
  seriesId: number;
  season?: number;
  episode?: number;
  comicId?: string;
  chapterId?: string;
  chapterNumber?: number;
  title: string;
  message: string;
  source?: string;
  read: boolean;
  created: number;
};
export type SubtitleChoice = {
  url?: string;
  language?: string;
  release?: string;
  releaseGroup?: string;
  provider?: string;
  source?: string;
  offset?: number;
  timingRate?: number;
  updated: number;
};

export type Library = {
  saved: Record<string, SavedTitle>;
  watched: Record<string, WatchedEntry>;
  ratings: Record<string, PersonalRating>;
  progress: Record<string, Progress>;
  preferences: Preferences;
  reading: Record<string, Reading>;
  history: Record<string, History>;
  notifications: Record<string, Notification>;
  subtitles?: Record<string, SubtitleChoice>;
  folders?: Record<string, Folder>;
  notes?: Record<string, PersonalNote>;
  rewatches?: Record<string, RewatchRecord>;
  smartFolders?: Record<string, SmartFolder>;
};
export type AvatarColor = FolderColor;
export interface AccountRecoveryMeta {
  active: boolean;
  expiresAt: number | null;
}
export interface AccountStorageUsage {
  rows: number;
  maxRows: number;
  bytes: number;
  maxBytes: number;
}
export interface Account {
  id: number;
  username: string;
  displayName?: string | null;
  avatarColor?: AvatarColor;
  createdAt?: number | null;
  recoveryCode?: AccountRecoveryMeta;
  sessionCount?: number;
  storage?: AccountStorageUsage;
}
export function accountDisplayName(account: Account | null | undefined): string {
  const display = account?.displayName?.trim();
  return display || account?.username || '';
}
export function accountInitial(account: Account | null | undefined): string {
  const label = accountDisplayName(account);
  return label ? label.slice(0, 1).toUpperCase() : '?';
}
export function clearAccountLocalData(previousId?: number | null) {
  clearOfflineReading(previousId ?? null);
  try {
    if (previousId != null) localStorage.removeItem(`afterframe.pendingPlayback.${previousId}`);
    for (const key of [
      'afterframe.recentSearches',
      'afterframe.animeShowAudio',
      'afterframe.captionStyle',
      'afterframe.captionTiming',
      'afterframe.subtitleChoices',
      'afterframe.subtitleSeriesGroup',
      'afterframe.library.viewMode',
      'afterframe.pacing.series',
      'afterframe.pacing.manga',
    ]) {
      localStorage.removeItem(key);
    }
    const spoilerKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith('afterframe.spoilers.')) spoilerKeys.push(k);
    }
    for (const k of spoilerKeys) localStorage.removeItem(k);
  } catch { /* ignore */ }
}
type Session = { account: Account | null; library: Library };
type ApiAccount = { account: Account | null; library: Partial<Library> | null; cursor?: string; partial?: boolean };

function readGuest<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(`afterframe.${key}`) || 'null') ?? fallback; }
  catch { return fallback; }
}

function writeRaw(key: string, value: unknown) {
  try { localStorage.setItem(`afterframe.${key}`, JSON.stringify(value)); return true; }
  catch { return false; }
}

export function guestLibrary(): Library {
  return {
    saved: readGuest('saved', {}), watched: readGuest('watched', {}),
    ratings: readGuest('ratings', {}), progress: readGuest('progress', {}),
    preferences: readGuest('preferences', {}),
    reading: readGuest('reading', {}), history: readGuest('history', {}),
    notifications: {}, subtitles: readGuest('subtitles', {}), folders: readGuest('folders', {}),
    notes: readGuest('notes', {}),
    rewatches: readGuest('rewatches', {}),
    smartFolders: readGuest('smartFolders', {}),
  };
}

export interface LibraryCounts {
  saved: number;
  watched: number;
  ratings: number;
  progress: number;
  reading: number;
  history: number;
  folders: number;
  notes: number;
  rewatches: number;
  smartFolders: number;
  preferences: number;
  total: number;
}

export function countLibraryEntries(lib: Partial<Library> | null | undefined): LibraryCounts {
  const countObj = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).length : 0);
  const saved = countObj(lib?.saved);
  const watched = countObj(lib?.watched);
  const ratings = countObj(lib?.ratings);
  const progress = countObj(lib?.progress);
  const reading = countObj(lib?.reading);
  const history = countObj(lib?.history);
  const folders = countObj(lib?.folders);
  const notes = countObj(lib?.notes);
  const rewatches = countObj(lib?.rewatches);
  const smartFolders = countObj(lib?.smartFolders);
  const preferences = countObj(lib?.preferences);
  const total = saved + watched + ratings + progress + reading + history + folders + notes + rewatches + smartFolders + preferences;
  return { saved, watched, ratings, progress, reading, history, folders, notes, rewatches, smartFolders, preferences, total };
}

export function guestSummary(): LibraryCounts {
  return countLibraryEntries(guestLibrary());
}

export function clearGuestLibrary() {
  return withGuestLibraryLock(() => {
    writeGuestRecords([
      ['saved', {}],
      ['watched', {}],
      ['ratings', {}],
      ['progress', {}],
      ['reading', {}],
      ['history', {}],
      ['subtitles', {}],
      ['folders', {}],
      ['notes', {}],
      ['rewatches', {}],
      ['smartFolders', {}],
      ['preferences', {}],
    ]);
  });
}

export interface LibraryExportBundle {
  schema: 'afterframe-library';
  version: 1;
  exportedAt: string;
  library: Omit<Library, 'notifications'>;
}

export function buildLibraryExport(library: Library): LibraryExportBundle {
  return {
    schema: 'afterframe-library',
    version: 1,
    exportedAt: new Date().toISOString(),
    library: {
      saved: library.saved,
      watched: library.watched,
      ratings: library.ratings,
      progress: library.progress,
      preferences: library.preferences,
      reading: library.reading,
      history: library.history,
      subtitles: library.subtitles ?? {},
      folders: library.folders ?? {},
      notes: library.notes ?? {},
      rewatches: library.rewatches ?? {},
      smartFolders: library.smartFolders ?? {},
    },
  };
}

export function parseLibraryImport(raw: unknown): Partial<Library> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = (raw as { library?: unknown }).library && typeof (raw as { library?: unknown }).library === 'object'
    ? (raw as { library: Record<string, unknown> }).library
    : (raw as Record<string, unknown>);
  const kinds = ['saved', 'watched', 'ratings', 'progress', 'reading', 'subtitles', 'history', 'preferences', 'folders', 'notes', 'rewatches', 'smartFolders'] as const;
  const out: Partial<Library> = {};
  let hasBucket = false;
  for (const kind of kinds) {
    const val = candidate[kind];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      (out as Record<string, unknown>)[kind] = val;
      hasBucket = true;
    }
  }
  return hasBucket ? out : null;
}

function guestChange(update: (library: Library) => Library, keys: (keyof Library)[]) {
  return withGuestLibraryLock(() => {
    const current = guestLibrary();
    const next = update(current);
    try {
      writeGuestRecords(keys.map(key => [key, next[key]] as const));
    } catch {
      throw new Error('This browser could not store your change.');
    }
    return next;
  });
}

async function reconcileGuestCompletedSeries(library: Library, canApply: () => boolean) {
  let updated = false;
  const completed = Object.values(library.saved).filter((item): item is SavedTitle & Title =>
    item.type === 'tv' && item.watchStatus === 'completed' && !item.archiveId);
  for (let offset = 0; offset < completed.length && canApply(); offset += 5) {
    const batch = completed.slice(offset, offset + 5);
    const results = await Promise.allSettled(batch.map(item => request<Details>(`/api/tv/${item.id}`)));
    await withGuestLibraryLock(() => {
      if (!canApply()) return;
      const current = guestLibrary();
      const saved = { ...current.saved };
      let changed = false;
      results.forEach((result, index) => {
        const item = saved[batch[index].key];
        if (result.status !== 'fulfilled' || !item || !hasUnwatchedRelease(item, current.watched, result.value.last_episode_to_air)) return;
        const next = { ...item, watchStatus: 'watching' as const };
        delete next.completedAt;
        saved[item.key] = next;
        changed = true;
      });
      if (changed) {
        writeGuestRecords([['saved', saved]]);
        updated = true;
      }
    });
  }
  return updated;
}

export function savedRating(entry?: PersonalRating) {
  if (!entry) return 0;
  return entry.score * (entry.scale === 10 ? 1 : 2);
}

export function parseRegularEpisodeKey(key: string): { season: number; number: number } | undefined {
  const match = /(?:^|\/)(?:cinesrc-)?s([1-9]\d*)e([1-9]\d*)$/i.exec(key);
  if (!match) return undefined;
  const season = Number(match[1]);
  const number = Number(match[2]);
  if (!Number.isSafeInteger(season) || season < 1 || !Number.isSafeInteger(number) || number < 1) return undefined;
  return { season, number };
}

export function compareEpisodePosition(a: { season: number; number: number }, b: { season: number; number: number }): number {
  return a.season !== b.season ? a.season - b.season : a.number - b.number;
}

export function alternateEpisodeKey(key: string): string | undefined {
  if (/\/cinesrc-s\d+e\d+$/i.test(key)) return key.replace('/cinesrc-', '/');
  const slashIdx = key.indexOf('/');
  if (slashIdx > 0 && /^s\d+e\d+$/i.test(key.slice(slashIdx + 1))) {
    return `${key.slice(0, slashIdx)}/cinesrc-${key.slice(slashIdx + 1)}`;
  }
  return undefined;
}

export function isWatchedKey(watched: Library['watched'] | undefined, key: string): boolean {
  if (!watched || !key) return false;
  if (watched[key]) return true;
  const altKey = alternateEpisodeKey(key);
  return Boolean(altKey && watched[altKey]);
}

export function highestWatchedRegularEpisode(
  itemKey: string,
  watched: Library['watched'] | undefined,
): { season: number; number: number } | undefined {
  if (!watched || !itemKey) return undefined;
  const prefix = `${itemKey}/`;
  let highest: { season: number; number: number } | undefined;
  for (const key of Object.keys(watched)) {
    if (!key.startsWith(prefix)) continue;
    const pos = parseRegularEpisodeKey(key);
    if (pos && (!highest || compareEpisodePosition(pos, highest) > 0)) {
      highest = pos;
    }
  }
  return highest;
}

function resolveRegularEpisodePosition(key: string, entry: Progress): { season: number; number: number } | undefined {
  const ep = entry.episode;
  if (ep && Number.isInteger(ep.season) && ep.season >= 1 && Number.isInteger(ep.number) && ep.number >= 1) {
    return { season: ep.season, number: ep.number };
  }
  return parseRegularEpisodeKey(key);
}

export function resumeEntries(library: Library) {
  if (library.preferences.resume === false) return [];
  const highestWatchedByItem = new Map<string, { season: number; number: number }>();
  for (const key of Object.keys(library.watched)) {
    const slashIdx = key.indexOf('/');
    if (slashIdx <= 0) continue;
    const pos = parseRegularEpisodeKey(key);
    if (!pos) continue;
    const itemKey = key.slice(0, slashIdx);
    const prev = highestWatchedByItem.get(itemKey);
    if (!prev || compareEpisodePosition(pos, prev) > 0) {
      highestWatchedByItem.set(itemKey, pos);
    }
  }

  const kept: [string, Progress][] = [];
  const tvBest = new Map<string, { pos: { season: number; number: number }; entry: [string, Progress] }>();

  for (const pair of Object.entries(library.progress)) {
    const [key, entry] = pair;
    if (!entry.item?.key || entry.time <= 5 || entry.duration - entry.time <= 2) continue;
    const itemKey = entry.item.key;
    const activeRewatch = Boolean(library.rewatches?.[itemKey]?.activeRun);
    if (!activeRewatch && (isWatchedKey(library.watched, key) || library.watched[entry.item.key])) continue;
    if (entry.item.type === 'tv' && !activeRewatch) {
      const epPos = resolveRegularEpisodePosition(key, entry);
      if (epPos) {
        const frontier = highestWatchedByItem.get(itemKey);
        if (frontier && compareEpisodePosition(epPos, frontier) < 0) continue;
        const currentBest = tvBest.get(itemKey);
        if (
          !currentBest
          || compareEpisodePosition(epPos, currentBest.pos) > 0
          || (compareEpisodePosition(epPos, currentBest.pos) === 0 && entry.updated > currentBest.entry[1].updated)
        ) {
          tvBest.set(itemKey, { pos: epPos, entry: pair });
        }
        continue;
      }
    }
    kept.push(pair);
  }

  return [...kept, ...Array.from(tvBest.values(), value => value.entry)]
    .sort(([, a], [, b]) => b.updated - a.updated);
}

function matchesResume(item: Title, key: string, value: Progress) {
  return value.item.key === item.key && (item.type === 'movie'
    ? (key === `${item.key}/cinesrc` || key === item.key)
    : Boolean(value.episode && Number.isInteger(value.episode.season) && Number.isInteger(value.episode.number)) || key.startsWith(`${item.key}/`));
}

export function resumeFor(library: Library, item: Title) {
  return resumeEntries(library).find(([key, value]) => matchesResume(item, key, value))?.[1];
}

// Build once for the current view. Do not retain account data after a library
// change or assume that guest entries will never be updated in place.
export function indexLibraryProgress(library: Library) {
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  for (const key of Object.keys(library.watched)) {
    const slash = key.indexOf('/');
    if (slash < 1 || isSpecialEpisodeKey(key)) continue;
    const normalized = normalizeEpisodeKey(key);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const title = key.slice(0, slash);
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  const latest = new Map<string, Progress>();
  for (const [key, entry] of Object.entries(library.progress)) {
    if (isSpecialEpisodeKey(key) || isWatchedKey(library.watched, key)) continue;
    const title = key.split('/', 1)[0];
    const previous = latest.get(title);
    if (!previous || entry.updated > previous.updated) latest.set(title, entry);
  }
  const entries = resumeEntries(library);
  const resume = new Map<string, Progress>();
  for (const [key, entry] of entries) {
    if (!resume.has(entry.item.key) && matchesResume(entry.item, key, entry)) resume.set(entry.item.key, entry);
  }
  return { counts, latest, entries, resume };
}

export function progressPercent(entry: Progress) {
  const seconds = (entry.ranges ?? []).reduce((sum, [from, to]) => sum + Math.max(0, Math.min(entry.duration, to) - Math.max(0, from)), 0);
  return entry.duration > 0 ? Math.min(100, Math.floor(seconds / entry.duration * 100)) : 0;
}

function normalizeEpisodeKey(key: string): string {
  return key.replace('/cinesrc-', '/');
}

function countUniqueRegularWatchedEpisodes(
  itemKey: string,
  watched: Record<string, unknown>,
  addedKeys?: readonly string[],
  removedKeys?: readonly string[],
): number {
  const prefix = `${itemKey}/`;
  const removed = removedKeys?.length ? new Set(removedKeys) : null;
  const seen = new Set<string>();
  for (const key of Object.keys(watched)) {
    if (!key.startsWith(prefix) || isSpecialEpisodeKey(key) || removed?.has(key)) continue;
    seen.add(normalizeEpisodeKey(key));
  }
  if (addedKeys) {
    for (const key of addedKeys) {
      if (!key.startsWith(prefix) || isSpecialEpisodeKey(key)) continue;
      seen.add(normalizeEpisodeKey(key));
    }
  }
  return seen.size;
}

function resolveTotalEpisodes(item: Title, currentSaved?: SavedTitle): number | undefined {
  if (Number.isSafeInteger(item.totalEpisodes) && (item.totalEpisodes ?? 0) > 0) {
    return item.totalEpisodes;
  }
  if (currentSaved && currentSaved.type !== 'comic' && Number.isSafeInteger(currentSaved.totalEpisodes) && (currentSaved.totalEpisodes ?? 0) > 0) {
    return currentSaved.totalEpisodes;
  }
  return undefined;
}

export function watchedEpisodeCount(item: Title, library: Library): { watched: number; total?: number } {
  if (item.type !== 'tv') return { watched: 0 };
  const watched = countUniqueRegularWatchedEpisodes(item.key, library.watched);
  return { watched, total: item.totalEpisodes };
}

export function effectiveWatchStatus(item: SavedTitle, library: Library, counts?: Map<string, number>): WatchStatus {
  if (item.type !== 'comic') {
    if (item.watchStatus === 'completed' || (item.type === 'movie' && library.watched[item.key])) return 'completed';
    if (item.watchStatus) return item.watchStatus;
    if (item.type === 'tv' && (counts ? counts.has(item.key) : watchedEpisodeCount(item, library).watched > 0)) return 'watching';
  }
  return item.watchStatus ?? 'planned';
}

export type LibraryMediaFilter = '' | 'movie' | 'tv' | 'anime';

export interface LibraryStatsData {
  mode: 'video' | 'reading';
  mediaType: LibraryMediaFilter;
  days: number;
  meanScore: number | null;
  ratedCount: number;
  counts: Record<WatchStatus, number>;
  totalEntries: number;
  rewatched: number;
  episodes: number;
  activeReads: number;
  readingSeconds: number;
  readingHours: number;
  chaptersRead: number;
  pagesRead: number;
  avgMinutesPerChapter: number | null;
}

function matchesVideoType(item: Title | undefined, mediaType: LibraryMediaFilter): boolean {
  return matchesVideoCategory(item, mediaType);
}

function matchesStatsFilter(item: Title | Comic, mode: 'video' | 'reading', mediaType: LibraryMediaFilter): boolean {
  if (mode === 'reading') return item.type === 'comic';
  return item.type !== 'comic' && matchesVideoType(item, mediaType);
}

function computeHistoryWatchTotals(history: Library['history'], mediaType: LibraryMediaFilter) {
  const historyList = Object.entries(history)
    .filter(([, entry]) => matchesVideoType(entry.item, mediaType))
    .sort(([, a], [, b]) => b.updated - a.updated);
  let rewatched = 0;
  const completedKeys = new Set<string>();
  const coveredMediaKeys = new Set<string>();
  let totalSeconds = 0;
  for (let i = historyList.length - 1; i >= 0; i--) {
    const [, entry] = historyList[i];
    if (entry.completed) {
      if (completedKeys.has(entry.mediaKey)) rewatched++;
      else completedKeys.add(entry.mediaKey);
    }
    const watchedPart = Math.min(entry.duration || 0, Math.max(0, entry.coverage || entry.time || 0));
    totalSeconds += watchedPart;
    coveredMediaKeys.add(entry.mediaKey);
    coveredMediaKeys.add(normalizeEpisodeKey(entry.mediaKey));
    if (entry.item?.key && (entry.item.type === 'movie' || entry.mediaKey.endsWith('/cinesrc'))) {
      coveredMediaKeys.add(entry.item.key);
    }
  }
  return { rewatched, totalSeconds, coveredMediaKeys };
}

function estimatedEpisodeSeconds(item: Title | undefined): number {
  return (isAnimeTitle(item) ? 24 : 42) * 60;
}

function computeWatchedTotals(watched: Library['watched'], mediaType: LibraryMediaFilter, coveredMediaKeys: Set<string>) {
  let episodes = 0;
  let extraSeconds = 0;
  const seenEpisodes = new Set<string>();
  for (const [key, entry] of Object.entries(watched)) {
    if (!matchesVideoType(entry.item, mediaType)) continue;
    if (key.includes('/')) {
      const normalized = normalizeEpisodeKey(key);
      if (seenEpisodes.has(normalized)) continue;
      seenEpisodes.add(normalized);
      episodes++;
      if (!coveredMediaKeys.has(key) && !coveredMediaKeys.has(normalized)) {
        extraSeconds += estimatedEpisodeSeconds(entry.item);
      }
    } else if (!coveredMediaKeys.has(key) && !coveredMediaKeys.has(`${key}/cinesrc`)) {
      extraSeconds += (entry.item?.duration || 110) * 60;
    }
  }
  return { episodes, extraSeconds };
}

function computeUnrecordedCompletedMovieSeconds(entries: SavedTitle[], library: Library, coveredMediaKeys: Set<string>): number {
  let extraSeconds = 0;
  for (const item of entries) {
    if (item.type === 'movie' && item.watchStatus === 'completed' && !library.watched[item.key] && !coveredMediaKeys.has(item.key)) {
      extraSeconds += (item.duration || 110) * 60;
    }
  }
  return extraSeconds;
}

export function computeLibraryStats(
  library: Library,
  mode: 'video' | 'reading',
  mediaType: LibraryMediaFilter = '',
): LibraryStatsData {
  const counts: Record<WatchStatus, number> = { watching: 0, completed: 0, hold: 0, dropped: 0, planned: 0 };
  const entries = Object.values(library.saved).filter(item => matchesStatsFilter(item, mode, mediaType));
  for (const item of entries) {
    counts[effectiveWatchStatus(item, library)]++;
  }
  const totalEntries = entries.length;

  const ratedScores = Object.entries(library.ratings)
    .filter(([key, entry]) => !key.includes('/') && matchesStatsFilter(entry.item, mode, mediaType))
    .map(([, entry]) => savedRating(entry))
    .filter(score => score > 0);
  const meanScore = ratedScores.length
    ? ratedScores.reduce((sum, score) => sum + score, 0) / ratedScores.length
    : null;

  if (mode === 'reading') {
    const readingEntries = Object.values(library.reading);
    let readingSeconds = 0;
    let chaptersRead = 0;
    let pagesRead = 0;
    let timedChapters = 0;
    let timedSeconds = 0;
    for (const entry of readingEntries) {
      const secs = Number.isFinite(entry.readSeconds) && (entry.readSeconds ?? 0) > 0 ? (entry.readSeconds ?? 0) : 0;
      const chs = Number.isFinite(entry.chaptersRead) && (entry.chaptersRead ?? 0) > 0
        ? (entry.chaptersRead ?? 0)
        : (Number.isFinite(entry.chapterNumber) && (entry.chapterNumber ?? 0) > 0 ? Math.floor(entry.chapterNumber ?? 0) : 0);
      const pgs = Number.isFinite(entry.pagesRead) && (entry.pagesRead ?? 0) > 0 ? (entry.pagesRead ?? 0) : Math.max(0, entry.page || 0);
      readingSeconds += secs;
      chaptersRead += chs;
      pagesRead += pgs;
      if (secs > 0 && chs > 0) {
        timedSeconds += secs;
        timedChapters += chs;
      }
    }
    const avgMinutesPerChapter = timedChapters > 0 && timedSeconds >= 30
      ? Math.round((timedSeconds / 60 / timedChapters) * 10) / 10
      : null;
    return {
      mode,
      mediaType: '',
      days: readingSeconds / 86400,
      meanScore,
      ratedCount: ratedScores.length,
      counts,
      totalEntries,
      rewatched: 0,
      episodes: 0,
      activeReads: readingEntries.length,
      readingSeconds,
      readingHours: readingSeconds / 3600,
      chaptersRead,
      pagesRead,
      avgMinutesPerChapter,
    };
  }

  const historyTotals = computeHistoryWatchTotals(library.history, mediaType);
  const watchedTotals = computeWatchedTotals(library.watched, mediaType, historyTotals.coveredMediaKeys);
  const movieSeconds = computeUnrecordedCompletedMovieSeconds(entries, library, historyTotals.coveredMediaKeys);
  const totalSeconds = historyTotals.totalSeconds + watchedTotals.extraSeconds + movieSeconds;

  const explicitRewatches = Object.values(library.rewatches ?? {}).reduce((sum, entry) => {
    const saved = library.saved[entry.itemKey];
    if (saved) {
      if (saved.type === 'comic' || !matchesVideoType(saved, mediaType)) return sum;
    } else if (mediaType) {
      const knownItem = Object.values(library.watched).find(w => w.item?.key === entry.itemKey)?.item
        ?? Object.values(library.progress).find(p => p.item?.key === entry.itemKey)?.item
        ?? Object.values(library.history).find(h => h.item?.key === entry.itemKey)?.item;
      if (knownItem) {
        if (!matchesVideoType(knownItem, mediaType)) return sum;
      } else if (mediaType === 'anime' || !entry.itemKey.startsWith(`${mediaType}-`)) {
        return sum;
      }
    }
    return sum + Math.max(0, entry.count || 0);
  }, 0);

  return {
    mode,
    mediaType,
    days: totalSeconds / 86400,
    meanScore,
    ratedCount: ratedScores.length,
    counts,
    totalEntries,
    rewatched: historyTotals.rewatched + explicitRewatches,
    episodes: watchedTotals.episodes,
    activeReads: 0,
    readingSeconds: 0,
    readingHours: 0,
    chaptersRead: 0,
    pagesRead: 0,
    avgMinutesPerChapter: null,
  };
}

export function titleCoverage(item: Title, library: Library, index = indexLibraryProgress(library)) {
  if (library.watched[item.key] || library.saved[item.key]?.watchStatus === 'completed') return 100;
  const completeEpisodes = index.counts.get(item.key) ?? 0;
  const latest = index.latest.get(item.key);
  const partial = latest ? progressPercent(latest) : 0;
  const total = item.totalEpisodes;
  if (item.type === 'tv' && total && (completeEpisodes || partial)) return Math.max(1, Math.min(100, Math.floor((completeEpisodes + partial / 100) / total * 100)));
  if (partial) {
    const cap = item.type === 'tv' ? 99 : 100;
    return Math.min(cap, partial);
  }
  return completeEpisodes ? 1 : 0;
}

export function guestRecommendations(library: Library) {
  const compact = (item: Title) => ({
    key: item.key, id: item.id, title: item.title.slice(0, 120), type: item.type, genreIds: item.genreIds?.slice(0, 12),
    ...(item.totalEpisodes ? { totalEpisodes: item.totalEpisodes } : {}),
  });
  const latest = <T extends { updated: number }>(records: Record<string, T>, limit: number) =>
    Object.values(records).sort((a, b) => b.updated - a.updated).slice(0, limit);
  const saved = Object.values(library.saved).sort((a, b) => b.added - a.added)
    .filter((item): item is SavedTitle & Title => item.type !== 'comic').slice(0, 75);
  const videoRatings = latest(library.ratings, 50).filter((entry): entry is PersonalRating & { item: Title } => entry.item.type !== 'comic');
  const watchedEntries = Object.entries(library.watched)
    .filter(([, entry]) => entry?.item && (entry.item.type === 'movie' || entry.item.type === 'tv'))
    .sort(([, a], [, b]) => b.updated - a.updated)
    .slice(0, 200);
  return {
    history: latest(library.history, 60).map(({ item, mediaKey, completed, coverage, duration, updated }) => ({ item: compact(item), mediaKey, completed, coverage, duration, updated })),
    saved: Object.fromEntries(saved.map(item => [item.key, {
      ...compact(item), watchStatus: item.watchStatus, ...(item.completedAt ? { completedAt: item.completedAt } : {}),
    }])),
    ratings: videoRatings.map(entry => ({ item: compact(entry.item), score: savedRating(entry), scale: 10 })),
    watched: Object.fromEntries(watchedEntries.map(([key, { item, updated }]) => [key, { item: compact(item), updated }])),
  };
}

export async function getSeason(id: number, season: number, signal?: AbortSignal) {
  const result = await request<{ episodes: Episode[] }>(`/api/tv/${id}/season/${season}`, { signal });
  return result.episodes ?? [];
}

function replaceEntry<T>(records: Record<string, T>, key: string, value: T | null) {
  const next = { ...records };
  if (value === null) delete next[key];
  else next[key] = value;
  return next;
}

type MutationKind = 'saved' | 'watched' | 'ratings' | 'preferences' | 'reading' | 'progress' | 'history' | 'subtitles' | 'folders' | 'notes' | 'rewatches' | 'smartFolders' | 'complete-series' | 'notification' | 'notifications-read-all' | 'notification-dismiss' | 'notifications-clear-read';
type DeferredEdit = {
  accountId: number;
  key: string;
  kind: MutationKind;
  label: string;
  at: number;
  expectedAt?: number;
  value: unknown;
};
type UndoableEdit = {
  accountId: number | null;
  kind: 'saved' | 'watched' | 'ratings';
  key: string;
  previous: unknown;
  value: unknown;
  revision?: number;
  label: string;
  companion?: UndoableEdit;
};

const deferredKey = 'afterframe.deferred-edits';

function readDeferred(): DeferredEdit[] {
  try {
    const entries: unknown = JSON.parse(sessionStorage.getItem(deferredKey) || '[]');
    if (!Array.isArray(entries)) return [];
    return entries.filter(entry => Number.isSafeInteger(entry?.accountId) && typeof entry.key === 'string' &&
      typeof entry.label === 'string' && Number.isSafeInteger(entry.at) && entry.at > Date.now() - 15 * 60_000 &&
      ['saved', 'watched', 'ratings', 'preferences', 'reading', 'folders', 'notes', 'rewatches', 'smartFolders', 'complete-series', 'notification', 'notifications-read-all', 'notification-dismiss', 'notifications-clear-read'].includes(entry.kind));
  } catch { return []; }
}

function writeDeferred(edits: DeferredEdit[]) {
  try {
    if (edits.length) sessionStorage.setItem(deferredKey, JSON.stringify(edits));
    else sessionStorage.removeItem(deferredKey);
  } catch { /* The tab can still recover while its current document is open. */ }
}

type MutationResponse = { stale?: boolean; saved?: SavedTitle; updated?: number; revision?: number; prior?: unknown };
type PlaybackEdit = { kind: 'progress' | 'history' | 'saved' | 'subtitles'; key: string; value: unknown; at: number };

function deferredPost(edit: DeferredEdit) {
  const { accountId, key, kind, at, value, expectedAt } = edit;
  if (kind === 'complete-series') {
    const data = value as { item: { key: string; type: 'tv'; totalEpisodes?: number }; episodes: string[] };
    return post<MutationResponse>('/api/account/complete-series', { accountId, ...data });
  }
  if (kind === 'notification') return post<MutationResponse>('/api/account/notifications-read', { accountId, key });
  if (kind === 'notifications-read-all') return post<MutationResponse>('/api/account/notifications-read-all', { accountId });
  if (kind === 'notification-dismiss') return post<MutationResponse>('/api/account/notifications-dismiss', { accountId, key });
  if (kind === 'notifications-clear-read') return post<MutationResponse>('/api/account/notifications-clear-read', { accountId });
  return post<MutationResponse>('/api/account/library', { accountId, kind, key, value, at, expectedAt });
}

const defaultConfirm: ConfirmFn = async () => true;

function pendingServerTimestamp(fullLibrary: Library, kind: string, key: string): number {
  if (kind === 'saved') {
    const saved = fullLibrary.saved[key];
    return (saved?.updated ?? saved?.completedAt ?? saved?.added) || 0;
  }
  if (kind === 'progress' || kind === 'history' || kind === 'reading' || kind === 'subtitles') {
    return fullLibrary[kind]?.[key]?.updated || 0;
  }
  return Infinity;
}

function watchedLabel(item: Title, key: string, nextMarked: boolean): string {
  if (key === item.key) {
    return nextMarked ? `Completed “${item.title}”` : `Unmarked “${item.title}”`;
  }
  return nextMarked ? `Marked episode watched · ${item.title}` : `Marked episode unwatched · ${item.title}`;
}

function unwatchConfirmPrompt(item: Title, key: string) {
  if (item.type === 'movie' && key === item.key) {
    return {
      title: 'Mark as not completed?',
      message: `Remove completed status from “${item.title}”?`,
      confirmLabel: 'Remove completed',
    };
  }
  return {
    title: 'Mark as unwatched?',
    message: `Mark “${item.title}” as unwatched?`,
    confirmLabel: 'Mark unwatched',
  };
}

async function fetchAiredEpisodesInBatches(
  itemId: number,
  seasons: Season[],
  lastEpisode: Episode | null | undefined,
  offset = 0,
  acc: Episode[] = [],
): Promise<Episode[]> {
  if (offset >= seasons.length) return acc;
  const batch = await Promise.all(seasons.slice(offset, offset + 5).map(season => getSeason(itemId, season.season_number)));
  const matched = batch.flat().filter(episode => canMarkCompleted(episode, lastEpisode));
  return fetchAiredEpisodesInBatches(itemId, seasons, lastEpisode, offset + 5, [...acc, ...matched]);
}

async function resolveSeriesMediaKeys(item: Title, details: Details, archiveEpisodeKeys?: string[]): Promise<string[]> {
  if (archiveEpisodeKeys?.length) {
    return archiveEpisodeKeys.map(ep => `${item.key}/${ep}`);
  }
  // A missing season date still requires checking its individual episodes.
  const seasons = (details.seasons || []).filter(season => season.season_number > 0 && season.episode_count > 0 && (!season.air_date || isAired(season)));
  const aired = await fetchAiredEpisodesInBatches(item.id, seasons, details.last_episode_to_air);
  return aired.map(episode => episodeKey(item, episode));
}

function applyCompletedSeries(library: Library, item: Title, completed: SavedTitle, updated: number, mediaKeys: string[]): Library {
  const next = {
    ...library,
    saved: { ...library.saved, [item.key]: completed },
    watched: { ...library.watched },
    progress: { ...library.progress },
  };
  for (const key of mediaKeys) {
    next.watched[key] ??= { item, updated };
    delete next.progress[key];
  }
  return next;
}

const forbiddenImportKeys = new Set(['__proto__', 'constructor', 'prototype']);
const importBucketKinds = ['saved', 'watched', 'ratings', 'progress', 'reading', 'subtitles', 'history', 'folders', 'notes', 'rewatches', 'smartFolders'] as const;
const serverImportOrder = ['watched', 'ratings', 'progress', 'reading', 'subtitles', 'history', 'folders', 'notes', 'rewatches', 'smartFolders', 'saved'] as const;

function buildLibraryImportBatches(incoming: Partial<Library>): Partial<Library>[] {
  const batches: Partial<Library>[] = [];
  let batch: Partial<Library> = {};
  let count = 0;
  let bytes = 0;
  const encoder = new TextEncoder();

  if (incoming.preferences && typeof incoming.preferences === 'object') {
    batch.preferences = incoming.preferences;
    bytes += encoder.encode(JSON.stringify(incoming.preferences)).byteLength;
  }

  for (const kind of serverImportOrder) {
    const bucket = incoming[kind];
    if (!bucket || typeof bucket !== 'object') continue;
    for (const [key, value] of Object.entries(bucket)) {
      const entryBytes = encoder.encode(JSON.stringify({ key, value })).byteLength;
      if (count >= 1000 || (count > 0 && bytes + entryBytes > 900_000)) {
        batches.push(batch);
        batch = {};
        count = 0;
        bytes = 0;
      }
      const target = (batch[kind] ??= {}) as Record<string, unknown>;
      target[key] = value;
      count++;
      bytes += entryBytes;
    }
  }
  if (count > 0 || batches.length === 0) batches.push(batch);
  return batches;
}

function mergeImportBucket(
  target: Record<string, { updated?: number; added?: number }>,
  bucket: unknown,
): { imported: number; skipped: number } {
  if (!bucket || typeof bucket !== 'object') return { imported: 0, skipped: 0 };
  let imported = 0;
  let skipped = 0;
  for (const [key, val] of Object.entries(bucket as Record<string, { updated?: number; added?: number }>)) {
    if (forbiddenImportKeys.has(key) || !val || typeof val !== 'object') {
      skipped++;
      continue;
    }
    const existing = Object.hasOwn(target, key) ? target[key] : undefined;
    const inTs = Number(val.updated ?? val.added ?? 0);
    const curTs = Number(existing?.updated ?? existing?.added ?? 0);
    if (existing && inTs <= curTs) {
      skipped++;
      continue;
    }
    target[key] = val;
    imported++;
  }
  return { imported, skipped };
}

function mergeImportPreferences(target: Preferences, incomingPrefs: unknown): number {
  if (!incomingPrefs || typeof incomingPrefs !== 'object') return 0;
  let imported = 0;
  for (const [k, v] of Object.entries(incomingPrefs)) {
    if (forbiddenImportKeys.has(k) || Object.hasOwn(target, k) || v === undefined) continue;
    (target as Record<string, unknown>)[k] = v;
    imported++;
  }
  return imported;
}

function mergeGuestLibraryImport(current: Library, incoming: Partial<Library>) {
  const next: Library = {
    ...current,
    saved: { ...current.saved },
    watched: { ...current.watched },
    ratings: { ...current.ratings },
    progress: { ...current.progress },
    reading: { ...current.reading },
    history: { ...current.history },
    subtitles: { ...current.subtitles },
    folders: { ...current.folders },
    notes: { ...current.notes },
    rewatches: { ...current.rewatches },
    smartFolders: { ...current.smartFolders },
    preferences: { ...current.preferences },
  };
  let totalImported = 0;
  let skipped = 0;
  for (const kind of importBucketKinds) {
    const stats = mergeImportBucket(next[kind] as Record<string, { updated?: number; added?: number }>, incoming[kind]);
    totalImported += stats.imported;
    skipped += stats.skipped;
  }
  totalImported += mergeImportPreferences(next.preferences, incoming.preferences);
  return { next, totalImported, skipped };
}

export function useLibrary(confirmAction: ConfirmFn = defaultConfirm) {
  const [session, setSession] = useState<Session>(() => ({ account: null, library: guestLibrary() }));
  const [state, setState] = useState<'loading' | 'guest' | 'account' | 'expired' | 'unavailable'>('loading');
  const [pending, setPending] = useState<string[]>([]);
  const [completing, setCompleting] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [undoable, setUndoable] = useState<UndoableEdit>();
  const lastUndoableRef = useRef<UndoableEdit | undefined>(undefined);
  const [mutationMessage, setMutationMessage] = useState('');
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [deferred, setDeferred] = useState(readDeferred);
  const [recoveryStatus, setRecoveryStatus] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [replaying, setReplaying] = useState(false);
  const replayingRef = useRef(false);
  const running = useRef(new Set<string>());
  const tvStatusSyncQueue = useRef(new Map<string, Promise<void>>());
  const queuedReading = useRef(new Map<string, { accountId: number | null; entry: Reading }>());
  const playbackQueue = useRef(Promise.resolve());
  const pendingPlaybackMapRef = useRef(new Map<string, { account: Account; edit: PlaybackEdit }>());
  const supportsCheckpoints = useRef(true);
  const drainingPlaybackRef = useRef(false);
  const inflightPlaybackCountRef = useRef(0);
  const deferredRefreshRef = useRef(false);
  const pendingRetryTimerRef = useRef<number | undefined>(undefined);
  const inflightRefreshRef = useRef<{ revision: number; promise: Promise<void> } | null>(null);
  const lastRefreshAtRef = useRef(0);
  // Keep the last server snapshot separate from optimistic local edits.
  const snapshotRef = useRef<ApiAccount | null>(null);
  const revision = useRef(0);
  const identity = useRef<number | null>(null);
  const expiredIdentity = useRef<number | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const ready = state === 'guest' || state === 'account';
  const readyRef = useRef(ready);
  readyRef.current = ready;

  useEffect(() => () => {
    clearTimeout(pendingRetryTimerRef.current);
  }, []);

  const flushPendingPlayback = useCallback((account: Account, fullLibrary: Library) => {
    const pendingKey = `pendingPlayback.${account.id}`;
    const queued = readGuest<Record<string, { value: unknown; at: number }>>(pendingKey, {});
    const retries: [kind: 'progress' | 'history' | 'saved' | 'reading' | 'subtitles', key: string, value: unknown, at: number][] = [];
    for (const [recordKey, entry] of Object.entries(queued)) {
      const separator = recordKey.indexOf('/');
      const kind = recordKey.slice(0, separator);
      const key = recordKey.slice(separator + 1);
      const serverTs = pendingServerTimestamp(fullLibrary, kind, key);
      if ((kind === 'progress' || kind === 'history' || kind === 'saved' || kind === 'reading' || kind === 'subtitles') && entry?.at >= serverTs) {
        retries.push([kind, key, entry.value, entry.at]);
      } else {
        delete queued[recordKey];
      }
    }
    writeRaw(pendingKey, queued);
    for (const [kind, key, value, at] of retries) {
      playbackQueue.current = playbackQueue.current.catch(() => {}).then(async () => {
        if (identity.current !== account.id) return;
        try {
          const result = await post<MutationResponse>('/api/account/library', { accountId: account.id, kind, key, value, at });
          const current = readGuest<Record<string, { value: unknown; at: number }>>(pendingKey, {});
          const recordKey = `${kind}/${key}`;
          if (current[recordKey]?.at === at) {
            delete current[recordKey];
            writeRaw(pendingKey, current);
          }
          if (!result.stale && identity.current === account.id) {
            setSession(stateNow => ({
              ...stateNow,
              library: {
                ...stateNow.library,
                [kind]: replaceEntry((stateNow.library[kind] ?? {}) as Record<string, unknown>, key, value),
              },
            }));
          }
        } catch { /* Will retry on next reconnect. */ }
      });
    }
  }, []);

  const applyAccount = useCallback((account: ApiAccount['account'], library: ApiAccount['library']) => {
    identity.current = account?.id ?? null;
    expiredIdentity.current = null;
    const fullLibrary: Library = account
      ? { saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {}, notifications: {}, subtitles: {}, folders: {}, notes: {}, rewatches: {}, smartFolders: {}, ...library }
      : guestLibrary();
    rememberReadingOwner(account?.id ?? null);
    mirrorOfflineReading(Object.values(fullLibrary.reading), account?.id ?? null);
    setSession({ account, library: fullLibrary });
    setState(account ? 'account' : 'guest');
    setError('');
    setProblems({});
    setUndoable(current => current?.accountId === identity.current ? current : undefined);
    if (account) flushPendingPlayback(account, fullLibrary);
  }, [flushPendingPlayback]);

  function broadcastAccountSync(accountId: number | null) {
    try {
      localStorage.setItem('afterframe.account-sync', JSON.stringify({ accountId, at: Date.now() }));
    } catch { /* Cross-tab broadcast optional. */ }
  }

  function updateAccountProfile(account: Account) {
    revision.current++;
    setSession(current => ({ ...current, account }));
    broadcastAccountSync(account.id);
  }

  function updateAccount(account: ApiAccount['account'], library: ApiAccount['library']) {
    snapshotRef.current = null;
    revision.current++;
    applyAccount(account, library);
    setUndoable(undefined);
    setMutationMessage('');
    setRecoveryStatus('');
    setRecoveryError('');
    broadcastAccountSync(account?.id ?? null);
  }

  const refresh = useCallback(async () => {
    if (running.current.size || replayingRef.current) return;
    if (drainingPlaybackRef.current || inflightPlaybackCountRef.current > 0) {
      deferredRefreshRef.current = true;
      return;
    }
    if (inflightRefreshRef.current && inflightRefreshRef.current.revision === revision.current) {
      return inflightRefreshRef.current.promise;
    }
    const current = ++revision.current;
    const entry = {
      revision: current,
      promise: Promise.resolve(),
    };
    entry.promise = (async () => {
      try {
        lastRefreshAtRef.current = Date.now();
        const base = snapshotRef.current;
        const response = await request<ApiAccount>('/api/account', {
          cache: 'no-store', headers: { 'X-Library-Revision': base?.cursor ?? 'initial' },
        });
        if (current !== revision.current || running.current.size || drainingPlaybackRef.current || inflightPlaybackCountRef.current > 0) return;
        const { account, cursor } = response;
        if (response.partial && (!base?.cursor || !account || base.account?.id !== account.id)) {
          snapshotRef.current = null;
          throw new Error('Invalid library revision');
        }
        const library = response.partial ? { ...base?.library, ...response.library } : response.library;
        if (!account && expiredIdentity.current !== null) return;
        snapshotRef.current = account && cursor ? { account, library, cursor } : null;
        applyAccount(account, library);
        if (!account) {
          const canApply = () => current === revision.current && identity.current === null && !running.current.size;
          await reconcileGuestCompletedSeries(guestLibrary(), canApply).catch(() => {});
          if (canApply()) setSession(stateNow => ({ ...stateNow, library: guestLibrary() }));
        }
      } catch {
        if (current === revision.current) {
          setState(currentState => currentState === 'expired' ? currentState : 'unavailable');
          setError('Could not verify your session. Your library is read-only until it reconnects.');
        }
      } finally {
        if (inflightRefreshRef.current === entry) inflightRefreshRef.current = null;
      }
    })();
    inflightRefreshRef.current = entry;
    return entry.promise;
  }, [applyAccount]);

  useEffect(() => {
    void refresh();
    // Revalidate on interaction without waking both services for an idle tab.
    const activity = () => {
      if (!document.hidden && readyRef.current && Date.now() - lastRefreshAtRef.current >= 5 * 60_000) {
        void refresh();
      }
    };
    const inputs = ['pointerdown', 'keydown', 'wheel', 'click'] as const;
    for (const type of inputs) window.addEventListener(type, activity, { capture: true, passive: true });
    const restore = (event: Event) => {
      if (event.type === 'pageshow' && !(event as PageTransitionEvent).persisted) return;
      if (event.type === 'focus' && Date.now() - lastRefreshAtRef.current < 5_000) return;
      if (!document.hidden) void refresh();
    };
    const storage = (event: StorageEvent) => {
      if (event.key === 'afterframe.account-sync' && event.newValue) {
        try {
          const parsed = JSON.parse(event.newValue) as { accountId?: number | null };
          // A hidden tab will refresh on visibilitychange. Never postpone
          // sign-out or switching accounts.
          if (parsed?.accountId !== identity.current || (identity.current !== null && !document.hidden)) void refresh();
        } catch { /* Ignore malformed cross-tab signal. */ }
        return;
      }
      if (event.key === null || event.key.startsWith('afterframe.')) {
        if (identity.current === null && expiredIdentity.current === null) {
          setSession(current => ({ ...current, library: guestLibrary() }));
        }
      }
    };
    window.addEventListener('pageshow', restore);
    window.addEventListener('online', restore);
    window.addEventListener('focus', restore);
    document.addEventListener('visibilitychange', restore);
    window.addEventListener('storage', storage);
    return () => {
      for (const type of inputs) window.removeEventListener(type, activity, true);
      window.removeEventListener('pageshow', restore);
      window.removeEventListener('online', restore);
      window.removeEventListener('focus', restore);
      document.removeEventListener('visibilitychange', restore);
      window.removeEventListener('storage', storage);
    };
  }, [refresh]);

  // Guest release checks use local data. They don't require a session lookup.
  useEffect(() => {
    if (state !== 'guest') return;
    let checking = false;
    let disposed = false;
    const timer = window.setInterval(async () => {
      if (checking || document.hidden || running.current.size || inflightRefreshRef.current) return;
      const current = revision.current;
      const canApply = () => !disposed && current === revision.current && identity.current === null && !running.current.size;
      checking = true;
      try {
        const changed = await reconcileGuestCompletedSeries(sessionRef.current.library, canApply);
        if (changed && canApply()) setSession(previous => ({ ...previous, library: guestLibrary() }));
      } catch { /* Retry on the next release check. */ }
      finally { checking = false; }
    }, 5 * 60_000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [state]);

  useEffect(() => {
    if (state !== 'unavailable') return;
    const delays = [3_000, 8_000, 20_000, 60_000];
    let attempt = 0;
    let timer = 0;
    let cancelled = false;
    const schedule = () => {
      if (cancelled) return;
      const delay = delays[Math.min(attempt, delays.length - 1)];
      timer = window.setTimeout(() => {
        attempt += 1;
        if (!document.hidden && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
          void refresh().finally(schedule);
        } else {
          schedule();
        }
      }, delay);
    };
    schedule();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [state, refresh]);

  function removeDeferred(edit: DeferredEdit) {
    setDeferred(current => {
      const next = current.filter(entry => entry.accountId !== edit.accountId || entry.key !== edit.key || entry.kind !== edit.kind || entry.at !== edit.at);
      writeDeferred(next);
      return next;
    });
  }

  function holdEdit(edit: DeferredEdit) {
    setDeferred(current => {
      const next = [...current.filter(entry => entry.accountId !== edit.accountId || entry.key !== edit.key || entry.kind !== edit.kind), edit];
      writeDeferred(next);
      return next;
    });
  }

  async function change(key: string, operation: (account: Account | null, send: (edit: DeferredEdit) => ReturnType<typeof deferredPost>) => Promise<(library: Library) => Library>): Promise<boolean> {
    if (!readyRef.current || replayingRef.current || running.current.has(key)) return false;
    revision.current++;
    running.current.add(key);
    setPending([...running.current]);
    setProblems(current => ({ ...current, [key]: '' }));
    const owner = sessionRef.current.account;
    let attempted: DeferredEdit | undefined;
    try {
      const update = await operation(owner, edit => { attempted = edit; return deferredPost(edit); });
      if (identity.current === (owner?.id ?? null)) {
        const nextLibrary = update(sessionRef.current.library);
        sessionRef.current = { ...sessionRef.current, library: nextLibrary };
        setSession(current => ({ ...current, library: update(current.library) }));
      }
      if (owner) broadcastAccountSync(owner.id);
      return true;
    } catch (error_) {
      const message = error_ instanceof Error ? error_.message : 'Could not save this change.';
      if (owner && error_ instanceof RequestError && error_.status === 401) {
        if (identity.current !== owner.id) return false;
        expiredIdentity.current = owner.id;
        if (attempted) holdEdit(attempted);
        setState('expired');
        setError(`Your session expired. Sign back in as ${owner.username} to recover your change.`);
        setSession(current => ({ ...current, account: null }));
      }
      if (owner && attempted && identity.current === owner.id && (!(error_ instanceof RequestError) || error_.status >= 500 || error_.status === 429)) holdEdit(attempted);
      setProblems(current => ({ ...current, [key]: error_ instanceof RequestError && error_.status === 403
        ? 'This account does not have permission to make the change.' : message }));
      return false;
    } finally {
      running.current.delete(key);
      setPending([...running.current]);
    }
  }

  function edit<K extends 'saved' | 'watched' | 'ratings'>(
    kind: K, key: string, value: Library[K][string] | null, label: string, reverse?: UndoableEdit,
  ) {
    lastUndoableRef.current = undefined;
    setUndoable(undefined);
    setMutationMessage('');
    return change(key, async (account, send) => {
      let prior: unknown = (sessionRef.current.library[kind] as Record<string, unknown>)[key] ?? null;
      let nextRevision: number | undefined;
      const update = (library: Library) => {
        const records = library[kind] as Record<string, Library[K][string]>;
        return { ...library, [kind]: replaceEntry(records, key, value) };
      };
      if (!account) {
        await guestChange(current => {
          prior = (current[kind] as Record<string, unknown>)[key] ?? null;
          if (reverse && JSON.stringify(prior) !== JSON.stringify(reverse.value)) {
            throw new Error('This item changed after your edit. Its newer state was kept.');
          }
          return update(current);
        }, [kind]);
      } else {
        const result = await send({ accountId: account.id, kind, key, value, label, at: Date.now(), expectedAt: reverse?.revision });
        if (result.stale) {
          if (reverse) throw new Error('This item changed after your edit. Its newer state was kept.');
          const { account: owner, library: latest } = await request<ApiAccount>('/api/account');
          if (owner?.id !== account.id || !latest) throw new RequestError('Your session changed.', 401);
          return library => ({ ...library, [kind]: replaceEntry(library[kind] as Record<string, Library[K][string]>, key,
            (latest[kind] as Record<string, Library[K][string]> | undefined)?.[key] ?? null) });
        }
        if ('prior' in result) prior = result.prior;
        nextRevision = result.revision;
      }
      setMutationMessage(reverse ? 'Change undone.' : label);
      if (!reverse) {
        const undoEntry: UndoableEdit = { accountId: account?.id ?? null, kind, key, previous: prior, value, revision: nextRevision, label };
        lastUndoableRef.current = undoEntry;
        setUndoable(undoEntry);
      }
      return account ? update : guestLibrary;
    });
  }

  async function undo(inverse: UndoableEdit) {
    if ((sessionRef.current.account?.id ?? null) !== inverse.accountId || running.current.has(inverse.key)) return;
    await edit(inverse.kind, inverse.key,
      inverse.previous as Library[typeof inverse.kind][string] | null, `Undo ${inverse.label.toLowerCase()}`, inverse);
    if (inverse.companion && (sessionRef.current.account?.id ?? null) === inverse.companion.accountId && !running.current.has(inverse.companion.key)) {
      await edit(inverse.companion.kind, inverse.companion.key,
        inverse.companion.previous as Library[typeof inverse.companion.kind][string] | null,
        `Undo ${inverse.companion.label.toLowerCase()}`, inverse.companion);
    }
  }

  function setPreference<K extends keyof Preferences>(key: K, value: NonNullable<Preferences[K]>, label: string) {
    return change(`preference/${key}`, async (account, send) => {
      const update = (library: Library) => ({ ...library, preferences: { ...library.preferences, [key]: value } });
      if (!account) {
        await guestChange(update, ['preferences']);
        return guestLibrary;
      }
      const result = await send({ accountId: account.id, kind: 'preferences', key, value, label, at: Date.now() });
      if (!result.stale) return update;
      const { account: owner, library: latest } = await request<ApiAccount>('/api/account');
      if (owner?.id !== account.id || !latest) throw new RequestError('Your session changed.', 401);
      return library => ({ ...library, preferences: { ...library.preferences, [key]: latest.preferences?.[key] } });
    });
  }

  function schedulePendingRetry(accountId: number) {
    if (pendingRetryTimerRef.current !== undefined || identity.current !== accountId) return;
    pendingRetryTimerRef.current = window.setTimeout(() => {
      pendingRetryTimerRef.current = undefined;
      const activeAccount = sessionRef.current.account;
      if (
        activeAccount
        && activeAccount.id === accountId
        && identity.current === accountId
        && !document.hidden
        && (typeof navigator === 'undefined' || navigator.onLine !== false)
      ) {
        flushPendingPlayback(activeAccount, sessionRef.current.library);
      }
    }, 10_000);
  }

  async function sendPlaybackMutation(account: Account, edits: PlaybackEdit[], immediate: boolean) {
    if (identity.current !== account.id) return;
    const pendingKey = `pendingPlayback.${account.id}`;
    inflightPlaybackCountRef.current += 1;
    revision.current++;
    try {
      const result = await post<MutationResponse>(
        '/api/account/library',
        { accountId: account.id, ...(edits.length === 1 ? edits[0] : { playback: edits }) },
        immediate ? { keepaliveImmediate: true } : undefined,
      );
      revision.current++;
      const queued = readGuest<Record<string, { value: unknown; at: number }>>(pendingKey, {});
      for (const { kind, key, at } of edits) {
        const recordKey = `${kind}/${key}`;
        if (queued[recordKey]?.at === at) delete queued[recordKey];
      }
      writeRaw(pendingKey, queued);
      if (result.stale && identity.current === account.id) {
        deferredRefreshRef.current = true;
      }
    } catch (error_) {
      if (edits.length > 1 && error_ instanceof RequestError && [400, 413].includes(error_.status)) {
        // A rolling deployment may still route to an API that only accepts single edits.
        if (error_.message === 'Invalid library entry.') supportsCheckpoints.current = false;
        for (const edit of edits) await sendPlaybackMutation(account, [edit], immediate);
        return;
      }
      if (error_ instanceof RequestError && error_.status === 401) {
        if (identity.current !== account.id) return;
        expiredIdentity.current = account.id;
        setState('expired');
        setError(`Your session expired. Sign back in as ${account.username} to keep saving progress.`);
        setSession(current => ({ ...current, account: null }));
        return;
      }
      if (!(error_ instanceof RequestError) || error_.status >= 500 || error_.status === 429) {
        schedulePendingRetry(account.id);
      }
    } finally {
      inflightPlaybackCountRef.current = Math.max(0, inflightPlaybackCountRef.current - 1);
      if (inflightPlaybackCountRef.current === 0 && !drainingPlaybackRef.current && deferredRefreshRef.current) {
        deferredRefreshRef.current = false;
        void refresh();
      }
    }
  }

  async function drainPlaybackQueue() {
    if (drainingPlaybackRef.current) return;
    drainingPlaybackRef.current = true;
    try {
      // Progress and history are recorded synchronously from one player sample.
      await Promise.resolve();
      while (pendingPlaybackMapRef.current.size > 0) {
        const nextEntry = pendingPlaybackMapRef.current.entries().next().value;
        if (!nextEntry) break;
        const [recordKey, { account, edit }] = nextEntry;
        pendingPlaybackMapRef.current.delete(recordKey);
        const edits = [edit];
        if (supportsCheckpoints.current && edit.kind === 'progress' && edit.value) {
          for (const [otherKey, other] of pendingPlaybackMapRef.current) {
            if (other.account.id !== account.id || other.edit.kind !== 'history'
              || (other.edit.value as History | null)?.mediaKey !== edit.key) continue;
            // Leave room under the browser's keepalive request size limit.
            if (new Blob([JSON.stringify([edit, other.edit])]).size <= 60 * 1024) {
              edits.push(other.edit);
              pendingPlaybackMapRef.current.delete(otherKey);
            }
            break;
          }
        }
        await sendPlaybackMutation(account, edits, false);
      }
    } finally {
      drainingPlaybackRef.current = false;
      if (pendingPlaybackMapRef.current.size > 0) {
        void drainPlaybackQueue();
      } else if (inflightPlaybackCountRef.current === 0 && deferredRefreshRef.current) {
        deferredRefreshRef.current = false;
        void refresh();
      }
    }
  }

  function recordPlaybackEntry<K extends 'progress' | 'history' | 'saved' | 'subtitles'>(
    kind: K,
    key: string,
    value: NonNullable<Library[K]>[string] | null,
    at = Date.now(),
    options?: { immediate?: boolean; localOnly?: boolean },
  ) {
    if (!readyRef.current || replayingRef.current) return;
    const owner = sessionRef.current.account;
    const ownerId = owner?.id ?? null;
    const currentBucket = (sessionRef.current.library[kind] ?? {}) as Record<string, { updated?: number }>;
    const existingUpdated = currentBucket[key]?.updated ?? 0;
    const effectiveAt = kind === 'saved'
      ? at
      : Math.max(at, Number.isFinite(existingUpdated) ? existingUpdated + 1 : at);
    const effectiveValue = value && typeof value === 'object' && kind !== 'saved' && effectiveAt !== at
      ? { ...value, updated: effectiveAt }
      : value;

    revision.current++;
    const updateBucket = (records: Record<string, NonNullable<Library[K]>[string]>) =>
      replaceEntry(records, key, effectiveValue as NonNullable<Library[K]>[string] | null);
    sessionRef.current = {
      ...sessionRef.current,
      library: {
        ...sessionRef.current.library,
        [kind]: updateBucket((sessionRef.current.library[kind] ?? {}) as Record<string, NonNullable<Library[K]>[string]>),
      },
    };
    setSession(current => {
      if ((current.account?.id ?? null) !== ownerId) return current;
      const records = (current.library[kind] ?? {}) as Record<string, NonNullable<Library[K]>[string]>;
      return { ...current, library: { ...current.library, [kind]: updateBucket(records) } };
    });
    if (!owner) {
      void guestChange(library => {
        const records = (library[kind] ?? {}) as Record<string, NonNullable<Library[K]>[string]>;
        return { ...library, [kind]: updateBucket(records) };
      }, [kind]).catch(() => {});
      return;
    }
    const pendingKey = `pendingPlayback.${owner.id}`;
    const recordKey = `${kind}/${key}`;
    const edit = { kind, key, value: effectiveValue, at: effectiveAt };
    const stored = writeRaw(pendingKey, { ...readGuest<Record<string, unknown>>(pendingKey, {}), [recordKey]: { value: effectiveValue, at: effectiveAt } });
    if (stored && options?.localOnly && !options.immediate) return;
    if (options?.immediate) {
      pendingPlaybackMapRef.current.delete(recordKey);
      void sendPlaybackMutation(owner, [edit], true);
      return;
    }
    pendingPlaybackMapRef.current.set(recordKey, { account: owner, edit });
    void drainPlaybackQueue();
  }

  function maybeAutoAddWatching(item: Title, at = Date.now()) {
    if (sessionRef.current.library.preferences.autoAddWatching === false) return;
    if (item.type !== 'tv' && item.type !== 'movie') return;
    const currentSaved = sessionRef.current.library.saved[item.key];
    if (!currentSaved) {
      recordPlaybackEntry('saved', item.key, { ...item, added: at, updated: at, watchStatus: 'watching' as const }, at);
    } else if (currentSaved.type !== 'comic' && (!currentSaved.watchStatus || currentSaved.watchStatus === 'planned')) {
      recordPlaybackEntry('saved', item.key, { ...currentSaved, updated: at, watchStatus: 'watching' as const }, at);
    }
  }

  function recordProgress(key: string, value: Progress | null, options?: { immediate?: boolean; localOnly?: boolean }) {
    const at = value?.updated ?? Date.now();
    recordPlaybackEntry('progress', key, value, at, options);
    if (value && Number.isFinite(value.duration) && value.duration > 0) {
      const covered = value.ranges?.length ? watchedSeconds(value.ranges, value.duration) : value.time;
      const meaningful = value.item.type === 'tv'
        ? (covered >= 180 || covered / value.duration >= 0.25)
        : (covered >= 300 || covered / value.duration >= 0.2);
      if (meaningful) maybeAutoAddWatching(value.item, at);
    }
  }

  function recordHistory(id: string, value: History, at = value.updated, options?: { immediate?: boolean; localOnly?: boolean }) {
    recordPlaybackEntry('history', id, value, at, options);
  }

  function recordSubtitle(key: string, value: SubtitleChoice | null) {
    const at = value?.updated ?? Date.now();
    recordPlaybackEntry('subtitles', key, value, at);
  }

  async function persistReadingStep(
    account: Account | null,
    send: (edit: DeferredEdit) => ReturnType<typeof deferredPost>,
    key: string,
    accountId: number | null,
    value: Reading,
  ) {
    const update = (library: Library, stored: Reading | null = value) => ({ ...library, reading: replaceEntry(library.reading, key, stored) });
    if (!account) {
      await guestChange(library => ((library.reading[key]?.updated ?? 0) > value.updated ? library : update(library)), ['reading']);
      if (identity.current === null && expiredIdentity.current === null) {
        setSession(current => ({ ...current, library: guestLibrary() }));
      }
      return;
    }
    const result = await send({ accountId: account.id, key, kind: 'reading', value, label: `Save reading position for ${value.item.title}`, at: value.updated });
    acknowledgeOfflineReading(account.id, key, value.updated);
    let stored: Reading | null = value;
    if (result.stale) {
      const latest = await request<ApiAccount>('/api/account');
      if (latest.account?.id !== account.id || !latest.library) throw new RequestError('Your session changed.', 401);
      stored = latest.library.reading?.[key] ?? null;
    }
    if (identity.current === accountId) {
      setSession(current => ({ ...current, library: update(current.library, stored) }));
    }
  }

  async function drainQueuedReading(
    account: Account | null,
    send: (edit: DeferredEdit) => ReturnType<typeof deferredPost>,
    key: string,
    accountId: number | null,
  ): Promise<void> {
    const next = queuedReading.current.get(key);
    if (next?.accountId !== accountId || identity.current !== accountId) return;
    queuedReading.current.delete(key);
    await persistReadingStep(account, send, key, accountId, next.entry);
    return drainQueuedReading(account, send, key, accountId);
  }

  function maybeAutoAddReading(item: Comic, at = Date.now(), completedFinalChapter = false) {
    if (sessionRef.current.library.preferences.autoAddReading === false) return;
    if (item.type !== 'comic') return;
    const currentSaved = sessionRef.current.library.saved[item.key];
    if (!currentSaved) {
      const watchStatus: WatchStatus = completedFinalChapter ? 'completed' : 'watching';
      recordPlaybackEntry('saved', item.key, {
        ...item,
        added: at,
        updated: at,
        watchStatus,
        ...(completedFinalChapter ? { completedAt: at } : {}),
      }, at);
    } else if (currentSaved.type === 'comic') {
      const status = currentSaved.watchStatus;
      if (completedFinalChapter && (!status || status === 'planned' || status === 'watching')) {
        recordPlaybackEntry('saved', item.key, { ...currentSaved, updated: at, watchStatus: 'completed' as const, completedAt: at }, at);
      } else if (!completedFinalChapter && (!status || status === 'planned')) {
        recordPlaybackEntry('saved', item.key, { ...currentSaved, updated: at, watchStatus: 'watching' as const }, at);
      }
    }
  }

  function recordReading(entry: Reading, options?: { completedFinalChapter?: boolean }) {
    const offlineOwner = readyRef.current ? sessionRef.current.account?.id ?? null : offlineReadingOwner();
    if (!saveOfflineReading(entry, offlineOwner) && !readyRef.current) {
      setProblems(current => ({ ...current, [`reading/${entry.item.key}`]: 'Browser storage is full or disabled. This reading position could not be saved on this device.' }));
      return;
    }
    if (!readyRef.current && state === 'unavailable' && offlineOwner === null) {
      void guestChange(library => ({ ...library, reading: replaceEntry(library.reading, entry.item.key, entry) }), ['reading']);
      return;
    }
    if (!readyRef.current || replayingRef.current) return;
    const key = entry.item.key;
    const accountId = sessionRef.current.account?.id ?? null;
    const queued = queuedReading.current.get(key);
    const previousMarks = (queued?.accountId === accountId ? queued.entry.chapterMarks : undefined) ?? sessionRef.current.library.reading[key]?.chapterMarks;
    if (previousMarks || entry.chapterMarks) entry = { ...entry, chapterMarks: { ...previousMarks, ...entry.chapterMarks } };
    const mutationKey = `reading/${key}`;
    queuedReading.current.set(key, { accountId, entry });
    maybeAutoAddReading(entry.item, entry.updated, options?.completedFinalChapter === true);
    if (running.current.has(mutationKey)) return;
    return change(mutationKey, async (account, send) => {
      try {
        await drainQueuedReading(account, send, key, accountId);
      } finally {
        if (queuedReading.current.get(key)?.accountId === accountId) queuedReading.current.delete(key);
      }
      return library => library;
    });
  }

  function removeReading(key: string) {
    return change(`reading/${key}`, async (account, send) => {
      removeOfflineReading(account?.id ?? null, key);
      const update = (library: Library) => ({ ...library, reading: replaceEntry(library.reading, key, null) });
      if (!account) {
        await guestChange(update, ['reading']);
        return guestLibrary;
      }
      await send({ accountId: account.id, key, kind: 'reading', value: null, label: 'Remove from Continue reading', at: Date.now() });
      return update;
    });
  }

  function removeHistory(id: string): History | undefined {
    const existing = sessionRef.current.library.history[id];
    recordPlaybackEntry('history', id, null, Date.now());
    return existing;
  }

  function clearHistory() {
    return change('clear-history', async account => {
      const update = (library: Library) => ({ ...library, history: {} });
      if (!account) {
        await guestChange(update, ['history']);
        return guestLibrary;
      }
      await post('/api/account/clear-history', { accountId: account.id });
      return update;
    });
  }

  function markAllNotificationsRead() {
    return change('notifications-read-all', async (account, send) => {
      if (!account) throw new Error('Sign in to update your notifications.');
      await send({ accountId: account.id, kind: 'notifications-read-all', key: 'all', value: true, label: 'Mark all notifications as read', at: Date.now() });
      broadcastAccountSync(account.id);
      return library => ({
        ...library,
        notifications: Object.fromEntries(
          Object.entries(library.notifications).map(([key, entry]) => [key, { ...entry, read: true }]),
        ),
      });
    });
  }

  function clearReadNotifications() {
    return change('notifications-clear-read', async (account, send) => {
      if (!account) throw new Error('Sign in to update your notifications.');
      await send({ accountId: account.id, kind: 'notifications-clear-read', key: 'read', value: null, label: 'Clear read notifications', at: Date.now() });
      broadcastAccountSync(account.id);
      return library => ({
        ...library,
        notifications: Object.fromEntries(
          Object.entries(library.notifications).filter(([, entry]) => !entry.read),
        ),
      });
    });
  }

  function saveFolder(folder: Folder | null, id: string, label: string) {
    return change(`folder/${id}`, async (account, send) => {
      const update = (library: Library) => ({
        ...library,
        folders: replaceEntry(library.folders ?? {}, id, folder),
      });
      if (!account) {
        await guestChange(update, ['folders']);
        return guestLibrary;
      }
      await send({ accountId: account.id, kind: 'folders', key: id, value: folder, label, at: Date.now() });
      return update;
    });
  }

  function toggleFolderRanked(id: string) {
    const existing = sessionRef.current.library.folders?.[id];
    if (!existing) return Promise.resolve(false);
    const nextRanked = !existing.ranked;
    const updated: Folder = { ...existing, ranked: nextRanked || undefined, updated: Date.now() };
    return saveFolder(updated, id, nextRanked ? `Enabled ranking on “${existing.name}”` : `Disabled ranking on “${existing.name}”`);
  }

  function reorderFolderItems(id: string, nextItems: string[]) {
    const existing = sessionRef.current.library.folders?.[id];
    if (!existing) return Promise.resolve(false);
    const updated: Folder = { ...existing, items: nextItems, updated: Date.now() };
    return saveFolder(updated, id, `Reordered “${existing.name}”`);
  }

  function saveNote(key: string, title: string, rawText: string, spoiler = false) {
    const text = rawText.trim().slice(0, 2000);
    const note: PersonalNote | null = text
      ? { key, title: title.slice(0, 300), text, ...(spoiler ? { spoiler: true } : {}), updated: Date.now() }
      : null;
    return change(`note/${key}`, async (account, send) => {
      const update = (library: Library) => ({
        ...library,
        notes: replaceEntry(library.notes ?? {}, key, note),
      });
      if (!account) {
        await guestChange(update, ['notes']);
        return guestLibrary;
      }
      await send({ accountId: account.id, kind: 'notes', key, value: note, label: note ? `Saved note for “${title}”` : `Removed note for “${title}”`, at: Date.now() });
      return update;
    });
  }

  function saveRewatch(itemKey: string, record: RewatchRecord | null, label: string) {
    return change(`rewatch/${itemKey}`, async (account, send) => {
      const update = (library: Library) => ({
        ...library,
        rewatches: replaceEntry(library.rewatches ?? {}, itemKey, record),
      });
      if (!account) {
        await guestChange(update, ['rewatches']);
        return guestLibrary;
      }
      await send({ accountId: account.id, kind: 'rewatches', key: itemKey, value: record, label, at: Date.now() });
      return update;
    });
  }

  function startRewatch(item: Title) {
    const existing = sessionRef.current.library.rewatches?.[item.key];
    const now = Date.now();
    const nextRunNumber = (existing?.count ?? 0) + 2;
    const next: RewatchRecord = {
      itemKey: item.key,
      title: item.title,
      count: existing?.count ?? 0,
      history: existing?.history ?? [],
      activeRun: { runNumber: nextRunNumber, startedAt: now, episodes: [] },
      updated: now,
    };
    return saveRewatch(item.key, next, `Started rewatch #${nextRunNumber} of “${item.title}”`);
  }

  function toggleRewatchEpisode(item: Title, epKey: string) {
    const existing = sessionRef.current.library.rewatches?.[item.key];
    if (!existing?.activeRun) return Promise.resolve(false);
    const has = existing.activeRun.episodes.includes(epKey);
    const episodes = has
      ? existing.activeRun.episodes.filter(k => k !== epKey)
      : [...existing.activeRun.episodes, epKey];
    const next: RewatchRecord = {
      ...existing,
      activeRun: { ...existing.activeRun, episodes },
      updated: Date.now(),
    };
    return saveRewatch(item.key, next, `Updated rewatch progress for “${item.title}”`);
  }

  function finishRewatch(item: Title, cancel = false) {
    const existing = sessionRef.current.library.rewatches?.[item.key];
    if (!existing?.activeRun) return Promise.resolve(false);
    const now = Date.now();
    const next: RewatchRecord = cancel
      ? { itemKey: existing.itemKey, title: existing.title, count: existing.count, history: existing.history, updated: now }
      : {
        itemKey: existing.itemKey,
        title: existing.title,
        count: existing.count + 1,
        history: [...existing.history, { runNumber: existing.activeRun.runNumber, startedAt: existing.activeRun.startedAt, completedAt: now }],
        updated: now,
      };
    return saveRewatch(
      item.key,
      next,
      cancel ? `Canceled rewatch of “${item.title}”` : `Completed rewatch #${existing.activeRun.runNumber} of “${item.title}”`,
    );
  }

  function saveSmartFolder(folder: SmartFolder | null, id: string, label: string) {
    return change(`smartFolder/${id}`, async (account, send) => {
      const update = (library: Library) => ({
        ...library,
        smartFolders: replaceEntry(library.smartFolders ?? {}, id, folder),
      });
      if (!account) {
        await guestChange(update, ['smartFolders']);
        return guestLibrary;
      }
      await send({ accountId: account.id, kind: 'smartFolders', key: id, value: folder, label, at: Date.now() });
      return update;
    });
  }

  async function createFolder(rawName: string, color: FolderColor = 'ember', initialItemKey?: string): Promise<Folder | undefined> {
    const name = rawName.trim().slice(0, 50);
    if (!name) return undefined;
    const id = `f_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const now = Date.now();
    const folder: Folder = {
      id,
      name,
      color,
      items: initialItemKey ? [initialItemKey] : [],
      created: now,
      updated: now,
    };
    const saved = await saveFolder(folder, id, `Created folder “${name}”`);
    return saved ? folder : undefined;
  }

  function renameFolder(id: string, rawName: string, color?: FolderColor) {
    const existing = sessionRef.current.library.folders?.[id];
    const name = rawName.trim().slice(0, 50);
    if (!existing || !name) return;
    const next: Folder = { ...existing, name, color: color ?? existing.color, updated: Date.now() };
    return saveFolder(next, id, `Updated folder “${name}”`);
  }

  function deleteFolder(id: string) {
    const existing = sessionRef.current.library.folders?.[id];
    if (!existing) return;
    return saveFolder(null, id, `Deleted folder “${existing.name}”`);
  }

  function toggleFolderItem(folderId: string, itemKey: string) {
    const existing = sessionRef.current.library.folders?.[folderId];
    if (!existing) return;
    const has = existing.items.includes(itemKey);
    const items = has ? existing.items.filter(k => k !== itemKey) : [...existing.items, itemKey].slice(0, 500);
    const next: Folder = { ...existing, items, updated: Date.now() };
    return saveFolder(next, folderId, has ? `Removed from “${existing.name}”` : `Added to “${existing.name}”`);
  }

  async function toggleSaved(item: Title | Comic) {
    const exists = Boolean(sessionRef.current.library.saved[item.key]);
    const listName = item.type === 'comic' ? 'Reading' : 'Library';
    if (exists && sessionRef.current.library.preferences.confirmRemoval !== false) {
      const ok = await confirmAction({
        title: `Remove from ${listName}?`,
        message: `Remove “${item.title}” from ${listName}?`,
        confirmLabel: 'Remove',
      });
      if (!ok) return;
    }
    return edit(
      'saved',
      item.key,
      exists ? null : { ...item, added: Date.now(), watchStatus: 'planned' as const },
      exists ? `Removed “${item.title}” from ${listName}` : `Added “${item.title}” to ${listName}`,
    );
  }

  function attachCompanionUndo(secondOk: boolean, firstUndo: UndoableEdit | undefined) {
    if (secondOk && firstUndo && lastUndoableRef.current) {
      setUndoable({ ...lastUndoableRef.current, companion: firstUndo });
    }
  }

  async function syncMovieSavedOnWatched(item: Title, nextMarked: boolean, firstUndo: UndoableEdit | undefined) {
    const currentSaved = sessionRef.current.library.saved[item.key];
    if (nextMarked) {
      if (currentSaved?.watchStatus === 'completed') return;
      const now = Date.now();
      const updatedSaved: SavedTitle = currentSaved
        ? { ...currentSaved, watchStatus: 'completed', updated: now, completedAt: now }
        : { ...item, added: now, updated: now, watchStatus: 'completed', completedAt: now };
      const secondOk = await edit('saved', item.key, updatedSaved, `Completed “${item.title}”`);
      attachCompanionUndo(secondOk, firstUndo);
      return;
    }
    if (currentSaved && currentSaved.type !== 'comic' && currentSaved.watchStatus === 'completed') {
      const nextSaved: SavedTitle = { ...currentSaved, watchStatus: 'planned', updated: Date.now() };
      delete nextSaved.completedAt;
      const secondOk = await edit('saved', item.key, nextSaved, `Moved “${item.title}” to Plan to Watch`);
      attachCompanionUndo(secondOk, firstUndo);
    }
  }

  function syncTvSavedOnEpisodeChange(
    item: Title,
    options: { addedKeys?: string[]; removedKeys?: string[]; firstUndo?: UndoableEdit },
  ): Promise<void> {
    const prev = tvStatusSyncQueue.current.get(item.key) ?? Promise.resolve();
    const task = prev.catch(() => {}).then(async () => {
      const currentLibrary = sessionRef.current.library;
      const currentSaved = currentLibrary.saved[item.key];
      const autoAdd = currentLibrary.preferences.autoAddWatching !== false;
      const addedKeys = options.addedKeys ?? [];
      const removedKeys = options.removedKeys ?? [];
      const addedRegular = addedKeys.some(key => !isSpecialEpisodeKey(key));
      const removedRegular = removedKeys.some(key => !isSpecialEpisodeKey(key));
      const totalEpisodes = resolveTotalEpisodes(item, currentSaved);
      const watchedCount = countUniqueRegularWatchedEpisodes(item.key, currentLibrary.watched, addedKeys, removedKeys);

      if (addedKeys.length > 0) {
        const allWatched = addedRegular && totalEpisodes !== undefined && watchedCount >= totalEpisodes;
        const now = Date.now();
        if (!currentSaved) {
          if (!autoAdd) return;
          const nextSaved: SavedTitle = {
            ...item,
            ...(totalEpisodes ? { totalEpisodes } : {}),
            added: now,
            updated: now,
            watchStatus: allWatched ? 'completed' : 'watching',
            ...(allWatched ? { completedAt: now } : {}),
          };
          const secondOk = await edit(
            'saved',
            item.key,
            nextSaved,
            allWatched ? `Completed “${item.title}”` : `Added “${item.title}” · Watching`,
          );
          attachCompanionUndo(secondOk, options.firstUndo);
          return;
        }
        if (currentSaved.type !== 'comic') {
          const status = currentSaved.watchStatus;
          if (allWatched && (!status || status === 'planned' || status === 'watching')) {
            const secondOk = await edit(
              'saved',
              item.key,
              { ...currentSaved, totalEpisodes, watchStatus: 'completed', updated: now, completedAt: now },
              `Completed “${item.title}”`,
            );
            attachCompanionUndo(secondOk, options.firstUndo);
          } else if (!allWatched && (!status || status === 'planned')) {
            const secondOk = await edit(
              'saved',
              item.key,
              { ...currentSaved, ...(totalEpisodes ? { totalEpisodes } : {}), watchStatus: 'watching', updated: now },
              `${item.title} · Watching`,
            );
            attachCompanionUndo(secondOk, options.firstUndo);
          }
        }
        return;
      }

      if (removedRegular && currentSaved && currentSaved.type !== 'comic' && currentSaved.watchStatus === 'completed') {
        if (totalEpisodes === undefined || watchedCount < totalEpisodes) {
          const nextStatus: WatchStatus = watchedCount > 0 ? 'watching' : 'planned';
          const nextSaved: SavedTitle = {
            ...currentSaved,
            ...(totalEpisodes ? { totalEpisodes } : {}),
            watchStatus: nextStatus,
            updated: Date.now(),
          };
          delete nextSaved.completedAt;
          const secondOk = await edit(
            'saved',
            item.key,
            nextSaved,
            nextStatus === 'watching' ? `${item.title} · Watching` : `Moved “${item.title}” to Plan to Watch`,
          );
          attachCompanionUndo(secondOk, options.firstUndo);
        }
      }
    });
    const tracked = task.finally(() => {
      if (tvStatusSyncQueue.current.get(item.key) === tracked) {
        tvStatusSyncQueue.current.delete(item.key);
      }
    });
    tvStatusSyncQueue.current.set(item.key, tracked);
    return tracked;
  }

  async function toggleWatched(item: Title, key = item.key, options?: { force?: boolean; skipConfirm?: boolean }) {
    const watchedMap = sessionRef.current.library.watched;
    const altKey = alternateEpisodeKey(key);
    const hasPrimary = Boolean(watchedMap[key]);
    const hasAlt = Boolean(altKey && watchedMap[altKey]);
    const isCanonicalEpisodeKey = key.includes('/cinesrc-');
    const currentlyWatched = options?.force !== undefined
      ? isWatchedKey(watchedMap, key)
      : (hasPrimary || (isCanonicalEpisodeKey && hasAlt));
    const nextMarked = options?.force ?? !currentlyWatched;
    if (nextMarked === currentlyWatched) return;
    const needsConfirm = !nextMarked && !options?.skipConfirm && sessionRef.current.library.preferences.confirmRemoval !== false;
    if (needsConfirm && !(await confirmAction(unwatchConfirmPrompt(item, key)))) return;
    const label = watchedLabel(item, key, nextMarked);
    if (nextMarked) {
      const firstOk = await edit('watched', key, { item, updated: Date.now() }, label);
      if (!firstOk) return;
      if (item.type === 'movie' && key === item.key) {
        await syncMovieSavedOnWatched(item, true, lastUndoableRef.current);
      } else if (item.type === 'tv' && key !== item.key) {
        await syncTvSavedOnEpisodeChange(item, {
          addedKeys: [key],
          firstUndo: lastUndoableRef.current,
        });
      }
      return;
    }

    const removedKeys: string[] = [];
    if (hasPrimary) removedKeys.push(key);
    if (hasAlt && altKey && (isCanonicalEpisodeKey || options?.force === false)) removedKeys.push(altKey);
    const [primaryTarget, secondaryTarget] = removedKeys;
    if (!primaryTarget) return;
    const firstOk = await edit('watched', primaryTarget, null, label);
    if (!firstOk) return;
    const primaryUndo = lastUndoableRef.current;
    if (secondaryTarget) {
      const secondOk = await edit('watched', secondaryTarget, null, label);
      attachCompanionUndo(secondOk, primaryUndo);
    }
    if (item.type === 'movie' && key === item.key) {
      await syncMovieSavedOnWatched(item, false, primaryUndo);
    } else if (item.type === 'tv' && key !== item.key) {
      await syncTvSavedOnEpisodeChange(item, {
        removedKeys,
        firstUndo: primaryUndo,
      });
    }
  }

  async function rate(item: Title | Comic, score: number) {
    if (!score && sessionRef.current.library.ratings[item.key] && sessionRef.current.library.preferences.confirmRemoval !== false) {
      const ok = await confirmAction({
        title: 'Clear rating?',
        message: `Clear your rating for “${item.title}”?`,
        confirmLabel: 'Clear rating',
      });
      if (!ok) return;
    }
    return edit(
      'ratings',
      item.key,
      score ? { item, score, scale: 10, updated: Date.now() } : null,
      score ? `Rated “${item.title}” ${score}/10` : `Cleared rating for “${item.title}”`,
    );
  }

  function rateEpisode(item: Title, epKey: string, episodeTitle: string, score: number) {
    return edit(
      'ratings',
      epKey,
      score ? { item, score, scale: 10, updated: Date.now() } : null,
      score ? `Rated ${episodeTitle} ${score}/10` : `Cleared rating for ${episodeTitle}`,
    );
  }

  function setComicStatus(item: Comic, value: WatchStatus) {
    const saved = sessionRef.current.library.saved[item.key];
    if (saved?.type !== 'comic') return;
    const now = Date.now();
    const nextSaved: SavedTitle = {
      ...saved,
      watchStatus: value,
      updated: now,
    };
    if (value === 'completed') nextSaved.completedAt = now;
    else delete nextSaved.completedAt;
    const op = edit('saved', item.key, nextSaved, `${item.title} · ${readingStatuses[value]}`);
    void op.then(ok => {
      if (ok && value === 'completed') {
        const currentReading = sessionRef.current.library.reading[item.key];
        if (currentReading?.chapterMarks && Object.values(currentReading.chapterMarks).some(marked => marked === false)) {
          const cleanedMarks = Object.fromEntries(
            Object.entries(currentReading.chapterMarks).filter(([, marked]) => marked === true),
          );
          void recordReading({ ...currentReading, updated: now, chapterMarks: cleanedMarks });
        }
      }
    });
    return op;
  }

  async function syncMovieWatchedOnStatus(item: Title, value: WatchStatus, firstUndo: UndoableEdit | undefined) {
    if (item.type !== 'movie') return;
    const isWatched = Boolean(sessionRef.current.library.watched[item.key]);
    if (value === 'completed' && !isWatched) {
      const secondOk = await edit('watched', item.key, { item, updated: Date.now() }, `${item.title} · Completed`);
      attachCompanionUndo(secondOk, firstUndo);
    } else if (value !== 'completed' && isWatched) {
      const secondOk = await edit('watched', item.key, null, `${item.title} · ${watchStatuses[value]}`);
      attachCompanionUndo(secondOk, firstUndo);
    }
  }

  async function completeSeriesStatus(item: Title, saved: SavedTitle & Title, details: Details, archiveEpisodeKeys?: string[]) {
    item = { ...item, totalEpisodes: regularSeriesCounts(details).episodes ?? item.totalEpisodes };
    setUndoable(undefined);
    setMutationMessage('');
    setCompleting(current => [...current, item.key]);
    return change(item.key, async (account, send) => {
      const mediaKeys = await resolveSeriesMediaKeys(item, details, archiveEpisodeKeys);
      if (!mediaKeys.length) throw new Error('No aired episodes are available to mark watched.');
      const currentLibrary = sessionRef.current.library;
      const isAlreadyWatched = (key: string) => isWatchedKey(currentLibrary.watched, key);
      const unwatchedKeys = mediaKeys.filter(key => !isAlreadyWatched(key));
      const positions = mediaKeys.filter(key => currentLibrary.progress[key]).length;
      if (unwatchedKeys.length > 0 || positions > 0) {
        const epWord = unwatchedKeys.length === 1 ? 'episode' : 'episodes';
        const posWord = positions === 1 ? 'position' : 'positions';
        let message: string;
        if (unwatchedKeys.length > 0 && positions > 0) {
          message = `Mark ${unwatchedKeys.length} aired ${epWord} of “${item.title}” as watched and clear ${positions} saved playback ${posWord}?`;
        } else if (unwatchedKeys.length > 0) {
          message = `Mark ${unwatchedKeys.length} aired ${epWord} of “${item.title}” as watched?`;
        } else {
          message = `All aired episodes of “${item.title}” are already watched. Clear ${positions} saved playback ${posWord} and mark it completed?`;
        }
        const ok = await confirmAction({
          title: `Complete “${item.title}”?`,
          message,
          confirmLabel: 'Mark completed',
        });
        if (!ok) return library => library;
      }
      const keysToUpdate = mediaKeys.filter(key => !isAlreadyWatched(key) || Boolean(currentLibrary.progress[key]));
      const now = Date.now();
      const result = account
        ? await send({
            accountId: account.id,
            key: item.key,
            kind: 'complete-series',
            label: `Complete ${item.title}`,
            at: now,
            value: {
              item: { key: item.key, type: item.type, totalEpisodes: item.totalEpisodes },
              episodes: keysToUpdate.map(key => key.slice(item.key.length + 1)),
            },
          })
        : {
            saved: { ...saved, totalEpisodes: item.totalEpisodes ?? saved.totalEpisodes, watchStatus: 'completed' as const, updated: now, completedAt: now },
            updated: now,
          };
      if (!('saved' in result) || !result.saved || !result.updated) throw new Error('The series could not be marked complete.');
      const { saved: completed, updated } = result;
      const update = (library: Library) => applyCompletedSeries(library, item, completed, updated, keysToUpdate);
      if (account) return update;
      await guestChange(library => {
        if (!library.saved[item.key]) throw new Error('Save the series before completing it.');
        return update(library);
      }, ['saved', 'watched', 'progress']);
      return guestLibrary;
    }).finally(() => setCompleting(current => current.filter(key => key !== item.key)));
  }

  async function setStatus(item: Title, value: WatchStatus, details: Details, archiveEpisodeKeys?: string[]) {
    const saved = sessionRef.current.library.saved[item.key];
    if (!saved || saved.type === 'comic') return;
    if (item.type === 'tv' && value === 'completed') {
      return completeSeriesStatus(item, saved, details, archiveEpisodeKeys);
    }
    const now = Date.now();
    const nextSaved: SavedTitle = {
      ...saved,
      totalEpisodes: item.totalEpisodes ?? saved.totalEpisodes,
      watchStatus: value,
      updated: now,
    };
    if (value === 'completed') nextSaved.completedAt = now;
    else delete nextSaved.completedAt;
    const firstOk = await edit('saved', item.key, nextSaved, `${item.title} · ${watchStatuses[value]}`);
    if (!firstOk) return;
    await syncMovieWatchedOnStatus(item, value, lastUndoableRef.current);
  }

  function markNotification(key: string) {
    return change(`notification/${key}`, async (account, send) => {
      if (!account) throw new Error('Sign in to update your notifications.');
      await send({ accountId: account.id, kind: 'notification', key, value: true, label: `Mark notification for ${sessionRef.current.library.notifications[key]?.title ?? 'a title'} as read`, at: Date.now() });
      broadcastAccountSync(account.id);
      return library => {
        const item = library.notifications[key];
        return item ? { ...library, notifications: { ...library.notifications, [key]: { ...item, read: true } } } : library;
      };
    });
  }

  function dismissNotification(key: string) {
    return change(`notification/${key}`, async (account, send) => {
      if (!account) throw new Error('Sign in to update your notifications.');
      await send({ accountId: account.id, kind: 'notification-dismiss', key, value: null, label: `Dismiss notification for ${sessionRef.current.library.notifications[key]?.title ?? 'a title'}`, at: Date.now() });
      broadcastAccountSync(account.id);
      return library => ({
        ...library,
        notifications: replaceEntry(library.notifications, key, null),
      });
    });
  }

  async function recover(editItem: DeferredEdit) {
    if (identity.current !== editItem.accountId || sessionRef.current.account?.id !== editItem.accountId || replayingRef.current || running.current.size) return;
    if (editItem.at < Date.now() - 15 * 60_000) {
      removeDeferred(editItem);
      setRecoveryStatus('That change has expired. You can make it again from the item.');
      return;
    }
    replayingRef.current = true;
    setReplaying(true);
    setRecoveryError('');
    setRecoveryStatus('');
    try {
      const result = await deferredPost(editItem);
      removeDeferred(editItem);
      setRecoveryStatus(result.stale ? 'A newer change is already saved.' : 'Your change was saved.');
    } catch (error_) {
      const status = error_ instanceof RequestError ? error_.status : 0;
      if (status === 401) {
        expiredIdentity.current = editItem.accountId;
        setState('expired');
        setSession(current => ({ ...current, account: null }));
        setError('Your session expired again. Sign in to finish your change.');
      } else if (status === 409 || status === 403) {
        setRecoveryError('The signed-in account or library changed. Check that this is still the change you want to make.');
      } else setRecoveryError('Could not save the change. Try again.');
    } finally {
      replayingRef.current = false;
      setReplaying(false);
      void refresh();
    }
  }

  async function markEpisodesWatched(item: Title, episodes: string[]) {
    if (!episodes.length) return false;
    const unique = [...new Set(episodes)];
    const opKey = `${item.key}/season-batch`;
    const ok = await change(opKey, async account => {
      const updated = Date.now();
      const apply = (library: Library): Library => {
        const watched = { ...library.watched };
        const progress = { ...library.progress };
        for (const ep of unique) {
          const mediaKey = `${item.key}/${ep}`;
          watched[mediaKey] = { item, updated };
          delete progress[mediaKey];
        }
        return { ...library, watched, progress };
      };
      if (!account) {
        await guestChange(apply, ['watched', 'progress']);
        return guestLibrary;
      }
      await post('/api/account/mark-episodes', { accountId: account.id, item, episodes: unique });
      return apply;
    });
    if (ok && item.type === 'tv' && unique.some(ep => !isSpecialEpisodeKey(ep))) {
      await syncTvSavedOnEpisodeChange(item, {
        addedKeys: unique.map(ep => `${item.key}/${ep}`),
      });
    }
    return ok;
  }

  async function importLibrary(incoming: Partial<Library>, options?: { clearGuest?: boolean; expectedAccountId?: number | null; source?: 'mal' }) {
    const owner = sessionRef.current.account;
    if (options && 'expectedAccountId' in options && (owner?.id ?? null) !== options.expectedAccountId) throw new Error('Your signed-in account changed. Review the import again.');
    if (owner) {
      const endpoint = options?.source === 'mal' ? '/api/account/import-mal' : '/api/account/import';
      const batches = buildLibraryImportBatches(incoming);
      let totalImported = 0;
      let skipped = 0;
      let latestLibrary: Partial<Library> = sessionRef.current.library;
      for (const [index, batch] of batches.entries()) {
        if (identity.current !== owner.id) throw new Error('Your signed-in account changed. Review the import again.');
        const includeLibrary = index === batches.length - 1;
        const result = await post<{ ok: boolean; totalImported: number; skipped: number; library?: Partial<Library> }>(
          endpoint,
          { accountId: owner.id, library: batch, includeLibrary },
        );
        totalImported += result.totalImported;
        skipped += result.skipped;
        if (includeLibrary) {
          if (!result.library) throw new Error('Could not confirm the imported library. Refresh to check your saved titles.');
          latestLibrary = result.library;
        }
      }
      if (identity.current === owner.id) {
        applyAccount(owner, latestLibrary);
      }
      broadcastAccountSync(owner.id);
      if (options?.clearGuest && skipped === 0 && identity.current === owner.id) {
        await clearGuestLibrary().catch(() => {});
      }
      return { totalImported, skipped };
    }

    let totalImported = 0;
    let skipped = 0;
    await guestChange(current => {
      const merged = mergeGuestLibraryImport(current, incoming);
      totalImported = merged.totalImported;
      skipped = merged.skipped;
      return merged.next;
    }, ['saved', 'watched', 'ratings', 'progress', 'reading', 'subtitles', 'history', 'folders', 'notes', 'rewatches', 'smartFolders', 'preferences']);
    if (identity.current === null) {
      setSession(current => ({ ...current, library: guestLibrary() }));
    }
    return { totalImported, skipped };
  }

  const isPending = (key: string) => pending.includes(key);
  return {
    ...session, ready, state, isPending, completing, problems, error, refresh, toggleSaved, toggleWatched, markEpisodesWatched, rate, rateEpisode, setStatus, setComicStatus, setPreference,
    recordReading, removeReading, recordProgress, recordHistory, recordSubtitle, removeHistory, clearHistory,
    markNotification, markAllNotificationsRead, dismissNotification, clearReadNotifications,
    createFolder, renameFolder, deleteFolder, toggleFolderItem, toggleFolderRanked, reorderFolderItems,
    saveNote, startRewatch, toggleRewatchEpisode, finishRewatch, saveSmartFolder,
    importLibrary,
    updateAccount, updateAccountProfile, libraryBusy: pending.length > 0 || replaying,
    recoverable: session.account ? deferred.filter(entry => session.account?.id === entry.accountId) : [],
    hasDeferredForOtherAccount: Boolean(session.account && deferred.some(entry => session.account?.id !== entry.accountId)),
    recover, removeDeferred, replaying, recoveryStatus, recoveryError, undoable, undo, mutationMessage,
  };
}

type RawLibraryControls = ReturnType<typeof useLibrary>;
export type LibraryControls = Omit<RawLibraryControls, 'updateAccountProfile' | 'recordSubtitle'> & {
  updateAccountProfile?: RawLibraryControls['updateAccountProfile'];
  recordSubtitle?: RawLibraryControls['recordSubtitle'];
};
