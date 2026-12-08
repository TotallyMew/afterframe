import { isAnime } from '@afterframe/shared/discover';
import { isSpecialEpisodeKey } from '@afterframe/shared/library';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { today, type Comic, type Details, type Title } from './catalog';
import { FieldError } from './Feedback';
import type { FillerGuide } from './filler';
import { AfSelect, type SelectOption } from './UiControls';
import { readingChapterKey, type Library, type Reading } from './library';

export interface FinishEstimate {
  remainingUnits: number;
  totalMinutes: number;
  formattedTime: string;
  daysNeeded: number;
  finishDateLabel: string;
}

export interface PacingChapterGroupEntry {
  id: string;
  number?: string | number | null;
}

const MS_PER_DAY = 86_400_000;
const BULK_BURST_GAP_MS = 5_000;
const BULK_BURST_MIN_COUNT = 3;
const SERIES_PACE_STORAGE_KEY = 'afterframe.pacing.series';
const MANGA_PACE_STORAGE_KEY = 'afterframe.pacing.manga';
const MANGA_PACE_PRESETS = [1, 2, 3, 5, 10, 20] as const;

export function normalizeEpisodeKey(key: string): string {
  return key.replace('/cinesrc-', '/');
}

export function formatDurationCompact(totalMinutes: number): string {
  if (!Number.isFinite(totalMinutes)) return '1 min';
  const mins = Math.max(1, Math.round(totalMinutes));
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hours < 24) return rem ? `${hours}h ${rem}m` : `${hours}h`;
  return `${Math.round(mins / 60)}h`;
}

export function computeFinishEstimate(options: {
  remainingUnits: number;
  minutesPerUnit: number;
  unitsPerDay: number;
  now?: number;
}): FinishEstimate | null {
  const { remainingUnits, minutesPerUnit, unitsPerDay, now = Date.now() } = options;
  if (
    !Number.isFinite(remainingUnits) || remainingUnits <= 0
    || !Number.isFinite(minutesPerUnit) || minutesPerUnit <= 0
    || !Number.isFinite(unitsPerDay) || unitsPerDay <= 0
    || !Number.isFinite(now)
  ) {
    return null;
  }
  const totalMinutes = Math.max(1, Math.round(remainingUnits * minutesPerUnit));
  const daysNeeded = Math.max(1, Math.ceil(remainingUnits / unitsPerDay));
  const start = new Date(now);
  const finishDate = new Date(start.getFullYear(), start.getMonth(), start.getDate() + (daysNeeded - 1));
  const sameYear = finishDate.getFullYear() === start.getFullYear();
  const finishDateLabel = daysNeeded === 1
    ? 'Today'
    : new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    }).format(finishDate);

  return {
    remainingUnits,
    totalMinutes,
    formattedTime: formatDurationCompact(totalMinutes),
    daysNeeded,
    finishDateLabel,
  };
}

function filterOutBulkWatchedBursts(timestamps: number[]): number[] {
  if (timestamps.length < BULK_BURST_MIN_COUNT) return timestamps;
  const sorted = [...timestamps].sort((a, b) => a - b);
  const kept: number[] = [];
  let clusterStart = 0;
  for (let i = 1; i <= sorted.length; i++) {
    const endOfCluster = i === sorted.length || sorted[i] - sorted[i - 1] > BULK_BURST_GAP_MS;
    if (!endOfCluster) continue;
    const clusterLength = i - clusterStart;
    if (clusterLength < BULK_BURST_MIN_COUNT) {
      for (let j = clusterStart; j < i; j++) kept.push(sorted[j]);
    }
    clusterStart = i;
  }
  return kept;
}

export function estimateSeriesWatchPace(library: Library, itemKey: string, now = Date.now()): {
  epsPerDay: number;
  source: 'series' | 'overall';
} | null {
  const windowStart = now - 30 * MS_PER_DAY;
  const collectTimestamps = (prefix: string | null): number[] => {
    const historyTimestamps: number[] = [];
    const watchedOnlyTimestamps: number[] = [];
    const seenNormalizedKeys = new Set<string>();
    for (const entry of Object.values(library.history)) {
      if (
        entry.item?.type !== 'tv'
        || !entry.completed
        || !Number.isFinite(entry.updated)
        || entry.updated < windowStart
        || entry.updated > now
      ) continue;
      if (prefix && !entry.mediaKey.startsWith(prefix)) continue;
      historyTimestamps.push(entry.updated);
      seenNormalizedKeys.add(normalizeEpisodeKey(entry.mediaKey));
    }
    for (const [key, entry] of Object.entries(library.watched)) {
      if (!key.includes('/')) continue;
      if (entry.item?.type && entry.item.type !== 'tv') continue;
      if (!Number.isFinite(entry.updated) || entry.updated < windowStart || entry.updated > now) continue;
      if (prefix && !key.startsWith(prefix)) continue;
      const normalized = normalizeEpisodeKey(key);
      if (seenNormalizedKeys.has(normalized)) continue;
      seenNormalizedKeys.add(normalized);
      watchedOnlyTimestamps.push(entry.updated);
    }
    const cleanWatched = filterOutBulkWatchedBursts(watchedOnlyTimestamps);
    return [...historyTimestamps, ...cleanWatched];
  };

  const paceFromTimestamps = (timestamps: number[]): number | null => {
    if (timestamps.length < 2) return null;
    let earliest = timestamps[0];
    for (let i = 1; i < timestamps.length; i++) {
      if (timestamps[i] < earliest) earliest = timestamps[i];
    }
    const spanDays = Math.max(1, Math.min(30, (now - earliest) / MS_PER_DAY));
    const rate = timestamps.length / spanDays;
    if (!Number.isFinite(rate) || rate < 0.25) return null;
    return Math.round(Math.min(20, rate) * 10) / 10;
  };

  const seriesRate = paceFromTimestamps(collectTimestamps(`${itemKey}/`));
  if (seriesRate !== null) return { epsPerDay: seriesRate, source: 'series' };
  const overallRate = paceFromTimestamps(collectTimestamps(null));
  if (overallRate !== null) return { epsPerDay: overallRate, source: 'overall' };
  return null;
}

function hasReliableReadingSample(entry: Reading | undefined): entry is Reading & { readSeconds: number; chaptersRead: number } {
  if (!entry?.readSeconds || entry.readSeconds < 60 || !entry.chaptersRead || entry.chaptersRead < 1) return false;
  if (entry.chaptersRead === 1 && typeof entry.pagesRead === 'number' && entry.pagesRead > 0 && entry.pagesRead < 8) {
    return false;
  }
  return true;
}

function averageReadingEntries(entries: readonly Reading[]): number | null {
  let totalSec = 0;
  let totalCh = 0;
  for (const entry of entries) {
    if (!hasReliableReadingSample(entry)) continue;
    totalSec += entry.readSeconds;
    totalCh += entry.chaptersRead;
  }
  if (totalCh <= 0 || totalSec < 60) return null;
  const avg = totalSec / 60 / totalCh;
  if (avg < 0.5 || avg > 60) return null;
  return Math.round(avg * 10) / 10;
}

export function estimateReadingMinutesPerChapter(
  library: Library,
  comicKey: string,
  comicFormat?: string,
): {
  minutesPerChapter: number;
  measured: boolean;
  source: 'title' | 'overall' | 'default';
} {
  const own = library.reading[comicKey];
  if (hasReliableReadingSample(own)) {
    const rate = own.readSeconds / 60 / own.chaptersRead;
    if (rate >= 0.5 && rate <= 60) {
      return { minutesPerChapter: Math.round(rate * 10) / 10, measured: true, source: 'title' };
    }
  }
  const allEntries = Object.values(library.reading);
  const targetFormat = comicFormat || own?.item?.format;
  if (targetFormat) {
    const sameFormatAvg = averageReadingEntries(allEntries.filter(entry => entry.item?.format === targetFormat));
    if (sameFormatAvg !== null) {
      return { minutesPerChapter: sameFormatAvg, measured: true, source: 'overall' };
    }
  }
  const overallAvg = averageReadingEntries(allEntries);
  if (overallAvg !== null) {
    return { minutesPerChapter: overallAvg, measured: true, source: 'overall' };
  }
  return { minutesPerChapter: 5, measured: false, source: 'default' };
}

export function resolveAiredEpisodeCount(details: Details, totalEpisodes: number): {
  airedEpisodes: number;
  hasUnairedEpisodes: boolean;
} {
  if (!Number.isFinite(totalEpisodes) || totalEpisodes <= 0) {
    return { airedEpisodes: 0, hasUnairedEpisodes: false };
  }
  const status = details.status;
  if (status === 'Ended' || status === 'Canceled') {
    return { airedEpisodes: totalEpisodes, hasUnairedEpisodes: false };
  }
  const last = details.last_episode_to_air;
  const hasValidLast = Boolean(
    last
    && Number.isSafeInteger(last.season_number) && last.season_number >= 1
    && Number.isSafeInteger(last.episode_number) && last.episode_number >= 1,
  );
  if ((status === 'In Production' || status === 'Planned') && !hasValidLast) {
    return { airedEpisodes: 0, hasUnairedEpisodes: true };
  }
  const currentDate = today();
  if (hasValidLast && last && Array.isArray(details.seasons)) {
    const regular = details.seasons.filter(season => season.season_number > 0);
    let aired = 0;
    let sawLastSeason = false;
    for (const season of regular) {
      const count = Number.isSafeInteger(season.episode_count) && season.episode_count >= 0 ? season.episode_count : 0;
      if (season.season_number < last.season_number) {
        aired += count;
      } else if (season.season_number === last.season_number) {
        sawLastSeason = true;
        aired += count > 0 ? Math.min(count, last.episode_number) : last.episode_number;
      }
    }
    if (!sawLastSeason) aired += last.episode_number;
    const clamped = Math.max(0, Math.min(totalEpisodes, aired));
    return {
      airedEpisodes: clamped,
      hasUnairedEpisodes: clamped < totalEpisodes || Boolean(details.next_episode_to_air),
    };
  }
  if (Array.isArray(details.seasons)) {
    const regular = details.seasons.filter(season => season.season_number > 0);
    const hasFutureSeason = regular.some(season => Boolean(season.air_date && season.air_date > currentDate));
    if (hasFutureSeason) {
      const aired = regular
        .filter(season => !season.air_date || season.air_date <= currentDate)
        .reduce((sum, season) => sum + (Number.isSafeInteger(season.episode_count) && season.episode_count >= 0 ? season.episode_count : 0), 0);
      const clamped = Math.max(0, Math.min(totalEpisodes, aired));
      return {
        airedEpisodes: clamped,
        hasUnairedEpisodes: clamped < totalEpisodes || Boolean(details.next_episode_to_air),
      };
    }
  }
  if (details.first_air_date && details.first_air_date > currentDate && !hasValidLast) {
    return { airedEpisodes: 0, hasUnairedEpisodes: true };
  }
  return {
    airedEpisodes: totalEpisodes,
    hasUnairedEpisodes: Boolean(details.next_episode_to_air),
  };
}

function countUnwatchedAiredFiller(options: {
  fillerGuide: FillerGuide;
  watchedNormalizedKeys: ReadonlySet<string>;
  itemKey: string;
  details: Details;
  hasUnairedEpisodes: boolean;
}): number {
  const { fillerGuide, watchedNormalizedKeys, itemKey, details, hasUnairedEpisodes } = options;
  const last = hasUnairedEpisodes ? details.last_episode_to_air : null;
  const hasLastBoundary = Boolean(
    last
    && Number.isSafeInteger(last.season_number) && last.season_number >= 1
    && Number.isSafeInteger(last.episode_number) && last.episode_number >= 1,
  );
  let count = 0;
  for (const [epCode, isFiller] of Object.entries(fillerGuide.episodes)) {
    if (!isFiller) continue;
    const match = /^s(\d+)e(\d+)$/i.exec(epCode);
    if (!match) continue;
    const seasonNum = Number(match[1]);
    const episodeNum = Number(match[2]);
    if (seasonNum <= 0) continue;
    if (hasLastBoundary && last) {
      if (seasonNum > last.season_number || (seasonNum === last.season_number && episodeNum > last.episode_number)) {
        continue;
      }
    }
    const normalized = `${itemKey}/s${seasonNum}e${episodeNum}`;
    if (!watchedNormalizedKeys.has(normalized)) count++;
  }
  return count;
}

function resolveEpisodeMinutes(item: Title, details: Details, totalEpisodes: number): number {
  const runtimes = details.episode_run_time;
  if (Array.isArray(runtimes)) {
    const valid = runtimes.filter(v => Number.isFinite(v) && v >= 2 && v <= 180);
    if (valid.length) return Math.round(valid.reduce((a, b) => a + b, 0) / valid.length);
  }
  const genreIds = item.genreIds?.length ? item.genreIds : details.genres?.map(g => g.id);
  const lang = item.originalLanguage || details.original_language;
  const countries = item.originCountries ?? details.origin_country
    ?? details.production_countries?.map(country => country.iso_3166_1).filter((country): country is string => Boolean(country));
  const anime = isAnime(lang, genreIds, countries);

  const sampleCandidates = [details.last_episode_to_air?.runtime, details.next_episode_to_air?.runtime]
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 2 && v <= 180);
  if (sampleCandidates.length) {
    const typical = Math.min(...sampleCandidates);
    if (!(anime && totalEpisodes > 4 && typical > 60)) {
      return Math.round(typical);
    }
  }
  if (item.duration && Number.isFinite(item.duration) && item.duration >= 2 && item.duration <= 180) {
    return Math.round(item.duration);
  }
  return anime ? 24 : 42;
}

function parseGroupChapterNumber(group: readonly PacingChapterGroupEntry[]): number | null {
  for (const entry of group) {
    if (typeof entry.number === 'number' && Number.isFinite(entry.number)) return entry.number;
    if (typeof entry.number === 'string' && entry.number.trim() !== '') {
      const parsed = Number.parseFloat(entry.number);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

export function computeRemainingChapters(options: {
  item: Comic;
  totalChapters: number | null;
  groupedChapters?: readonly (readonly PacingChapterGroupEntry[])[];
  recent?: Reading;
  isCompleted?: boolean;
}): number {
  const { item, totalChapters, groupedChapters, recent, isCompleted } = options;
  if (isCompleted) return 0;
  if (recent?.chapterMarks && Object.keys(recent.chapterMarks).length > 0) {
    if (totalChapters && totalChapters > 0) return Math.max(0, totalChapters - Object.values(recent.chapterMarks).filter(Boolean).length);
    if (groupedChapters?.length) return groupedChapters.filter(group => !group.some(ch => recent.chapterMarks?.[readingChapterKey(ch.number, ch.id)])).length;
  }

  if (groupedChapters && groupedChapters.length > 0) {
    if (!recent) return groupedChapters.length;
    let currentIndex = groupedChapters.findIndex(group => group.some(ch => ch.id === recent.chapter));
    if (currentIndex < 0 && typeof recent.chapterNumber === 'number' && Number.isFinite(recent.chapterNumber)) {
      for (let i = 0; i < groupedChapters.length; i++) {
        const num = parseGroupChapterNumber(groupedChapters[i]);
        if (num !== null && num <= recent.chapterNumber) {
          currentIndex = i;
        }
      }
    }
    if (currentIndex < 0) return groupedChapters.length;
    const notPastFirstPage = typeof recent.page === 'number' && recent.page <= 1;
    return Math.max(0, groupedChapters.length - currentIndex - (notPastFirstPage ? 0 : 1));
  }

  const parsedLast = item.lastChapter ? Number.parseFloat(item.lastChapter) : NaN;
  const parsedCount = item.chapterCount ? Number.parseFloat(item.chapterCount) : NaN;
  const resolvedTotal = totalChapters && totalChapters > 0
    ? totalChapters
    : (Number.isFinite(parsedLast) && parsedLast > 0
      ? Math.round(parsedLast)
      : (Number.isFinite(parsedCount) && parsedCount > 0 ? Math.round(parsedCount) : 0));
  if (resolvedTotal <= 0) return 0;

  let readSoFar = 0;
  if (recent?.chapterNumber && recent.chapterNumber > 0) {
    const floored = Math.floor(recent.chapterNumber);
    readSoFar = typeof recent.page === 'number' && recent.page <= 1 ? Math.max(0, floored - 1) : floored;
  } else if (recent?.chaptersRead && recent.chaptersRead > 0) {
    readSoFar = recent.chaptersRead;
  }
  return Math.max(0, resolvedTotal - Math.min(resolvedTotal, readSoFar));
}

function readStoredSeriesPace(): 'auto' | 'personal' | number {
  try {
    const raw = localStorage.getItem(SERIES_PACE_STORAGE_KEY);
    if (!raw) return 'auto';
    if (raw === 'personal') return 'personal';
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0.1 && parsed <= 1000) return parsed;
  } catch { /* Storage is optional. */ }
  return 'auto';
}

function writeStoredPace(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Storage is optional. */ }
}

function readStoredMangaPace(): number {
  try {
    const raw = localStorage.getItem(MANGA_PACE_STORAGE_KEY);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0.1 && parsed <= 1000) return parsed;
  } catch { /* Storage is optional. */ }
  return 5;
}

function FinishPlan({ estimate, unit, dailyMinutes, pace, options, onPaceChange, explanation, headingPrefix, paceControls }: Readonly<{
  estimate: FinishEstimate;
  unit: 'episode' | 'chapter';
  dailyMinutes: string;
  pace?: string;
  options?: SelectOption[];
  onPaceChange?: (value: string) => void;
  paceControls?: ReactNode;
  explanation: string;
  headingPrefix?: string;
}>) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [explainOpen, setExplainOpen] = useState(false);
  const panelId = `${id}-panel`;
  const explainId = `${id}-explain`;
  const dailyCadence = estimate.daysNeeded === 1 ? 'today' : 'per day';
  return (
    <section className={`af-pacing-card ${open ? 'is-open' : ''}`} aria-label={unit === 'episode' ? 'Time to finish estimator' : 'Reading time estimator'}>
      <div className="af-pacing-header">
        <div className="af-pacing-copy">
          <div className="af-pacing-result" role="status" aria-atomic="true">
            <h2 className="af-pacing-heading">
              {headingPrefix ? `${headingPrefix} · ` : ''}
              {estimate.daysNeeded === 1 ? 'Finish today' : <>Finish around <span>{estimate.finishDateLabel}</span></>}
            </h2>
            <p className="af-pacing-workload">
              <span>{estimate.remainingUnits} {unit}{estimate.remainingUnits === 1 ? '' : 's'} left</span>
              <span aria-hidden="true"> · </span>
              <span>About {estimate.formattedTime} {unit === 'episode' ? 'to watch' : 'to read'}</span>
              <span className="sr-only"> At about {dailyMinutes} {dailyCadence}.</span>
            </p>
          </div>
        </div>
        <button
          type="button"
          className="af-pacing-toggle"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen(v => !v)}
        >
          <span>Adjust pace</span>
        </button>
      </div>
      <div id={panelId} className={`af-pacing-collapse ${open ? 'is-open' : ''}`}>
        <div className="af-pacing-collapse-inner">
          <div className="af-pacing-controls">
            {paceControls ?? <><label id={`${id}-label`} htmlFor={`${id}-pace`}>Daily pace</label>
            <AfSelect
              id={`${id}-pace`}
              ariaLabelledBy={`${id}-label`}
              className="af-pacing-select"
              value={pace}
              options={options ?? []}
              onChange={onPaceChange}
            /></>}
            <p className="af-pacing-daily" aria-hidden="true">About {dailyMinutes} {dailyCadence}</p>
            <div className={`af-pacing-explanation ${explainOpen ? 'is-open' : ''}`}>
              <button
                type="button"
                className="af-pacing-explain-toggle"
                aria-expanded={explainOpen}
                aria-controls={explainId}
                onClick={() => setExplainOpen(v => !v)}
              >
                How it&apos;s estimated
              </button>
              <div id={explainId} className={`af-pacing-explain-collapse ${explainOpen ? 'is-open' : ''}`}>
                <div className="af-pacing-explain-inner">
                  <p>{explanation} {estimate.daysNeeded === 1 ? 'Starts today.' : `About ${estimate.daysNeeded} days, starting today.`}</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export function SeriesPacingEstimator({
  item,
  details,
  watchedCount,
  totalEpisodes,
  library,
  ready = true,
  fillerGuide,
  skipFiller = false,
}: Readonly<{
  item: Title;
  details: Details;
  watchedCount: number;
  totalEpisodes: number;
  library: Library;
  ready?: boolean;
  fillerGuide?: FillerGuide;
  skipFiller?: boolean;
}>) {
  const personalPace = useMemo(() => estimateSeriesWatchPace(library, item.key), [library, item.key]);
  const [selectedPace, setSelectedPace] = useState<'auto' | 'personal' | number>(readStoredSeriesPace);
  const [customPace, setCustomPace] = useState(() => {
    const stored = readStoredSeriesPace();
    return String(typeof stored === 'number' ? stored : 2);
  });
  const [customError, setCustomError] = useState(false);
  const paceId = useId();

  const activeRewatch = library.rewatches?.[item.key]?.activeRun;
  const savedStatus = library.saved[item.key]?.watchStatus;
  const isCompletedWithoutRewatch = !activeRewatch && (savedStatus === 'completed' || Boolean(library.watched[item.key]));

  const { airedEpisodes, hasUnairedEpisodes } = useMemo(
    () => resolveAiredEpisodeCount(details, totalEpisodes),
    [details, totalEpisodes],
  );

  const watchedNormalizedKeys = useMemo(() => {
    const keys = new Set<string>();
    const prefix = `${item.key}/`;
    if (activeRewatch) {
      for (const epKey of activeRewatch.episodes) {
        if (!isSpecialEpisodeKey(epKey)) keys.add(normalizeEpisodeKey(epKey));
      }
      return keys;
    }
    for (const key of Object.keys(library.watched)) {
      if (key.startsWith(prefix) && !isSpecialEpisodeKey(key)) {
        keys.add(normalizeEpisodeKey(key));
      }
    }
    return keys;
  }, [activeRewatch, item.key, library.watched]);

  const effectiveWatched = activeRewatch
    ? watchedNormalizedKeys.size
    : (watchedNormalizedKeys.size > 0 ? watchedNormalizedKeys.size : watchedCount);

  const skippedFillerCount = useMemo(() => {
    if (!skipFiller || !fillerGuide || fillerGuide.fillerCount <= 0) return 0;
    return countUnwatchedAiredFiller({
      fillerGuide,
      watchedNormalizedKeys,
      itemKey: item.key,
      details,
      hasUnairedEpisodes,
    });
  }, [skipFiller, fillerGuide, watchedNormalizedKeys, item.key, details, hasUnairedEpisodes]);

  if (!ready || isCompletedWithoutRewatch) return null;

  const remaining = Math.max(0, airedEpisodes - effectiveWatched - skippedFillerCount);
  if (remaining <= 0) return null;

  const minutesPerEp = resolveEpisodeMinutes(item, details, totalEpisodes);
  const usingPersonal = (selectedPace === 'auto' || selectedPace === 'personal') && Boolean(personalPace);
  const activeRate = usingPersonal && personalPace
    ? personalPace.epsPerDay
    : (typeof selectedPace === 'number' ? selectedPace : 2);
  const estimate = computeFinishEstimate({
    remainingUnits: remaining,
    minutesPerUnit: minutesPerEp,
    unitsPerDay: activeRate,
  });
  if (!estimate) return null;

  const customValid = Number.isFinite(Number(customPace)) && Number(customPace) >= 0.1 && Number(customPace) <= 1000;
  const selectCustom = (value: string) => {
    setCustomPace(value);
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0.1 && parsed <= 1000) {
      setSelectedPace(parsed);
      writeStoredPace(SERIES_PACE_STORAGE_KEY, String(parsed));
      setCustomError(false);
    }
  };

  const dailyMinutes = formatDurationCompact(Math.min(remaining, activeRate) * minutesPerEp);
  const notes = [`Uses an average of ${minutesPerEp} minutes per episode.`];
  if (usingPersonal && personalPace) {
    notes.push(`Your usual pace is based on ${personalPace.source === 'series' ? 'this series' : 'your episode history'} over the last 30 days.`);
  }
  if (hasUnairedEpisodes) {
    notes.push('Counts aired episodes only.');
  }
  if (skippedFillerCount > 0) {
    notes.push(`Excludes ${skippedFillerCount} filler ${skippedFillerCount === 1 ? 'episode' : 'episodes'} while Skip filler is on.`);
  }

  return (
    <FinishPlan
      estimate={estimate}
      unit="episode"
      dailyMinutes={dailyMinutes}
      paceControls={<fieldset className="af-series-pace">
        <legend>Daily pace</legend>
        <div className="af-pace-modes">
          <label><input type="radio" name={paceId} value="personal" checked={usingPersonal} disabled={!personalPace}
            onChange={() => { setSelectedPace('personal'); writeStoredPace(SERIES_PACE_STORAGE_KEY, 'personal'); }} />
            <span>My usual pace</span>
          </label>
          <label><input type="radio" name={paceId} value="custom" checked={!usingPersonal}
            onChange={() => selectCustom(customValid ? customPace : '2')} />
            <span>Custom pace</span>
          </label>
        </div>
        {usingPersonal && personalPace ? <p className="af-meta">{personalPace.epsPerDay} episodes per day, based on your history</p> : <>
          <label className="af-custom-pace-label" htmlFor={`${paceId}-custom`}>Episodes per day</label>
          <input id={`${paceId}-custom`} className="af-input af-custom-pace" type="number" name="episodesPerDay"
            min="0.1" max="1000" step="any" inputMode="decimal" value={customPace}
            aria-invalid={customError || undefined} aria-describedby={customError ? `${paceId}-error` : `${paceId}-help`}
            onChange={event => selectCustom(event.target.value)} onBlur={() => setCustomError(!customValid)} />
          {customError
            ? <FieldError id={`${paceId}-error`}>Enter a pace from 0.1 to 1,000 episodes per day.</FieldError>
            : <p id={`${paceId}-help`} className="af-meta">Use 0.5 for one episode every other day.</p>}
          {!personalPace && <p className="af-meta">Watch a few episodes to learn your usual pace.</p>}
        </>}
      </fieldset>}
      headingPrefix={activeRewatch ? `Rewatch #${activeRewatch.runNumber}` : undefined}
      explanation={notes.join(' ')}
    />
  );
}

export function MangaPacingEstimator({
  item,
  totalChapters,
  groupedChapters,
  library,
  ready = true,
  isPreview = false,
}: Readonly<{
  item: Comic;
  totalChapters: number | null;
  groupedChapters?: readonly (readonly PacingChapterGroupEntry[])[];
  library: Library;
  ready?: boolean;
  isPreview?: boolean;
}>) {
  const [chaptersPerDay, setChaptersPerDay] = useState<number>(readStoredMangaPace);
  const [customPace, setCustomPace] = useState(() => String(readStoredMangaPace()));
  const [usingCustomPace, setUsingCustomPace] = useState(() => !MANGA_PACE_PRESETS.some(rate => rate === readStoredMangaPace()));
  const [customError, setCustomError] = useState(false);
  const [announcedError, setAnnouncedError] = useState('');
  const paceId = useId();
  const errorMessage = 'Enter a pace from 0.1 to 1,000 chapters per day.';
  useEffect(() => {
    const timer = setTimeout(() => setAnnouncedError(customError ? errorMessage : ''), customError ? 500 : 0);
    return () => clearTimeout(timer);
  }, [customError]);
  const recent = library.reading[item.key];
  const isCompleted = library.saved[item.key]?.watchStatus === 'completed';

  const remaining = useMemo(
    () => computeRemainingChapters({ item, totalChapters, groupedChapters, recent, isCompleted }),
    [item, totalChapters, groupedChapters, recent, isCompleted],
  );

  const { minutesPerChapter, source } = useMemo(
    () => estimateReadingMinutesPerChapter(library, item.key, item.format),
    [library, item.key, item.format],
  );

  if (!ready || isPreview || remaining <= 0) return null;

  const estimate = computeFinishEstimate({
    remainingUnits: remaining,
    minutesPerUnit: minutesPerChapter,
    unitsPerDay: chaptersPerDay,
  });
  if (!estimate) return null;

  const dailyMinutes = formatDurationCompact(Math.min(remaining, chaptersPerDay) * minutesPerChapter);
  const paceBasis = source === 'title'
    ? 'based on your recorded reading time for this title'
    : source === 'overall'
      ? 'based on your recorded reading time'
      : 'a rough estimate until you have recorded reading time';

  return (
    <FinishPlan
      estimate={estimate}
      unit="chapter"
      dailyMinutes={dailyMinutes}
      paceControls={<fieldset className="af-series-pace">
        <legend id={`${paceId}-label`}>Daily pace</legend>
        <AfSelect
          id={`${paceId}-preset`}
          ariaLabelledBy={`${paceId}-label`}
          className="af-pacing-select"
          value={usingCustomPace ? 'custom' : String(chaptersPerDay)}
          options={[
            ...MANGA_PACE_PRESETS.map(rate => ({ value: String(rate), label: rate === 1 ? '1 chapter a day' : `${rate} chapters a day` })),
            { value: 'custom', label: 'Custom pace' },
          ]}
          onChange={value => {
            setCustomError(false);
            setUsingCustomPace(value === 'custom');
            if (value === 'custom') { setCustomPace(String(chaptersPerDay)); return; }
            const parsed = Number(value);
            if (!MANGA_PACE_PRESETS.some(rate => rate === parsed)) return;
            setChaptersPerDay(parsed);
            writeStoredPace(MANGA_PACE_STORAGE_KEY, String(parsed));
          }}
        />
        {usingCustomPace && <>
          <label className="af-custom-pace-label" htmlFor={`${paceId}-custom`}>Chapters per day</label>
          <p id={`${paceId}-help`} className="af-meta">0.1–1,000 chapters per day. Use 0.5 for one chapter every other day.</p>
          <input id={`${paceId}-custom`} className="af-input af-custom-pace af-manga-custom-pace" type="number" name="chaptersPerDay"
            min="0.1" max="1000" step="any" required inputMode="decimal" enterKeyHint="done" value={customPace}
            aria-invalid={customError} aria-describedby={`${paceId}-help${customError ? ` ${paceId}-error` : ''}`}
            onChange={event => {
              const value = event.currentTarget.value;
              setCustomPace(value);
              const parsed = Number(value);
              if (!Number.isFinite(parsed) || parsed < 0.1 || parsed > 1000) return;
              setChaptersPerDay(parsed);
              writeStoredPace(MANGA_PACE_STORAGE_KEY, String(parsed));
              setCustomError(false);
            }}
            onBlur={event => setCustomError(!event.currentTarget.validity.valid)} />
          {customError && <p id={`${paceId}-error`} className="af-inline-message af-inline-message-error af-field-error">{errorMessage}</p>}
        </>}
        <span className="sr-only" role="status" aria-atomic="true">{announcedError}</span>
      </fieldset>}
      explanation={`Uses ${minutesPerChapter} minutes per chapter, ${paceBasis}.`}
    />
  );
}
