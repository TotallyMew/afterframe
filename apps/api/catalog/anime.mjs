import { cacheMetadata, loadMetadataSnapshot, saveMetadataSnapshot } from './metadata.mjs';
import { consumeProviderBudget } from '../budget.mjs';
import { fetchPublic, fetchWithRetry, isCircuitOpen, readJsonWithLimit } from '../http-client.mjs';

const allowedMappingHosts = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

async function fetchMappingWithValidatedRedirects(startUrl, etag) {
  let current = new URL(startUrl);
  for (let hop = 0; hop <= 3; hop++) {
    if (current.protocol !== 'https:' || current.username || current.password || !allowedMappingHosts.has(current.hostname.toLowerCase())) {
      throw new Error('Anime mapping redirect target is not allowed.');
    }
    const response = await fetchPublic(current, {
      // The release file, reached after GitHub redirects, owns the validator.
      headers: etag ? { 'if-none-match': etag } : {},
      redirect: 'manual',
      signal: AbortSignal.timeout(12_000),
    });
    if (response.status === 304) return response;
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || hop === 3) throw new Error('Anime mapping redirect limit exceeded.');
      current = new URL(location, current);
      continue;
    }
    return response;
  }
  throw new Error('Anime mapping redirect limit exceeded.');
}

const mappingUrl = 'https://github.com/anibridge/anibridge-mappings/releases/download/v3/mappings.min.json';
const dubsUrl = 'https://raw.githubusercontent.com/MAL-Dubs/MAL-Dubs/main/data/dubInfo.json';
const dubFeedUrl = 'https://raw.githubusercontent.com/RockinChaos/AniSchedule/master/raw/dub-episode-feed.json';
const dubScheduleUrl = 'https://raw.githubusercontent.com/RockinChaos/AniSchedule/master/raw/dub-schedule.json';
const day = 24 * 60 * 60 * 1000;
const scheduleTtl = 20 * 60_000;
const rangePattern = /^([1-9]\d*)(?:-([1-9]\d*|))?$/;
const tvdbSeasonPattern = /^tvdb_show:([1-9]\d*):s([1-9]\d*)$/;
const airingScheduleQuery = `query($id:Int!, $page:Int!) {
  Media(id:$id, type:ANIME) {
    airingSchedule(page:$page, perPage:50) {
      pageInfo { lastPage }
      nodes { episode airingAt }
    }
  }
}`;
let mapping;
let tvdbMapping;
let anidbMapping;
let tvdbMovieMapping;
let mappingByAnilist;
let catalogsByTarget;
let mappingByTmdbShow;
let tvdbByTmdbShow;
let mappingEtag = '';
let mappingExpiry = 0;
let mappingRequest;
let dubsCache;
let dubsEtag = '';
let dubsExpiry = 0;
let dubsRequest;
let dubSchedulesCache;
let dubFeedEtag = '';
let dubSchedEtag = '';
let dubSchedulesExpiry = 0;
let dubSchedulesRequest;

const tmdbDescriptorPattern = /^tmdb_(show|movie):([1-9]\d*)(?::s(\d+))?$/;
const anilistDescriptorPattern = /^anilist:([1-9]\d*)$/;
const malDescriptorPattern = /^mal:([1-9]\d*)$/;
const anidbDescriptorPattern = /^anidb:[1-9]\d*(?::[A-Z])?$/;
const tvdbMoviePattern = /^tvdb_movie:[1-9]\d*$/;

function recordTmdbShowSeason(byTmdbShow, showId, seasonStr) {
  const sNum = Number(seasonStr);
  if (!Number.isSafeInteger(sNum) || sNum < 1) return;
  let list = byTmdbShow.get(showId);
  if (!list) {
    list = [];
    byTmdbShow.set(showId, list);
  }
  list.push(sNum);
}

function resolveAnilistSeason(baseSeason, vSeasons, epRules) {
  if (!vSeasons || !epRules || typeof epRules !== 'object') return baseSeason;
  const starts = Object.keys(epRules).map(range).filter(Boolean).map(entry => entry.start);
  const minStart = starts.length ? Math.min(...starts) : null;
  const owner = minStart == null ? null : vSeasons.find(entry => minStart >= entry.start && minStart <= entry.end);
  return owner ? owner.season : baseSeason;
}

function mergeAnilistIndexEntry(byAnilist, id, catalog, season) {
  const existing = byAnilist.get(id);
  if (existing === undefined) {
    byAnilist.set(id, { catalog, season });
    return;
  }
  if (!existing) return;
  if (existing.catalog !== catalog) {
    byAnilist.set(id, null);
    return;
  }
  if (existing.season !== season && season !== null) {
    byAnilist.set(id, { catalog, season: existing.season == null ? season : Math.min(existing.season, season) });
  }
}

function indexAnilistAndTarget(byAnilist, byTarget, catalog, baseSeason, vSeasons, target, epRules) {
  if (epRules && (malDescriptorPattern.test(target) || anilistDescriptorPattern.test(target))) {
    const previous = byTarget.get(target);
    if (!previous) byTarget.set(target, catalog);
    else if (typeof previous !== 'string') previous.add(catalog);
    else if (previous !== catalog) byTarget.set(target, new Set([previous, catalog]));
  }
  const id = Number(anilistDescriptorPattern.exec(target)?.[1]);
  if (!Number.isSafeInteger(id) || id < 1) return;
  const season = resolveAnilistSeason(baseSeason, vSeasons, epRules);
  mergeAnilistIndexEntry(byAnilist, id, catalog, season);
}

function indexMapHopRules(byAnilist, byTarget, hopMap, pattern, catalog, baseSeason, vSeasons, rules) {
  let indexed = false;
  for (const [target, epRules] of Object.entries(rules || {})) {
    if (!pattern.test(target)) continue;
    const targetMap = hopMap.get(target);
    if (!targetMap || typeof targetMap !== 'object') continue;
    for (const [subTarget, subEpRules] of Object.entries(targetMap)) {
      if (!subEpRules || (!malDescriptorPattern.test(subTarget) && !anilistDescriptorPattern.test(subTarget))) continue;
      indexAnilistAndTarget(byAnilist, byTarget, catalog, baseSeason, vSeasons, subTarget, epRules);
      indexed = true;
    }
  }
  return indexed;
}

function indexSourceRules(byAnilist, byTmdbShow, byTarget, multiSeasonShows, hopMaps, source, rules) {
  if (source[1] === 'show' && source[3]) recordTmdbShowSeason(byTmdbShow, source[2], source[3]);
  const vSeasons = source[1] === 'show' && source[3] === '1' && !multiSeasonShows.has(source[2]) ? virtualSeasonsFromTargets(rules) : null;
  const catalog = `${source[1] === 'show' ? 'tv' : 'movie'}/${source[2]}`;
  const baseSeason = source[3] ? Number(source[3]) : null;
  let hasDirectTarget = false;
  for (const [target, epRules] of Object.entries(rules || {})) {
    if (malDescriptorPattern.test(target) || anilistDescriptorPattern.test(target)) hasDirectTarget = true;
    // Imports need every distinct match, including ambiguous movies and shows.
    indexAnilistAndTarget(byAnilist, byTarget, catalog, baseSeason, vSeasons, target, epRules);
  }
  if (!hasDirectTarget) {
    let hopped = false;
    if (source[1] === 'show') {
      hopped = indexMapHopRules(byAnilist, byTarget, hopMaps.tvdbByKey, tvdbSeasonPattern, catalog, baseSeason, vSeasons, rules);
    }
    if (!hopped) {
      hopped = indexMapHopRules(byAnilist, byTarget, hopMaps.anidbByKey, anidbDescriptorPattern, catalog, baseSeason, vSeasons, rules);
    }
    if (!hopped && source[1] === 'movie') {
      indexMapHopRules(byAnilist, byTarget, hopMaps.tvdbMovieByKey, tvdbMoviePattern, catalog, baseSeason, vSeasons, rules);
    }
  }
}

function recordTvdbLinkForShow(tvdbCandidates, showId, seasonStr, rules) {
  const seasonNum = Number(seasonStr);
  if (!Number.isSafeInteger(seasonNum) || seasonNum < 1 || !rules || typeof rules !== 'object') return;
  const tvdbMatches = [];
  for (const key of Object.keys(rules)) {
    const match = tvdbSeasonPattern.exec(key);
    if (match) tvdbMatches.push({ tvdbId: match[1], tvdbSeason: Number(match[2]) });
  }
  if (!tvdbMatches.length) return;
  let state = tvdbCandidates.get(showId);
  if (!state) {
    state = { id: null, confirmed: false, ambiguous: false };
    tvdbCandidates.set(showId, state);
  }
  if (state.ambiguous) return;
  const distinctIds = new Set(tvdbMatches.map(entry => entry.tvdbId));
  if (distinctIds.size > 1) {
    state.ambiguous = true;
    return;
  }
  const [{ tvdbId, tvdbSeason }] = tvdbMatches;
  if (state.id && state.id !== tvdbId) {
    state.ambiguous = true;
    return;
  }
  state.id = tvdbId;
  if (tvdbMatches.length === 1 && tvdbSeason === seasonNum) {
    state.confirmed = true;
  }
}

function buildMappingIndexes(entries, tvdbEntries = [], anidbEntries = [], tvdbMovieEntries = []) {
  const byAnilist = new Map();
  const byTarget = new Map();
  const byTmdbShow = new Map();
  const tvdbCandidates = new Map();
  const multiSeasonShows = new Set();
  const hopMaps = {
    tvdbByKey: new Map(tvdbEntries),
    anidbByKey: new Map(anidbEntries),
    tvdbMovieByKey: new Map(tvdbMovieEntries),
  };
  for (const [descriptor] of entries) {
    const source = tmdbDescriptorPattern.exec(descriptor);
    if (source && source[1] === 'show' && Number(source[3]) > 1) {
      multiSeasonShows.add(source[2]);
    }
  }
  for (const [descriptor, rules] of entries) {
    const source = tmdbDescriptorPattern.exec(descriptor);
    if (!source) continue;
    indexSourceRules(byAnilist, byTmdbShow, byTarget, multiSeasonShows, hopMaps, source, rules);
    if (source[1] === 'show' && source[3]) recordTvdbLinkForShow(tvdbCandidates, source[2], source[3], rules);
  }
  const tvdbLinks = new Map();
  for (const [showId, state] of tvdbCandidates) {
    if (!state.ambiguous && state.confirmed && state.id) {
      tvdbLinks.set(showId, state.id);
    }
  }
  return { byAnilist, byTarget, byTmdbShow, tvdbByTmdbShow: tvdbLinks };
}

export async function animeDubInfo() {
  if (dubsCache && Date.now() < dubsExpiry) return dubsCache;
  dubsRequest ??= (async () => {
    const headers = dubsEtag && dubsCache ? { 'if-none-match': dubsEtag } : {};
    const response = await fetch(dubsUrl, { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (response.status === 304 && dubsCache) {
      await response.body?.cancel();
      dubsExpiry = Date.now() + day;
      return dubsCache;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Anime dub metadata is temporarily unavailable.');
    }
    const nextEtag = response.headers.get('etag') || '';
    const data = await readJsonWithLimit(response, 8 * 1024 * 1024);
    const toIdSet = list => new Set((Array.isArray(list) ? list : []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0));
    const dubbed = toIdSet(data?.dubbed);
    const incomplete = toIdSet(data?.incomplete);
    if (!dubbed.size && !incomplete.size) throw new Error('Anime dub metadata is invalid.');
    dubsEtag = nextEtag;
    dubsCache = { dubbed, incomplete };
    dubsExpiry = Date.now() + day;
    void saveMetadataSnapshot('anime:dub-info:v1', { dubbed: [...dubbed], incomplete: [...incomplete] }, dubsEtag);
    return dubsCache;
  })().catch(async error => {
    if (!dubsCache) {
      const snapshot = await loadMetadataSnapshot('anime:dub-info:v1');
      if (snapshot?.data) {
        const toIdSet = list => new Set((Array.isArray(list) ? list : []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0));
        const dubbed = toIdSet(snapshot.data.dubbed);
        const incomplete = toIdSet(snapshot.data.incomplete);
        if (dubbed.size || incomplete.size) {
          dubsCache = { dubbed, incomplete };
          dubsEtag = snapshot.etag || '';
          dubsExpiry = Date.now() + 5 * 60_000;
          return dubsCache;
        }
      }
      throw error;
    }
    dubsExpiry = Date.now() + 5 * 60_000;
    return dubsCache;
  }).finally(() => { dubsRequest = null; });
  return dubsRequest;
}

function recordDubFeedEntry(map, id, ep, airedAt) {
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(ep) || ep < 1 || typeof airedAt !== 'string') return;
  let episodes = map.get(id);
  if (!episodes) {
    episodes = new Map();
    map.set(id, episodes);
  }
  if (!episodes.has(ep)) episodes.set(ep, airedAt);
}

async function consumeDubFeedResponse(feedRes, feedUnchanged, feedByAnilist, feedByMal) {
  if (feedUnchanged) {
    await feedRes.value.body?.cancel();
    return true;
  }
  if (feedRes.status !== 'fulfilled') return false;
  if (!feedRes.value.ok) {
    await feedRes.value.body?.cancel();
    return false;
  }
  const nextEtag = feedRes.value.headers.get('etag') || '';
  const entries = await readJsonWithLimit(feedRes.value, 8 * 1024 * 1024).catch(() => null);
  if (!Array.isArray(entries)) return false;
  dubFeedEtag = nextEtag;
  for (const entry of entries) {
    const aired = Number(entry?.episode?.aired);
    const airedAt = typeof entry?.episode?.airedAt === 'string' ? entry.episode.airedAt : '';
    if (!Number.isSafeInteger(aired) || aired < 1 || !airedAt) continue;
    recordDubFeedEntry(feedByAnilist, Number(entry?.id), aired, airedAt);
    recordDubFeedEntry(feedByMal, Number(entry?.idMal), aired, airedAt);
  }
  return true;
}

function recordDubScheduleEntry(entry, schedByAnilist, schedByMal) {
  const media = entry?.media?.media ?? entry?.media ?? entry;
  const episodeNumber = Number(entry?.episodeNumber);
  const episodeDate = typeof entry?.episodeDate === 'string' ? entry.episodeDate : '';
  if (!Number.isSafeInteger(episodeNumber) || episodeNumber < 1 || !episodeDate) return;
  const total = Number(entry?.episodes);
  const record = { episodeNumber, episodeDate, episodes: Number.isSafeInteger(total) && total > 0 ? total : null };
  const anilistId = Number(media?.id);
  const malId = Number(media?.idMal);
  if (Number.isSafeInteger(anilistId) && anilistId > 0) schedByAnilist.set(anilistId, record);
  if (Number.isSafeInteger(malId) && malId > 0) schedByMal.set(malId, record);
}

async function consumeDubScheduleResponse(schedRes, schedUnchanged, schedByAnilist, schedByMal) {
  if (schedUnchanged) {
    await schedRes.value.body?.cancel();
    return true;
  }
  if (schedRes.status !== 'fulfilled') return false;
  if (!schedRes.value.ok) {
    await schedRes.value.body?.cancel();
    return false;
  }
  const nextEtag = schedRes.value.headers.get('etag') || '';
  const entries = await readJsonWithLimit(schedRes.value, 8 * 1024 * 1024).catch(() => null);
  if (!Array.isArray(entries)) return false;
  dubSchedEtag = nextEtag;
  for (const entry of entries) recordDubScheduleEntry(entry, schedByAnilist, schedByMal);
  return true;
}

export async function animeDubSchedules() {
  if (dubSchedulesCache && Date.now() < dubSchedulesExpiry) return dubSchedulesCache;
  dubSchedulesRequest ??= (async () => {
    const [feedRes, schedRes] = await Promise.allSettled([
      fetch(dubFeedUrl, { headers: dubFeedEtag && dubSchedulesCache ? { 'if-none-match': dubFeedEtag } : {}, redirect: 'error', signal: AbortSignal.timeout(10_000) }),
      fetch(dubScheduleUrl, { headers: dubSchedEtag && dubSchedulesCache ? { 'if-none-match': dubSchedEtag } : {}, redirect: 'error', signal: AbortSignal.timeout(10_000) }),
    ]);
    const feedUnchanged = feedRes.status === 'fulfilled' && feedRes.value.status === 304 && Boolean(dubSchedulesCache);
    const schedUnchanged = schedRes.status === 'fulfilled' && schedRes.value.status === 304 && Boolean(dubSchedulesCache);
    if (feedUnchanged && schedUnchanged) {
      await Promise.all([feedRes.value.body?.cancel(), schedRes.value.body?.cancel()]);
      dubSchedulesExpiry = Date.now() + scheduleTtl;
      return dubSchedulesCache;
    }
    const feedByAnilist = feedUnchanged ? dubSchedulesCache.feedByAnilist : new Map();
    const feedByMal = feedUnchanged ? dubSchedulesCache.feedByMal : new Map();
    const schedByAnilist = schedUnchanged ? dubSchedulesCache.schedByAnilist : new Map();
    const schedByMal = schedUnchanged ? dubSchedulesCache.schedByMal : new Map();

    const feedOk = await consumeDubFeedResponse(feedRes, feedUnchanged, feedByAnilist, feedByMal);
    const schedOk = await consumeDubScheduleResponse(schedRes, schedUnchanged, schedByAnilist, schedByMal);
    if (!feedOk && !schedOk) throw new Error('Anime dub schedules are temporarily unavailable.');

    dubSchedulesCache = {
      feedByAnilist: feedOk ? feedByAnilist : (dubSchedulesCache?.feedByAnilist ?? feedByAnilist),
      feedByMal: feedOk ? feedByMal : (dubSchedulesCache?.feedByMal ?? feedByMal),
      schedByAnilist: schedOk ? schedByAnilist : (dubSchedulesCache?.schedByAnilist ?? schedByAnilist),
      schedByMal: schedOk ? schedByMal : (dubSchedulesCache?.schedByMal ?? schedByMal),
    };
    dubSchedulesExpiry = Date.now() + (feedOk && schedOk ? scheduleTtl : 5 * 60_000);
    return dubSchedulesCache;
  })().catch(error => {
    if (!dubSchedulesCache) throw error;
    dubSchedulesExpiry = Date.now() + 5 * 60_000;
    return dubSchedulesCache;
  }).finally(() => { dubSchedulesRequest = null; });
  return dubSchedulesRequest;
}

// A title only needs a handful of seasons. Keep the remaining rules encoded
// instead of retaining tens of thousands of nested objects between requests.
function seasonRules(entries) {
  const encoded = new Map();
  for (const [key, rules] of entries) encoded.set(key, JSON.stringify(rules));
  return {
    has: key => encoded.has(key),
    get(key) {
      const json = encoded.get(key);
      return json === undefined ? undefined : JSON.parse(json);
    },
  };
}

function hydrateMappings(data) {
  if (!data || typeof data !== 'object') return null;
  /** @type {Array<[string, any]>} */
  const tmdbEntries = [];
  /** @type {Array<[string, any]>} */
  const tvdbEntries = [];
  /** @type {Array<[string, any]>} */
  const anidbEntries = [];
  /** @type {Array<[string, any]>} */
  const tvdbMovieEntries = [];
  for (const [key, value] of Object.entries(data)) {
    if (/^tmdb_(?:show|movie):/.test(key)) tmdbEntries.push([key, value]);
    else if (tvdbSeasonPattern.test(key)) tvdbEntries.push([key, value]);
    else if (anidbDescriptorPattern.test(key)) anidbEntries.push([key, value]);
    else if (tvdbMoviePattern.test(key)) tvdbMovieEntries.push([key, value]);
  }
  if (!tmdbEntries.length) return null;
  const indexes = buildMappingIndexes(tmdbEntries, tvdbEntries, anidbEntries, tvdbMovieEntries);
  mapping = seasonRules(tmdbEntries);
  tvdbMapping = seasonRules(tvdbEntries);
  anidbMapping = seasonRules(anidbEntries);
  tvdbMovieMapping = seasonRules(tvdbMovieEntries);
  mappingByAnilist = indexes.byAnilist;
  catalogsByTarget = indexes.byTarget;
  mappingByTmdbShow = indexes.byTmdbShow;
  tvdbByTmdbShow = indexes.tvdbByTmdbShow;
  return { tmdbEntries, tvdbEntries, anidbEntries, tvdbMovieEntries };
}

async function animeMappings() {
  if (mapping && Date.now() < mappingExpiry) return mapping;
  mappingRequest ??= (async () => {
    if (!mapping) {
      const snapshot = await loadMetadataSnapshot('anime:mappings:v3');
      if (snapshot && hydrateMappings(snapshot.data)) {
        mappingEtag = snapshot.etag || '';
        const now = Date.now();
        if (snapshot.updatedAt <= now && snapshot.updatedAt + day > now) {
          mappingExpiry = snapshot.updatedAt + day;
          return mapping;
        }
      }
    }
    const response = await fetchMappingWithValidatedRedirects(mappingUrl, mapping ? mappingEtag : '');
    if (response.status === 304 && mapping) {
      await response.body?.cancel();
      mappingExpiry = Date.now() + day;
      return mapping;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Anime episode mappings are temporarily unavailable.');
    }
    const nextEtag = response.headers.get('etag') || '';
    const data = await readJsonWithLimit(response, 25 * 1024 * 1024);
    const hydrated = hydrateMappings(data);
    if (!hydrated) throw new Error('Anime episode mappings are invalid.');
    mappingEtag = nextEtag;
    mappingExpiry = Date.now() + day;
    void saveMetadataSnapshot(
      'anime:mappings:v3',
      Object.fromEntries([
        ...hydrated.tmdbEntries,
        ...hydrated.tvdbEntries,
        ...hydrated.anidbEntries,
        ...hydrated.tvdbMovieEntries,
      ]),
      mappingEtag,
    );
    return mapping;
  })().catch(async error => {
    if (!mapping) {
      const snapshot = (await loadMetadataSnapshot('anime:mappings:v3'))
        ?? (await loadMetadataSnapshot('anime:mappings:v2'))
        ?? (await loadMetadataSnapshot('anime:mappings:v1'));
      if (hydrateMappings(snapshot?.data)) {
        mappingEtag = snapshot.etag || '';
        mappingExpiry = Date.now() + 5 * 60_000;
        return mapping;
      }
      throw error;
    }
    mappingExpiry = Date.now() + 5 * 60_000;
    return mapping;
  }).finally(() => { mappingRequest = null; });
  return mappingRequest;
}

function range(value) {
  const match = rangePattern.exec(value);
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]) || Infinity;
  return end >= start ? { start, end } : null;
}

const compiledRefDescriptorPattern = /^(?:anidb:[1-9]\d*:R|tvdb_show:[1-9]\d*:s[1-9]\d*)$/;

function hasCompiledOneToOneReference(targets, sourceSpan) {
  if (!targets || typeof targets !== 'object') return false;
  for (const [descriptor, rules] of Object.entries(targets)) {
    if (!compiledRefDescriptorPattern.test(descriptor) || !rules || typeof rules !== 'object') continue;
    for (const [from, to] of Object.entries(rules)) {
      const refFrom = range(from);
      if (!refFrom || refFrom.start > sourceSpan.start || refFrom.end < sourceSpan.end) continue;
      const [intervals, ratio = '1'] = String(to).split('|');
      const parsedTargets = intervals.split(',').map(range);
      if (ratio !== '1' || parsedTargets.some(target => !target)) continue;
      const targetLen = parsedTargets.reduce((sum, target) => sum + (target.end - target.start + 1), 0);
      if (targetLen === refFrom.end - refFrom.start + 1) return true;
    }
  }
  return false;
}

function mapEpisodeRule(from, to, episode, { allowCompiled = false, targets = null } = {}) {
  const source = range(from);
  if (!source || episode < source.start || episode > source.end) return { matched: false, number: null };
  // Split or combined episodes may use a different cut. Only use one-to-one mappings unless corroborated.
  const [intervals, ratio = '1'] = String(to).split('|');
  const parsedTargets = intervals.split(',').map(range);
  if (allowCompiled && /^-[2-9]\d*$/.test(ratio)) {
    const factor = -Number(ratio);
    const sourceLen = source.end - source.start + 1;
    if (parsedTargets.length === 1 && parsedTargets[0]) {
      const targetLen = parsedTargets[0].end - parsedTargets[0].start + 1;
      if (Number.isFinite(sourceLen) && targetLen === sourceLen * factor && parsedTargets[0].start === 1
        && hasCompiledOneToOneReference(targets, source)) {
        return { matched: true, number: 1 + (episode - source.start) };
      }
    }
    return { matched: true, number: null };
  }
  if (ratio !== '1' || parsedTargets.some(target => !target)) return { matched: true, number: null };
  const lengths = parsedTargets.map(target => target.end - target.start + 1);
  if (lengths.reduce((sum, length) => sum + length, 0) !== source.end - source.start + 1) return { matched: true, number: null };
  let offset = episode - source.start;
  let index = 0;
  while (offset >= lengths[index]) offset -= lengths[index++];
  return { matched: true, number: parsedTargets[index].start + offset };
}

export function matchAnimeEpisode(targets, episode, prefix = 'anilist', { allowCompiled = false } = {}) {
  if (!targets) return null;
  const matches = new Map();
  const pattern = prefix === 'mal' ? malDescriptorPattern : anilistDescriptorPattern;
  for (const [descriptor, rules] of Object.entries(targets)) {
    const id = pattern.exec(descriptor)?.[1];
    if (!id) continue;
    for (const [from, to] of Object.entries(rules)) {
      const mapped = mapEpisodeRule(from, to, episode, { allowCompiled, targets });
      if (!mapped.matched) continue;
      if (mapped.number === null) return null;
      matches.set(`${id}/${mapped.number}`, { id: Number(id), episode: mapped.number });
    }
  }
  return matches.size === 1 ? matches.values().next().value : null;
}

function hasDirectPrefixRule(targets, episode, prefix) {
  if (!targets) return false;
  const pattern = prefix === 'mal' ? malDescriptorPattern : anilistDescriptorPattern;
  for (const [descriptor, rules] of Object.entries(targets)) {
    if (!pattern.test(descriptor) || !rules || typeof rules !== 'object') continue;
    for (const from of Object.keys(rules)) {
      const source = range(from);
      if (source && episode >= source.start && episode <= source.end) return true;
    }
  }
  return false;
}

function matchMapHopEpisode(targets, episode, hopMap, pattern, prefix = 'anilist', { allowCompiled = false } = {}) {
  if (!targets || !hopMap) return null;
  const matches = new Map();
  for (const [descriptor, rules] of Object.entries(targets)) {
    if (!pattern.test(descriptor) || !rules || typeof rules !== 'object') continue;
    const hopTargets = hopMap.get(descriptor);
    if (!hopTargets) continue;
    for (const [from, to] of Object.entries(rules)) {
      const mapped = mapEpisodeRule(from, to, episode);
      if (!mapped.matched) continue;
      if (mapped.number === null) return null;
      const hopped = matchAnimeEpisode(hopTargets, mapped.number, prefix, { allowCompiled });
      if (hopped) matches.set(`${hopped.id}/${hopped.episode}`, hopped);
    }
  }
  return matches.size === 1 ? matches.values().next().value : null;
}

function matchSecondaryHopEpisode(targets, episode, prefix = 'anilist', opts = {}) {
  return matchMapHopEpisode(targets, episode, tvdbMapping, tvdbSeasonPattern, prefix, opts)
    ?? matchMapHopEpisode(targets, episode, anidbMapping, anidbDescriptorPattern, prefix, opts)
    ?? matchMapHopEpisode(targets, episode, tvdbMovieMapping, tvdbMoviePattern, prefix, opts);
}

function matchResolvedAnimeEpisode(targets, episode, prefix = 'anilist', { allowCompiled = false } = {}) {
  const direct = matchAnimeEpisode(targets, episode, prefix, { allowCompiled });
  if (direct) return direct;
  if (hasDirectPrefixRule(targets, episode, prefix)) return null;
  return matchSecondaryHopEpisode(targets, episode, prefix, { allowCompiled });
}

function parseSinglePrefixRule(targetMap, prefixPattern) {
  if (!targetMap || typeof targetMap !== 'object') return null;
  const entries = Object.entries(targetMap).filter(([descriptor]) => prefixPattern.test(descriptor));
  if (entries.length !== 1) return null;
  const [descriptor, rules] = entries[0];
  if (!rules || typeof rules !== 'object') return null;
  const ruleEntries = Object.entries(rules);
  if (ruleEntries.length !== 1) return null;
  const [from, to] = ruleEntries[0];
  const src = range(from);
  const [intervals, ratio = '1'] = String(to).split('|');
  const dst = range(intervals);
  if (!src || !dst || ratio !== '1' || src.start !== 1 || dst.start !== 1) return null;
  if (!Number.isFinite(src.end) || !Number.isFinite(dst.end) || src.end !== dst.end) return null;
  const id = Number(descriptor.split(':')[1]);
  return Number.isSafeInteger(id) && id > 0 ? { id, end: src.end } : null;
}

function findReleasingTailInMap(targetMap, episode) {
  const anilist = parseSinglePrefixRule(targetMap, anilistDescriptorPattern);
  if (!anilist || episode <= anilist.end) return null;
  const mal = parseSinglePrefixRule(targetMap, malDescriptorPattern);
  return {
    anilistId: anilist.id,
    malId: mal && mal.end === anilist.end ? mal.id : null,
    episode,
  };
}

function findReleasingTailCandidate(targets, episode) {
  if (!targets || !Number.isSafeInteger(episode) || episode < 1) return null;
  const direct = findReleasingTailInMap(targets, episode);
  if (direct) return direct;
  if (hasDirectPrefixRule(targets, episode, 'anilist') || !tvdbMapping) return null;
  const candidates = new Map();
  for (const [descriptor, rules] of Object.entries(targets)) {
    if (!tvdbSeasonPattern.test(descriptor) || !rules || typeof rules !== 'object') continue;
    const tvdbTargets = tvdbMapping.get(descriptor);
    if (!tvdbTargets) continue;
    for (const [from, to] of Object.entries(rules)) {
      const mapped = mapEpisodeRule(from, to, episode);
      if (!mapped.matched || mapped.number === null) continue;
      const cand = findReleasingTailInMap(tvdbTargets, mapped.number);
      if (cand) candidates.set(`${cand.anilistId}/${cand.episode}`, cand);
    }
  }
  return candidates.size === 1 ? candidates.values().next().value : null;
}

async function anilistMediaStatus(anilistId) {
  return cacheMetadata(`anilist-status:v1:${anilistId}`, 30 * 60_000, async () => {
    const response = await fetchWithRetry('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'query($id:Int!) { Media(id:$id,type:ANIME) { id idMal status episodes nextAiringEpisode { episode } } }',
        variables: { id: anilistId },
      }),
    }, { timeoutMs: 4500, retries: 0, hostKey: 'anilist' });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw new Error('AniList status lookup is temporarily unavailable.');
    }
    const payload = await readJsonWithLimit(response, 256 * 1024);
    if (Array.isArray(payload?.errors) && payload.errors.length) {
      throw new Error('AniList status lookup returned an error.');
    }
    return payload?.data?.Media ?? null;
  });
}

async function resolveReleasingTailSource(targets, resolvedEp) {
  const candidate = findReleasingTailCandidate(targets, resolvedEp);
  if (!candidate) return null;
  const media = await anilistMediaStatus(candidate.anilistId).catch(() => null);
  if (media?.status !== 'RELEASING') return null;
  if (typeof media.episodes === 'number' && media.episodes > 0 && candidate.episode > media.episodes) return null;
  if (typeof media.nextAiringEpisode?.episode === 'number' && candidate.episode > media.nextAiringEpisode.episode) return null;
  return {
    anilistId: candidate.anilistId,
    malId: candidate.malId ?? media.idMal ?? null,
    episode: candidate.episode,
  };
}

function findCoveredMalId(targets, episode) {
  if (!targets) return null;
  const matched = new Set();
  for (const [descriptor, rules] of Object.entries(targets)) {
    const id = malDescriptorPattern.exec(descriptor)?.[1];
    if (!id || !rules || typeof rules !== 'object') continue;
    for (const from of Object.keys(rules)) {
      const source = range(from);
      if (source && episode >= source.start && episode <= source.end) matched.add(Number(id));
    }
  }
  return matched.size === 1 ? matched.values().next().value : null;
}

function measureSeasonRuleSpan(rules) {
  let minStart = Infinity;
  let maxEnd = 0;
  for (const from of Object.keys(rules)) {
    const parsed = range(from);
    if (!parsed) continue;
    if (parsed.start < minStart) minStart = parsed.start;
    if (parsed.end > maxEnd) maxEnd = parsed.end;
  }
  return Number.isFinite(minStart) && maxEnd >= minStart ? { start: minStart, end: maxEnd } : null;
}

function isValidVirtualSeasonSequence(best) {
  if (best[0].season !== 1 || best[0].start !== 1) return false;
  for (let i = 1; i < best.length; i++) {
    if (best[i].season !== best[i - 1].season + 1) return false;
    if (best[i].start <= best[i - 1].start) return false;
    if (Number.isFinite(best[i - 1].end) && best[i].start <= best[i - 1].end) return false;
  }
  return true;
}

export function virtualSeasonsFromTargets(targets = {}) {
  if (!targets || typeof targets !== 'object') return null;
  const byTvdb = new Map();
  for (const [descriptor, rules] of Object.entries(targets)) {
    const match = tvdbSeasonPattern.exec(descriptor);
    if (!match || !rules || typeof rules !== 'object') continue;
    const span = measureSeasonRuleSpan(rules);
    if (!span) continue;
    let list = byTvdb.get(match[1]);
    if (!list) {
      list = [];
      byTvdb.set(match[1], list);
    }
    list.push({ season: Number(match[2]), ...span });
  }
  let best = null;
  for (const list of byTvdb.values()) {
    if (!best || list.length > best.length) best = list;
  }
  if (!best || best.length < 2) return null;
  best.sort((a, b) => a.season - b.season);
  if (!isValidVirtualSeasonSequence(best)) return null;
  return best.map((entry, index) => ({
    season: entry.season,
    start: entry.start,
    end: index < best.length - 1 ? best[index + 1].start - 1 : Infinity,
  }));
}

export async function animeVirtualSeasonPlan(id) {
  const s1Targets = (await animeMappings()).get(`tmdb_show:${id}:s1`);
  return virtualSeasonsFromTargets(s1Targets);
}

export function sliceVirtualSeason(rawS1Data, vSeason) {
  const episodes = (rawS1Data?.episodes ?? [])
    .filter(ep => Number.isSafeInteger(ep?.episode_number) && ep.episode_number >= vSeason.start && ep.episode_number <= vSeason.end)
    .map(ep => ({
      ...ep,
      source_season_number: ep.source_season_number ?? ep.season_number ?? 1,
      source_episode_number: ep.source_episode_number ?? ep.episode_number,
      season_number: vSeason.season,
      episode_number: ep.episode_number - vSeason.start + 1,
    }));
  return {
    ...rawS1Data,
    season_number: vSeason.season,
    name: `Season ${vSeason.season}`,
    overview: vSeason.season === 1 ? (rawS1Data?.overview ?? '') : '',
    air_date: episodes[0]?.air_date ?? null,
    episodes,
  };
}

export function applyVirtualAnimeSeasons(details, rawS1Data, vSeasons) {
  if (!details || !Array.isArray(rawS1Data?.episodes) || !Array.isArray(vSeasons) || vSeasons.length < 2) {
    return { details, virtualSeasons: null };
  }
  const regular = (details.seasons ?? []).filter(entry => entry.season_number > 0);
  if (regular.length !== 1 || regular[0].season_number !== 1) {
    return { details, virtualSeasons: null };
  }
  const baseS1 = regular[0];
  const populated = [];
  for (const vSeason of vSeasons) {
    const sliced = sliceVirtualSeason(rawS1Data, vSeason);
    if (!sliced.episodes.length) continue;
    populated.push({ vSeason, sliced });
  }
  if (populated.length < 2) return { details, virtualSeasons: null };

  const remapEpisode = ep => {
    if (ep?.season_number !== 1 || !Number.isSafeInteger(ep.episode_number)) return ep;
    const owner = populated.find(({ vSeason }) => ep.episode_number >= vSeason.start && ep.episode_number <= vSeason.end);
    if (!owner) return ep;
    return {
      ...ep,
      season_number: owner.vSeason.season,
      episode_number: ep.episode_number - owner.vSeason.start + 1,
    };
  };

  const specials = (details.seasons ?? []).filter(entry => entry.season_number === 0);
  const virtualSeasonEntries = populated.map(({ vSeason, sliced }) => ({
    ...baseS1,
    virtual: true,
    id: baseS1.id ? baseS1.id * 100 + vSeason.season : vSeason.season,
    season_number: vSeason.season,
    name: `Season ${vSeason.season}`,
    episode_count: sliced.episodes.length,
    air_date: sliced.air_date,
    overview: vSeason.season === 1 ? (baseS1.overview ?? '') : '',
  }));

  return {
    details: {
      ...details,
      number_of_seasons: virtualSeasonEntries.length,
      seasons: [...specials, ...virtualSeasonEntries],
      last_episode_to_air: remapEpisode(details.last_episode_to_air),
      next_episode_to_air: remapEpisode(details.next_episode_to_air),
    },
    virtualSeasons: populated,
  };
}

function measureTargetsMaxEpisode(targets) {
  if (!targets || typeof targets !== 'object') return null;
  let maxEnd = 0;
  for (const rules of Object.values(targets)) {
    if (!rules || typeof rules !== 'object') continue;
    const span = measureSeasonRuleSpan(rules);
    if (!span) continue;
    if (!Number.isFinite(span.end)) return null;
    if (span.end > maxEnd) maxEnd = span.end;
  }
  return maxEnd > 0 ? maxEnd : null;
}

function seasonsAlignWithTvdb(mappings, id, tvdbId, season, seasons) {
  const tmdbCounts = new Map();
  for (const entry of seasons) {
    if (Number.isSafeInteger(entry?.season_number) && entry.season_number > 0) {
      tmdbCounts.set(entry.season_number, entry.episode_count);
    }
  }
  if (!tmdbCounts.has(season)) return false;
  for (let k = 1; k < season; k++) {
    if (mappings.has(`tmdb_show:${id}:s${k}`)) continue;
    const tmdbCount = tmdbCounts.get(k);
    const priorTvdb = tvdbMapping?.get(`tvdb_show:${tvdbId}:s${k}`);
    if (tmdbCount > 0 && priorTvdb) {
      const tvdbMax = measureTargetsMaxEpisode(priorTvdb);
      if (tvdbMax !== null && tvdbMax !== tmdbCount) return false;
    }
  }
  return true;
}

function resolveTvdbFallbackTargets(mappings, id, season, options = {}) {
  if (!Number.isSafeInteger(season) || season < 1 || !tvdbMapping) return undefined;
  const inferred = tvdbByTmdbShow?.get(String(id)) ?? null;
  const explicitNum = Number(options?.tvdbId);
  const explicit = Number.isSafeInteger(explicitNum) && explicitNum > 0 ? String(explicitNum) : null;
  if (inferred && explicit && inferred !== explicit) return undefined;
  const tvdbId = inferred ?? explicit;
  if (!tvdbId) return undefined;
  const tvdbTargets = tvdbMapping.get(`tvdb_show:${tvdbId}:s${season}`);
  if (!tvdbTargets) return undefined;
  const tmdbPrefix = `tmdb_show:${id}:`;
  const expectedKey = `${tmdbPrefix}s${season}`;
  if (Object.keys(tvdbTargets).some(key => key.startsWith(tmdbPrefix) && key !== expectedKey)) {
    return undefined;
  }
  if (Array.isArray(options?.seasons) && options.seasons.length > 0) {
    if (!seasonsAlignWithTvdb(mappings, id, tvdbId, season, options.seasons)) return undefined;
  } else if (!inferred) {
    return undefined;
  }
  return tvdbTargets;
}

function isVirtualSeasonEligible(id, options = {}) {
  if (Array.isArray(options?.seasons) && options.seasons.length > 0) {
    const regular = options.seasons.filter(entry => Number.isSafeInteger(entry?.season_number) && entry.season_number > 0);
    return regular.length > 0 && (regular.every(entry => entry.virtual === true)
      || (regular.length === 1 && regular[0].season_number === 1));
  }
  const showSeasons = mappingByTmdbShow?.get(String(id)) || [];
  return !showSeasons.some(seasonNum => seasonNum > 1);
}

function resolveSeasonMapping(mappings, type, id, season, episode, options = {}) {
  episode = Number(episode);
  if (type !== 'tv') return { targets: mappings.get(`tmdb_movie:${id}`), episode };
  const seasonNum = Number(season);
  if (!Number.isSafeInteger(seasonNum) || seasonNum < 0) return { targets: undefined, episode };
  const direct = mappings.get(`tmdb_show:${id}:s${seasonNum}`);
  if (direct) return { targets: direct, episode };
  const s1Targets = mappings.get(`tmdb_show:${id}:s1`);
  const vSeasons = isVirtualSeasonEligible(id, options) ? virtualSeasonsFromTargets(s1Targets) : null;
  if (vSeasons) {
    const vSeason = vSeasons.find(entry => entry.season === seasonNum);
    if (vSeason) {
      const absEpisode = vSeason.start + episode - 1;
      return absEpisode <= vSeason.end ? { targets: s1Targets, episode: absEpisode } : { targets: undefined, episode };
    }
    if (Array.isArray(options?.seasons) && options.seasons.length > 0) {
      return { targets: undefined, episode };
    }
  }
  const fallback = resolveTvdbFallbackTargets(mappings, id, seasonNum, options);
  if (fallback) return { targets: fallback, episode };
  return { targets: undefined, episode };
}

export async function animeVirtualEpisodeCoords(id, season, episode, options = {}) {
  const mappings = await animeMappings().catch(() => null);
  if (!mappings) return null;
  const seasonNum = Number(season);
  const episodeNum = Number(episode);
  if (!Number.isSafeInteger(seasonNum) || seasonNum < 2 || !Number.isSafeInteger(episodeNum) || episodeNum < 1) return null;
  if (mappings.get(`tmdb_show:${id}:s${seasonNum}`)) return null;
  if (!isVirtualSeasonEligible(id, options)) return null;
  const vSeasons = virtualSeasonsFromTargets(mappings.get(`tmdb_show:${id}:s1`));
  const vSeason = vSeasons?.find(entry => entry.season === seasonNum);
  if (!vSeason) return null;
  const absEpisode = vSeason.start + episodeNum - 1;
  return absEpisode <= vSeason.end ? { season: 1, episode: absEpisode } : null;
}

export async function animeSource(type, id, season, episode, options) {
  const { targets, episode: resolvedEp } = resolveSeasonMapping(await animeMappings(), type, id, season, episode, options);
  return matchResolvedAnimeEpisode(targets, resolvedEp);
}

export async function animeStreamSource(type, id, season, episode, options) {
  const { targets, episode: resolvedEp } = resolveSeasonMapping(await animeMappings(), type, id, season, episode, options);
  const anilist = matchResolvedAnimeEpisode(targets, resolvedEp, 'anilist', { allowCompiled: true });
  if (anilist) return { ...anilist, idType: 'anilist' };
  const mal = matchResolvedAnimeEpisode(targets, resolvedEp, 'mal', { allowCompiled: true });
  if (mal) return { ...mal, idType: 'mal' };
  if (type === 'tv' && !hasDirectPrefixRule(targets, resolvedEp, 'anilist')) {
    const tail = await resolveReleasingTailSource(targets, resolvedEp);
    if (tail) return { id: tail.anilistId, episode: tail.episode, idType: 'anilist' };
  }
  return null;
}

export async function animeMalSource(type, id, season, episode, options) {
  const { targets, episode: resolvedEp } = resolveSeasonMapping(await animeMappings(), type, id, season, episode, options);
  const mal = matchResolvedAnimeEpisode(targets, resolvedEp, 'mal', { allowCompiled: true });
  if (mal) return { malId: mal.id, episode: mal.episode };
  const anilist = matchResolvedAnimeEpisode(targets, resolvedEp, 'anilist', { allowCompiled: true });
  if (!anilist) {
    if (type === 'tv' && !hasDirectPrefixRule(targets, resolvedEp, 'mal')) {
      const tail = await resolveReleasingTailSource(targets, resolvedEp);
      if (tail?.malId) return { malId: tail.malId, episode: tail.episode };
    }
    return null;
  }
  const malId = await cacheMetadata(`anilist-mal:${anilist.id}`, value => (value ? 7 * 86400000 : 15 * 60_000), async () => {
    const response = await fetchWithRetry('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'query($id:Int!) { Media(id:$id,type:ANIME) { idMal } }', variables: { id: anilist.id } }),
    }, { timeoutMs: 4500, retries: 0, hostKey: 'anilist' });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw new Error('AniList ID lookup is temporarily unavailable.');
    }
    const payload = await readJsonWithLimit(response, 256 * 1024);
    if (Array.isArray(payload?.errors) && payload.errors.length) {
      throw new Error('AniList ID lookup returned an error.');
    }
    return payload?.data?.Media?.idMal || null;
  }).catch(() => null);
  return malId ? { malId, episode: anilist.episode } : null;
}

export async function animeCatalogForMal(malId) {
  await animeMappings();
  const collect = descriptor => {
    const matches = catalogsByTarget.get(descriptor);
    if (!matches) return [];
    return (typeof matches === 'string' ? [matches] : [...matches]).map(catalog => {
      const [type, id] = catalog.split('/');
      return { type, id: Number(id) };
    });
  };
  const direct = collect(`mal:${malId}`);
  if (direct.length) return direct;
  const anilistId = await cacheMetadata(`mal-anilist:${malId}`, value => (value ? 7 * 86400000 : 15 * 60_000), async () => {
    const response = await fetchWithRetry('https://graphql.anilist.co', {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'query($id:Int!) { Media(idMal:$id,type:ANIME) { id } }', variables: { id: malId } }),
    }, { timeoutMs: 6000, retries: 0, hostKey: 'anilist' });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Anime ID matching is temporarily unavailable.');
    }
    const payload = await readJsonWithLimit(response, 256 * 1024);
    if (Array.isArray(payload?.errors) && payload.errors.length) {
      throw new Error('Anime ID matching returned an error.');
    }
    return payload?.data?.Media?.id ?? null;
  });
  return anilistId ? collect(`anilist:${anilistId}`) : [];
}

export async function animeCatalogTitles(ids) {
  await animeMappings();
  const matches = new Map();
  if (!mappingByAnilist) return matches;
  for (const id of ids) {
    if (mappingByAnilist.has(id)) matches.set(id, mappingByAnilist.get(id));
  }
  return matches;
}

function utcDate(seconds) {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

async function fetchAnilistSchedulePage(id, page) {
  const response = await fetchWithRetry('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    redirect: 'error',
    body: JSON.stringify({ query: airingScheduleQuery, variables: { id, page } }),
  }, { timeoutMs: 5500, retries: 0, hostKey: 'anilist' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('AniList schedule is unavailable.');
  }
  return (await readJsonWithLimit(response, 1024 * 1024)).data?.Media?.airingSchedule ?? null;
}

async function anilistAiringSchedule(id) {
  return cacheMetadata(`anilist-schedule:${id}`, scheduleTtl, async () => {
    const first = await fetchAnilistSchedulePage(id, 1);
    const episodes = {};
    const collect = page => {
      for (const node of page?.nodes || []) {
        if (Number.isSafeInteger(node?.episode) && node.episode > 0 && Number.isSafeInteger(node?.airingAt) && node.airingAt > 0) {
          episodes[node.episode] = node.airingAt;
        }
      }
    };
    collect(first);
    const lastPage = Number(first?.pageInfo?.lastPage) || 1;
    if (lastPage > 1) {
      const extraPages = lastPage > 2 ? [lastPage - 1, lastPage] : [lastPage];
      const pages = await Promise.all(extraPages.map(page => fetchAnilistSchedulePage(id, page).catch(() => null)));
      for (const page of pages) collect(page);
    }
    return { episodes };
  });
}

export function applyAnimeSeasonSchedule(seasonData, targets, schedules = {}, episodeOffset = 0) {
  if (!Array.isArray(seasonData?.episodes) || !targets) {
    return { season: seasonData, changed: false, airingAt: new Map() };
  }
  let changed = false;
  const airingAt = new Map();
  const episodes = seasonData.episodes.map(episode => {
    if (!Number.isSafeInteger(episode?.episode_number) || episode.episode_number < 1) return episode;
    const match = matchResolvedAnimeEpisode(targets, episode.episode_number + episodeOffset);
    const at = match ? schedules[match.id]?.[match.episode] : undefined;
    if (!Number.isSafeInteger(at) || at <= 0) return episode;
    airingAt.set(episode.episode_number, at);
    const aniDate = utcDate(at);
    if (!episode.air_date || aniDate < episode.air_date) {
      changed = true;
      return { ...episode, air_date: aniDate };
    }
    return episode;
  });
  return { season: changed ? { ...seasonData, episodes } : seasonData, changed, airingAt };
}

function addUtcDays(isoDate, days) {
  const ms = Date.parse(isoDate);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + days * day).toISOString().slice(0, 10);
}

function resolveScheduledDubTiming(sched, relEp, nowMs, today) {
  if (relEp === sched.episodeNumber) {
    const dubAirDate = sched.episodeDate.slice(0, 10);
    const parsedMs = Date.parse(sched.episodeDate);
    const dubAired = Number.isFinite(parsedMs) ? parsedMs <= nowMs : dubAirDate <= today;
    return { dubAirDate, dubAired, dubEstimated: false };
  }
  if (relEp > sched.episodeNumber) {
    const dubAirDate = addUtcDays(sched.episodeDate, 7 * (relEp - sched.episodeNumber)) ?? undefined;
    return { dubAirDate, dubAired: Boolean(dubAirDate && dubAirDate <= today), dubEstimated: Boolean(dubAirDate) };
  }
  return { dubAirDate: undefined, dubAired: true, dubEstimated: false };
}

function resolveDubTiming({ airedAt, sched, relEp, inDubbed, inIncomplete, feedMap, episodeAirDate, nowMs, today }) {
  if (airedAt) {
    const dubAirDate = airedAt.slice(0, 10);
    const parsedMs = Date.parse(airedAt);
    const dubAired = Number.isFinite(parsedMs) ? parsedMs <= nowMs : dubAirDate <= today;
    return { dubAirDate, dubAired, dubEstimated: false };
  }
  if (sched) return resolveScheduledDubTiming(sched, relEp, nowMs, today);
  if (inDubbed && !inIncomplete) return { dubAirDate: undefined, dubAired: !episodeAirDate || episodeAirDate <= today, dubEstimated: false };
  if (inIncomplete) return { dubAirDate: undefined, dubAired: false, dubEstimated: false };
  const maxFed = Math.max(...feedMap.keys());
  return { dubAirDate: undefined, dubAired: relEp <= maxFed, dubEstimated: false };
}

export function applyAnimeDubSchedule(seasonData, targets, { dubInfo, dubSchedules }, { episodeOffset = 0, now = new Date() } = {}) {
  if (!Array.isArray(seasonData?.episodes) || !targets) {
    return { season: seasonData, dubAvailable: false, nextDubEpisode: null };
  }
  const today = now.toISOString().slice(0, 10);
  const nowMs = now.getTime();
  const dubbedSet = dubInfo?.dubbed ?? new Set();
  const incompleteSet = dubInfo?.incomplete ?? new Set();
  const feedByAnilist = dubSchedules?.feedByAnilist ?? new Map();
  const feedByMal = dubSchedules?.feedByMal ?? new Map();
  const schedByAnilist = dubSchedules?.schedByAnilist ?? new Map();
  const schedByMal = dubSchedules?.schedByMal ?? new Map();

  let dubAvailable = false;
  let nextDubEpisode = null;

  const episodes = seasonData.episodes.map(episode => {
    if (!Number.isSafeInteger(episode?.episode_number) || episode.episode_number < 1) return episode;
    const absEp = episode.episode_number + episodeOffset;
    const anilistMatch = matchResolvedAnimeEpisode(targets, absEp, 'anilist', { allowCompiled: true });
    const malMatch = matchResolvedAnimeEpisode(targets, absEp, 'mal', { allowCompiled: true });
    const coveredMalId = malMatch ? null : findCoveredMalId(targets, absEp);
    const relEp = anilistMatch?.episode ?? malMatch?.episode;
    const feedMap = (anilistMatch ? feedByAnilist.get(anilistMatch.id) : null)
      ?? (malMatch ? feedByMal.get(malMatch.id) : null);
    const sched = (anilistMatch ? schedByAnilist.get(anilistMatch.id) : null)
      ?? (malMatch ? schedByMal.get(malMatch.id) : null);
    const inDubbed = Boolean(
      (malMatch && dubbedSet.has(malMatch.id))
      || (coveredMalId && dubbedSet.has(coveredMalId) && !incompleteSet.has(coveredMalId)),
    );
    const inIncomplete = Boolean(malMatch && incompleteSet.has(malMatch.id));
    if (!relEp && !inDubbed) return episode;
    const airedAt = relEp ? feedMap?.get(relEp) : undefined;

    if (!airedAt && !sched && !inDubbed && !inIncomplete && !feedMap?.size) return episode;

    dubAvailable = true;
    const { dubAirDate, dubAired, dubEstimated } = resolveDubTiming({
      airedAt, sched, relEp, inDubbed, inIncomplete, feedMap, episodeAirDate: episode.air_date, nowMs, today,
    });

    if (!dubAired && dubAirDate && !nextDubEpisode) {
      nextDubEpisode = {
        season_number: episode.season_number,
        episode_number: episode.episode_number,
        name: episode.name,
        air_date: dubAirDate,
        estimated: dubEstimated,
      };
    }

    return {
      ...episode,
      dub_aired: dubAired,
      ...(dubAirDate ? { dub_air_date: dubAirDate } : {}),
      ...(dubEstimated ? { dub_estimated: true } : {}),
    };
  });

  if (!dubAvailable) return { season: seasonData, dubAvailable: false, nextDubEpisode: null };
  return {
    season: { ...seasonData, dub_available: true, episodes },
    dubAvailable: true,
    nextDubEpisode,
  };
}

function isNewerLastEpisode(prevLast, latestAired, seasonNumber) {
  if (!latestAired) return false;
  if (!prevLast || seasonNumber > prevLast.season_number) return true;
  if (seasonNumber !== prevLast.season_number) return false;
  if (latestAired.episode_number > prevLast.episode_number) return true;
  if (latestAired.episode_number !== prevLast.episode_number) return false;
  return !prevLast.air_date || Boolean(latestAired.air_date && latestAired.air_date < prevLast.air_date);
}

function shouldUpdateLastAirDate(updated, prevLast, latestAired, seasonNumber) {
  if (!latestAired.air_date) return false;
  if (!updated.last_air_date || latestAired.air_date > updated.last_air_date) return true;
  return prevLast?.season_number === seasonNumber && prevLast?.episode_number === latestAired.episode_number;
}

export function applyAnimeDetailsSchedule(details, seasonNumber, seasonResult, now = new Date()) {
  if (!details || !seasonResult?.airingAt?.size || !Array.isArray(seasonResult.season?.episodes)) return details;
  const today = now.toISOString().slice(0, 10);
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const episodes = [...seasonResult.season.episodes]
    .filter(episode => Number.isSafeInteger(episode?.episode_number) && episode.episode_number > 0)
    .sort((a, b) => a.episode_number - b.episode_number);
  if (!episodes.length) return details;

  const hasAired = episode => {
    const at = seasonResult.airingAt?.get(episode.episode_number);
    if (Number.isSafeInteger(at) && at > 0 && at <= nowSeconds) return true;
    return Boolean(episode.air_date && episode.air_date < today)
      || (Boolean(episode.air_date && episode.air_date === today) && !(Number.isSafeInteger(at) && at > nowSeconds));
  };
  const aired = episodes.filter(hasAired);
  const latestAired = aired.at(-1) ?? null;
  const nextUpcoming = episodes.find(episode => !hasAired(episode)) ?? null;
  const updated = { ...details };

  const prevLast = details.last_episode_to_air;
  if (isNewerLastEpisode(prevLast, latestAired, seasonNumber)) {
    updated.last_episode_to_air = latestAired;
    if (shouldUpdateLastAirDate(updated, prevLast, latestAired, seasonNumber)) {
      updated.last_air_date = latestAired.air_date;
    }
  }

  if (!details.next_episode_to_air || details.next_episode_to_air.season_number === seasonNumber) {
    updated.next_episode_to_air = nextUpcoming;
  }

  const firstDate = episodes[0]?.air_date;
  if (firstDate && Array.isArray(details.seasons)) {
    updated.seasons = details.seasons.map(entry => (
      entry.season_number === seasonNumber && (!entry.air_date || firstDate < entry.air_date)
        ? { ...entry, air_date: firstDate }
        : entry
    ));
  }
  if (seasonNumber === 1 && firstDate && (!updated.first_air_date || firstDate < updated.first_air_date)) {
    updated.first_air_date = firstDate;
  }
  return updated;
}

async function resolveAnimeSeasonSchedule(id, season, seasonData, now = new Date(), { sourceSeason = season, episodeOffset = 0, tvdbId = undefined, seasons = undefined } = {}) {
  if (!Number.isSafeInteger(season) || season < 1 || !Array.isArray(seasonData?.episodes) || !seasonData.episodes.length) {
    return { season: seasonData, changed: false, airingAt: new Map() };
  }
  const today = now.toISOString().slice(0, 10);
  if (!seasonData.episodes.some(episode => !episode.air_date || episode.air_date >= today)) {
    return { season: seasonData, changed: false, airingAt: new Map() };
  }
  const mappings = await animeMappings();
  const targets = mappings.get(`tmdb_show:${id}:s${sourceSeason}`)
    ?? (episodeOffset === 0 ? resolveTvdbFallbackTargets(mappings, id, sourceSeason, { tvdbId, seasons }) : undefined);
  if (!targets) return { season: seasonData, changed: false, airingAt: new Map() };
  const anilistIds = new Set();
  for (const episode of seasonData.episodes) {
    const match = matchResolvedAnimeEpisode(targets, episode.episode_number + episodeOffset);
    if (match) anilistIds.add(match.id);
  }
  if (!anilistIds.size) return { season: seasonData, changed: false, airingAt: new Map() };
  const entries = await Promise.all([...anilistIds].map(async anilistId => {
    const data = await anilistAiringSchedule(anilistId).catch(() => null);
    return [anilistId, data?.episodes ?? null];
  }));
  const schedules = Object.fromEntries(entries.filter(([, value]) => value));
  if (!Object.keys(schedules).length) return { season: seasonData, changed: false, airingAt: new Map() };
  return applyAnimeSeasonSchedule(seasonData, targets, schedules, episodeOffset);
}

export async function enrichAnimeSeason(id, season, seasonData, now = new Date(), { sourceSeason = season, episodeOffset = 0, tvdbId = undefined, seasons = undefined } = {}) {
  const [subResult, mappings, dubInfo, dubSchedules] = await Promise.all([
    resolveAnimeSeasonSchedule(id, season, seasonData, now, { sourceSeason, episodeOffset, tvdbId, seasons }),
    animeMappings().catch(() => null),
    animeDubInfo().catch(() => ({ dubbed: new Set(), incomplete: new Set() })),
    animeDubSchedules().catch(() => ({ feedByAnilist: new Map(), feedByMal: new Map(), schedByAnilist: new Map(), schedByMal: new Map() })),
  ]);
  const targets = mappings?.get(`tmdb_show:${id}:s${sourceSeason}`)
    ?? (mappings && episodeOffset === 0 ? resolveTvdbFallbackTargets(mappings, id, sourceSeason, { tvdbId, seasons }) : undefined);
  if (!targets) return subResult.season;
  return applyAnimeDubSchedule(subResult.season, targets, { dubInfo, dubSchedules }, { episodeOffset, now }).season;
}

const emnexOrigin = 'https://api.emnexanime.site';
const emnexServerPattern = /^[A-Za-z0-9._-]{1,32}$/;
const maxEmnexQueue = 16;
let emnexQueue = Promise.resolve();
let emnexQueueDepth = 0;
let lastEmnexAt = 0;

function emnexApiKey() {
  return process.env.EMNEX_API_KEY?.trim() || '';
}

export function hasEmnexKey() {
  return Boolean(emnexApiKey());
}

function fetchEmnex(url, key, timeoutMs = 12_000) {
  if (isCircuitOpen('emnex')) {
    return Promise.reject(Object.assign(new Error('EmnexAnime is temporarily unavailable.'), { upstreamStatus: 503, circuitOpen: true }));
  }
  if (emnexQueueDepth >= maxEmnexQueue) {
    return Promise.reject(Object.assign(new Error('EmnexAnime queue is busy.'), { upstreamStatus: 503 }));
  }
  emnexQueueDepth++;
  const run = async () => {
    const wait = Math.max(0, 550 - (Date.now() - lastEmnexAt));
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastEmnexAt = Date.now();
    return fetchWithRetry(url, {
      headers: { 'x-api-key': key, accept: 'application/json' },
      redirect: 'error',
    }, { timeoutMs, retries: 1, baseDelayMs: 1100, hostKey: 'emnex' });
  };
  const next = emnexQueue.then(run, run).finally(() => { emnexQueueDepth = Math.max(0, emnexQueueDepth - 1); });
  emnexQueue = next.then(() => undefined, () => undefined);
  return next;
}

function sanitizeEmnexUrl(raw) {
  if (typeof raw !== 'string') return null;
  const parsed = URL.parse(raw);
  if (parsed?.origin !== emnexOrigin || parsed.username || parsed.password) return null;
  return parsed.href;
}

function sanitizeTimingRange(rangeObj) {
  const start = Number(rangeObj?.start);
  const end = Number(rangeObj?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start + 1) return null;
  return { start, end };
}

function normalizeServerStreamType(value) {
  if (value === 'dub') return 'dub';
  if (value === 'sub') return 'sub';
  return '';
}

function chargeEmnexBudget(clientIp) {
  if (!clientIp) return;
  const budget = consumeProviderBudget('emnex', clientIp, { dailyGlobal: 1500, dailyPerIp: 120 });
  if (!budget.allowed) {
    throw Object.assign(new Error('Daily anime stream lookup quota reached. Try again later.'), { statusCode: 429 });
  }
}

export async function emnexServers(animeId, episode, idType = 'anilist', refresh = false, { clientIp = '' } = {}) {
  const key = emnexApiKey();
  if (!key) throw Object.assign(new Error('EmnexAnime is not configured.'), { statusCode: 503 });
  const kind = idType === 'mal' ? 'mal' : 'anilist';
  const pathPrefix = kind === 'mal' ? '/api/servers/mal' : '/api/servers';
  return cacheMetadata(`emnex-servers:v1:${kind}:${animeId}:${episode}`, 6 * 3_600_000, async () => {
    chargeEmnexBudget(clientIp);
    const response = await fetchEmnex(`${emnexOrigin}${pathPrefix}/${animeId}/${episode}`, key, 10_000);
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error('EmnexAnime servers are unavailable.'), { upstreamStatus: response.status });
    }
    const data = await readJsonWithLimit(response, 256 * 1024);
    const list = Array.isArray(data?.servers) ? data.servers : [];
    const seen = new Set();
    const servers = [];
    for (const entry of list) {
      const provider = typeof entry?.provider === 'string' ? entry.provider.trim() : '';
      const type = normalizeServerStreamType(entry?.type);
      if (!provider || !emnexServerPattern.test(provider) || !type) continue;
      const dedupeKey = `${provider}:${type}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      servers.push({ provider, type });
    }
    return { servers };
  }, refresh);
}

export async function emnexStream(animeId, episode, { type = 'sub', provider = '', refresh = false, idType = 'anilist', clientIp = '' } = {}) {
  const key = emnexApiKey();
  if (!key) throw Object.assign(new Error('EmnexAnime is not configured.'), { statusCode: 503 });
  const kind = idType === 'mal' ? 'mal' : 'anilist';
  const pathPrefix = kind === 'mal' ? '/api/sources/mal' : '/api/sources';
  const normalizedType = type === 'dub' ? 'dub' : 'sub';
  const normalizedProvider = typeof provider === 'string' && emnexServerPattern.test(provider.trim()) ? provider.trim() : '';
  const cacheKey = `emnex-source:v1:${kind}:${animeId}:${episode}:${normalizedType}:${normalizedProvider}`;
  return cacheMetadata(cacheKey, 15 * 60_000, async () => {
    chargeEmnexBudget(clientIp);
    const url = new URL(`${pathPrefix}/${animeId}/${episode}`, emnexOrigin);
    url.searchParams.set('type', normalizedType);
    if (normalizedProvider) url.searchParams.set('provider', normalizedProvider);
    const response = await fetchEmnex(url, key, 12_000);
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error('EmnexAnime stream is unavailable.'), { upstreamStatus: response.status });
    }
    const data = await readJsonWithLimit(response, 512 * 1024);
    const hls = sanitizeEmnexUrl(data?.hls);
    if (!hls) {
      throw Object.assign(new Error('EmnexAnime did not return a playable stream.'), { upstreamStatus: 404 });
    }
    const rawSubs = Array.isArray(data?.subtitles) ? data.subtitles : [];
    const seenSubs = new Set();
    const subtitles = [];
    for (const entry of rawSubs) {
      const subUrl = sanitizeEmnexUrl(entry?.url);
      const lang = typeof entry?.lang === 'string' ? entry.lang.trim().slice(0, 80) : '';
      if (!subUrl || !lang || seenSubs.has(subUrl)) continue;
      seenSubs.add(subUrl);
      subtitles.push({ lang, url: subUrl, default: Boolean(entry?.default) });
    }
    return {
      provider: typeof data?.provider === 'string' && data.provider.trim() ? data.provider.trim().slice(0, 32) : (normalizedProvider || 'EmnexAnime'),
      type: data?.type === 'dub' ? 'dub' : normalizedType,
      hls,
      subtitles,
      intro: sanitizeTimingRange(data?.intro),
      outro: sanitizeTimingRange(data?.outro),
    };
  }, refresh);
}

export async function emnexEpisode(animeId, episode, { type = 'sub', provider = '', refresh = false, idType = 'anilist', clientIp = '' } = {}) {
  const requestedType = type === 'dub' ? 'dub' : 'sub';
  const serverInfo = await emnexServers(animeId, episode, idType, refresh, { clientIp }).catch(error => {
    if (error?.statusCode === 429) throw error;
    return null;
  });
  const servers = serverInfo?.servers ?? [];
  const hasSub = servers.length ? servers.some(entry => entry.type === 'sub') : true;
  const hasDub = servers.length ? servers.some(entry => entry.type === 'dub') : true;
  let effectiveType = requestedType;
  let fallbackFrom = null;
  let effectiveProvider = '';
  if (servers.length) {
    if (requestedType === 'dub' && !hasDub && hasSub) {
      effectiveType = 'sub';
      fallbackFrom = 'dub';
    } else if (requestedType === 'sub' && !hasSub && hasDub) {
      effectiveType = 'dub';
      fallbackFrom = 'sub';
    } else if (provider && servers.some(entry => entry.provider === provider && entry.type === effectiveType)) {
      effectiveProvider = provider;
    }
  }
  const stream = await emnexStream(animeId, episode, {
    type: effectiveType,
    provider: effectiveProvider,
    refresh,
    idType,
    clientIp,
  });
  return {
    ...stream,
    servers,
    availableTypes: {
      sub: hasSub || stream.type === 'sub',
      dub: hasDub || stream.type === 'dub',
    },
    ...(fallbackFrom ? { fallbackFrom } : {}),
  };
}

function mapDubEpisodeToTmdb(epRules, episodeNumber) {
  for (const [from, to] of Object.entries(epRules)) {
    const source = range(from);
    if (!source) continue;
    const [intervals, ratio = '1'] = String(to).split('|');
    const targetRanges = intervals.split(',').map(range);
    if (ratio !== '1' || targetRanges.some(t => !t)) continue;
    let cursor = 0;
    for (const tr of targetRanges) {
      if (episodeNumber >= tr.start && episodeNumber <= tr.end) {
        const mapped = source.start + cursor + (episodeNumber - tr.start);
        return mapped <= source.end ? mapped : null;
      }
      cursor += tr.end - tr.start + 1;
    }
  }
  return null;
}

function resolveDubTargetCoords(mappedTmdbEp, fallbackEp, seasonNum, virtualSeasons) {
  if (mappedTmdbEp == null) return { season_number: seasonNum, episode_number: fallbackEp };
  if (virtualSeasons && seasonNum === 1) {
    const owner = virtualSeasons.find(v => mappedTmdbEp >= v.vSeason.start && mappedTmdbEp <= v.vSeason.end);
    if (owner) {
      return { season_number: owner.vSeason.season, episode_number: mappedTmdbEp - owner.vSeason.start + 1 };
    }
  }
  return { season_number: seasonNum, episode_number: mappedTmdbEp };
}

function hasDubEvidence(anilistId, malId, dubInfo, dubSchedules) {
  if (malId && (dubInfo.dubbed.has(malId) || dubInfo.incomplete.has(malId))) return true;
  if (anilistId && (dubSchedules.feedByAnilist.has(anilistId) || dubSchedules.schedByAnilist.has(anilistId))) return true;
  return Boolean(malId && (dubSchedules.feedByMal.has(malId) || dubSchedules.schedByMal.has(malId)));
}

function scanSeasonTargetsForDub(targets, seasonNum, dubInfo, dubSchedules, virtualSeasons, today, state) {
  if (!targets) return;
  for (const [descriptor, epRules] of Object.entries(targets)) {
    const anilistId = Number(anilistDescriptorPattern.exec(descriptor)?.[1]);
    const malId = Number(malDescriptorPattern.exec(descriptor)?.[1]);
    if (hasDubEvidence(anilistId, malId, dubInfo, dubSchedules)) state.showHasDub = true;
    const sched = (anilistId && dubSchedules.schedByAnilist.get(anilistId)) || (malId && dubSchedules.schedByMal.get(malId));
    if (!sched || !epRules || typeof epRules !== 'object') continue;
    state.showHasDub = true;
    const airDate = sched.episodeDate.slice(0, 10);
    if (airDate < today) continue;
    const mappedTmdbEp = mapDubEpisodeToTmdb(epRules, sched.episodeNumber);
    if (mappedTmdbEp == null) continue;
    const coords = resolveDubTargetCoords(mappedTmdbEp, sched.episodeNumber, seasonNum, virtualSeasons);
    if (!state.nextDubEpisode || airDate < state.nextDubEpisode.air_date) {
      state.nextDubEpisode = { ...coords, air_date: airDate };
    }
  }
}

function scanShowDubSummary(id, details, mappings, dubInfo, dubSchedules, virtualSeasons, today) {
  const state = { showHasDub: false, nextDubEpisode: null };
  const seasonList = Array.isArray(details?.seasons)
    ? details.seasons.filter(entry => Number.isSafeInteger(entry?.season_number) && entry.season_number > 0)
    : [];
  if (seasonList.length && mappings) {
    const seenSeasons = new Set();
    for (const entry of seasonList) {
      if (seenSeasons.has(entry.season_number)) continue;
      seenSeasons.add(entry.season_number);
      const targets = mappings.get(`tmdb_show:${id}:s${entry.season_number}`)
        ?? resolveTvdbFallbackTargets(mappings, id, entry.season_number, {
          tvdbId: details?.external_ids?.tvdb_id,
          seasons: details?.seasons,
        });
      if (targets) scanSeasonTargetsForDub(targets, entry.season_number, dubInfo, dubSchedules, virtualSeasons, today, state);
    }
  } else {
    const showSeasons = mappingByTmdbShow?.get(String(id)) || [];
    for (const seasonNum of showSeasons) {
      const targets = mappings.get(`tmdb_show:${id}:s${seasonNum}`);
      scanSeasonTargetsForDub(targets, seasonNum, dubInfo, dubSchedules, virtualSeasons, today, state);
    }
  }
  return state.showHasDub ? { available: true, next_episode_to_air: state.nextDubEpisode } : null;
}

async function maybeApplyVirtualSeasons(id, details, mappings, loadSeason) {
  const regularSeasons = (details.seasons ?? []).filter(entry => entry.season_number > 0);
  const s1Targets = mappings?.get(`tmdb_show:${id}:s1`);
  if (regularSeasons.length !== 1 || regularSeasons[0].season_number !== 1 || !s1Targets) {
    return { details, virtualSeasons: null };
  }
  const vPlan = virtualSeasonsFromTargets(s1Targets);
  if (!vPlan) return { details, virtualSeasons: null };
  const rawS1 = await loadSeason(1).catch(() => null);
  return rawS1 ? applyVirtualAnimeSeasons(details, rawS1, vPlan) : { details, virtualSeasons: null };
}

function selectActiveSeasonNumber(working, today) {
  const next = working.next_episode_to_air;
  if (next?.season_number > 0 && (!next.air_date || next.air_date >= today)) {
    return next.season_number;
  }
  return (working.seasons ?? [])
    .filter(entry => entry.season_number > 0 && entry.air_date && entry.air_date >= today)
    .sort((a, b) => a.air_date.localeCompare(b.air_date))[0]?.season_number;
}

async function applyActiveSeasonSchedule(id, working, virtualSeasons, mappings, loadSeason, now, today) {
  const seasonNumber = selectActiveSeasonNumber(working, today);
  if (!seasonNumber || !mappings) return working;
  const vMatch = virtualSeasons?.find(entry => entry.vSeason.season === seasonNumber);
  const sourceSeason = vMatch ? 1 : seasonNumber;
  const episodeOffset = vMatch ? vMatch.vSeason.start - 1 : 0;
  const targets = mappings.get(`tmdb_show:${id}:s${sourceSeason}`)
    ?? (episodeOffset === 0 ? resolveTvdbFallbackTargets(mappings, id, sourceSeason, {
      tvdbId: working?.external_ids?.tvdb_id,
      seasons: working?.seasons,
    }) : undefined);
  if (!targets) return working;
  const seasonData = vMatch ? vMatch.sliced : await loadSeason(seasonNumber).catch(() => null);
  if (!seasonData) return working;
  const seasonResult = await resolveAnimeSeasonSchedule(id, seasonNumber, seasonData, now, {
    sourceSeason,
    episodeOffset,
    tvdbId: working?.external_ids?.tvdb_id,
    seasons: working?.seasons,
  });
  return applyAnimeDetailsSchedule(working, seasonNumber, seasonResult, now);
}

export async function enrichAnimeDetails(id, details, loadSeason, now = new Date()) {
  if (!details) return details;
  const dubDataPromise = Promise.all([
    animeDubInfo().catch(() => ({ dubbed: new Set(), incomplete: new Set() })),
    animeDubSchedules().catch(() => ({ feedByAnilist: new Map(), feedByMal: new Map(), schedByAnilist: new Map(), schedByMal: new Map() })),
  ]);
  const mappings = await animeMappings().catch(() => null);
  const { details: withVirtual, virtualSeasons } = await maybeApplyVirtualSeasons(id, details, mappings, loadSeason);
  const today = now.toISOString().slice(0, 10);
  let working = await applyActiveSeasonSchedule(id, withVirtual, virtualSeasons, mappings, loadSeason, now, today);

  // Attach show-level dub availability & upcoming dub episode summary for DetailsPage.
  if (mappings) {
    const [dubInfo, dubSchedules] = await dubDataPromise;
    const animeDub = scanShowDubSummary(id, withVirtual, mappings, dubInfo, dubSchedules, virtualSeasons, today);
    if (animeDub) working = { ...working, anime_dub: animeDub };
  }

  return working;
}
