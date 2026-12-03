import { useEffect, useMemo, useState } from 'react';
import { request, searchHref, webHref, type MediaType, type Title } from './catalog';
import { CollectionTabs, PageHeading } from './Catalogue';
import { Artwork, CatalogProblem, Icon, Loading, SaveButton } from './components';
import { EmptyState } from './EmptyState';
import { effectiveWatchStatus, savedRating, watchStatuses, type LibraryControls, type WatchStatus } from './library';
import { AfSelect } from './UiControls';

const seasonOptions = [
  { value: 'WINTER', label: 'Winter' },
  { value: 'SPRING', label: 'Spring' },
  { value: 'SUMMER', label: 'Summer' },
  { value: 'FALL', label: 'Fall' },
] as const;

type SeasonName = 'WINTER' | 'SPRING' | 'SUMMER' | 'FALL';

interface SeasonalEntry {
  id: number;
  title?: { english?: string; romaji?: string };
  coverImage?: { large?: string };
  catalog?: string;
  format?: string;
  status?: string;
  startDate?: { year?: number };
  episodes?: number;
  mal?: number;
}

function currentAnimeSeason(date = new Date()): { season: SeasonName; year: number } {
  const idx = Math.floor(date.getMonth() / 3);
  return { season: seasonOptions[idx]?.value ?? 'WINTER', year: date.getFullYear() };
}

function toTitle(entry: SeasonalEntry): Title | null {
  const match = entry.catalog?.match(/^(movie|tv)\/([1-9]\d{0,9})$/);
  if (!match) return null;
  const type = match[1] as MediaType;
  const id = Number(match[2]);
  const cover = entry.coverImage?.large?.startsWith('https://s4.anilist.co/') ? entry.coverImage.large : undefined;
  return {
    key: `${type}-${id}`,
    type,
    id,
    title: entry.title?.english || entry.title?.romaji || 'Anime',
    year: entry.startDate?.year ? String(entry.startDate.year) : undefined,
    poster: cover,
    genre: 'Animation',
    genreIds: [16],
    originalLanguage: 'ja',
    totalEpisodes: entry.episodes,
  };
}

export interface LineupStats {
  totalTracked: number;
  watching: number;
  completed: number;
  planned: number;
  droppedOrHold: number;
  meanScore: number | null;
  topTitle: { title: string; score: number } | null;
}

export function computeSeasonalLineupStats(
  items: readonly { title: Title; status: WatchStatus; score: number }[],
): LineupStats {
  let watching = 0;
  let completed = 0;
  let planned = 0;
  let droppedOrHold = 0;
  let scoreSum = 0;
  let ratedCount = 0;
  let topTitle: { title: string; score: number } | null = null;

  for (const entry of items) {
    if (entry.status === 'watching') watching++;
    else if (entry.status === 'completed') completed++;
    else if (entry.status === 'planned') planned++;
    else droppedOrHold++;

    if (entry.score > 0) {
      scoreSum += entry.score;
      ratedCount++;
      if (!topTitle || entry.score > topTitle.score) {
        topTitle = { title: entry.title.title, score: entry.score };
      }
    }
  }

  return {
    totalTracked: items.length,
    watching,
    completed,
    planned,
    droppedOrHold,
    meanScore: ratedCount > 0 ? Math.round((scoreSum / ratedCount) * 10) / 10 : null,
    topTitle,
  };
}

export function SeasonalLineupPage({ controls }: Readonly<{ controls: LibraryControls }>) {
  const defaults = useMemo(() => currentAnimeSeason(), []);
  const [season, setSeason] = useState<SeasonName>(defaults.season);
  const [year, setYear] = useState<number>(defaults.year);
  const [entries, setEntries] = useState<SeasonalEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  const yearOptions = useMemo(() => {
    const current = new Date().getFullYear() + 1;
    return Array.from({ length: 12 }, (_, idx) => {
      const y = current - idx;
      return { value: String(y), label: String(y) };
    });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ season, year: String(year), sort: 'POPULARITY_DESC', page: '1' });
    request<{ results: SeasonalEntry[] }>(`/api/anime-discovery?${params}`, { signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted) setEntries(Array.isArray(data.results) ? data.results : []);
      })
      .catch(error_ => { if (!controller.signal.aborted) setError(error_.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [season, year, attempt]);

  const { library } = controls;

  const { tracked, untracked } = useMemo(() => {
    const trackedList: { entry: SeasonalEntry; title: Title; status: WatchStatus; score: number }[] = [];
    const untrackedList: { entry: SeasonalEntry; title: Title | null }[] = [];
    const seen = new Set<string>();

    for (const entry of entries) {
      const title = toTitle(entry);
      if (title && seen.has(title.key)) continue;
      if (title) seen.add(title.key);
      const saved = title ? library.saved[title.key] : undefined;
      if (title && saved) {
        const status = effectiveWatchStatus(saved, library);
        const score = savedRating(library.ratings[title.key]);
        trackedList.push({ entry, title, status, score });
      } else {
        untrackedList.push({ entry, title });
      }
    }
    return { tracked: trackedList, untracked: untrackedList };
  }, [entries, library]);

  const stats = useMemo(() => computeSeasonalLineupStats(tracked), [tracked]);

  const lanes: { key: string; title: string; items: typeof tracked }[] = [
    { key: 'watching', title: 'Picked up · Watching', items: tracked.filter(t => t.status === 'watching') },
    { key: 'planned', title: 'On radar · Plan to Watch', items: tracked.filter(t => t.status === 'planned') },
    { key: 'completed', title: 'Finished · Completed', items: tracked.filter(t => t.status === 'completed') },
    { key: 'other', title: 'Paused & Dropped', items: tracked.filter(t => t.status === 'hold' || t.status === 'dropped') },
  ];

  const seasonTitle = `${seasonOptions.find(s => s.value === season)?.label ?? season} ${year}`;

  return (
    <div className="af-wrap af-directory af-lineup-page">
      <PageHeading title="Seasonal lineup">
        Track what you pick up, complete, or drop each anime season.
      </PageHeading>
      <div className="af-catalog-tools">
        <CollectionTabs type="anime" active="anime?view=lineup" />
        <div className="af-lineup-picker">
          <AfSelect
            ariaLabel="Choose season"
            size="compact"
            value={season}
            options={seasonOptions}
            onChange={val => setSeason(val as SeasonName)}
          />
          <AfSelect
            ariaLabel="Choose year"
            size="compact"
            value={String(year)}
            options={yearOptions}
            onChange={val => setYear(Number(val) || defaults.year)}
          />
        </div>
      </div>

      <section className="af-lineup-wrapup" aria-label={`${seasonTitle} wrap-up`}>
        <div className="af-lineup-wrapup-head">
          <h2>{seasonTitle} wrap-up</h2>
          <span className="af-meta">{stats.totalTracked} {stats.totalTracked === 1 ? 'series' : 'series'} in your lineup</span>
        </div>
        <dl className="af-lineup-metrics">
          <div><dt>Watching</dt><dd>{stats.watching}</dd></div>
          <div><dt>Completed</dt><dd>{stats.completed}</dd></div>
          <div><dt>Planned</dt><dd>{stats.planned}</dd></div>
          <div><dt>Dropped / Hold</dt><dd>{stats.droppedOrHold}</dd></div>
          <div><dt>Season avg</dt><dd>{stats.meanScore !== null ? `${stats.meanScore.toFixed(1)}/10` : '—'}</dd></div>
          {stats.topTitle && (
            <div><dt>Top rated</dt><dd>{stats.topTitle.title} ({stats.topTitle.score}/10)</dd></div>
          )}
        </dl>
      </section>

      {loading && <Loading label={`Loading ${seasonTitle} anime…`} shape="rows" />}
      {error && <CatalogProblem error={error} retry={() => setAttempt(v => v + 1)} />}

      {!loading && !error && (
        <>
          {tracked.length === 0 ? (
            <EmptyState
              compact
              icon="bookmark"
              title={`No ${seasonTitle} shows in your lineup yet`}
              description="Save shows from the seasonal catalog below to build your personal lineup."
            />
          ) : (
            <div className="af-lineup-lanes">
              {lanes.filter(lane => lane.items.length > 0).map(lane => (
                <section key={lane.key} className="af-lineup-lane">
                  <h3>{lane.title} ({lane.items.length})</h3>
                  <ul className="af-lineup-list">
                    {lane.items.map(({ title, status, score }) => (
                      <li key={title.key} className="af-lineup-row">
                        <a className="af-lineup-thumb" href={webHref(`${title.type}/${title.id}`)}>
                          <Artwork src={title.poster} loading="lazy" fallback={<Icon name="film" />} />
                        </a>
                        <div className="af-lineup-row-copy">
                          <a href={webHref(`${title.type}/${title.id}`)}><strong>{title.title}</strong></a>
                          <span className="af-meta">
                            {[watchStatuses[status], score > 0 ? `★ ${score}/10` : '', title.totalEpisodes ? `${title.totalEpisodes} ep` : ''].filter(Boolean).join(' · ')}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {untracked.length > 0 && (
            <section className="af-section" aria-labelledby="add-to-lineup-heading">
              <div className="af-section-head">
                <h2 id="add-to-lineup-heading">Add from {seasonTitle}</h2>
              </div>
              <div className="af-poster-grid">
                {untracked.slice(0, 12).map(({ entry, title }) => {
                  const name = entry.title?.english || entry.title?.romaji || 'Anime';
                  const cover = entry.coverImage?.large?.startsWith('https://s4.anilist.co/') ? entry.coverImage.large : undefined;
                  const href = title ? webHref(`${title.type}/${title.id}`) : searchHref(name, { type: 'anime' });
                  return (
                    <article key={entry.id} className="af-media-card af-anime-card">
                      <a href={href}>
                        <span className="af-poster">
                          <Artwork src={cover} loading="lazy" fallback={<Icon name="film" />} />
                          {entry.mal != null && entry.mal > 0 && (
                            <span className="af-poster-badge">★ {entry.mal.toFixed(1)}</span>
                          )}
                        </span>
                        <strong title={name}>{name}</strong>
                        <span className="af-card-meta">
                          {[entry.format, entry.episodes ? `${entry.episodes} ep` : ''].filter(Boolean).join(' · ')}
                        </span>
                      </a>
                      {title && <SaveButton item={title} controls={controls} compact />}
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
