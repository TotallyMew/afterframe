import { EmptyState } from './EmptyState';
import { comicEditionCredit, groupComicEditions } from '@afterframe/shared/comic-display';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { comicCover, comicCoverSet, navigate, previousBrowse, readBrowseCache, request, routeWithParams, webHref, writeBrowseCache, type Comic } from './catalog';
import { InputField, PageHeading, ResultsSummary, RouteTabs, SelectField } from './DirectoryChrome';
import { ComicCard, comicFacts, comicFormatOptions as formats, comicStatusOptions as statuses, readerHref } from './ComicCard';
import { ActionLink, Icon, Loading, MutationStatus, RatingProblem, Score, Shelf, useOptionalRating } from './components';
import { readingChapterKey, readingStatuses, savedRating, type LibraryControls, type WatchStatus } from './library';
import { FolderPickerPopover } from './library/FolderPickerPopover';
import { PersonalNoteCard } from './library/PersonalNoteCard';
import { DetailsSynopsis } from './DetailsSynopsis';
import { cacheChapterOffline, clearOfflineChapters, formatBytesCompact, listOfflineChapters } from './offline-manga';
import { MangaPacingEstimator } from './PacingEstimator';
import { AfSelect, FilterPopover, MobileFilterSheet, COMPACT_BROWSE_QUERY, useMediaQuery } from './UiControls';

export { ComicCard, comicHref, readerHref, releasedAgo } from './ComicCard';

const sorts = [['popular', 'Popularity'], ['trending', 'Trending'], ['updated', 'Latest updates'], ['newest', 'Newly added'], ['rating', 'Top rated'], ['year', 'Publication year'], ['title', 'Title A–Z']] as const;
const quickSorts = [['trending', 'Trending'], ['updated', 'Latest updates'], ['newest', 'Newly added'], ['rating', 'Top rated']] as const;
const readingStatusOptions = Object.entries(readingStatuses).map(([value, label]) => ({ value, label }));
const comicRatingOptions = [
  { value: '0', label: 'Choose 1–10' },
  ...Array.from({ length: 10 }, (_, index) => ({ value: String(index + 1), label: `${index + 1} / 10` })),
];
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

type ComicsResults = { results: Comic[]; nextPage?: number | null };
type CachedComics = {
  items: Comic[];
  page: number;
  nextPage: number | null;
  recent: Comic[];
  trending: Comic[];
  chapterCounts: Record<string, string>;
  malRatings: Record<string, number>;
};

interface BatchFetchOptions<T> {
  ids: string[];
  batchSize: number;
  signal: AbortSignal;
  pending: Set<string>;
  fetchBatch: (batch: string[], signal: AbortSignal) => Promise<Record<string, T> | undefined>;
  onData: (values: Record<string, T>) => void;
}

async function runBatchStep<T>(options: BatchFetchOptions<T>, index = 0): Promise<void> {
  const { ids, batchSize, signal, pending, fetchBatch, onData } = options;
  if (signal.aborted || index >= ids.length) return;
  const batch = ids.slice(index, index + batchSize);
  try {
    const values = await fetchBatch(batch, signal);
    for (const id of batch) pending.delete(id);
    if (!signal.aborted && values && Object.keys(values).length) {
      onData(values);
    }
  } catch {
    if (signal.aborted) return;
    for (const id of batch) pending.delete(id);
  }
  await runBatchStep(options, index + batchSize);
}

function appendFormFilters(target: URLSearchParams, form: HTMLFormElement) {
  for (const [key, value] of new FormData(form)) {
    if (typeof value === 'string' && value.trim()) target.set(key, value.trim());
  }
}

function ComicsFilterBar({
  isCompactBrowse,
  params,
  type,
  text,
  selectedGenre,
  genreOptions,
  comicFilterCount,
  genresFailed,
  onRetryGenres,
  mobileFiltersOpen,
  onMobileFiltersOpenChange,
}: Readonly<{
  isCompactBrowse: boolean;
  params: URLSearchParams;
  type: string;
  text: string;
  selectedGenre: string;
  genreOptions: readonly (readonly [string, string])[];
  comicFilterCount: number;
  genresFailed: boolean;
  onRetryGenres: () => void;
  mobileFiltersOpen: boolean;
  onMobileFiltersOpenChange: (open: boolean) => void;
}>) {
  const sortPlaceholder = text ? 'Relevance' : 'Default order';
  const statusValue = params.get('status') || '';
  const sortValue = params.get('sort') || '';

  if (isCompactBrowse) {
    return (
      <div className="af-mobile-browse-bar af-mobile-comic-bar">
        <form className="af-mobile-search-inline" onSubmit={event => {
          event.preventDefault();
          const update = new URLSearchParams(params);
          update.delete('page');
          const rawQuery = new FormData(event.currentTarget).get('q');
          const val = typeof rawQuery === 'string' ? rawQuery.trim() : '';
          if (val) update.set('q', val); else update.delete('q');
          navigate(routeWithParams('comics', update));
        }}>
          <label className="af-sr-field">
            <span className="sr-only">Find manga</span>
            <input name="q" className="af-input" type="search" placeholder="Search manga…" maxLength={180} defaultValue={text} />
          </label>
        </form>
        <MobileFilterSheet open={mobileFiltersOpen} onOpenChange={onMobileFiltersOpenChange} title="Filters" activeCount={comicFilterCount}>
          <form className="af-mobile-filter-form" onSubmit={event => {
            event.preventDefault();
            const update = new URLSearchParams();
            if (type) update.set('type', type);
            if (text) update.set('q', text);
            appendFormFilters(update, event.currentTarget);
            onMobileFiltersOpenChange(false);
            navigate(routeWithParams('comics', update));
          }}>
            <div className="af-mobile-filter-fields">
              <div className="af-facet-with-status">
                <SelectField label="Genre" name="genre" empty="All genres" value={selectedGenre} options={genreOptions} />
                {genresFailed && <output className="af-meta">Genres are unavailable. <button type="button" className="af-text-link" onClick={onRetryGenres}>Retry genres</button></output>}
              </div>
              <SelectField label="Status" name="status" empty="Any status" value={statusValue} options={statuses} />
              <SelectField label="Sort by" name="sort" empty={sortPlaceholder} value={sortValue} options={sorts} />
            </div>
            <button className="af-button af-primary af-sheet-submit" type="submit">Apply filters</button>
          </form>
        </MobileFilterSheet>
      </div>
    );
  }

  return (
    <form className="af-field-bar" onSubmit={event => {
      event.preventDefault();
      const update = new URLSearchParams();
      if (type) update.set('type', type);
      appendFormFilters(update, event.currentTarget);
      navigate(routeWithParams('comics', update));
    }}>
      <div className="af-catalog-search"><InputField name="q" label="Find manga" type="search" placeholder="Search manga…" maxLength={180} defaultValue={text} /></div>
      <div className="af-facet-with-status">
        <SelectField label="Genre" name="genre" empty="All genres" value={selectedGenre} options={genreOptions} />
        {genresFailed && <output className="af-meta">Genres are unavailable. <button type="button" className="af-text-link" onClick={onRetryGenres}>Retry genres</button></output>}
      </div>
      <SelectField label="Status" name="status" empty="Any status" value={statusValue} options={statuses} />
      <SelectField label="Sort by" name="sort" empty={sortPlaceholder} value={sortValue} options={sorts} />
      <button className="af-button af-primary" type="submit">Apply filters</button>
    </form>
  );
}

function mergeComicMetadata(
  item: Comic,
  chapterCounts: Record<string, string>,
  malRatings: Record<string, number>,
): Comic {
  const chapterCount = item.chapterCount || item.lastChapter ? item.chapterCount : chapterCounts[item.id];
  const mal = item.mal ?? (item.malId ? malRatings[String(item.malId)] : undefined);
  if (chapterCount === item.chapterCount && mal === item.mal) return item;
  return { ...item, ...(chapterCount ? { chapterCount } : {}), ...(mal ? { mal } : {}) };
}

function withComicsParam(params: URLSearchParams, name: string, value: string): string {
  const update = new URLSearchParams(params);
  update.delete('page');
  if (value) update.set(name, value); else update.delete(name);
  return routeWithParams('comics', update);
}

export function ComicsPage({ query, controls }: Readonly<{ query: string; controls: LibraryControls }>) {
  const params = new URLSearchParams(query);
  const cacheKey = `comics:${query}`;
  const [cached] = useState(() => readBrowseCache<CachedComics>(cacheKey));
  const [items, setItems] = useState<Comic[]>(cached?.items ?? []);
  const [page, setPage] = useState(cached?.page ?? 1);
  const [nextPage, setNextPage] = useState<number | null>(cached?.nextPage ?? null);
  const [loading, setLoading] = useState(!cached);
  const [recent, setRecent] = useState<Comic[]>(cached?.recent ?? []);
  const [trending, setTrending] = useState<Comic[]>(cached?.trending ?? []);
  const [genres, setGenres] = useState<NonNullable<Comic['genres']>>([]);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [auxError, setAuxError] = useState({ genres: false, updates: false });
  const [genreAttempt, setGenreAttempt] = useState(0);
  const [updateAttempt, setUpdateAttempt] = useState(0);
  const [chapterCounts, setChapterCounts] = useState<Record<string, string>>(cached?.chapterCounts ?? {});
  const requestedCountsRef = useRef<Set<string>>(new Set(Object.keys(cached?.chapterCounts ?? {})));
  const [malRatings, setMalRatings] = useState<Record<string, number>>(cached?.malRatings ?? {});
  const requestedMalRef = useRef<Set<string>>(new Set(Object.keys(cached?.malRatings ?? {})));
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const isCompactBrowse = useMediaQuery(COMPACT_BROWSE_QUERY);
  const type = params.get('type') || '';
  const text = params.get('q') || '';
  const selectedGenre = params.get('genre') || '';
  const sort = params.get('sort') || '';
  const genreOptions = genres.map(genre => [genre.id, genre.name] as const);
  if (selectedGenre && !genreOptions.some(([id]) => id === selectedGenre)) genreOptions.unshift([selectedGenre, 'Selected genre']);
  const comicFilterCount = ['genre', 'status', 'sort'].filter(key => Boolean(params.get(key))).length;

  useEffect(() => {
    if (!loading && items.length) {
      writeBrowseCache<CachedComics>(cacheKey, { items, page, nextPage, recent, trending, chapterCounts, malRatings });
    }
  }, [cacheKey, items, page, nextPage, recent, trending, chapterCounts, malRatings, loading]);

  useEffect(() => {
    if (cached && page === cached.page && attempt === 0) return;
    const task = new AbortController();
    const { signal } = task;
    const reqParams = new URLSearchParams(query);
    reqParams.set('page', String(page));
    request<ComicsResults>(`/api/comics?${reqParams}`, { signal })
      .then(value => {
        if (!Array.isArray(value.results)) throw new Error('The manga catalog returned invalid results.');
        if (signal.aborted) return;
        setItems(current => page === 1 ? value.results : [...new Map([...current, ...value.results].map(item => [item.key, item])).values()]);
        setNextPage(value.nextPage ?? null);
      })
      .catch(error_ => { if (!signal.aborted) setError(error_.message); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => task.abort();
  }, [query, page, attempt, cached]);

  useEffect(() => {
    const task = new AbortController();
    request<{ genres: NonNullable<Comic['genres']> }>('/api/comics/genres', { signal: task.signal })
      .then(data => {
        if (!Array.isArray(data.genres)) throw new Error('Genres unavailable.');
        if (!task.signal.aborted) {
          setGenres(data.genres);
          setAuxError(current => ({ ...current, genres: false }));
        }
      }).catch(() => { if (!task.signal.aborted) setAuxError(current => ({ ...current, genres: true })); });
    return () => task.abort();
  }, [genreAttempt]);

  useEffect(() => {
    if (query) return;
    if (cached && cached.recent.length > 0 && updateAttempt === 0) return;
    const task = new AbortController();
    request<ComicsResults>('/api/comics/updates', { signal: task.signal })
      .then(data => {
        if (!Array.isArray(data.results)) throw new Error('Updates unavailable.');
        if (!task.signal.aborted) {
          setRecent(data.results);
          setAuxError(current => ({ ...current, updates: false }));
        }
      }).catch(() => { if (!task.signal.aborted) setAuxError(current => ({ ...current, updates: true })); });
    return () => task.abort();
  }, [query, updateAttempt, cached]);

  useEffect(() => {
    if (query) return;
    if (cached && cached.trending.length > 0) return;
    const task = new AbortController();
    request<ComicsResults>('/api/comics?sort=trending', { signal: task.signal })
      .then(data => { if (!task.signal.aborted && Array.isArray(data.results)) setTrending(data.results.slice(0, 18)); })
      .catch(() => {});
    return () => task.abort();
  }, [query, cached]);

  useEffect(() => {
    const requested = requestedCountsRef.current;
    const missing = [...new Set([...recent, ...trending, ...items]
      .filter(item => !item.lastChapter && !item.chapterCount && !requested.has(item.id))
      .map(item => item.id))];
    if (!missing.length) return;
    const task = new AbortController();
    for (const id of missing) requested.add(id);
    const pending = new Set(missing);
    runBatchStep({
      ids: missing,
      batchSize: 8,
      signal: task.signal,
      pending,
      fetchBatch: async (batch, signal) => {
        const data = await request<{ counts?: Record<string, string> }>(`/api/comics/counts?ids=${encodeURIComponent(batch.join(','))}`, { signal });
        return data.counts;
      },
      onData: counts => setChapterCounts(current => ({ ...current, ...counts })),
    }).catch(() => {});
    return () => {
      task.abort();
      for (const id of pending) requested.delete(id);
    };
  }, [recent, trending, items]);

  useEffect(() => {
    const requested = requestedMalRef.current;
    const missing = [...new Set([...recent, ...trending, ...items]
      .filter(item => item.malId && !item.mal && !requested.has(String(item.malId)))
      .map(item => String(item.malId)))];
    if (!missing.length) return;
    const task = new AbortController();
    for (const id of missing) requested.add(id);
    const pending = new Set(missing);
    runBatchStep({
      ids: missing,
      batchSize: 20,
      signal: task.signal,
      pending,
      fetchBatch: async (batch, signal) => {
        const data = await request<{ ratings?: Record<string, number> }>(`/api/mal/manga/batch?ids=${batch.join(',')}`, { signal });
        return data.ratings;
      },
      onData: ratings => setMalRatings(current => ({ ...current, ...ratings })),
    }).catch(() => {});
    return () => {
      task.abort();
      for (const id of pending) requested.delete(id);
    };
  }, [recent, trending, items]);

  const withChapterCount = (item: Comic) => mergeComicMetadata(item, chapterCounts, malRatings);
  const withParam = (name: string, value: string) => withComicsParam(params, name, value);

  let loadMoreLabel = 'Load more manga';
  if (error) loadMoreLabel = 'Retry loading more';
  else if (loading) loadMoreLabel = 'Loading more…';

  return <div className="af-wrap af-directory">
    <PageHeading title="Manga" />
    <div className="af-catalog-tools">
      <RouteTabs tabs={formats.map(([key, label]) => [withParam('type', key), label])} active={withParam('type', type)} label="Manga formats" />
      <ComicsFilterBar
        isCompactBrowse={isCompactBrowse}
        params={params}
        type={type}
        text={text}
        selectedGenre={selectedGenre}
        genreOptions={genreOptions}
        comicFilterCount={comicFilterCount}
        genresFailed={auxError.genres}
        onRetryGenres={() => setGenreAttempt(value => value + 1)}
        mobileFiltersOpen={mobileFiltersOpen}
        onMobileFiltersOpenChange={setMobileFiltersOpen}
      />
    </div>
    {auxError.updates && <p className="af-state" role="alert">Recently updated manga could not load. <button type="button" className="af-text-link" onClick={() => setUpdateAttempt(value => value + 1)}>Retry updates</button></p>}
    {!query && recent.length > 0 && <Shelf title="Latest updates" href={webHref(withParam('sort', 'updated'))} hrefLabel="See all updates">
      {recent.map((item, index) => <ComicCard item={withChapterCount(item)} key={item.key} controls={controls} eager={index < 5} />)}
    </Shelf>}
    {!query && trending.length > 0 && <Shelf title="Trending now" href={webHref(withParam('sort', 'trending'))} hrefLabel="See all trending">
      {trending.map(item => <ComicCard item={withChapterCount(item)} key={item.key} controls={controls} />)}
    </Shelf>}
    {!query && (recent.length > 0 || trending.length > 0) && <h2 className="af-comic-catalog-heading">Browse the catalog</h2>}
    <div className="af-comic-sort"><RouteTabs
      label="Sort manga"
      tabs={[[withParam('sort', ''), text ? 'Best match' : 'Popular'], ...quickSorts.map(([key, label]) => [withParam('sort', key), label] as const)]}
      active={withParam('sort', sort === 'popular' && !text ? '' : sort)}
    /></div>
    <ResultsSummary count={!loading || items.length ? items.length : null} loading={loading && page === 1 && !items.length} route="comics" filters={params} clear={webHref('comics')} labels={{
      type: value => formats.find(([key]) => key === value)?.[1] ?? '',
      genre: value => genreOptions.find(([id]) => id === value)?.[1] ?? '',
      status: value => statuses.find(([key]) => key === value)?.[1] ?? '',
      sort: value => sorts.find(([key]) => key === value)?.[1] ?? '',
    }} />
    {items.length > 0 && <div className="af-poster-grid">{items.map((item, index) => <ComicCard item={withChapterCount(item)} key={item.key} controls={controls} eager={!recent.length && index < 6} />)}</div>}
    {loading && page === 1 && <Loading label="Loading manga…" />}
    {error && page === 1 && <p className="af-state" role="alert">{error} <button className="af-text-link" type="button" onClick={() => { setError(''); setLoading(true); setAttempt(value => value + 1); }}>Retry</button></p>}
    {!loading && !error && !items.length && <EmptyState compact icon="search" title={query ? "No matching manga" : "No manga yet"} description={query ? 'No manga match these filters.' : 'No manga are available in the catalog yet.'} actions={query ? <a className="af-button af-secondary" href={webHref('comics')}>Clear filters</a> : undefined} />}
    {page > 1 && <output className="af-meta">{loading ? 'Loading more manga…' : error || `${items.length} manga shown`}</output>}
    {(nextPage || (page > 1 && (loading || error))) && <div className="af-pagination">
      <button type="button" className="af-button af-secondary" aria-disabled={loading} onClick={() => {
        if (loading) return;
        setLoading(true);
        if (error) { setError(''); setAttempt(value => value + 1); }
        else if (nextPage) setPage(nextPage);
      }}>{loadMoreLabel}</button>
    </div>}
  </div>;
}

type ComicRecord = Comic & { synopsis?: string; author?: string[]; languages: string[]; defaultLanguage: string; malId?: number };
type Chapter = { id: string; label: string; number?: string | number; title?: string; language: string; groups?: (string | { name?: string })[]; source?: string; releasedAt?: string };
type Chapters = { results: Chapter[]; nextPage?: number | null; ranges?: { start: string; end: string }[]; totalChapters?: number; partial?: boolean; preview?: boolean };

type ReadingEntry = LibraryControls['library']['reading'][string];

export function cleanComicSynopsis(text: string | undefined): string {
  return (text ?? '').split(/\s*(?:_{3,}|-{3,}|\*{3,}|\*{0,2}Official\s+(?:English|Volumes|Translations)|\*{0,2}Links:)/i)[0]
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/<[^>]*>/g, '')
    .replace(/\*\*|__|~~/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').trim();
}

function applyRelatedRatings(items: Comic[], ratings: Record<string, number>): Comic[] {
  return items.map(entry => (
    entry.malId && ratings[String(entry.malId)] ? { ...entry, mal: ratings[String(entry.malId)] } : entry
  ));
}

async function loadRelatedComics(
  id: string,
  signal: AbortSignal,
  setRelated: (value: Comic[] | ((current: Comic[]) => Comic[])) => void,
) {
  try {
    const result = await request<{ results: Comic[] }>(`/api/comics/${id}/related`, { signal });
    if (signal.aborted || !Array.isArray(result.results)) return;
    setRelated(result.results);
    const ids = result.results.flatMap(entry => (entry.malId && !entry.mal ? [String(entry.malId)] : []));
    if (!ids.length) return;
    const { ratings } = await request<{ ratings?: Record<string, number> }>(`/api/mal/manga/batch?ids=${ids.join(',')}`, { signal });
    if (!signal.aborted && ratings) {
      setRelated(current => applyRelatedRatings(current, ratings));
    }
  } catch { /* Related manga are optional. */ }
}

function filterComicChapters(groupedChapters: Chapter[][], chapterQuery: string, chapterOrder: 'asc' | 'desc'): Chapter[][] {
  const ordered = chapterOrder === 'desc' ? [...groupedChapters].reverse() : groupedChapters;
  const needle = chapterQuery.trim().toLowerCase();
  if (!needle) return ordered;
  const numeric = /^\d+(?:\.\d+)?$/.test(needle);
  const matches = ordered.filter(editions => editions.some(entry => {
    const num = entry.number != null ? String(entry.number).toLowerCase() : '';
    const credit = comicEditionCredit(entry).toLowerCase();
    return num.includes(needle)
      || entry.label.toLowerCase().includes(needle)
      || (entry.title?.toLowerCase().includes(needle) ?? false)
      || credit.includes(needle);
  }));
  if (!numeric) return matches;
  return matches.sort((a, b) => {
    const aExact = a.some(entry => String(entry.number ?? '') === needle) ? 0 : 1;
    const bExact = b.some(entry => String(entry.number ?? '') === needle) ? 0 : 1;
    return aExact - bExact;
  });
}

function formatChapterFact(chapterTotal: number | null, lastChapter?: string): string {
  if (chapterTotal != null) {
    return `${chapterTotal} ${chapterTotal === 1 ? 'chapter' : 'chapters'}`;
  }
  if (lastChapter) {
    return `${lastChapter} ${lastChapter === '1' ? 'chapter' : 'chapters'}`;
  }
  return '';
}

function PrimaryReadAction({
  item,
  recent,
  first,
  chapterPending,
}: Readonly<{
  item: ComicRecord;
  recent?: ReadingEntry;
  first?: Chapter;
  chapterPending: boolean;
}>) {
  if (recent && !/^lector-/i.test(recent.chapter)) {
    return (
      <ActionLink primary href={readerHref(item, recent.chapter, recent.language, recent.listPage, recent.page)}>
        <Icon name="book" /> Resume {recent.label} · Page {recent.page}
      </ActionLink>
    );
  }
  if (first) {
    return (
      <ActionLink primary href={readerHref(item, first.id, first.language, 1)}>
        <Icon name="book" /> Start reading
      </ActionLink>
    );
  }
  return (
    <button type="button" className="af-button af-primary" disabled>
      <Icon name="book" /> {chapterPending ? 'Loading chapters…' : 'No chapters yet'}
    </button>
  );
}

function ComicChapterRow({
  item,
  editions,
  recent,
  controls,
  chapterKeys,
}: Readonly<{
  item: ComicRecord;
  editions: Chapter[];
  recent?: ReadingEntry;
  controls: LibraryControls;
  chapterKeys: string[];
}>) {
  const chapter = editions.find(release => release.id === recent?.chapter) ?? editions[0];
  const credits = comicEditionCredit(chapter);
  const released = chapter.releasedAt ?? editions.find(release => release.releasedAt)?.releasedAt;
  const otherEditions = editions.filter(release => release.id !== chapter.id);
  const readKey = readingChapterKey(chapter.number, chapter.id);
  const completed = controls.library.saved[item.key]?.watchStatus === 'completed';
  const marked = recent?.chapterMarks?.[readKey] ?? completed;
  const isResuming = chapter.id === recent?.chapter && !marked;
  const actionVerb = isResuming ? 'Resume' : 'Read';
  const creditSuffix = credits ? ` from ${credits}` : '';
  const actionLabel = `${actionVerb} ${chapter.label}${creditSuffix}`;
  const readHref = readerHref(item, chapter.id, chapter.language, 1, isResuming ? recent.page : 1);

  return (
    <article className={`af-activity-row af-comic-chapter-row ${marked ? 'is-read' : ''}`}>
      <div>
        <a className="af-chapter-main-link" href={readHref} aria-label={actionLabel}><strong>{chapter.label}{chapter.title ? ` · ${chapter.title}` : ''}</strong></a>
        {isResuming && <p className="af-meta">Last read · Page {recent.page}</p>}
        {(credits || released) && (
          <p className="af-meta">
            {credits}{credits && released ? ' · ' : ''}
            {released && <time dateTime={released} title={fullDate.format(new Date(released))}>{shortDate.format(new Date(released))}</time>}
          </p>
        )}
        {otherEditions.length > 0 && (
          <details>
            <summary>{otherEditions.length} other {otherEditions.length === 1 ? 'edition' : 'editions'}</summary>
            <ul>
              {otherEditions.map((release, index) => (
                <li key={release.id}>
                  <a className="af-text-link" href={readerHref(item, release.id, release.language, 1)}>
                    Read {release.label} · {comicEditionCredit(release) || release.title || `Edition ${index + 2}`}
                  </a>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <button type="button" className="af-icon-button af-watched af-watched-inline" aria-pressed={marked}
        aria-label={`Mark ${chapter.label} as ${marked ? 'unread' : 'read'}`} title={marked ? 'Mark as unread' : 'Mark as read'}
        disabled={!controls.ready || controls.isPending(`reading/${item.key}`)}
        onClick={() => {
          const validRecent = recent && !/^lector-/i.test(recent.chapter) ? recent : undefined;
          const hasNumber = String(chapter.number ?? '').trim() !== '' && Number.isFinite(Number(chapter.number));
          void controls.recordReading({
            ...(validRecent ?? { item, chapter: chapter.id, label: chapter.label, language: chapter.language, listPage: 1, page: 1,
              ...(hasNumber ? { chapterNumber: Number(chapter.number) } : {}) }),
            updated: Date.now(), chapterMarks: { ...(completed ? Object.fromEntries(chapterKeys.map(key => [key, true])) : {}), ...recent?.chapterMarks, [readKey]: !marked },
          });
          if (completed && marked) void controls.setComicStatus(item, 'watching');
        }}><Icon name="check" /></button>
    </article>
  );
}

function ComicDetailsHero({
  item,
  cover,
  onCoverError,
  chapterFact,
  mal,
  synopsis,
  recent,
  first,
  chapterPending,
  controls,
  totalChapters,
}: Readonly<{
  item: ComicRecord;
  cover?: string;
  onCoverError: () => void;
  chapterFact: string;
  mal: ReturnType<typeof useOptionalRating<number>>;
  synopsis?: string;
  recent?: ReadingEntry;
  first?: Chapter;
  chapterPending: boolean;
  controls: LibraryControls;
  totalChapters: number;
}>) {
  const saved = controls.library.saved[item.key];
  const readCount = saved?.watchStatus === 'completed' ? Math.max(0, totalChapters - Object.values(recent?.chapterMarks ?? {}).filter(value => value === false).length) : Math.min(totalChapters,
    Object.values(recent?.chapterMarks ?? {}).filter(Boolean).length);
  return (
    <section className={`af-hero af-details-hero af-comic-hero ${cover ? '' : 'af-no-backdrop'}`}>
      {cover && <img className="af-backdrop af-comic-hero-backdrop" src={cover} alt="" aria-hidden="true" />}
      <div className="af-wrap af-hero-inner">
        <a href={previousBrowse('comics')} className="af-text-link af-back"><Icon name="left" /> Back to browse</a>
        <div className={`af-comic-intro ${cover ? '' : 'af-no-cover'}`}>
          {cover && <img className="af-comic-cover" src={cover} srcSet={comicCoverSet(cover)} sizes="(max-width: 760px) 155px, 260px" alt="" fetchPriority="high" onError={onCoverError} />}
          <div className="af-copy">
            <h1>{item.title}</h1>
            <div className="af-meta af-details-meta af-title-facts">
              <span>{comicFacts(item, false)}</span>
              {chapterFact && <a href="#chapters" className="af-fact-link af-tabular">{chapterFact}</a>}
              <span className="af-title-scores"><Score mal={mal.value} malId={item.malId} malType="manga" /></span>
            </div>
            {item.genres?.length ? <p className="af-details-genres">{item.genres.slice(0, 3).map(g => g.name).join(', ')}</p> : null}
            <RatingProblem name="MyAnimeList" rating={mal} />
            {item.author && item.author.length > 0 && <p className="af-meta">By {item.author.join(', ')}</p>}
            {synopsis && <DetailsSynopsis key={item.key} text={synopsis} />}
            {totalChapters > 0 && <div className="af-hero-watch-progress" aria-label="Reading progress">
              <p className="af-tabular"><span><strong>{readCount} of {totalChapters}</strong> chapters read</span><span>{Math.round(readCount / totalChapters * 100)}%</span></p>
              <progress aria-label="Chapter reading progress" value={readCount} max={totalChapters} />
            </div>}
            <div className="af-actions">
              <PrimaryReadAction item={item} recent={saved?.watchStatus === 'completed' || recent?.chapterMarks?.[readingChapterKey(recent.chapterNumber, recent.chapter)] ? undefined : recent} first={first} chapterPending={chapterPending} />
              {!saved && <button type="button" className="af-button af-secondary" disabled={!controls.ready || controls.isPending(item.key)}
                onClick={() => void controls.toggleSaved(item)}><Icon name="plus" /> Library</button>}
              {saved && <AfSelect
                ariaLabel="Reading status"
                value={saved.watchStatus ?? 'planned'}
                disabled={!controls.ready || controls.isPending(item.key)}
                options={readingStatusOptions}
                onChange={value => void controls.setComicStatus(item, value as WatchStatus)}
              />}
            </div>
            <details className="af-details-tools">
              <summary><Icon name="more" size="sm" /><span>Rate & organize</span></summary>
              <div className="af-details-tools-body">
                <div className="af-hero-utilities">
                  <div className="af-rating af-rating-inline"><span>Your rating</span>
                    <AfSelect ariaLabel="Your rating" size="compact" value={String(savedRating(controls.library.ratings[item.key]))}
                      disabled={!controls.ready || controls.isPending(item.key)} options={comicRatingOptions}
                      onChange={value => void controls.rate(item, Number(value))} />
                  </div>
                  <FolderPickerPopover size="compact" itemKey={item.key} itemTitle={item.title} controls={controls} />
                </div>
                <PersonalNoteCard itemKey={item.key} title={item.title} controls={controls} />
                {saved && <button className="af-text-link" type="button" disabled={!controls.ready || controls.isPending(item.key)} onClick={() => void controls.toggleSaved(item)}>Remove from Library</button>}
              </div>
            </details>
          </div>
        </div>
      </div>
    </section>
  );
}

function ComicChaptersSection({
  item,
  controls,
  downloads,
  chapters,
  filteredChapters,
  chapterQuery,
  onChapterQueryChange,
  chapterOrder,
  onToggleOrder,
  chapterError,
  chapterPending,
  onRetryChapters,
  recent,
}: Readonly<{
  item: ComicRecord;
  controls: LibraryControls;
  downloads: ReactNode;
  chapters?: Chapters;
  filteredChapters: Chapter[][];
  chapterQuery: string;
  onChapterQueryChange: (value: string) => void;
  chapterOrder: 'asc' | 'desc';
  onToggleOrder: () => void;
  chapterError: string;
  chapterPending: boolean;
  onRetryChapters: () => void;
  recent?: ReadingEntry;
}>) {
  const [visibleCount, setVisibleCount] = useState(50);
  useEffect(() => { setVisibleCount(50); }, [chapterQuery, chapterOrder, item.key]);
  const trimmedQuery = chapterQuery.trim();

  return (
    <section id="chapters" className="af-section" tabIndex={-1} aria-labelledby="chapters-heading">
      <header className="af-section-head">
        <div>
          <h2 id="chapters-heading">Chapters</h2>
          {chapters?.totalChapters != null && <output className="af-meta af-tabular">
            {trimmedQuery ? `${filteredChapters.length} of ${chapters.totalChapters} chapters` : `${chapters.totalChapters} chapters`}
          </output>}
        </div>
        <div className="af-actions af-chapter-controls">
          {downloads}
          <label className="af-sr-field">
            <span className="sr-only">Search chapters</span>
            <input
              type="search"
              className="af-input af-chapter-search"
              placeholder="Search chapter # or title"
              value={chapterQuery}
              onChange={event => onChapterQueryChange(event.target.value)}
            />
          </label>
          <button type="button" className="af-button af-secondary" onClick={onToggleOrder}>
            {chapterOrder === 'asc' ? 'Oldest first' : 'Newest first'}
          </button>
        </div>
      </header>
      <MutationStatus itemKey={`reading/${item.key}`} controls={controls} />
      {chapterError && <p className="af-state" role="alert">{chapterError} <button type="button" className="af-text-link" onClick={onRetryChapters}>Retry</button></p>}
      {chapterPending && chapters && <output className="af-state">{chapters.preview ? 'Checking other chapter sources…' : 'Updating chapters…'}</output>}
      {!chapters && !chapterError && <Loading label="Loading chapters…" shape="rows" />}
      {chapters && !chapters.results.length && !chapters.partial && !chapterPending && <EmptyState compact icon="book" title="No English chapters yet" description="No English chapters are available from the current sources." />}
      {chapters?.partial && !chapterError && <output className="af-state">Some chapter sources are temporarily unavailable. <button type="button" className="af-text-link" onClick={onRetryChapters}>Retry sources</button></output>}
      {chapters && chapters.results.length > 0 && !filteredChapters.length && <EmptyState compact icon="search" title="No matching chapters" description={`No chapters match “${trimmedQuery}”.`} actions={<button className="af-button af-secondary" onClick={() => onChapterQueryChange('')}>Clear search</button>} />}
      {filteredChapters.length > 0 && <div className="af-chapter-list">
        {filteredChapters.slice(0, visibleCount).map(editions => (
          <ComicChapterRow key={editions[0].id} item={item} editions={editions} recent={recent} controls={controls}
            chapterKeys={[...new Set((chapters?.results ?? []).map(ch => readingChapterKey(ch.number, ch.id)))]} />
        ))}
      </div>}
      {visibleCount < filteredChapters.length && <div className="af-episode-load-more">
        <p className="af-meta">Showing {visibleCount} of {filteredChapters.length} chapters</p>
        <button type="button" className="af-button af-secondary" onClick={() => setVisibleCount(count => count + 50)}>Load more chapters</button>
      </div>}
    </section>
  );
}

function ComicOfflineBar({
  item,
  groupedChapters,
  recentChapterId,
}: Readonly<{
  item: ComicRecord;
  groupedChapters: Chapter[][];
  recentChapterId?: string;
}>) {
  const [cachedCount, setCachedCount] = useState(0);
  const [cachedBytes, setCachedBytes] = useState(0);
  const [busy, setBusy] = useState(false);
  const [downloadError, setDownloadError] = useState('');

  const reload = () => {
    void listOfflineChapters(item.id).then(list => {
      setCachedCount(list.length);
      setCachedBytes(list.reduce((sum, entry) => sum + entry.totalBytes, 0));
    }).catch(error => {
      setDownloadError(error instanceof Error ? error.message : 'Offline storage unavailable.');
    });
  };

  useEffect(() => {
    void listOfflineChapters(item.id).then(list => {
      setCachedCount(list.length);
      setCachedBytes(list.reduce((sum, entry) => sum + entry.totalBytes, 0));
    }).catch(error => {
      setDownloadError(error instanceof Error ? error.message : 'Offline storage unavailable.');
    });
  }, [item.id]);

  const matchedGroup = recentChapterId
    ? groupedChapters.find(group => group.some(ch => ch.id === recentChapterId))
    : undefined;
  const preferredEdition = matchedGroup?.find(ch => ch.id === recentChapterId);
  const preferredPrefix = preferredEdition?.id.match(/^([a-z]+-)/)?.[1] ?? '';
  const list = groupedChapters.map(group =>
    (preferredPrefix ? group.find(ch => ch.id.startsWith(preferredPrefix)) : undefined) ?? group[0],
  );
  if (!list.length && cachedCount === 0) return null;

  async function cacheNextFive() {
    if (busy || !list.length) return;
    setBusy(true);
    setDownloadError('');
    try {
      const existing = await listOfflineChapters(item.id);
      const existingIds = new Set(existing.map(entry => entry.chapterId));
      const matchedIndex = recentChapterId ? groupedChapters.findIndex(group => group.some(ch => ch.id === recentChapterId)) : -1;
      const startIndex = Math.max(0, matchedIndex);
      const targets = list.slice(startIndex).filter(ch => !existingIds.has(ch.id)).slice(0, 5);
      for (const ch of targets) {
        const res = await request<{ pages: string[] }>(`/api/comics/${item.id}/chapters/${ch.id}`);
        if (Array.isArray(res.pages) && res.pages.length) {
          await cacheChapterOffline({
            comicId: item.id,
            comicTitle: item.title,
            chapterId: ch.id,
            chapterLabel: ch.label,
            language: ch.language,
            pages: res.pages,
            chapters: list,
          });
        }
      }
      reload();
    } catch (error) { setDownloadError(error instanceof Error ? error.message : 'Download interrupted. Already saved chapters are still available.'); }
    finally { reload(); setBusy(false); }
  }

  return (
    <FilterPopover label="Downloads" icon="download">
      <div className="af-chapter-downloads">
        <strong>Read offline</strong>
        {downloadError && <p className="af-inline-message af-inline-message-error" role="alert">{downloadError}</p>}
        <a className="af-text-link" href={webHref('downloads')}>Open all downloads</a>
        <span className="af-meta">
          {cachedCount > 0 ? `${cachedCount} downloaded (${formatBytesCompact(cachedBytes)})` : 'Download chapters to read without internet'}
        </span>
      <div className="af-actions">
        <button type="button" className="af-button af-secondary af-control-compact" disabled={busy || !list.length} onClick={() => void cacheNextFive()}>
          {busy ? 'Downloading…' : 'Download next 5 chapters'}
        </button>
        {cachedCount > 0 && (
          <button type="button" className="af-text-link" disabled={busy} onClick={() => void clearOfflineChapters(item.id).then(reload).catch(err => setDownloadError(err instanceof Error ? err.message : 'Could not remove downloads.'))}>
            Remove downloads
          </button>
        )}
      </div>
      </div>
    </FilterPopover>
  );
}

export function ComicDetailsPage({ id, controls }: Readonly<{ id: string; query: string; controls: LibraryControls }>) {
  const [item, setItem] = useState<ComicRecord>();
  const [chapterResult, setChapterResult] = useState<{ key: string; data: Chapters }>();
  const [related, setRelated] = useState<Comic[]>([]);
  const mal = useOptionalRating<number>(item?.malId ? `/api/mal/manga/${item.malId}?status=1` : undefined);
  const [error, setError] = useState('');
  const [chapterError, setChapterError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [chapterAttempt, setChapterAttempt] = useState(0);
  const [chapterPending, setChapterPending] = useState(false);
  const [chapterQuery, setChapterQuery] = useState('');
  const [chapterOrder, setChapterOrder] = useState<'asc' | 'desc'>('asc');
  const [coverFailed, setCoverFailed] = useState(false);
  const savedReading = item && controls.library.reading[item.key];
  const recent = savedReading?.language === 'en' ? savedReading : undefined;
  const language = item ? 'en' : undefined;
  const chapterKey = `${id}:${language}`;
  const chapters = chapterResult?.key === chapterKey ? chapterResult.data : undefined;

  useEffect(() => {
    const task = new AbortController();
    const { signal } = task;
    request<ComicRecord>(`/api/comics/${id}`, { signal })
      .then(value => {
        if (signal.aborted) return;
        if (!Array.isArray(value.languages) || typeof value.title !== 'string') throw new Error('This manga record is incomplete.');
        setItem(value);
        document.title = `${value.title} · Afterframe`;
      }).catch(error_ => { if (!signal.aborted) setError(error_.message); });
    return () => task.abort();
  }, [id, attempt]);

  useEffect(() => {
    const task = new AbortController();
    loadRelatedComics(id, task.signal, setRelated).catch(() => {});
    return () => task.abort();
  }, [id]);

  useEffect(() => {
    if (!language) return;
    const task = new AbortController();
    const { signal } = task;
    const path = `/api/comics/${id}/chapters?${new URLSearchParams({ lang: language, all: '1' })}`;
    let complete = false;
    setChapterError('');
    setChapterPending(true);
    request<Chapters>(path, { signal })
      .then(result => {
        if (!Array.isArray(result.results)) throw new Error('The chapter source returned invalid results.');
        complete = true;
        if (!signal.aborted) setChapterResult({ key: chapterKey, data: result });
      })
      .catch(error_ => { if (!signal.aborted) setChapterError(error_.message); })
      .finally(() => { if (!signal.aborted) setChapterPending(false); });
    request<Chapters>(`${path}&scope=native`, { signal }).then(result => {
      if (!signal.aborted && !complete && result.results.length) setChapterResult({ key: chapterKey, data: result });
    }).catch(() => {});
    return () => task.abort();
  }, [id, language, chapterAttempt, chapterKey]);

  const groupedChapters = useMemo(() => (chapters ? groupComicEditions(chapters.results) : []), [chapters]);
  const filteredChapters = useMemo(
    () => filterComicChapters(groupedChapters, chapterQuery, chapterOrder),
    [groupedChapters, chapterQuery, chapterOrder],
  );

  if (!item || !language) {
    return (
      <div className="af-wrap af-directory">
        <PageHeading title={error ? 'Manga unavailable' : 'Manga'} />
        {error
          ? <p className="af-state" role="alert">{error} <button className="af-text-link" type="button" onClick={() => { setError(''); setAttempt(value => value + 1); }}>Retry</button></p>
          : <Loading label="Loading manga…" shape="hero" />}
      </div>
    );
  }

  const cover = coverFailed ? undefined : comicCover(item.poster);
  const first = chapters?.results.find(ch => !recent?.chapterMarks?.[readingChapterKey(ch.number, ch.id)]) ?? chapters?.results[0];
  const synopsis = cleanComicSynopsis(item.synopsis);
  const retryChapters = () => { setChapterError(''); setChapterAttempt(value => value + 1); };
  const chapterTotal = chapters?.totalChapters ?? (groupedChapters.length > 0 ? groupedChapters.length : null);
  const chapterFact = formatChapterFact(chapterTotal, item.lastChapter);

  return <>
    <ComicDetailsHero
      item={item}
      cover={cover}
      onCoverError={() => setCoverFailed(true)}
      chapterFact={chapterFact}
      mal={mal}
      synopsis={synopsis}
      recent={recent}
      first={first}
      chapterPending={chapterPending}
      controls={controls}
      totalChapters={Math.max(0, chapterTotal ?? (Number(item.lastChapter || item.chapterCount) || 0))}
    />
    <div className="af-wrap af-content">
      <MangaPacingEstimator
        item={item}
        totalChapters={chapterTotal}
        groupedChapters={groupedChapters}
        library={controls.library}
        ready={controls.ready}
        isPreview={Boolean(chapters?.preview && chapterPending)}
      />
      <ComicChaptersSection
        item={item}
        controls={controls}
        downloads={<ComicOfflineBar item={item} groupedChapters={groupedChapters} recentChapterId={recent?.chapter} />}
        chapters={chapters}
        filteredChapters={filteredChapters}
        chapterQuery={chapterQuery}
        onChapterQueryChange={setChapterQuery}
        chapterOrder={chapterOrder}
        onToggleOrder={() => setChapterOrder(order => order === 'asc' ? 'desc' : 'asc')}
        chapterError={chapterError}
        chapterPending={chapterPending}
        onRetryChapters={retryChapters}
        recent={recent}
      />
      {related.length > 0 && <div id="related" tabIndex={-1}><Shelf title="Related manga">
        {related.map(other => <ComicCard item={other} controls={controls} key={other.key} />)}
      </Shelf></div>}
    </div>
  </>;
}
