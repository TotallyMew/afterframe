import { currentLocationHref, currentSearchParams, normalizeBackParam, webHref } from './router';

export { navigate, searchHref, webHref } from './router';
export type MediaType = 'movie' | 'tv';

export interface CatalogRating {
  score: number;
  votes?: number;
}

export interface CatalogFact {
  rating?: CatalogRating | null;
  ratingStatus?: 'rated' | 'unrated' | 'unavailable';
  mal?: number | null;
  status?: string;
  homeReleaseDate?: string | null;
}

export interface RawTitle {
  id: number;
  media_type?: MediaType;
  title?: string;
  name?: string;
  overview?: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  genre_ids?: number[];
  genres?: { id: number; name: string }[];
  original_language?: string;
  origin_country?: string[];
  production_countries?: { iso_3166_1?: string }[];
  runtime?: number;
  imdb_id?: string;
  external_ids?: { imdb_id?: string };
  status?: string;
  seasons?: { season_number: number; episode_count: number; virtual?: boolean }[];
  virtual_seasons?: { season: number; start: number; end?: number | null }[];
  home_release_date?: string | null;
  release_dates?: {
    results?: {
      iso_3166_1?: string;
      release_dates?: { type?: number; release_date?: string }[];
    }[];
  };
  catalog_facts?: CatalogFact;
}

export interface Title {
  key: string;
  type: MediaType;
  id: number;
  title: string;
  year?: string;
  date?: string;
  status?: string;
  homeReleaseDate?: string | null;
  description?: string;
  poster?: string;
  backdrop?: string;
  genre?: string;
  genreIds?: number[];
  originalLanguage?: string;
  originCountries?: string[];
  archiveId?: string;
  duration?: number;
  imdb?: string;
  rating?: CatalogRating;
  ratingStatus?: CatalogFact['ratingStatus'];
  mal?: number;
  totalEpisodes?: number;
  seasons?: { season_number: number; episode_count: number; virtual?: boolean }[];
  virtualSeasons?: { season: number; start: number; end?: number | null }[];
}

export interface Comic {
  key: string;
  id: string;
  type: 'comic';
  title: string;
  format?: string;
  year?: number;
  poster?: string;
  status?: string;
  lastChapter?: string;
  chapterCount?: string;
  latestChapter?: string;
  latestAt?: string;
  updated?: number;
  malId?: number | null;
  mal?: number;
  genres?: { id: string; name: string }[];
}

export interface Episode {
  filler?: boolean;
  season_number: number;
  episode_number: number;
  name: string;
  air_date?: string;
  dub_air_date?: string;
  dub_aired?: boolean;
  dub_estimated?: boolean;
  runtime?: number;
  overview?: string;
  still_path?: string | null;
  vote_average?: number;
  vote_count?: number;
}

export interface EpisodePosition {
  season: number;
  number: number;
  title?: string;
}

export interface Season {
  season_number: number;
  name: string;
  episode_count: number;
  air_date?: string;
  overview?: string;
}

export interface WatchProviderItem {
  provider_id: number;
  provider_name: string;
  logo_path?: string | null;
  display_priority?: number;
}

export interface WatchProviderRegion {
  link?: string;
  flatrate?: WatchProviderItem[];
  rent?: WatchProviderItem[];
  buy?: WatchProviderItem[];
  free?: WatchProviderItem[];
  ads?: WatchProviderItem[];
}

export interface DetailsImage {
  file_path: string;
  iso_639_1?: string | null;
  width?: number;
  height?: number;
  aspect_ratio?: number;
  vote_average?: number;
}

export interface DetailsVideo {
  id: string;
  key: string;
  name: string;
  site: string;
  type: string;
  official?: boolean;
  published_at?: string;
}

export interface Details extends RawTitle {
  status?: string;
  episode_run_time?: number[];
  number_of_seasons?: number;
  number_of_episodes?: number;
  seasons?: Season[];
  next_episode_to_air?: Episode | null;
  last_episode_to_air?: Episode | null;
  anime_dub?: {
    available: boolean;
    next_episode_to_air?: { season_number: number; episode_number: number; name?: string; air_date: string } | null;
  };
  created_by?: { id?: number; name: string }[];
  production_companies?: { id: number; name: string; logo_path?: string | null; origin_country?: string }[];
  credits?: {
    cast?: { id: number; name: string; character?: string; profile_path?: string | null }[];
    crew?: { id: number; name: string; job: string }[];
  };
  images?: {
    logos?: DetailsImage[];
    backdrops?: DetailsImage[];
    posters?: DetailsImage[];
  };
  videos?: {
    results?: DetailsVideo[];
  };
  'watch/providers'?: {
    results?: Record<string, WatchProviderRegion>;
  };
}

export interface RatingCoverage { total: number; rated: number }
export interface TitleResults { results: RawTitle[]; nextPage?: number | null; total?: number | null; ratingCoverage?: RatingCoverage }

export const catalogGenres = [
  'Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family',
  'Fantasy', 'History', 'Horror', 'Music', 'Mystery', 'Romance', 'Science Fiction', 'Thriller', 'War', 'Western',
];

export function routeWithParams(route: string, params: URLSearchParams) {
  return params.size ? `${route}?${params}` : route;
}

const genres: Record<number, string> = {
  12: 'Adventure', 14: 'Fantasy', 16: 'Animation', 18: 'Drama', 27: 'Horror',
  28: 'Action', 35: 'Comedy', 36: 'History', 37: 'Western', 53: 'Thriller',
  80: 'Crime', 99: 'Documentary', 878: 'Science Fiction', 9648: 'Mystery',
  10402: 'Music', 10749: 'Romance', 10751: 'Family', 10752: 'War',
  10759: 'Action & Adventure', 10762: 'Kids', 10765: 'Sci-Fi & Fantasy', 10768: 'War & Politics',
};

export class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterSeconds?: number) { super(message); }
}

const apiOrigin = 'https://afterframe.invalid';
const safePathSegment = /^[a-zA-Z0-9._~%-]+$/;
const encodedTraversal = /%2e|%2f|%5c/i;

function sanitizeSegment(segment: string): string {
  if (!segment || segment === '.' || segment === '..' || !safePathSegment.test(segment) || encodedTraversal.test(segment)) {
    throw new RequestError('Invalid API request path.', 400);
  }
  try {
    return encodeURIComponent(decodeURIComponent(segment));
  } catch {
    throw new RequestError('Invalid API request path.', 400);
  }
}

function sanitizeApiPath(path: string): string {
  if (!path.startsWith('/api/') || path.startsWith('//') || path.includes('\\')) {
    throw new RequestError('Invalid API request path.', 400);
  }
  const parsed = new URL(path, apiOrigin);
  if (parsed.origin !== apiOrigin || !parsed.pathname.startsWith('/api/')) {
    throw new RequestError('Invalid API request path.', 400);
  }
  const safeSegments = parsed.pathname.slice(1).split('/').map(sanitizeSegment);
  const query = new URLSearchParams(parsed.search).toString();
  return query ? `/${safeSegments.join('/')}?${query}` : `/${safeSegments.join('/')}`;
}

export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const safePath = sanitizeApiPath(path);
  const deadline = AbortSignal.timeout(30000);
  const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  let response: Response;
  try { response = await fetch(safePath, { ...options, signal }); }
  catch (error) {
    if (deadline.aborted) throw new Error('The request took too long. Try again.');
    if (options?.signal?.aborted) throw error;
    throw new Error('Could not connect to Afterframe. Try again.');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null) {
    throw new RequestError(result?.error || `Afterframe returned an unexpected response (${response.status}).`, response.status,
      Number(response.headers?.get('retry-after')) || undefined);
  }
  return result as T;
}

export async function post<T>(path: string, data: unknown, options?: { keepaliveImmediate?: boolean }): Promise<T> {
  if (options?.keepaliveImmediate) {
    const safePath = sanitizeApiPath(path);
    let response: Response;
    try {
      response = await fetch(safePath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        keepalive: true,
      });
    } catch {
      throw new Error('Could not connect to Afterframe. Try again.');
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || result === null) {
      throw new RequestError(result?.error || `Afterframe returned an unexpected response (${response.status}).`, response.status);
    }
    return result as T;
  }
  return request<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    keepalive: path === '/api/account/library',
  });
}

export function imagePath(path: string | null | undefined, size = 'w500') {
  return /^\/[a-z0-9]+\.(jpg|png|webp)$/i.test(path || '') ? `https://image.tmdb.org/t/p/${size}${path}` : undefined;
}

export function animeCoverImage(cover?: { extraLarge?: string; large?: string }): string | undefined {
  return [cover?.extraLarge, cover?.large].find(url => url?.startsWith('https://s4.anilist.co/'));
}

export function extractHomeReleaseDate(releaseDates?: RawTitle['release_dates']): string | null | undefined {
  if (!releaseDates) return undefined;
  let earliest: string | null = null;
  for (const region of Array.isArray(releaseDates.results) ? releaseDates.results : []) {
    for (const entry of Array.isArray(region?.release_dates) ? region.release_dates : []) {
      if (entry?.type !== 4 && entry?.type !== 5 && entry?.type !== 6) continue;
      if (typeof entry.release_date !== 'string') continue;
      const date = entry.release_date.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && (earliest === null || date < earliest)) {
        earliest = date;
      }
    }
  }
  return earliest;
}

export function normalizeTitle(raw: RawTitle, type = raw.media_type): Title {
  const mediaType = type ?? (raw.first_air_date || raw.name ? 'tv' : 'movie');
  const date = raw.release_date || raw.first_air_date || undefined;
  const genreIds = raw.genre_ids ?? raw.genres?.map(({ id }) => id);
  const homeReleaseDate = raw.catalog_facts?.homeReleaseDate !== undefined
    ? raw.catalog_facts.homeReleaseDate
    : (raw.home_release_date !== undefined ? raw.home_release_date : extractHomeReleaseDate(raw.release_dates));
  const seasons = Array.isArray(raw.seasons)
    ? raw.seasons
      .filter(entry => Number.isSafeInteger(entry?.season_number) && Number.isSafeInteger(entry?.episode_count))
      .map(entry => ({
        season_number: entry.season_number,
        episode_count: entry.episode_count,
        ...(entry.virtual ? { virtual: true } : {}),
      }))
    : undefined;
  const virtualSeasons = Array.isArray(raw.virtual_seasons)
    ? raw.virtual_seasons
      .filter(entry => Number.isSafeInteger(entry?.season) && entry.season >= 1 && Number.isSafeInteger(entry?.start) && entry.start >= 1)
      .map(entry => ({
        season: entry.season,
        start: entry.start,
        end: typeof entry.end === 'number' && Number.isSafeInteger(entry.end) ? entry.end : null,
      }))
    : undefined;
  return {
    key: `${mediaType}-${raw.id}`, type: mediaType, id: raw.id, title: raw.title || raw.name || 'Untitled',
    year: date?.slice(0, 4), date, status: raw.catalog_facts?.status ?? raw.status,
    ...(seasons?.length ? { seasons } : {}),
    ...(virtualSeasons?.length ? { virtualSeasons } : {}),
    ...(homeReleaseDate !== undefined ? { homeReleaseDate } : {}),
    description: raw.overview,
    poster: imagePath(raw.poster_path), backdrop: imagePath(raw.backdrop_path, 'w1280'),
    genre: raw.genres?.[0]?.name || genres[genreIds?.[0] ?? 0], genreIds,
    originalLanguage: raw.original_language,
    originCountries: (raw.origin_country ?? raw.production_countries?.map(country => country.iso_3166_1))
      ?.filter((country): country is string => typeof country === 'string' && /^[A-Z]{2}$/.test(country)),
    duration: raw.runtime || undefined,
    imdb: raw.external_ids?.imdb_id || raw.imdb_id, rating: raw.catalog_facts?.rating ?? undefined, mal: raw.catalog_facts?.mal ?? undefined,
    ratingStatus: raw.catalog_facts?.ratingStatus,
  };
}

export function normalizeTitles(raw: RawTitle[]) {
  if (!Array.isArray(raw)) throw new Error('The catalog returned an invalid list of titles.');
  return raw.filter(item => item && Number.isSafeInteger(item.id)).map(item => normalizeTitle(item));
}

export function titleHref(item: Pick<Title, 'type' | 'id'>) {
  return recordHref(`${item.type}/${item.id}`);
}

export function playerHref(route: string, back = currentLocationHref()) {
  const [path, existingQuery = ''] = route.split('?', 2);
  const params = new URLSearchParams(existingQuery);
  if (back && !params.has('back')) params.set('back', back);
  return webHref(routeWithParams(path, params));
}

const browseCache = new Map<string, { at: number; data: unknown }>();
const browseCacheTtlMs = 30 * 60_000;
const browseCacheLimit = 24;
const browseStorageKey = 'afterframe.browse-cache';

export function readBrowseCache<T>(key: string): T | null {
  const now = Date.now();
  const inMemory = browseCache.get(key);
  if (inMemory) {
    if (inMemory.at > now - browseCacheTtlMs) {
      browseCache.delete(key);
      browseCache.set(key, inMemory);
      return inMemory.data as T;
    }
    browseCache.delete(key);
  }
  try {
    const stored = JSON.parse(sessionStorage.getItem(browseStorageKey) ?? 'null');
    if (stored?.key === key && stored.at > now - browseCacheTtlMs) {
      browseCache.set(key, { at: stored.at, data: stored.data });
      return stored.data as T;
    }
  } catch { /* Storage is optional. */ }
  return null;
}

export function writeBrowseCache<T>(key: string, data: T): void {
  const entry = { at: Date.now(), data };
  browseCache.delete(key);
  browseCache.set(key, entry);
  while (browseCache.size > browseCacheLimit) {
    const oldest = browseCache.keys().next().value;
    if (oldest === undefined) break;
    browseCache.delete(oldest);
  }
  try {
    sessionStorage.setItem(browseStorageKey, JSON.stringify({ key, at: entry.at, data }));
  } catch { /* Storage is optional; in-memory cache still holds the loaded pages. */ }
}

export function clearBrowseCache(): void {
  browseCache.clear();
  try { sessionStorage.removeItem(browseStorageKey); } catch { /* ignore */ }
}

export function rememberRoute(invoker: Element | null = null) {
  const focused = invoker ?? document.activeElement;
  const focus = focused instanceof HTMLAnchorElement ? focused.getAttribute('href') : focused?.getAttribute('aria-label');
  try { sessionStorage.setItem(`afterframe.view:${currentLocationHref()}`, JSON.stringify({ y: scrollY, focus })); }
  catch { /* Browsing still works without session storage. */ }
}

export function previousBrowse(fallback: string) {
  const back = currentSearchParams().get('back');
  return normalizeBackParam(back) ?? webHref(fallback);
}

function recordHref(route: string) {
  const prior = currentLocationHref();
  const targetHref = webHref(route);
  const isDetailPrior = /^\/(?:movie|tv|comic)\//.test(prior);
  const forwardedBack = isDetailPrior ? normalizeBackParam(currentSearchParams().get('back')) : null;
  const backTarget = isDetailPrior ? forwardedBack : (prior && !prior.startsWith(targetHref) ? prior : null);
  return webHref(backTarget ? `${route}?back=${encodeURIComponent(backTarget)}` : route);
}

export function comicDetailsHref(id: string) {
  return recordHref(`comic/${encodeURIComponent(id)}`);
}

export function libraryItemHref(item: Title | Comic) {
  if (item.type === 'comic') return comicDetailsHref(item.id);
  if (Number.isSafeInteger(item.id) && item.id > 0 && /^(movie|tv)-\d+$/.test(item.key) && !item.archiveId) return titleHref(item);
  return playerHref(`edition/${encodeURIComponent(item.key)}`);
}

export function comicCover(poster?: string, width: 256 | 512 = 512) {
  return poster?.replace(/^(?:https:\/\/uploads\.mangadex\.org\/covers\/|\/comic-cover\/)(.+)\.(?:256|512)\.jpg$/, `/comic-cover/$1.${width}.jpg`);
}

export function comicCoverSet(poster?: string) {
  const small = comicCover(poster, 256);
  const large = comicCover(poster, 512);
  return small && large && small !== large ? `${small} 256w, ${large} 512w` : undefined;
}

export function readerHref(item: Pick<Comic, 'id'>, chapter: string, language: string, page = 1, position = 1) {
  const variables = new URLSearchParams({ lang: language });
  if (page > 1) variables.set('page', String(page));
  if (position > 1) variables.set('position', String(position));
  const prior = currentLocationHref();
  const back = prior.startsWith('/comic/') ? currentSearchParams().get('back') : prior;
  if (back) variables.set('back', back);
  return webHref(routeWithParams(`comic/${encodeURIComponent(item.id)}/read/${encodeURIComponent(chapter)}`, variables));
}

export function playHref(item: Pick<Title, 'type' | 'id'>, episode?: EpisodePosition) {
  const suffix = episode ? `s${episode.season}e${episode.number}` : 'watch';
  return playerHref(`${item.type}/${item.id}/${suffix}`);
}

export function resumeHref(item: Title, key: string, episode?: EpisodePosition) {
  if (Number.isInteger(item.id) && /^(movie|tv)-\d+$/.test(item.key) && !item.archiveId) {
    if (item.type === 'movie') return playHref(item, episode);
    if (episode) return playHref(item, episode);
    const epMatch = /\/(?:cinesrc-)?s(\d+)e(\d+)$/i.exec(key);
    if (epMatch) {
      return playHref(item, { season: Number(epMatch[1]), number: Number(epMatch[2]), title: '' });
    }
    return titleHref(item);
  }
  const editionEpisode = key.startsWith(`${item.key}/`) ? key.slice(item.key.length + 1) : '';
  const episodeSegment = editionEpisode ? `/${encodeURIComponent(editionEpisode)}` : '';
  return playerHref(`edition/${encodeURIComponent(item.key)}/watch${episodeSegment}`);
}

export function episodePosition(episode: Episode): EpisodePosition {
  return { season: episode.season_number, number: episode.episode_number, title: episode.name };
}

export function episodeLabel(episode: Episode) {
  return `S${episode.season_number} E${episode.episode_number}`;
}

export function episodeKey(item: Pick<Title, 'key'>, episode: Episode) {
  return `${item.key}/cinesrc-s${episode.season_number}e${episode.episode_number}`;
}

const episodeNumberQueryPattern = /^(?:(?:ep(?:isode)?\.?\s*|e|#)\s*)?(\d+)$/i;

export function filterEpisodes(episodes: readonly Episode[], query: string): Episode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...episodes];
  const numberMatch = episodeNumberQueryPattern.exec(needle);
  const digits = numberMatch?.[1];
  const targetNumber = digits ? Number(digits) : null;
  const matches = episodes.filter(ep => {
    const epNum = String(ep.episode_number);
    const title = (ep.name || '').toLowerCase();
    const code = `s${ep.season_number}e${ep.episode_number}`;
    const spacedCode = `s${ep.season_number} e${ep.episode_number}`;
    if (digits && (epNum === digits || epNum.includes(digits))) return true;
    return title.includes(needle)
      || `episode ${epNum}`.includes(needle)
      || `e${epNum}`.includes(needle)
      || code.includes(needle)
      || spacedCode.includes(needle);
  });
  if (targetNumber === null) return matches;
  return matches.sort((a, b) => {
    const aExact = a.episode_number === targetNumber ? 0 : 1;
    const bExact = b.episode_number === targetNumber ? 0 : 1;
    return aExact - bExact;
  });
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}

export const MOVIE_THEATRICAL_WINDOW_DAYS = 45;
export type MovieAvailability = 'playable' | 'theatrical' | 'unreleased';

function daysBetweenIsoDates(fromDate: string, toDate: string): number | null {
  const fromMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromDate);
  const toMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toDate);
  if (!fromMatch || !toMatch) return null;
  const fromMs = Date.UTC(Number(fromMatch[1]), Number(fromMatch[2]) - 1, Number(fromMatch[3]));
  const toMs = Date.UTC(Number(toMatch[1]), Number(toMatch[2]) - 1, Number(toMatch[3]));
  return (toMs - fromMs) / 86_400_000;
}

export function isUnreleased(item: Pick<Title, 'type' | 'date' | 'status'>) {
  if (item.type !== 'movie') return false;
  if (item.date && item.date > today()) return true;
  return ['Rumored', 'Planned', 'In Production', 'Post Production'].includes(item.status ?? '');
}

export function movieAvailability(
  item: Pick<Title, 'type' | 'date' | 'status' | 'archiveId' | 'homeReleaseDate'>,
  referenceDate = today(),
): MovieAvailability {
  if (item.type !== 'movie' || item.archiveId) return 'playable';
  if (isUnreleased(item)) return 'unreleased';
  if (typeof item.homeReleaseDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.homeReleaseDate)) {
    return item.homeReleaseDate <= referenceDate ? 'playable' : 'theatrical';
  }
  if (item.date) {
    const ageDays = daysBetweenIsoDates(item.date, referenceDate);
    if (ageDays !== null && ageDays >= 0 && ageDays < MOVIE_THEATRICAL_WINDOW_DAYS) return 'theatrical';
  }
  return 'playable';
}

export function isMoviePlayable(
  item: Pick<Title, 'type' | 'date' | 'status' | 'archiveId' | 'homeReleaseDate'>,
  referenceDate = today(),
): boolean {
  return movieAvailability(item, referenceDate) === 'playable';
}

export function isAired(episode: Pick<Episode, 'air_date'>) {
  // Undated entries can be placeholders for episodes that have not aired yet.
  return Boolean(episode.air_date && episode.air_date <= today());
}

export function canMarkCompleted(episode: Episode, last?: Episode | null) {
  return Boolean(episode.air_date && episode.air_date < today()) || (
    (!episode.air_date || episode.air_date === today()) && last != null &&
    (episode.season_number < last.season_number ||
      (episode.season_number === last.season_number && episode.episode_number <= last.episode_number))
  );
}

export function formatDate(date?: string) {
  if (!date) return '';
  const value = new Date(date);
  return Number.isNaN(value.valueOf()) ? '' : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(value);
}

export function timeCode(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}
