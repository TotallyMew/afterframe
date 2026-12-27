import { discoverParams, isAnimeTitle } from '@afterframe/shared/discover';
import { regularSeriesCounts } from '@afterframe/shared/library';
import { animeVirtualSeasonPlan, enrichAnimeDetails, enrichAnimeSeason, sliceVirtualSeason } from './anime.mjs';
import { catalogAnimeRating } from './mal.mjs';
import { cacheMetadata, cachedRatings, hasOmdbKey, imdbRating, peekMetadata, setOmdbKey } from './metadata.mjs';
import { providerCredential } from '../accounts/accounts.mjs';
import { turnstileSiteKey } from '../accounts/turnstile.mjs';
import { fetchWithRetry, readJsonWithLimit } from '../http-client.mjs';
import { publicOrigin } from '../http-settings.mjs';

const tmdbKeyPattern = /^[a-f0-9]{32}$/i;
let tmdbCredential = '';

export async function loadInitialCredentials() {
  tmdbCredential = (!publicOrigin && await providerCredential('tmdb'))
    || process.env.TMDB_READ_TOKEN?.trim()
    || process.env.TMDB_API_KEY?.trim()
    || '';
  const savedOmdbKey = !publicOrigin && await providerCredential('omdb');
  if (savedOmdbKey) setOmdbKey(savedOmdbKey);
}

export function hasTmdbCredential() {
  return Boolean(tmdbCredential);
}

export function setTmdbCredential(value) {
  tmdbCredential = value;
}

export function connectionStatus() {
  const siteKey = turnstileSiteKey();
  return {
    connected: Boolean(tmdbCredential),
    omdbConnected: hasOmdbKey(),
    managedIntegrations: Boolean(publicOrigin),
    ...(siteKey ? { turnstileSiteKey: siteKey } : {}),
  };
}

export async function tmdb(path, params = {}, credential = tmdbCredential) {
  const url = new URL(`https://api.themoviedb.org/3${path}`);
  url.search = new URLSearchParams(params).toString();
  const apiKey = tmdbKeyPattern.test(credential);
  if (apiKey) url.searchParams.set('api_key', credential);
  const response = await fetchWithRetry(url, {
    headers: { ...(credential && !apiKey ? { Authorization: `Bearer ${credential}` } : {}), Accept: 'application/json' },
  }, { timeoutMs: 12000, retries: 1, hostKey: 'tmdb' });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error('TMDB request failed'), { upstreamStatus: response.status });
  }
  return readJsonWithLimit(response, 4 * 1024 * 1024);
}

export function rawTitleMetadata(type, id, season, refresh = false) {
  const path = `/${type}/${id}`;
  const hasSeason = season !== undefined && season !== null && season !== '';
  return cacheMetadata(`title:v2:${type}:${id}:${season ?? ''}`, 12 * 3600000, () => hasSeason && type === 'tv'
    ? tmdb(`${path}/season/${season}`, { language: 'en-US' })
    : tmdb(path, {
      language: 'en-US',
      append_to_response: type === 'movie' ? 'external_ids,credits,images,videos,release_dates' : 'external_ids,credits,images,videos',
      include_image_language: 'en,null',
    }), refresh);
}

const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/;
const homeReleaseTypes = new Set([4, 5, 6]);

export function extractHomeReleaseDate(details) {
  if (!details || !('release_dates' in details) || !details.release_dates) return undefined;
  let earliest = null;
  for (const region of Array.isArray(details.release_dates.results) ? details.release_dates.results : []) {
    for (const entry of Array.isArray(region?.release_dates) ? region.release_dates : []) {
      if (!homeReleaseTypes.has(entry?.type) || typeof entry?.release_date !== 'string') continue;
      const date = entry.release_date.slice(0, 10);
      if (isoDatePattern.test(date) && (earliest === null || date < earliest)) {
        earliest = date;
      }
    }
  }
  return earliest;
}

async function runWorkerQueue(items, concurrency, task) {
  let cursor = 0;
  async function runNext() {
    if (cursor >= items.length) return;
    const idx = cursor++;
    await task(items[idx], idx);
    await runNext();
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runNext));
}


async function fetchSeasonRatings(id, entry) {
  try {
    const data = await titleMetadata('tv', id, String(entry.season_number));
    const episodes = (data?.episodes ?? []).map(ep => ({
      episode_number: ep.episode_number,
      name: ep.name || `Episode ${ep.episode_number}`,
      vote_average: typeof ep.vote_average === 'number' && ep.vote_average > 0 ? Math.round(ep.vote_average * 10) / 10 : null,
      vote_count: typeof ep.vote_count === 'number' ? ep.vote_count : 0,
      air_date: ep.air_date || undefined,
      rating_source: ep.vote_average > 0 ? 'tmdb' : null,
      source_season_number: ep.source_season_number ?? entry.season_number,
      source_episode_number: ep.source_episode_number ?? ep.episode_number,
    })).sort((a, b) => a.episode_number - b.episode_number);
    return { season: { season_number: entry.season_number, name: entry.name || `Season ${entry.season_number}`, episodes }, failed: false };
  } catch {
    return { season: { season_number: entry.season_number, name: entry.name || `Season ${entry.season_number}`, episodes: [] }, failed: true };
  }
}

const ratingsPageSize = 30;
const imdbIdPattern = /^tt\d{7,12}$/;

async function imdbEpisodeRating(id, episode, clientIp) {
  if (!episode.air_date || episode.air_date > new Date().toISOString().slice(0, 10)) {
    return { episode, degraded: false, clientLimited: false };
  }
  try {
    const season = episode.source_season_number;
    const number = episode.source_episode_number;
    const imdbId = await cacheMetadata(`ratings-map:episode-id:tv:${id}:${season}:${number}`,
      value => value ? 30 * 86400000 : 3600000, async () => {
        const external = await tmdb(`/tv/${id}/season/${season}/episode/${number}/external_ids`);
        return imdbIdPattern.test(external?.imdb_id || '') ? external.imdb_id : null;
      });
    if (!imdbId) return { episode, degraded: false, clientLimited: false };
    const rating = await imdbRating(imdbId, true, clientIp);
    return {
      episode: rating ? { ...episode, vote_average: rating.score, vote_count: rating.votes, rating_source: 'imdb', imdb_id: imdbId } : episode,
      degraded: false,
      clientLimited: false,
    };
  } catch (error) {
    // Keep genuine TMDB scores available during an IMDb/OMDb outage or quota limit.
    const clientLimited = /per-client budget/i.test(error instanceof Error ? error.message : '');
    return { episode, degraded: true, clientLimited };
  }
}

export async function tvRatingsMap(id, { season = 0, page = 0, clientIp = '' } = {}) {
  const cachedSeasons = await cacheMetadata(`ratings-map:v3:tv:${id}`,
    value => value?.partial ? 2 * 60_000 : 12 * 3600000, async () => {
      const details = await titleMetadata('tv', id);
      const regular = (details?.seasons ?? [])
        .filter(entry => entry.season_number > 0 && entry.episode_count > 0)
        .sort((a, b) => a.season_number - b.season_number)
        .slice(0, 30);
      const results = new Array(regular.length);
      await runWorkerQueue(regular, 4, async (entry, idx) => {
        results[idx] = await fetchSeasonRatings(id, entry);
      });
      const valid = results.filter(Boolean);
      return {
        seasons: valid.map(entry => entry.season),
        ...(valid.some(entry => entry.failed) ? { partial: true } : {}),
      };
    });
  const data = { seasons: cachedSeasons.seasons };
  const selected = season ? data.seasons.find(entry => entry.season_number === season) : data.seasons.find(entry => entry.episodes.length > 0);
  if (!selected) return data;
  const episodes = selected.episodes.slice(page * ratingsPageSize, (page + 1) * ratingsPageSize);
  if (!episodes.length) return data;
  const ratedEntries = await cacheMetadata(`ratings-map:imdb:v1:tv:${id}:${selected.season_number}:${page}`,
    entries => {
      if (entries.some(item => item.clientLimited)) return 0;
      if (entries.some(item => item.degraded)) return 3600000;
      return entries.every(item => item.episode.rating_source === 'imdb') ? 12 * 3600000 : 3600000;
    }, async () => {
      const results = new Array(episodes.length);
      await runWorkerQueue(episodes, 4, async (episode, index) => {
        results[index] = await imdbEpisodeRating(id, episode, clientIp);
      });
      return results;
    });
  const byNumber = new Map(ratedEntries.map(entry => [entry.episode.episode_number, entry.episode]));
  return { seasons: data.seasons.map(entry => entry === selected
    ? { ...entry, episodes: entry.episodes.map(ep => byNumber.get(ep.episode_number) ?? ep) } : entry) };
}

async function loadVirtualAnimeSeason(id, seasonNumber, parent, refresh) {
  const rawRegular = (parent?.seasons ?? []).filter(entry => entry.season_number > 0);
  if (rawRegular.length !== 1 || rawRegular[0].season_number !== 1) return null;
  const vPlan = await animeVirtualSeasonPlan(id).catch(() => null);
  const vSeason = vPlan?.find(entry => entry.season === seasonNumber);
  if (!vSeason) return null;
  const rawS1 = await rawTitleMetadata('tv', id, '1', refresh);
  const sliced = sliceVirtualSeason(rawS1, vSeason);
  return enrichAnimeSeason(id, seasonNumber, sliced, new Date(), {
    sourceSeason: 1,
    episodeOffset: vSeason.start - 1,
  }).catch(() => sliced);
}

async function loadTvSeasonMetadata(id, season, refresh) {
  const seasonNumber = Number(season);
  if (!Number.isSafeInteger(seasonNumber) || seasonNumber < 1) {
    return rawTitleMetadata('tv', id, season, refresh);
  }
  const parent = peekMetadata(`title:v2:tv:${id}:`) ?? peekMetadata(`basic:tv:${id}:`)
    ?? await basicTitle('tv', id).catch(() => null);
  if (!isAnimeTitle(parent)) {
    return rawTitleMetadata('tv', id, season, refresh);
  }
  const virtualSeason = await loadVirtualAnimeSeason(id, seasonNumber, parent, refresh);
  if (virtualSeason) return virtualSeason;
  const data = await rawTitleMetadata('tv', id, season, refresh);
  return enrichAnimeSeason(id, seasonNumber, data, new Date(), {
    tvdbId: parent?.external_ids?.tvdb_id,
    seasons: parent?.seasons,
  }).catch(() => data);
}

export async function titleMetadata(type, id, season, refresh = false) {
  const hasSeason = season !== undefined && season !== null && season !== '';
  if (type === 'tv' && hasSeason) {
    return loadTvSeasonMetadata(id, season, refresh);
  }
  const data = await rawTitleMetadata(type, id, season, refresh);
  if (type !== 'tv') {
    const homeReleaseDate = type === 'movie' ? extractHomeReleaseDate(data) : undefined;
    return homeReleaseDate !== undefined ? { ...data, home_release_date: homeReleaseDate } : data;
  }
  const details = isAnimeTitle(data)
    ? await enrichAnimeDetails(id, data, seasonNumber => rawTitleMetadata('tv', id, String(seasonNumber))).catch(() => data)
    : data;
  const counts = regularSeriesCounts(details);
  return { ...details, number_of_seasons: counts.seasons, number_of_episodes: counts.episodes };
}

export async function basicTitle(type, id) {
  const cached = peekMetadata(`title:v2:${type}:${id}:`);
  if (cached) return cached;
  const data = await cacheMetadata(`basic:${type}:${id}:`, 12 * 3600000,
    () => tmdb(`/${type}/${id}`, { language: 'en-US', append_to_response: type === 'tv' ? 'external_ids' : 'release_dates' }));
  if (type === 'tv' && data && isAnimeTitle(data)) {
    const regular = (data.seasons ?? []).filter(entry => entry.season_number > 0);
    if (regular.length === 1 && regular[0].season_number === 1 && !regular[0].virtual) {
      const vPlan = await animeVirtualSeasonPlan(id).catch(() => null);
      if (Array.isArray(vPlan) && vPlan.length >= 2) {
        return {
          ...data,
          virtual_seasons: vPlan.map(entry => ({
            season: entry.season,
            start: entry.start,
            end: Number.isFinite(entry.end) ? entry.end : null,
          })),
        };
      }
    }
  }
  return data;
}

async function resolveFactDetails(key, type, id, hasCachedRating, hasMal) {
  const peeked = peekMetadata(`title:v2:${key}:`) ?? peekMetadata(`basic:${key}:`);
  const peekedIsNonAnimeMovie = type === 'movie' && Boolean(peeked) && !isAnimeTitle(peeked);
  const needImdb = !hasCachedRating;
  const needMal = hasMal && !peekedIsNonAnimeMovie;
  if (type !== 'tv' && !needImdb && !needMal && type !== 'movie') return null;
  return peeked ?? basicTitle(type, id);
}

function fetchFactSignals(type, id, details, cachedRating, hasMal) {
  const external = details?.external_ids?.imdb_id || details?.imdb_id;
  const anime = isAnimeTitle(details);
  const ratingPromise = cachedRating ? Promise.resolve({ rating: cachedRating, ratingStatus: 'rated' })
    : external ? imdbRating(external, true)
      .then(rating => ({ rating, ratingStatus: rating ? 'rated' : 'unrated' }))
      .catch(() => ({ rating: null, ratingStatus: 'unavailable' }))
      : Promise.resolve({ rating: null, ratingStatus: details ? 'unrated' : 'unavailable' });
  const malPromise = anime && hasMal ? catalogAnimeRating(type, id, 1, false, {
    tvdbId: details?.external_ids?.tvdb_id, seasons: details?.seasons,
  }).catch(() => null) : Promise.resolve(null);
  const vPlanPromise = anime && type === 'tv' && regularSeriesCounts(details).seasons === 1
    ? animeVirtualSeasonPlan(id).catch(() => null)
    : Promise.resolve(null);
  return Promise.all([ratingPromise, malPromise, vPlanPromise]);
}

function countVirtualSeasons(vPlan, details) {
  if (!vPlan || !details?.number_of_episodes) return 0;
  return vPlan.filter(entry => details.number_of_episodes >= entry.start).length;
}

async function loadFactForKey(key, cached, hasMal) {
  const [type, id] = key.split(':');
  const cardKey = `${type}-${id}`;
  try {
    const details = await resolveFactDetails(key, type, id, Boolean(cached[cardKey]), hasMal);
    const [{ rating, ratingStatus }, mal, vPlan] = await fetchFactSignals(type, id, details, cached[cardKey], hasMal);
    const virtualCount = countVirtualSeasons(vPlan, details);
    const seasons = virtualCount >= 2 ? virtualCount : regularSeriesCounts(details).seasons;
    const homeReleaseDate = type === 'movie' ? extractHomeReleaseDate(details) : undefined;
    return [cardKey, {
      rating,
      ratingStatus,
      ...(mal ? { mal } : {}),
      seasons,
      status: details?.status,
      ...(homeReleaseDate !== undefined ? { homeReleaseDate } : {}),
    }];
  } catch {
    if (cached[cardKey]) return [cardKey, { rating: cached[cardKey] }];
    return null;
  }
}

export async function catalogFacts(keys) {
  const cached = await cachedRatings(keys);
  const facts = {};
  const hasMal = Boolean(process.env.MAL_CLIENT_ID?.trim());
  await runWorkerQueue(keys, 5, async key => {
    const entry = await loadFactForKey(key, cached, hasMal);
    if (entry) facts[entry[0]] = entry[1];
  });
  return facts;
}

export async function discover(type, page, filters, collection) {
  const params = { language: 'en-US', page, include_adult: 'false', ...discoverParams(type, filters, collection) };
  const data = await cacheMetadata(`discover:${type}:${JSON.stringify(params)}`, 30 * 60000, () => tmdb(`/discover/${type}`, params));
  let results = data.results
    .filter(item => !item.adult && isAnimeTitle(item) === (filters.category === 'Anime'))
    .map(item => ({ ...item, media_type: type }));
  let ratingCoverage;
  if (filters.imdb) {
    const facts = await catalogFacts(results.map(item => `${type}:${item.id}`));
    ratingCoverage = { total: results.length, rated: results.filter(item => facts[`${type}-${item.id}`]?.rating?.score > 0).length };
    results = results.flatMap(item => {
      const info = facts[`${type}-${item.id}`];
      return info?.rating?.score >= filters.imdb ? [{ ...item, catalog_facts: info }] : [];
    });
  }
  return { results, total: filters.imdb ? null : data.total_results, ...(ratingCoverage ? { ratingCoverage } : {}), nextPage: page < Math.min(data.total_pages, 500) ? page + 1 : null };
}

function normalizePersonCredits(rawList, roleField) {
  const byKey = new Map();
  for (const entry of Array.isArray(rawList) ? rawList : []) {
    if (!entry || entry.adult || !['movie', 'tv'].includes(entry.media_type) || !Number.isSafeInteger(entry.id)) continue;
    const key = `${entry.media_type}:${entry.id}`;
    const role = typeof entry[roleField] === 'string' ? entry[roleField].trim() : '';
    const existing = byKey.get(key);
    if (existing) {
      if (role && !existing.roles.includes(role)) existing.roles.push(role);
      continue;
    }
    byKey.set(key, {
      id: entry.id,
      media_type: entry.media_type,
      title: entry.title,
      name: entry.name,
      overview: entry.overview,
      release_date: entry.release_date,
      first_air_date: entry.first_air_date,
      poster_path: entry.poster_path,
      backdrop_path: entry.backdrop_path,
      genre_ids: entry.genre_ids,
      original_language: entry.original_language,
      vote_count: entry.vote_count ?? 0,
      popularity: entry.popularity ?? 0,
      roles: role ? [role] : [],
    });
  }
  return [...byKey.values()]
    .sort((a, b) => (b.popularity - a.popularity) || (b.vote_count - a.vote_count))
    .map(({ roles, ...item }) => ({
      ...item,
      role: roles.slice(0, 3).join(' / ') || undefined,
    }));
}

export async function personMetadata(id) {
  return cacheMetadata(`person:v1:${id}`, 12 * 3600000, async () => {
    const data = await tmdb(`/person/${id}`, { language: 'en-US', append_to_response: 'combined_credits' });
    return {
      id: data.id,
      name: data.name || 'Unknown',
      biography: data.biography || '',
      birthday: data.birthday || undefined,
      deathday: data.deathday || undefined,
      place_of_birth: data.place_of_birth || undefined,
      known_for_department: data.known_for_department || undefined,
      profile_path: data.profile_path || null,
      cast: normalizePersonCredits(data.combined_credits?.cast, 'character'),
      crew: normalizePersonCredits(data.combined_credits?.crew, 'job'),
    };
  });
}

export async function studioMetadata(id, page = 1) {
  return cacheMetadata(`studio:v1:${id}:${page}`, 6 * 3600000, async () => {
    const [company, movies, tv] = await Promise.all([
      tmdb(`/company/${id}`),
      tmdb('/discover/movie', { language: 'en-US', with_companies: String(id), sort_by: 'popularity.desc', include_adult: 'false', page }),
      tmdb('/discover/tv', { language: 'en-US', with_companies: String(id), sort_by: 'popularity.desc', include_adult: 'false', page }),
    ]);
    const movieItems = (movies.results ?? []).filter(item => !item.adult).map(item => ({ ...item, media_type: 'movie' }));
    const tvItems = (tv.results ?? []).filter(item => !item.adult).map(item => ({ ...item, media_type: 'tv' }));
    const results = [...movieItems, ...tvItems].sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0));
    const maxPages = Math.min(500, Math.max(movies.total_pages || 0, tv.total_pages || 0));
    return {
      id: company.id,
      name: company.name || 'Studio',
      description: company.description || '',
      headquarters: company.headquarters || undefined,
      origin_country: company.origin_country || undefined,
      logo_path: company.logo_path || null,
      results,
      nextPage: page < maxPages ? page + 1 : null,
    };
  });
}
