import { cacheMetadata } from './metadata.mjs';
import { animeCatalogTitles, animeDubInfo, animeVirtualSeasonPlan } from './anime.mjs';
import { recommendationProfile } from '@afterframe/shared/library';
import { compareRecommendations, recommendationBatchSize } from '@afterframe/shared/discover';
import { malRating } from './mal.mjs';
import { fetchWithRetry, isCircuitOpen, readJsonWithLimit } from '../http-client.mjs';

function buildShownSet(library, excluded) {
  const shown = new Set(excluded);
  const allItems = [
    ...Object.values(library?.saved || {}),
    ...Object.values(library?.watched || {}).map(entry => entry?.item),
  ];
  for (const item of allItems) {
    if (excluded.has(item?.key) && Number.isSafeInteger(item.id)) shown.add(`${item.type}-${item.id}`);
  }
  return shown;
}

function filterDiscoveryItems(items, seen, limit) {
  const results = [];
  for (const item of items) {
    const key = `${item.media_type}-${item.id}`;
    if (item.adult || (item.media_type !== 'movie' && item.media_type !== 'tv') || seen.has(key)) continue;
    results.push(item);
    seen.add(key);
    if (results.length === limit) break;
  }
  return results;
}

async function fetchSeedCandidates(item, sectionLimit, completedSeries, tmdb) {
  const page1 = await cacheMetadata(`related:${item.type}:${item.id}`, 12 * 3600000, () => tmdb(`/${item.type}/${item.id}/recommendations`, { language: 'en-US', page: 1 }));
  let candidates = (page1.results || []).map(result => ({ ...result, media_type: item.type }));
  if (page1.total_pages > 1 && candidates.length < sectionLimit) {
    const page2 = await cacheMetadata(`related:${item.type}:${item.id}:2`, 12 * 3600000, () => tmdb(`/${item.type}/${item.id}/recommendations`, { language: 'en-US', page: 2 })).catch(() => null);
    if (page2?.results?.length) candidates = [...candidates, ...page2.results.map(result => ({ ...result, media_type: item.type }))];
  }
  const label = completedSeries.has(String(item.key)) ? `Because you completed ${item.title}` : `Based on ${item.title}`;
  return { label, candidates };
}

function topFavoriteGenres(seeds) {
  const genres = new Map();
  for (const { item, weight } of seeds) {
    for (const genre of Array.isArray(item.genreIds) ? item.genreIds : []) {
      if (!Number.isSafeInteger(genre) || genre < 1) continue;
      const key = `${item.type}:${genre}`;
      genres.set(key, (genres.get(key) || 0) + weight);
    }
  }
  return [...genres].sort((a, b) => b[1] - a[1]).slice(0, 2);
}

async function fetchGenreCandidates(favorite, idx, tmdb) {
  const [type, genre] = favorite.split(':');
  const page1 = await cacheMetadata(`recommend-genre:${favorite}`, 3600000, () => tmdb(`/discover/${type}`, { with_genres: genre, sort_by: 'popularity.desc', include_adult: 'false', page: 1 })).catch(() => null);
  let candidates = (page1?.results || []).map(item => ({ ...item, media_type: type }));
  if (page1?.total_pages > 1) {
    const page2 = await cacheMetadata(`recommend-genre:${favorite}:2`, 3600000, () => tmdb(`/discover/${type}`, { with_genres: genre, sort_by: 'popularity.desc', include_adult: 'false', page: 2 })).catch(() => null);
    if (page2?.results?.length) candidates = [...candidates, ...page2.results.map(item => ({ ...item, media_type: type }))];
  }
  return { idx, candidates };
}

async function loadPersonalizedSections(seeds, completedSeries, shown, tmdb) {
  const sectionLimit = 18;
  const sections = [];
  const selected = seeds.filter(({ item }) => Number.isSafeInteger(item.id) && Number(item.id) > 0).slice(0, 5);
  const seedResults = await Promise.allSettled(selected.map(({ item }) => fetchSeedCandidates(item, sectionLimit, completedSeries, tmdb)));
  for (const result of seedResults) {
    if (result.status !== 'fulfilled') continue;
    const items = filterDiscoveryItems(result.value.candidates, shown, sectionLimit);
    if (items.length) sections.push({ label: result.value.label, items });
  }
  const favoriteGenres = topFavoriteGenres(seeds);
  const genreResults = await Promise.all(favoriteGenres.map(([favorite], idx) => fetchGenreCandidates(favorite, idx, tmdb)));
  for (const { idx, candidates } of genreResults) {
    const items = filterDiscoveryItems(candidates, shown, sectionLimit);
    if (items.length) sections.push({ label: idx === 0 ? 'Based on genres you watch' : 'More from your favorite genres', items });
  }
  return sections;
}

async function collectTrendingItems(shown, tmdb, page = 1, acc = []) {
  if (page > 3 || acc.length >= 20) return acc;
  const trending = await cacheMetadata(`trending:all:${page}`, 15 * 60000, () => tmdb('/trending/all/week', { language: 'en-US', page }));
  acc.push(...filterDiscoveryItems(trending.results, shown, 20 - acc.length));
  if (!trending.total_pages || page >= trending.total_pages) return acc;
  return collectTrendingItems(shown, tmdb, page + 1, acc);
}

export async function recommendations(library, tmdb, tmdbEnabled) {
  const { personalized, seeds, excluded, completedSeries } = recommendationProfile(library);
  if (!tmdbEnabled) return { personalized: false, mode: 'unavailable', sections: [] };
  const shown = buildShownSet(library, excluded);
  const sections = personalized ? await loadPersonalizedSections(seeds, completedSeries, shown, tmdb) : [];
  if (!sections.length) {
    const items = await collectTrendingItems(shown, tmdb);
    if (items.length) sections.push({ label: 'Trending discovery picks', items });
  }
  return { personalized: personalized && sections.some(section => section.label !== 'Trending discovery picks'), sections };
}

export async function seededRecommendations(seeds, excludedKeys, label, tmdb, tmdbEnabled, batch = false) {
  if (!tmdbEnabled) return { mode: 'unavailable', label: label || 'Custom picks', items: [] };
  const validSeeds = (Array.isArray(seeds) ? seeds : [])
    .filter(item => item && (item.type === 'movie' || item.type === 'tv') && Number.isSafeInteger(item.id) && item.id > 0)
    .slice(0, recommendationBatchSize);
  if (!validSeeds.length && !batch) return { label: label || 'Custom picks', items: [] };
  const excluded = new Set(Array.isArray(excludedKeys) ? excludedKeys : []);
  for (const seed of validSeeds) excluded.add(`${seed.type}-${seed.id}`);

  const responses = await Promise.allSettled(
    validSeeds.map(seed => cacheMetadata(`related:${seed.type}:${seed.id}`, 12 * 3600000, () =>
      tmdb(`/${seed.type}/${seed.id}/recommendations`, { language: 'en-US', page: 1 }),
    ).then(data => ({ seed, results: (data?.results || []).map(item => ({ ...item, media_type: seed.type })) }))),
  );

  const scored = new Map();
  for (const res of responses) {
    if (res.status !== 'fulfilled') continue;
    const { seed } = res.value;
    const sourceKey = `${seed.type}-${seed.id}`;
    res.value.results.forEach((item, idx) => {
      if (item.adult || !Number.isSafeInteger(item.id) || !['movie', 'tv'].includes(item.media_type)) return;
      const key = `${item.media_type}-${item.id}`;
      if (excluded.has(key)) return;
      const entry = scored.get(key) ?? { item, score: 0, hits: 0, sources: [] };
      if (entry.sources.some(source => source.key === sourceKey)) return;
      entry.sources.push({ key: sourceKey, rank: idx + 1 });
      entry.score += Math.max(1, 20 - idx);
      entry.hits += 1;
      scored.set(key, entry);
    });
  }

  // Keep every candidate until all batches have voted, including matches below the top 20.
  if (batch) {
    const requested = Array.isArray(seeds) ? seeds.length : 0;
    return { candidates: [...scored.values()], failed: requested - responses.filter(res => res.status === 'fulfilled').length };
  }
  const items = [...scored.values()]
    .sort(compareRecommendations)
    .slice(0, 20)
    .map(entry => entry.item);

  return { label: label || 'Focused picks', items };
}

const animeVariables = {
  year: 'Int', yearPattern: 'String', season: 'MediaSeason', format: 'MediaFormat', status: 'MediaStatus', genre: 'String', theme: 'String',
  min: 'Int', max: 'Int', sort: '[MediaSort]', page: 'Int',
};
const animeFormats = ['TV', 'TV_SHORT', 'MOVIE', 'OVA', 'ONA', 'SPECIAL'];
const animeStatus = ['RELEASING', 'NOT_YET_RELEASED', 'FINISHED', 'CANCELLED', 'HIATUS'];
const animeSort = new Set(['POPULARITY_DESC', 'SCORE_DESC', 'START_DATE_DESC', 'START_DATE']);
const seasonalVariableDefs = Object.entries(animeVariables).map(([name, type]) => `$${name}:${type}`).join(',');
const seasonalQuery = `query(${seasonalVariableDefs}) {
  Page(page:$page, perPage:20) { pageInfo { currentPage hasNextPage } media(type:ANIME, isAdult:false, seasonYear:$year, startDate_like:$yearPattern, season:$season, format:$format,
    status:$status, genre:$genre, tag:$theme, episodes_greater:$min, episodes_lesser:$max, sort:$sort) {
    id idMal countryOfOrigin title { romaji english native } synonyms coverImage { extraLarge large } startDate { year month day } season seasonYear format status episodes popularity
    nextAiringEpisode { episode airingAt }
  } } }`;

const seasonSuffixPatterns = [
  /(?:season|part|cour)\s+(\d{1,2})$/i,
  /\b(\d{1,2})(?:st|nd|rd|th)\s+(?:season|stage|cour)$/i,
  /final\s+season(?:\s+part\s+(\d{1,2}))?$/i,
  /(?:season|part|cour)(\d{1,2})$/i,
  /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+season$/i,
];
const ordinalSeasons = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
const trailingSeparatorChars = new Set([':', '-', '–', '—', ' ', '\t', '\r', '\n']);

function trimTrailingSeparators(value) {
  let end = value.length;
  while (end > 0 && trailingSeparatorChars.has(value[end - 1])) end--;
  return value.slice(0, end);
}

function matchSeasonSuffix(value) {
  for (const pattern of seasonSuffixPatterns) {
    const match = pattern.exec(value);
    if (match) return match;
  }
  return null;
}

function normalizeAnimeName(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function stripAnimeSeasonTitle(rawTitle) {
  let clean = trimTrailingSeparators(String(rawTitle || '').normalize('NFKC').trim());
  let season = null;
  for (let pass = 0; pass < 2; pass++) {
    const match = matchSeasonSuffix(clean);
    if (!match) break;
    const extracted = Number(match[1]) || ordinalSeasons.indexOf(match[1]?.toLowerCase()) + 1;
    if (/season|stage/i.test(match[0]) && !/^final/i.test(match[0]) && Number.isInteger(extracted) && extracted >= 1 && extracted <= 50) {
      season = extracted;
    }
    clean = trimTrailingSeparators(clean.slice(0, match.index)).trim();
  }
  return { baseTitle: clean, season };
}

function cleanFallbackName(name) {
  return name.normalize('NFKC').replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').replace(/\s*\(TV\)/gi, '').trim();
}

function fallbackNames(item) {
  const rawNames = [item.title?.english, item.title?.romaji, item.title?.native, ...(item.synonyms || []).slice(0, 4)].filter(Boolean);
  const year = rawNames.map(name => /\(((?:19|20)\d{2})\)\s*$/.exec(name.normalize('NFKC'))?.[1]).find(Boolean);
  const names = rawNames.map(cleanFallbackName);
  let numberedSeason = null;
  // Only use a prequel's names when they prove this is the same named series, not a remake or spin-off.
  if (!year) {
    const current = names.map(name => normalizeAnimeName(stripAnimeSeasonTitle(name).baseTitle));
    for (const edge of item.relations?.edges || []) {
      if (edge.relationType !== 'PREQUEL' || edge.node?.type !== 'ANIME') continue;
      const related = Object.values(edge.node.title || {}).filter(name => typeof name === 'string' && name.trim()).map(cleanFallbackName);
      const relatedBases = related.map(name => normalizeAnimeName(stripAnimeSeasonTitle(name).baseTitle));
      const sameSeries = current.some(name => relatedBases.some(base => base && (name === base || name.replace(/\s+[1-9]\d?$/, '') === base)));
      if (!sameSeries) continue;
      for (const name of names) {
        const number = /\s+([1-9]\d?)$/.exec(name)?.[1];
        if (number && relatedBases.includes(normalizeAnimeName(name.replace(/\s+[1-9]\d?$/, '')))) numberedSeason ??= Number(number);
      }
      names.push(...related);
    }
  }
  return { names, year, numberedSeason };
}

function collectFallbackQueries(rawNames, numberedSeason = null) {
  let detectedSeason = null;
  const queries = [];
  const seenQueries = new Set();
  const stripped = rawNames.map(raw => stripAnimeSeasonTitle(raw));
  for (const { season } of stripped) {
    if (season && detectedSeason === null) detectedSeason = season;
  }
  detectedSeason ??= numberedSeason;
  // Try each parent-series name before trying season-qualified titles.
  for (const candidate of [...stripped.map(item => detectedSeason ? item.baseTitle.replace(new RegExp(`\\s+${detectedSeason}$`), '') : item.baseTitle), ...rawNames]) {
    const trimmed = candidate.trim();
    const norm = normalizeAnimeName(trimmed);
    if (trimmed && norm && !seenQueries.has(norm)) {
      seenQueries.add(norm);
      queries.push({ query: trimmed, norm });
    }
  }
  return { detectedSeason, queries };
}

function scoreFallbackCandidate(res, targetNorms) {
  const names = [res.name, res.original_name, res.title, res.original_title].map(normalizeAnimeName).filter(Boolean);
  const exact = names.some(n => targetNorms.has(n));
  const starts = names.some(n => [...targetNorms].some(t => n.startsWith(t) || t.startsWith(n)));
  const isAnim = Array.isArray(res.genre_ids) && res.genre_ids.includes(16);
  const isJp = res.original_language === 'ja';
  let nameScore = 0;
  if (exact) nameScore = 10;
  else if (starts) nameScore = 4;
  const score = nameScore + (isAnim ? 5 : 0) + (isJp ? 3 : 0);
  return { res, score, exact, isAnim };
}

async function searchFallbackQueries(queries, targetNorms, mediaType, detectedSeason, tmdb, context, index = 0) {
  if (index >= queries.length) return null;
  const { query } = queries[index];
  const data = await tmdb(`/search/${mediaType}`, { query, language: 'en-US', include_adult: 'false', page: 1 });
  const list = Array.isArray(data?.results) ? data.results : [];
  const scored = list
    .filter(res => !res.adult && Number.isSafeInteger(res.id))
    .filter(res => context.country !== 'JP' || res.original_language === 'ja')
    .filter(res => !context.year || (res.first_air_date || res.release_date || '').slice(0, 4) === context.year)
    .map(res => scoreFallbackCandidate(res, targetNorms))
    .filter(entry => entry.exact && entry.isAnim)
    .sort((a, b) => b.score - a.score || (b.res.popularity || 0) - (a.res.popularity || 0));
  if (scored.length) {
    return {
      catalog: `${mediaType}/${scored[0].res.id}`,
      season: mediaType === 'tv' ? detectedSeason : null,
    };
  }
  return searchFallbackQueries(queries, targetNorms, mediaType, detectedSeason, tmdb, context, index + 1);
}

async function validateFallbackSeason(match, tmdb) {
  if (!match?.season || !match.catalog.startsWith('tv/')) return match;
  const id = match.catalog.slice(3);
  const details = await cacheMetadata(`anime-fallback-seasons:${id}`, 12 * 3600000,
    () => tmdb(`/tv/${id}`, { language: 'en-US' })).catch(() => null);
  const seasons = (details?.seasons || []).filter(season => season.season_number > 0);
  if (seasons.some(season => season.season_number === match.season)) return match;
  if (seasons.length === 1 && seasons[0].season_number === 1) {
    const plan = await animeVirtualSeasonPlan(id).catch(() => null);
    if (plan?.some(season => season.season === match.season && seasons[0].episode_count >= season.start)) return match;
    // TMDB sometimes keeps later anime seasons in the first season's continuous episode list.
    return { ...match, season: 1 };
  }
  return { ...match, season: null };
}

export async function fallbackAnimeCatalog(item, tmdb) {
  if (!tmdb || !item?.id) return null;
  const mediaType = item.format === 'MOVIE' ? 'movie' : 'tv';
  const { names, year, numberedSeason } = fallbackNames(item);
  if (!names.length) return null;
  return cacheMetadata(`anime-tmdb-fallback:v4:${item.id}`, 30 * 60000, async () => {
    const { detectedSeason, queries } = collectFallbackQueries(names, numberedSeason);
    const targetNorms = new Set(queries.map(q => q.norm));
    const match = await searchFallbackQueries(queries.slice(0, 6), targetNorms, mediaType, detectedSeason, tmdb, { year, country: item.countryOfOrigin });
    return validateFallbackSeason(match, tmdb);
  }).catch(() => null);
}

function invalidSeasonalParam(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function parseSeasonalNumericBounds(params, variables) {
  /** @type {readonly [string, number, number][]} */
  const bounds = [['year', 1900, 2100], ['min', 1, 5000], ['max', 1, 5000]];
  for (const [key, lower, upper] of bounds) {
    if (!params.get(key)) continue;
    const value = Number(params.get(key));
    if (!Number.isSafeInteger(value) || value < lower || value > upper) throw invalidSeasonalParam(`Invalid anime ${key}.`);
    variables[key] = value;
  }
  if (variables.min > variables.max) throw invalidSeasonalParam('Minimum episode count exceeds the maximum.');
  if (variables.year && !variables.season) {
    variables.yearPattern = `${variables.year}%`;
    delete variables.year;
  }
  if (variables.min) variables.min--;
  if (variables.max) variables.max++;
}

function parseSeasonalEnums(params, variables) {
  const enumAllowLists = { season: ['WINTER', 'SPRING', 'SUMMER', 'FALL'], format: animeFormats, status: animeStatus };
  for (const [key, allowed] of Object.entries(enumAllowLists)) {
    const value = params.get(key);
    if (!value) continue;
    if (!allowed.includes(value)) throw invalidSeasonalParam(`Invalid anime ${key}.`);
    variables[key] = value;
  }
}

function parseSeasonalTextFilters(params, variables) {
  for (const key of ['genre', 'theme']) {
    const value = params.get(key)?.trim();
    if (!value) continue;
    if (value.length > 60 || !/^[A-Za-z0-9 '&:/.,+-]+$/.test(value)) throw invalidSeasonalParam(`Invalid anime ${key}.`);
    variables[key] = value;
  }
}

const audioFilters = new Set(['dub', 'sub', 'dub-airing', 'sub-airing']);

function parseSeasonalAudio(params, variables) {
  const audio = params.get('audio') || '';
  if (audio && !audioFilters.has(audio)) throw invalidSeasonalParam('Invalid anime audio filter.');
  if (audio === 'sub-airing' && !variables.status) variables.status = 'RELEASING';
  const noTimeScope = !variables.status && !variables.season && !variables.year && !variables.yearPattern;
  if (audio === 'dub-airing' && noTimeScope) variables.status = 'RELEASING';
  return audio;
}

function parseSeasonalParams(params) {
  const variables = { page: Number(params.get('page') || 1), sort: [params.get('sort') || 'POPULARITY_DESC'] };
  if (!Number.isSafeInteger(variables.page) || variables.page < 1 || variables.page > 100 || !animeSort.has(variables.sort[0])) {
    throw invalidSeasonalParam('Invalid anime page or sort order.');
  }
  parseSeasonalEnums(params, variables);
  parseSeasonalNumericBounds(params, variables);
  parseSeasonalTextFilters(params, variables);
  const audio = parseSeasonalAudio(params, variables);
  return { variables, audio };
}

function fetchSeasonalAnilistPage(variables, pageNum) {
  return cacheMetadata(`anime-season:v5:${JSON.stringify({ ...variables, page: pageNum })}`, 20 * 60000, async () => {
    const response = await fetchWithRetry('https://graphql.anilist.co', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      redirect: 'error',
      body: JSON.stringify({ query: seasonalQuery, variables: { ...variables, page: pageNum } }),
    }, { timeoutMs: 9000, retries: 0, hostKey: 'anilist' });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Anime schedules are temporarily unavailable.');
    }
    const result = (await readJsonWithLimit(response, 2 * 1024 * 1024)).data?.Page;
    if (!Array.isArray(result?.media)) throw new Error('Anime schedules are temporarily unavailable.');
    return result;
  });
}

function filterTaggedAnime(tagged, audio) {
  switch (audio) {
    case 'dub': return tagged.filter(item => item.hasDub);
    case 'sub': return tagged.filter(item => !item.hasDub);
    case 'dub-airing': return tagged.filter(item => item.dubAiring);
    case 'sub-airing': return tagged.filter(item => item.subAiring);
    default: return tagged;
  }
}

function tagAndFilterMedia(media, dubInfo, currentYear, audio) {
  const tagged = media.map(entry => {
    const inDubbed = Boolean(entry.idMal && dubInfo.dubbed.has(entry.idMal));
    const inIncomplete = Boolean(entry.idMal && dubInfo.incomplete.has(entry.idMal));
    const hasDub = inDubbed || inIncomplete;
    const subAiring = entry.status === 'RELEASING';
    const recentYear = Number(entry.seasonYear || entry.startDate?.year || 0);
    const dubAiring = (subAiring && hasDub) || (inIncomplete && (subAiring || recentYear >= currentYear - 1));
    return { ...entry, hasDub, subAiring, dubAiring };
  });
  return filterTaggedAnime(tagged, audio);
}

async function scanFilteredSeasonalPages(variables, dubInfo, currentYear, audio, pageSize) {
  const targetStart = (variables.page - 1) * pageSize;
  const targetEnd = variables.page * pageSize;
  const maxPage = Math.min(8, variables.page * 2);
  const allFiltered = [];

  async function scanPage(anilistPage) {
    const pageData = await fetchSeasonalAnilistPage(variables, anilistPage);
    const hasNextPage = Boolean(pageData.pageInfo?.hasNextPage);
    allFiltered.push(...tagAndFilterMedia(pageData.media, dubInfo, currentYear, audio));
    if (allFiltered.length > targetEnd || !hasNextPage || anilistPage >= maxPage) {
      return { hasNextPage, lastPage: anilistPage };
    }
    return scanPage(anilistPage + 1);
  }

  const { hasNextPage, lastPage } = await scanPage(1);
  const collected = allFiltered.slice(targetStart, targetEnd);
  const hasMore = allFiltered.length > targetEnd || (hasNextPage && lastPage < 8 && collected.length > 0);
  return { collected, nextPage: hasMore ? variables.page + 1 : null };
}

async function runInBatches(items, batchSize, worker, start = 0) {
  if (start >= items.length) return;
  await Promise.all(items.slice(start, start + batchSize).map(worker));
  await runInBatches(items, batchSize, worker, start + batchSize);
}

async function enrichSeasonalResults(results, tmdb, tmdbEnabled) {
  const populateFallbacks = async () => {
    if (!tmdbEnabled || typeof tmdb !== 'function') return;
    const unmapped = results.filter(item => !item.catalog);
    await runInBatches(unmapped, 4, async item => {
      const found = await fallbackAnimeCatalog(item, tmdb);
      if (found?.catalog) {
        item.catalog = found.catalog;
        if (found.season) item.catalogSeason = found.season;
      }
    });
  };
  const populateMalScores = () => runInBatches(results, 6, async item => {
    item.mal = await malRating('anime', item.idMal);
  });
  await Promise.all([populateFallbacks(), populateMalScores()]);
}

export async function seasonalAnime(params, tmdb = null, tmdbEnabled = false) {
  const { variables, audio } = parseSeasonalParams(params);
  const dubInfo = await animeDubInfo().catch(() => ({ dubbed: new Set(), incomplete: new Set() }));
  const currentYear = new Date().getFullYear();
  const pageSize = 20;
  const needsClientFilter = audio === 'dub' || audio === 'sub' || audio === 'dub-airing';

  let collected;
  let nextPage;
  if (!needsClientFilter) {
    const pageData = await fetchSeasonalAnilistPage(variables, variables.page);
    const hasNextPage = Boolean(pageData.pageInfo?.hasNextPage);
    collected = tagAndFilterMedia(pageData.media, dubInfo, currentYear, audio).slice(0, pageSize);
    nextPage = hasNextPage && variables.page < 100 ? variables.page + 1 : null;
  } else {
    ({ collected, nextPage } = await scanFilteredSeasonalPages(variables, dubInfo, currentYear, audio, pageSize));
  }

  const mapped = await animeCatalogTitles(collected.map(item => item.id)).catch(() => new Map());
  const results = collected.map(item => {
    const match = mapped.get(item.id);
    return { ...item, catalog: match?.catalog ?? undefined, catalogSeason: match?.season ?? undefined, mal: null };
  });
  await enrichSeasonalResults(results, tmdb, tmdbEnabled);
  if (tmdbEnabled && params.get('includeUnavailable') !== '1') {
    const visible = results.filter(item => Boolean(item.catalog));
    return { results: visible, nextPage, unavailableCount: results.length - visible.length };
  }
  return { results, nextPage };
}

const orderedSeasons = ['WINTER', 'SPRING', 'SUMMER', 'FALL'];

export async function prewarmSeasonalAnime(now = Date.now(), tmdb = null, tmdbEnabled = false) {
  if (isCircuitOpen('anilist')) return;
  const date = new Date(now);
  const seasonIndex = Math.floor(date.getUTCMonth() / 3);
  const year = date.getUTCFullYear();
  const nextIndex = (seasonIndex + 1) % 4;
  const nextYear = nextIndex === 0 ? year + 1 : year;
  const queries = [
    new URLSearchParams({ season: orderedSeasons[seasonIndex], year: String(year), sort: 'POPULARITY_DESC', page: '1' }),
    new URLSearchParams({ season: orderedSeasons[seasonIndex], year: String(year), sort: 'POPULARITY_DESC', page: '2' }),
    new URLSearchParams({ season: orderedSeasons[nextIndex], year: String(nextYear), sort: 'POPULARITY_DESC', page: '1' }),
    new URLSearchParams({ sort: 'POPULARITY_DESC', page: '1' }),
  ];
  for (const params of queries) {
    if (isCircuitOpen('anilist')) break;
    await seasonalAnime(params, tmdb, tmdbEnabled).catch(() => {});
  }
}
