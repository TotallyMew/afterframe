import { isAnime } from '@afterframe/shared/discover';
import { useMemo, useState } from 'react';
import type { Comic, Details, Title } from './catalog';
import { Icon } from './components';
import type { Library } from './library';

export interface FinishEstimate {
  remainingUnits: number;
  totalMinutes: number;
  formattedTime: string;
  daysNeeded: number;
  finishDateLabel: string;
}

const MS_PER_DAY = 86_400_000;

export function formatDurationCompact(totalMinutes: number): string {
  const mins = Math.max(1, Math.round(totalMinutes));
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hours < 24) return rem ? `${hours}h ${rem}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d ${remHours}h` : `${days}d`;
}

export function computeFinishEstimate(options: {
  remainingUnits: number;
  minutesPerUnit: number;
  unitsPerDay: number;
  now?: number;
}): FinishEstimate | null {
  const { remainingUnits, minutesPerUnit, unitsPerDay, now = Date.now() } = options;
  if (!Number.isFinite(remainingUnits) || remainingUnits <= 0 || !Number.isFinite(unitsPerDay) || unitsPerDay <= 0) {
    return null;
  }
  const totalMinutes = Math.max(1, Math.round(remainingUnits * Math.max(1, minutesPerUnit)));
  const daysNeeded = Math.max(1, Math.ceil(remainingUnits / unitsPerDay));
  const finishDate = new Date(now + (daysNeeded - 1) * MS_PER_DAY);
  const sameYear = finishDate.getFullYear() === new Date(now).getFullYear();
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

export function estimateSeriesWatchPace(library: Library, itemKey: string, now = Date.now()): {
  epsPerDay: number;
  source: 'series' | 'overall';
} | null {
  const windowStart = now - 30 * MS_PER_DAY;
  const collectTimestamps = (prefix: string | null): number[] => {
    const timestamps: number[] = [];
    const seenKeys = new Set<string>();
    for (const entry of Object.values(library.history)) {
      if (entry.item.type !== 'tv' || !entry.completed || entry.updated < windowStart) continue;
      if (prefix && !entry.mediaKey.startsWith(prefix)) continue;
      timestamps.push(entry.updated);
      seenKeys.add(entry.mediaKey);
    }
    for (const [key, entry] of Object.entries(library.watched)) {
      if (!key.includes('/') || entry.updated < windowStart || seenKeys.has(key)) continue;
      if (prefix && !key.startsWith(prefix)) continue;
      timestamps.push(entry.updated);
    }
    return timestamps;
  };

  const paceFromTimestamps = (timestamps: number[]): number | null => {
    if (timestamps.length < 2) return null;
    const earliest = Math.min(...timestamps);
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

export function estimateReadingMinutesPerChapter(library: Library, comicKey: string): {
  minutesPerChapter: number;
  measured: boolean;
} {
  const own = library.reading[comicKey];
  if (own?.readSeconds && own.readSeconds >= 60 && own.chaptersRead && own.chaptersRead >= 1) {
    const rate = own.readSeconds / 60 / own.chaptersRead;
    if (rate >= 0.5 && rate <= 60) {
      return { minutesPerChapter: Math.round(rate * 10) / 10, measured: true };
    }
  }
  let totalSec = 0;
  let totalCh = 0;
  for (const entry of Object.values(library.reading)) {
    if (entry.readSeconds && entry.readSeconds >= 60 && entry.chaptersRead && entry.chaptersRead >= 1) {
      totalSec += entry.readSeconds;
      totalCh += entry.chaptersRead;
    }
  }
  if (totalCh > 0 && totalSec >= 60) {
    const avg = totalSec / 60 / totalCh;
    if (avg >= 0.5 && avg <= 60) {
      return { minutesPerChapter: Math.round(avg * 10) / 10, measured: true };
    }
  }
  return { minutesPerChapter: 5, measured: false };
}

function resolveEpisodeMinutes(item: Title, details: Details): number {
  const runtimes = (details as Details & { episode_run_time?: number[] }).episode_run_time;
  if (Array.isArray(runtimes)) {
    const valid = runtimes.filter(v => Number.isFinite(v) && v >= 5 && v <= 180);
    if (valid.length) return Math.round(valid.reduce((a, b) => a + b, 0) / valid.length);
  }
  const sampleRuntime = details.last_episode_to_air?.runtime ?? details.next_episode_to_air?.runtime;
  if (sampleRuntime && Number.isFinite(sampleRuntime) && sampleRuntime >= 5 && sampleRuntime <= 180) {
    return Math.round(sampleRuntime);
  }
  if (item.duration && item.duration >= 5 && item.duration <= 180) return item.duration;
  const genreIds = item.genreIds?.length ? item.genreIds : details.genres?.map(g => g.id);
  const lang = item.originalLanguage || details.original_language;
  return isAnime(lang, genreIds) ? 24 : 42;
}

export function SeriesPacingEstimator({
  item,
  details,
  watchedCount,
  totalEpisodes,
  library,
}: Readonly<{
  item: Title;
  details: Details;
  watchedCount: number;
  totalEpisodes: number;
  library: Library;
}>) {
  const remaining = Math.max(0, totalEpisodes - watchedCount);
  const personalPace = useMemo(() => estimateSeriesWatchPace(library, item.key), [library, item.key]);
  const [selectedPace, setSelectedPace] = useState<'personal' | number>(() => (personalPace ? 'personal' : 2));

  if (remaining <= 0) return null;

  const minutesPerEp = resolveEpisodeMinutes(item, details);
  const activeRate = selectedPace === 'personal' && personalPace ? personalPace.epsPerDay : (typeof selectedPace === 'number' ? selectedPace : 2);
  const estimate = computeFinishEstimate({
    remainingUnits: remaining,
    minutesPerUnit: minutesPerEp,
    unitsPerDay: activeRate,
  });
  if (!estimate) return null;

  const paceOptions: { key: 'personal' | number; label: string }[] = [
    ...(personalPace ? [{ key: 'personal' as const, label: `Your pace (${personalPace.epsPerDay}/day)` }] : []),
    { key: 1, label: '1 ep/day' },
    { key: 2, label: '2 eps/day' },
    { key: 4, label: '4 eps/day' },
  ];

  const dailyMinutes = formatDurationCompact(Math.round(activeRate * minutesPerEp));
  const rateLabel = selectedPace === 'personal' && personalPace
    ? `your pace (${personalPace.epsPerDay} eps/day)`
    : `${activeRate} ${activeRate === 1 ? 'ep' : 'eps'}/day`;

  return (
    <section className="af-pacing-card" aria-label="Time to finish estimator">
      <div className="af-pacing-summary">
        <span className="af-pacing-icon" aria-hidden="true"><Icon name="clock" size="sm" /></span>
        <div className="af-pacing-copy">
          <div className="af-pacing-title-row">
            <span className="af-pacing-label">Time to finish</span>
            <span className="af-meta">{`~${estimate.formattedTime} total · ~${minutesPerEp} min/ep`}</span>
          </div>
          <strong>
            {remaining} {remaining === 1 ? 'episode' : 'episodes'} left
            {' · '}
            {estimate.daysNeeded === 1
              ? 'Finish today'
              : `Finish by ${estimate.finishDateLabel} (~${estimate.daysNeeded} days)`}
          </strong>
          <span className="af-meta">
            {`At ${rateLabel} (~${dailyMinutes}/day)`}
          </span>
        </div>
      </div>
      <div className="af-pacing-controls">
        <span className="af-meta af-pacing-pace-label">Daily pace:</span>
        <fieldset className="af-pacing-pills" aria-label="Choose daily episode pace">
          {paceOptions.map(option => {
            const active = selectedPace === option.key || (selectedPace === 'personal' && !personalPace && option.key === 2);
            return (
              <button
                key={String(option.key)}
                type="button"
                className={`af-pacing-pill ${active ? 'is-active' : ''}`}
                aria-pressed={active}
                onClick={() => setSelectedPace(option.key)}
              >
                {option.label}
              </button>
            );
          })}
        </fieldset>
      </div>
    </section>
  );
}

export function MangaPacingEstimator({
  item,
  totalChapters,
  library,
}: Readonly<{
  item: Comic;
  totalChapters: number | null;
  library: Library;
}>) {
  const [chaptersPerDay, setChaptersPerDay] = useState<number>(5);
  const recent = library.reading[item.key];
  const parsedLast = item.lastChapter ? Number.parseFloat(item.lastChapter) : NaN;
  const resolvedTotal = totalChapters && totalChapters > 0
    ? totalChapters
    : (Number.isFinite(parsedLast) && parsedLast > 0 ? Math.round(parsedLast) : 0);
  const readSoFar = recent?.chapterNumber && recent.chapterNumber > 0
    ? Math.floor(recent.chapterNumber)
    : (recent?.chaptersRead ?? 0);
  const remaining = Math.max(0, resolvedTotal - Math.min(resolvedTotal, readSoFar));

  const { minutesPerChapter, measured } = useMemo(
    () => estimateReadingMinutesPerChapter(library, item.key),
    [library, item.key],
  );

  if (remaining <= 0) return null;

  const estimate = computeFinishEstimate({
    remainingUnits: remaining,
    minutesPerUnit: minutesPerChapter,
    unitsPerDay: chaptersPerDay,
  });
  if (!estimate) return null;

  const dailyMinutes = formatDurationCompact(Math.round(chaptersPerDay * minutesPerChapter));

  return (
    <section className="af-pacing-card" aria-label="Reading time estimator">
      <div className="af-pacing-summary">
        <span className="af-pacing-icon" aria-hidden="true"><Icon name="book" size="sm" /></span>
        <div className="af-pacing-copy">
          <div className="af-pacing-title-row">
            <span className="af-pacing-label">Time to finish</span>
            <span className="af-meta">
              {`~${estimate.formattedTime} total · ~${minutesPerChapter} min/ch${measured ? ' (your pace)' : ' est.'}`}
            </span>
          </div>
          <strong>
            {remaining} {remaining === 1 ? 'chapter' : 'chapters'} left
            {' · '}
            {estimate.daysNeeded === 1
              ? 'Finish today'
              : `Finish by ${estimate.finishDateLabel} (~${estimate.daysNeeded} days)`}
          </strong>
          <span className="af-meta">
            {`At ${chaptersPerDay} ch/day (~${dailyMinutes}/day)`}
          </span>
        </div>
      </div>
      <div className="af-pacing-controls">
        <span className="af-meta af-pacing-pace-label">Daily pace:</span>
        <fieldset className="af-pacing-pills" aria-label="Choose daily chapter pace">
          {[3, 5, 10, 20].map(rate => (
            <button
              key={rate}
              type="button"
              className={`af-pacing-pill ${chaptersPerDay === rate ? 'is-active' : ''}`}
              aria-pressed={chaptersPerDay === rate}
              onClick={() => setChaptersPerDay(rate)}
            >
              {rate} ch/day
            </button>
          ))}
        </fieldset>
      </div>
    </section>
  );
}
