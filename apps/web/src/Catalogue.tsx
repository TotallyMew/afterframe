import { FieldError } from './Feedback';
import { applyCatalogFact, loadCatalogFacts } from './catalog-facts';
import { EmptyState } from './EmptyState';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  catalogGenres, formatDate, navigate, normalizeTitles, readBrowseCache, request, routeWithParams, titleHref, webHref, writeBrowseCache,
  type CatalogFact, type Comic, type MediaType, type RatingCoverage, type Title, type TitleResults,
} from './catalog';
import { Artwork, CatalogProblem, Icon, Loading, MediaCard, ReleaseStatus, SaveButton, Score, Shelf, tmdbImageSet, tmdbImageSize } from './components';
import { ComicCard } from './ComicCard';
import { CollectionTabs, InputField, PageHeading, ResultsSummary, RouteTabs, runtimeOptions, SelectField } from './DirectoryChrome';
import type { LibraryControls } from './library';
import { AfSelect, FilterPopover, MobileFilterSheet, COMPACT_BROWSE_QUERY, useMediaQuery } from './UiControls';

export { CollectionTabs, InputField, PageHeading, ResultsSummary, RouteTabs, SelectField };

const sortOptions = [['popular', 'Popular'], ['newest', 'Newest'], ['oldest', 'Oldest']] as const;
const decadeOptions = Array.from({ length: 14 }, (_, index) => 2020 - index * 10).map(year => [String(year), `${year}s`] as const);
const imdbPresetOptions = [
  ['9', '9.0+'],
  ['8.5', '8.5+'],
  ['8', '8.0+'],
  ['7.5', '7.5+'],
  ['7', '7.0+'],
  ['6.5', '6.5+'],
  ['6', '6.0+'],
  ['5', '5.0+'],
] as const;

function filterRoute(route: string, values: FormData, current: URLSearchParams) {
  const params = new URLSearchParams();
  if (current.get('q')) params.set('q', current.get('q')!);
  if (current.get('type')) params.set('type', current.get('type')!);
  if (current.get('collection')) params.set('collection', current.get('collection')!);
  if (current.get('period')) params.set('period', current.get('period')!);
  if (current.get('sort')) params.set('sort', current.get('sort')!);
  for (const [key, value] of values) if (typeof value === 'string' && value.trim()) params.set(key, value.trim());
  return routeWithParams(route, params);
}

function weekOf(date: string) {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return Number.isFinite(day.getTime()) ? day.toISOString().slice(0, 10) : '';
}

const releaseDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

function Releases({ items, controls, upcoming }: Readonly<{ items: Title[]; controls: LibraryControls; upcoming: boolean }>) {
  const groups = new Map<string, Title[]>();
  for (const item of [...items].sort((a, b) => (upcoming ? 1 : -1) * (a.date || '').localeCompare(b.date || '') || a.title.localeCompare(b.title))) {
    const week = item.date && /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? weekOf(item.date) : '';
    const group = groups.get(week) ?? [];
    group.push(item);
    groups.set(week, group);
  }
  return [...groups].map(([week, releases]) => <section className="af-release-week" key={week} aria-label={week ? `Week of ${formatDate(week)}` : 'Date unavailable'}>
    <h2>{week ? `Week of ${formatDate(week)}` : 'Date unavailable'}</h2>
    {releases.map(item => <article className="af-release-row" key={item.key}>
      {week ? <time dateTime={item.date} className="af-release-date">
        {releaseDay.format(new Date(item.date!))}
      </time> : <span className="af-release-date">TBD</span>}
      <a href={titleHref(item)} className="af-release-image" tabIndex={-1} aria-hidden="true">
        <Artwork
          src={tmdbImageSize(item.backdrop || item.poster, 'w300')}
          srcSet={tmdbImageSet(item.backdrop || item.poster, [300, 780])}
          sizes="180px"
          loading="lazy"
          fallback={<Icon name="film" />}
        />
      </a>
      <div className="af-release-copy">
        <h3><a href={titleHref(item)}>{item.title}</a></h3>
        <ReleaseStatus item={item} />
        <div className="af-meta">{item.genre}<Score rating={item.rating} mal={item.mal} ratingStatus={item.ratingStatus} imdbId={item.imdb} /></div>
        {item.description && <p className="af-overview">{item.description}</p>}
      </div>
      <div className="af-release-save"><SaveButton item={item} controls={controls} compact /></div>
    </article>)}
  </section>);
}

type CachedCatalogue = {
  items: Title[];
  comicItems: Comic[];
  inlineComics: Comic[];
  page: number;
  next: number | null;
  total: number | null;
  ratingCoverage?: RatingCoverage;
};

function resolveCatalogueHeading(search: boolean, text: string, releases: boolean, collection: string | null, type: MediaType): string {
  if (search) return text ? `Results for “${text}”` : 'Search';
  if (releases) return 'New & Upcoming';
  if (collection === 'gems') return 'Hidden gems';
  return type === 'tv' ? 'TV Shows' : 'Movies';
}

function parseCatalogueRoute(route: string) {
  const [rawPath, query = ''] = route.split('?', 2);
  const legacySearch = rawPath.startsWith('search=');
  const search = rawPath === 'search' || legacySearch;
  const path = search ? 'search' : rawPath;
  const params = new URLSearchParams(query);
  let text = '';
  if (legacySearch) text = new URLSearchParams(rawPath).get('search') || '';
  else if (search) text = params.get('q') || '';
  if (legacySearch && text && !params.has('q')) params.set('q', text);
  const releases = path === 'new';
  let selected: string;
  if (search) selected = params.get('type') ?? '';
  else if (releases) selected = ['tv', 'anime'].includes(params.get('type') || '') ? params.get('type')! : 'movie';
  else selected = path === 'tv' || params.get('type') === 'tv' ? 'tv' : 'movie';
  const comicSearch = search && selected === 'comic';
  const animeSearch = search && selected === 'anime';
  const animeReleases = releases && selected === 'anime';
  const type: MediaType = selected === 'tv' || selected === 'anime' ? 'tv' : 'movie';
  const heading = resolveCatalogueHeading(search, text, releases, params.get('collection'), type);
  return { path, params, search, releases, selected, comicSearch, animeSearch, animeReleases, type, text, heading };
}

function mergeMangaMalRatings(current: Comic[], ratings: Record<string, number>): Comic[] {
  return current.map(item => (
    item.malId && ratings[String(item.malId)] ? { ...item, mal: ratings[String(item.malId)] } : item
  ));
}

function mergeCatalogFacts(
  current: Title[],
  facts: Record<string, CatalogFact>,
): Title[] {
  return current.map(item => applyCatalogFact(item, facts[item.key]));
}

async function fetchMangaMalRatings(list: Comic[], signal: AbortSignal): Promise<Record<string, number> | null> {
  const ids = list.flatMap(item => item.malId ? [String(item.malId)] : []);
  if (!ids.length) return null;
  const { ratings } = await request<{ ratings: Record<string, number> }>(`/api/mal/manga/batch?ids=${ids.join(',')}`, { signal });
  return ratings ?? null;
}

function buildCatalogueQueryParams(
  route: string,
  opts: { search: boolean; animeSearch: boolean; animeReleases: boolean; releases: boolean; type: MediaType; text: string; page: number },
): URLSearchParams {
  const [, inputQuery = ''] = route.split('?', 2);
  const queryParams = new URLSearchParams(inputQuery);
  if (queryParams.has('genre') && !queryParams.has('category')) {
    queryParams.set('category', queryParams.get('genre')!);
    queryParams.delete('genre');
  }
  if (!opts.search) queryParams.set('type', opts.animeReleases ? 'anime' : opts.type);
  if (opts.animeSearch) {
    queryParams.set('type', 'anime');
  }
  if (opts.releases) {
    queryParams.set('collection', queryParams.get('period') === 'upcoming' ? 'upcoming' : 'new');
    queryParams.delete('period');
    queryParams.delete('sort');
  }
  if (opts.search) queryParams.set('q', opts.text);
  queryParams.set('page', String(opts.page));
  return queryParams;
}

function emptyCatalogueMessage(ratingCoverage: RatingCoverage | undefined, next: number | null): string {
  if (ratingCoverage && ratingCoverage.total > 0 && !ratingCoverage.rated) {
    return 'IMDb ratings are unavailable for this page.';
  }
  return next ? 'No titles on this page match the filters.' : 'No matching titles.';
}

function loadMoreCatalogueLabel(error: string, loading: boolean, comicSearch: boolean): string {
  if (error) return 'Retry loading more';
  if (loading) return 'Loading more…';
  return comicSearch ? 'Load more manga' : 'Load more titles';
}

function CatalogueFilterControls({
  path,
  params,
  search,
  releases,
  type,
  imdbValue,
  imdbOptions,
  formError,
  formRef,
  isCompactBrowse,
  mobileFiltersOpen,
  moreFiltersOpen,
  onMobileFiltersChange,
  onMoreFiltersChange,
  onSubmit,
  onSubmitMobile,
}: Readonly<{
  path: string;
  params: URLSearchParams;
  search: boolean;
  releases: boolean;
  type: MediaType;
  imdbValue: string;
  imdbOptions: readonly (readonly [string, string])[];
  formError: string;
  formRef: React.RefObject<HTMLFormElement | null>;
  isCompactBrowse: boolean;
  mobileFiltersOpen: boolean;
  moreFiltersOpen: boolean;
  onMobileFiltersChange: (open: boolean) => void;
  onMoreFiltersChange: (open: boolean) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => boolean;
  onSubmitMobile: (event: FormEvent<HTMLFormElement>) => void;
}>) {
  const moreFilterCount = ['from', 'to', 'runtime'].filter(key => Boolean(params.get(key))).length;
  const totalFilterCount = ['category', 'genre', 'decade', 'imdb', 'from', 'to', 'runtime'].filter(key => Boolean(params.get(key))).length;
  const genreOptions = catalogGenres.map(genre => [genre, genre] as const);
  function changePremiereWindow(value: string) {
    const next = new URLSearchParams(params);
    if (value === 'upcoming') next.set('period', value);
    else next.delete('period');
    next.delete('page');
    next.delete('imdb');
    navigate(routeWithParams(path, next));
  }
  const premiereOptions = [['recent', 'Recent premieres · 60 days'], ['upcoming', 'Upcoming premieres · 30 days']] as const;

  if (isCompactBrowse) {
    return (
      <div className="af-mobile-browse-bar">
        {releases && <AfSelect ariaLabel="Premiere window" className="af-mobile-quick-sort" value={params.get('period') === 'upcoming' ? 'upcoming' : 'recent'} options={[
          { value: 'recent', label: 'Recent premieres' }, { value: 'upcoming', label: 'Upcoming premieres' },
        ]} onChange={changePremiereWindow} />}
        {!search && !releases && (
          <AfSelect
            ariaLabel="Sort by"
            className="af-mobile-quick-sort"
            value={params.get('sort') || 'popular'}
            options={sortOptions.map(([val, label]) => ({ value: val, label }))}
            onChange={value => {
              const nextParams = new URLSearchParams(params);
              nextParams.set('sort', value);
              nextParams.delete('page');
              navigate(routeWithParams(path, nextParams));
            }}
          />
        )}
        <MobileFilterSheet open={mobileFiltersOpen} onOpenChange={onMobileFiltersChange} title="Filters" activeCount={totalFilterCount}>
          <form className="af-mobile-filter-form" ref={formRef} onSubmit={onSubmitMobile}>
            <div className="af-mobile-filter-fields">
              <SelectField label="Genre" name="category" empty="All genres" value={params.get('category') || params.get('genre') || ''} options={genreOptions} />
              {!releases && <SelectField label="Decade" name="decade" empty="Any decade" value={params.get('decade') || ''} options={decadeOptions} />}
              {!search && <SelectField label="Minimum IMDb rating" name="imdb" empty="Any rating" value={imdbValue} options={imdbOptions} />}
              {!releases && <div className="af-mobile-year-pair">
                <InputField label="From year" aria-describedby={formError ? 'year-error' : undefined} aria-invalid={Boolean(formError)} name="from" type="number" min="1870" max="2099" defaultValue={params.get('from') || ''} />
                <InputField label="Through year" aria-describedby={formError ? 'year-error' : undefined} aria-invalid={Boolean(formError)} name="to" type="number" min="1870" max="2099" defaultValue={params.get('to') || ''} />
                <FieldError id="year-error">{formError}</FieldError>
              </div>}
              {!search && <SelectField label={type === 'tv' ? 'Episode runtime' : 'Runtime'} name="runtime" empty="Any length" value={params.get('runtime') || ''} options={runtimeOptions} />}
            </div>
            <button type="submit" className="af-button af-primary af-sheet-submit">Apply filters</button>
          </form>
        </MobileFilterSheet>
      </div>
    );
  }

  return (
    <form className="af-field-bar" ref={formRef} onSubmit={onSubmit}>
      {releases && <SelectField label="Premiere window" name="period" value={params.get('period') === 'upcoming' ? 'upcoming' : 'recent'} options={premiereOptions} onChange={changePremiereWindow} />}
      <SelectField label="Genre" name="category" empty="All genres" value={params.get('category') || params.get('genre') || ''} options={genreOptions} />
      {!releases && <SelectField label="Decade" name="decade" empty="Any decade" value={params.get('decade') || ''} options={decadeOptions} />}
      {!search && <SelectField label="Minimum IMDb rating" name="imdb" empty="Any rating" value={imdbValue} options={imdbOptions} />}
      {!search && !releases && <SelectField label="Sort by" name="sort" value={params.get('sort') || 'popular'} options={sortOptions} />}
      <FilterPopover activeCount={moreFilterCount} open={moreFiltersOpen} onOpenChange={onMoreFiltersChange}>
        {!releases && <><InputField label="From year" aria-describedby={formError ? 'year-error' : undefined} aria-invalid={Boolean(formError)} name="from" type="number" min="1870" max="2099" defaultValue={params.get('from') || ''} />
          <InputField label="Through year" aria-describedby={formError ? 'year-error' : undefined} aria-invalid={Boolean(formError)} name="to" type="number" min="1870" max="2099" defaultValue={params.get('to') || ''} />
          <FieldError id="year-error">{formError}</FieldError></>}
        {!search && <SelectField label={type === 'tv' ? 'Episode runtime' : 'Runtime'} name="runtime" empty="Any length" value={params.get('runtime') || ''} options={runtimeOptions} />}
      </FilterPopover>
      <button type="submit" className="af-button af-primary">Apply filters</button>
    </form>
  );
}

function CatalogueResultsGrid({
  comicSearch,
  releases,
  upcoming,
  comicItems,
  items,
  controls,
}: Readonly<{
  comicSearch: boolean;
  releases: boolean;
  upcoming: boolean;
  comicItems: Comic[];
  items: Title[];
  controls: LibraryControls;
}>) {
  if (comicSearch) {
    if (!comicItems.length) return null;
    return <div className="af-poster-grid">{comicItems.map((item, index) => <ComicCard item={item} controls={controls} key={item.key} eager={index < 6} />)}</div>;
  }
  if (!items.length) return null;
  if (releases) return <Releases items={items} controls={controls} upcoming={upcoming} />;
  return <div className="af-poster-grid">{items.map((item, index) => <MediaCard item={item} controls={controls} key={item.key} eager={index < 6} />)}</div>;
}

export function Catalogue({ route, controls }: Readonly<{ route: string; controls: LibraryControls }>) {
  const { path, params, search, releases, selected, comicSearch, animeSearch, animeReleases, type, text, heading } = parseCatalogueRoute(route);
  const cacheKey = `catalogue:${route}`;
  const [cached] = useState(() => readBrowseCache<CachedCatalogue>(cacheKey));
  const [items, setItems] = useState<Title[]>(cached?.items ?? []);
  const [comicItems, setComicItems] = useState<Comic[]>(cached?.comicItems ?? []);
  const [inlineComics, setInlineComics] = useState<Comic[]>(cached?.inlineComics ?? []);
  const [page, setPage] = useState(cached?.page ?? 1);
  const [next, setNext] = useState<number | null>(cached?.next ?? null);
  const [ratingCoverage, setRatingCoverage] = useState<RatingCoverage | undefined>(cached?.ratingCoverage);
  const [total, setTotal] = useState<number | null>(cached?.total ?? null);
  const [loading, setLoading] = useState(!cached);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [formError, setFormError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const searchRoot = selected === 'movie' ? 'movies' : selected === 'tv' ? 'tv' : selected === 'anime' ? 'anime' : selected === 'comic' ? 'comics' : 'search';
  const baseParams = new URLSearchParams([...params].filter(([key]) => ['q', 'type', 'collection', 'period'].includes(key)));
  const clear = search && baseParams.size === params.size ? webHref(searchRoot) : webHref(routeWithParams(path, baseParams));
  const [comicGenres, setComicGenres] = useState<NonNullable<Comic['genres']>>([]);
  const comicGenre = comicSearch ? params.get('genre') || '' : '';
  useEffect(() => {
    if (!comicSearch) return;
    const task = new AbortController();
    void request<{ genres: NonNullable<Comic['genres']> }>('/api/comics/genres', { signal: task.signal })
      .then(data => { if (!task.signal.aborted && Array.isArray(data.genres)) setComicGenres(data.genres); })
      .catch(() => {});
    return () => task.abort();
  }, [comicSearch]);
  const sortLabel = (value: string) => value !== 'popular' ? sortOptions.find(([key]) => key === value)?.[1] ?? '' : '';

  useEffect(() => {
    if (!loading && (comicSearch ? comicItems.length : items.length)) {
      writeBrowseCache<CachedCatalogue>(cacheKey, { items, comicItems, inlineComics, page, next, total, ratingCoverage });
    }
  }, [cacheKey, items, comicItems, inlineComics, page, next, total, loading, ratingCoverage, comicSearch]);

  useEffect(() => {
    if (!search || selected !== '' || !text.trim()) { setInlineComics([]); return; }
    if (cached && cached.inlineComics.length > 0) return;
    const task = new AbortController();
    (async () => {
      const result = await request<{ results: Comic[] }>(`/api/comics?q=${encodeURIComponent(text)}`, { signal: task.signal });
      if (task.signal.aborted || !Array.isArray(result.results)) return;
      const list = result.results.slice(0, 8);
      setInlineComics(list);
      const ratings = await fetchMangaMalRatings(list, task.signal).catch(() => null);
      if (!task.signal.aborted && ratings) setInlineComics(current => mergeMangaMalRatings(current, ratings));
    })().catch(() => {});
    return () => task.abort();
  }, [search, selected, text, cached]);

  useEffect(() => {
    const task = new AbortController();
    const { signal } = task;

    async function enrichTitles(titles: Title[]) {
      await loadCatalogFacts(titles.map(item => `${item.type}:${item.id}`), signal, facts => {
        setItems(current => mergeCatalogFacts(current, facts));
      }, titles);
    }

    async function loadComicPage() {
      const q = new URLSearchParams({ q: text, page: String(page) });
      if (comicGenre) q.set('genre', comicGenre);
      const result = await request<{ results: Comic[]; nextPage?: number | null }>(`/api/comics?${q}`, { signal });
      if (signal.aborted) return;
      const list = Array.isArray(result.results) ? result.results : [];
      setComicItems(current => page === 1 ? list : [...new Map([...current, ...list].map(item => [item.key, item])).values()]);
      setNext(result.nextPage ?? null);
      setTotal(null);
      const ratings = await fetchMangaMalRatings(list, signal).catch(() => null);
      if (!signal.aborted && ratings) setComicItems(current => mergeMangaMalRatings(current, ratings));
    }

    async function loadVideoPage() {
      const queryParams = buildCatalogueQueryParams(route, { search, animeSearch, animeReleases, releases, type, text, page });
      const endpoint = search ? 'search' : 'browse';
      const result = await request<TitleResults>(`/api/${endpoint}?${queryParams}`, { signal });
      if (signal.aborted) return;
      const video = normalizeTitles(result.results);
      setItems(current => page === 1 ? video : [...new Map([...current, ...video].map(item => [item.key, item])).values()]);
      setNext(result.nextPage ?? null);
      setTotal(result.total ?? null);
      setRatingCoverage(result.ratingCoverage);
      setLoading(false);
      void enrichTitles(video).catch(() => {});
    }

    if (cached && page === cached.page && attempt === 0) {
      if (!comicSearch) void enrichTitles(cached.items).catch(() => {});
      return () => task.abort();
    }

    const loader = comicSearch ? loadComicPage : loadVideoPage;
    loader()
      .catch((error_: Error) => { if (!signal.aborted) setError(error_.message); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => task.abort();
  }, [route, search, releases, type, page, attempt, cached, comicSearch, comicGenre, animeSearch, animeReleases, text]);

  function setType(value: string) {
    const nextParams = new URLSearchParams(params);
    if (value) nextParams.set('type', value);
    else nextParams.delete('type');
    if (comicSearch && value !== 'comic') nextParams.delete('genre');
    if (!comicSearch && value === 'comic') {
      for (const k of ['category', 'genre', 'decade', 'from', 'to', 'imdb', 'runtime', 'sort']) nextParams.delete(k);
    }
    nextParams.delete('page');
    return routeWithParams(path, nextParams);
  }

  const upcoming = releases && params.get('period') === 'upcoming';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const from = Number(values.get('from'));
    const to = Number(values.get('to'));
    if (from && to && from > to) {
      setFormError('The starting year must come before the ending year.');
      setMoreFiltersOpen(true);
      requestAnimationFrame(() => form.current?.querySelector<HTMLInputElement>('[name=from]')?.focus());
      return false;
    }
    setFormError('');
    setMoreFiltersOpen(false);
    navigate(filterRoute(path, values, params));
    return true;
  }

  const imdbValue = params.get('imdb') || '';
  const imdbOptions = imdbValue && !imdbPresetOptions.some(([key]) => key === imdbValue)
    ? [[imdbValue, `${imdbValue}+`] as const, ...imdbPresetOptions]
    : imdbPresetOptions;
  const isCompactBrowse = useMediaQuery(COMPACT_BROWSE_QUERY);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(false);

  function submitMobile(event: FormEvent<HTMLFormElement>) {
    if (submit(event)) setMobileFiltersOpen(false);
  }

  const activeCount = comicSearch ? comicItems.length : items.length;
  const readyCount = !loading && !error ? activeCount : null;
  const summaryCount = comicSearch ? readyCount : (total ?? readyCount);
  const pageStatusText = loading ? 'Loading more titles…' : (error || `${activeCount} titles shown`);
  const typeTabs = <RouteTabs active={setType(selected)} label={search ? 'Search type' : 'Release type'} tabs={[
        ...(search ? [[setType(''), 'All']] as const : []),
        [setType('movie'), 'Movies'],
        [setType('tv'), 'TV Shows'],
        ...(search || releases ? [[setType('anime'), 'Anime']] as const : []),
        ...(search ? [[setType('comic'), 'Manga']] as const : []),
      ]} />;
  const filterControls = !comicSearch && (
      <CatalogueFilterControls
        path={path}
        params={params}
        search={search}
        releases={releases}
        type={type}
        imdbValue={imdbValue}
        imdbOptions={imdbOptions}
        formError={formError}
        formRef={form}
        isCompactBrowse={isCompactBrowse}
        mobileFiltersOpen={mobileFiltersOpen}
        moreFiltersOpen={moreFiltersOpen}
        onMobileFiltersChange={setMobileFiltersOpen}
        onMoreFiltersChange={setMoreFiltersOpen}
        onSubmit={submit}
        onSubmitMobile={submitMobile}
      />
    );

  return <div className="af-wrap af-directory">
    <PageHeading title={heading} />
    {search && (
      <form
        className="af-inline-search-form"
        onSubmit={event => {
          event.preventDefault();
          const q = new FormData(event.currentTarget).get('q');
          const term = typeof q === 'string' ? q.trim() : '';
          const nextParams = new URLSearchParams(params);
          if (term) nextParams.set('q', term);
          else nextParams.delete('q');
          nextParams.delete('page');
          navigate(routeWithParams('search', nextParams));
        }}
      >
        <label className="af-inline-search-field">
          <Icon name="search" />
          <input
            key={text}
            type="search"
            name="q"
            className="af-input"
            defaultValue={text}
            placeholder="Refine search…"
            aria-label="Refine search query"
            enterKeyHint="search"
          />
        </label>
        <button type="submit" className="af-button af-primary">Search</button>
      </form>
    )}
    {releases || path === 'tv' ? <div className="af-catalog-tools">{path === 'tv' ? <CollectionTabs type="tv" active="tv" /> : typeTabs}{filterControls}</div> : <>
      {search && <div className="af-directory-tabs">{typeTabs}</div>}
      {comicSearch && comicGenres.length > 0 && <SelectField label="Genre" name="genre" empty="All genres"
        value={comicGenre} options={comicGenres.map(g => [g.id, g.name] as const)}
        onChange={value => {
          const nextParams = new URLSearchParams(params);
          if (value) nextParams.set('genre', value);
          else nextParams.delete('genre');
          nextParams.delete('page');
          navigate(routeWithParams(path, nextParams));
        }} />}
      {filterControls}
    </>}
    <ResultsSummary count={summaryCount} loading={loading && page === 1 && !activeCount} route={path} filters={params} clear={clear} clearSearch={webHref(searchRoot)}
      labels={{ sort: sortLabel, genre: value => comicSearch ? comicGenres.find(g => g.id === value)?.name || 'Manga genre' : value }} />
    {releases && <p className="af-meta af-premiere-context">
      {upcoming ? 'Popular titles with announced premieres in the next 30 days. Dates may change.' : 'Premieres from the last 60 days.'}{' '}
      {animeReleases ? <>First anime premieres; weekly airing episodes are in the <a className="af-text-link" href={webHref('anime?view=schedule')}>weekly anime schedule</a>.</>
        : type === 'tv' ? <>First series premieres; returning seasons and episodes are in the <a className="af-text-link" href={webHref('tv?view=schedule')}>weekly TV schedule</a>.</>
          : 'Original movie release dates; cinema and streaming dates may differ.'}
    </p>}
    <CatalogueResultsGrid comicSearch={comicSearch} releases={releases} upcoming={upcoming} comicItems={comicItems} items={items} controls={controls} />
    {search && selected === '' && inlineComics.length > 0 && <div className="af-discovery-shelves"><Shelf title="Matching manga" href={webHref(setType('comic'))}>
      {inlineComics.map(item => <ComicCard item={item} controls={controls} key={item.key} />)}
    </Shelf></div>}
    {!comicSearch && params.get('imdb') && !loading && !error && <div className="af-rating-coverage">
      <output className="af-meta">{ratingCoverage?.total
        ? `IMDb ratings known for ${ratingCoverage.rated} of ${ratingCoverage.total} titles on the latest page. Titles without a score are excluded.`
        : 'The IMDb filter checks each page separately and excludes titles without a known score.'}</output>
      {ratingCoverage && ratingCoverage.rated < ratingCoverage.total && <>
        <button type="button" className="af-text-link" onClick={() => { setLoading(true); setAttempt(value => value + 1); }}>Retry rating lookup</button>
        <a className="af-text-link" href={webHref(routeWithParams(path, new URLSearchParams([...params].filter(([key]) => key !== 'imdb'))))}>Remove IMDb filter</a>
      </>}
    </div>}
    {loading && page === 1 && <Loading label="" shape={releases ? 'releases' : 'posters'} />}
    {error && page === 1 && <CatalogProblem error={error} retry={() => { setError(''); setLoading(true); setAttempt(value => value + 1); }} />}
    {!loading && !error && !activeCount && !inlineComics.length && <EmptyState compact icon="search" title="No matching titles" description={emptyCatalogueMessage(ratingCoverage, next)} actions={<a className="af-button af-secondary" href={clear}>Clear filters</a>} />}
    {page > 1 && <output className="af-meta">{pageStatusText}</output>}
    {(next || (page > 1 && (loading || error))) && <div className="af-pagination">
      <button type="button" className="af-button af-secondary" aria-disabled={loading} onClick={() => {
        if (loading) return;
        setLoading(true);
        if (error) { setError(''); setAttempt(value => value + 1); }
        else if (next) setPage(next);
      }}>{loadMoreCatalogueLabel(error, loading, comicSearch)}</button>
    </div>}
  </div>;
}
