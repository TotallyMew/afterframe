import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { catalogFilters, isAnimeTitle, matchesCatalog } from '@afterframe/shared/discover';
import { archiveEdition, archiveIdPattern } from './catalog/archive.mjs';
import { accountApi, accountStorageHealth, clientAddress, closeAccountStorage, currentAccount, readLibrary, saveProviderCredential } from './accounts/accounts.mjs';
import { recommendations, seasonalAnime, seededRecommendations } from './catalog/discovery.mjs';
import { movieCollection, titleUniverse } from './catalog/relations.mjs';
import { weeklyAiringSchedule } from './catalog/airing.mjs';
import { monitorReleases } from './catalog/releases.mjs';
import { animeFillerGuide } from './catalog/filler.mjs';
import { resolveMalImportEntries, validMalEntry } from './catalog/mal-import.mjs';
import { catalogAnimeRating, malRating } from './catalog/mal.mjs';
import { comicCoverResponse, comicPageResponse, comicsApi } from './comics/comics.mjs';
import { animeStreamSource, emnexEpisode, emnexServers, enrichAnimeDetails, hasEmnexKey } from './catalog/anime.mjs';
import { cacheMetadata, cachedFacts, closeMetadataPool, imdbRating, refreshMetadataPeriodically, setOmdbKey, validateOmdbKey } from './catalog/metadata.mjs';
import { imdbDataset } from './catalog/imdb-dataset.mjs';
import { basicTitle, catalogFacts, connectionStatus, discover, hasTmdbCredential, loadInitialCredentials, personMetadata, rawTitleMetadata, setTmdbCredential, studioMetadata, titleMetadata, tmdb, tvRatingsMap } from './catalog/tmdb.mjs';
import { loadSegments } from './catalog/segments.mjs';
import { realtimeHub } from './realtime.mjs';
import { relayArchive } from './archive-stream.mjs';
import { checkRateLimit } from './rate-limit.mjs';
import { serveFile } from './static.mjs';
import { applySecurityHeaders, compressBuffer, negotiateEncoding, publicOrigin } from './http-settings.mjs';

const port = Number(process.env.PORT || 4173);
const localPort = Number(process.env.AFTERFRAME_WEB_PORT || port);
const localHosts = new Set([`localhost:${localPort}`, `127.0.0.1:${localPort}`]);
const allowedImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);
const publicCatalogCache = { 'cache-control': 'public, max-age=60, stale-while-revalidate=300' };
const longCatalogCache = { 'cache-control': 'public, max-age=3600, stale-while-revalidate=3600' };
let activeArchiveStreams = 0;
const maxConcurrentArchiveStreams = 12;

function siteJsonRequest(request) {
  return request.headers.origin === (publicOrigin?.origin || `http://${request.headers.host}`)
    && request.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json';
}

async function readJsonBody(request, maxBytes) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) return { tooLarge: true };
    chunks.push(buffer);
  }
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { invalid: true };
  }
}

async function json(response, status, body, extraHeaders = {}, request = null) {
  if (status === 304) {
    response.writeHead(304, extraHeaders);
    return response.end();
  }
  const serialized = JSON.stringify(body);
  const encoding = request ? negotiateEncoding(request.headers?.['accept-encoding']) : null;
  if (encoding && serialized.length >= 1024) {
    const compressed = await compressBuffer(Buffer.from(serialized, 'utf8'), encoding);
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': compressed.buffer.length,
      vary: 'Accept-Encoding',
      ...(compressed.encoding ? { 'content-encoding': compressed.encoding } : {}),
      ...extraHeaders,
    });
    return response.end(compressed.buffer);
  }
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  response.end(serialized);
}

function enforceRateLimit(request, response, scope, policy) {
  const verdict = checkRateLimit(scope, clientAddress(request), policy);
  if (verdict.allowed) return false;
  void json(response, 429, { error: 'Too many requests. Try again shortly.' }, { 'retry-after': String(verdict.retryAfterSeconds) }, request);
  return true;
}

const UNHANDLED = Symbol('unhandled');

function accountMaxBodyBytes(pathname) {
  if (pathname === '/api/account/import' || pathname === '/api/account/import-mal') return 2_097_152;
  if (pathname === '/api/account/complete-series') return 500_000;
  if (pathname === '/api/account/library') return 131_072;
  return 16_384;
}

async function handleHealthRoute(send) {
  try { await accountStorageHealth(); }
  catch { return send(503, { status: 'unavailable' }); }
  return send(200, { status: 'ok' });
}

function enforceApiRateLimit(request, response, pathname) {
  if (pathname === '/api/import/mal/preview' && request.method === 'POST') {
    return enforceRateLimit(request, response, 'mal-preview', { limit: 600, windowMs: 15 * 60000 });
  }
  if (pathname === '/api/account/import-mal' && request.method === 'POST') {
    return enforceRateLimit(request, response, 'mal-apply', { limit: 150, windowMs: 15 * 60000 });
  }
  if (pathname === '/api/account/import' && request.method === 'POST') {
    return enforceRateLimit(request, response, 'account-import', { limit: 5, windowMs: 15 * 60_000 });
  }
  if (pathname.startsWith('/api/party/')) {
    return enforceRateLimit(request, response, 'party-api', { limit: 360, windowMs: 60_000 });
  }
  return enforceRateLimit(request, response, 'api', { limit: 120, windowMs: 60_000 });
}

async function handleAccountRoute(request, response, pathname, send) {
  let body;
  if (request.method === 'POST') {
    if (!siteJsonRequest(request)) {
      return send(403, { error: 'Open Afterframe on its configured address to use accounts.' });
    }
    const parsed = await readJsonBody(request, accountMaxBodyBytes(pathname));
    if (parsed.tooLarge) return send(413, { error: 'This account request is too large.' });
    if (parsed.invalid) return send(400, { error: 'Invalid account request.' });
    body = parsed.value;
  }
  const result = await accountApi(request, response, pathname, body);
  return send(result.code, result.body, result.headers || {});
}

async function saveConnectionCredential(provider, candidate, response) {
  if (provider === 'tmdb') {
    if (!/^[\w.-]{20,2048}$/.test(candidate)) {
      return json(response, 400, { error: 'Enter your catalog API token or key.' });
    }
    await tmdb('/authentication', {}, candidate);
    await saveProviderCredential(provider, candidate);
    setTmdbCredential(candidate);
    return json(response, 200, connectionStatus());
  }
  if (provider === 'omdb') {
    if (!/^[\w-]{1,128}$/.test(candidate)) {
      return json(response, 400, { error: 'Enter your OMDb API key.' });
    }
    const failure = await validateOmdbKey(candidate).catch(() => ({ status: 502, error: 'OMDb is temporarily unavailable. Try again later.' }));
    if (failure) return json(response, failure.status, { error: failure.error });
    await saveProviderCredential(provider, candidate);
    setOmdbKey(candidate);
    return json(response, 200, connectionStatus());
  }
  return json(response, 400, { error: 'Choose a supported integration.' });
}

async function handleConnectionRoute(request, response) {
  if (publicOrigin || !siteJsonRequest(request)) {
    return json(response, 403, { error: 'This installation manages integration keys on the server.' });
  }
  const parsed = await readJsonBody(request, 4096);
  if (parsed.tooLarge) return json(response, 413, { error: 'The supplied credential is too long.' });
  if (parsed.invalid) return json(response, 400, { error: 'Invalid request.' });
  const submitted = parsed.value;
  const provider = submitted?.provider ?? 'tmdb';
  const value = submitted?.credential ?? submitted?.token;
  const candidate = typeof value === 'string' ? value.trim() : '';
  return saveConnectionCredential(provider, candidate, response);
}

async function fetchMalMangaRatings(ids, offset = 0, ratings = {}) {
  if (offset >= ids.length) return ratings;
  await Promise.all(ids.slice(offset, offset + 4).map(async id => {
    const score = await malRating('manga', id);
    if (score) ratings[id] = score;
  }));
  return fetchMalMangaRatings(ids, offset + 4, ratings);
}

async function handleMalGetRoutes(pathname, searchParams, send) {
  const mal = /^\/api\/mal\/(anime|manga)\/([1-9]\d{0,9})$/.exec(pathname);
  if (mal) {
    return send(200, { rating: await malRating(mal[1], mal[2], searchParams.get('status') === '1') }, publicCatalogCache);
  }
  if (pathname === '/api/mal/manga/batch') {
    const ids = [...new Set((searchParams.get('ids') || '').split(','))].filter(id => /^[1-9]\d{0,9}$/.test(id)).slice(0, 24);
    const ratings = await fetchMalMangaRatings(ids);
    return send(200, { ratings }, publicCatalogCache);
  }
  const catalogMal = /^\/api\/mal\/catalog\/(movie|tv)\/([1-9]\d{0,9})$/.exec(pathname);
  if (catalogMal) {
    const season = searchParams.get('season') || '1';
    if (!/^\d{1,4}$/.test(season)) return send(400, { error: 'Invalid season.' });
    return send(200, { rating: await catalogAnimeRating(catalogMal[1], catalogMal[2], season, searchParams.get('status') === '1') }, publicCatalogCache);
  }
  return UNHANDLED;
}

async function handleRecommendationsRoute(request, send) {
  const account = await currentAccount(request);
  let library = account ? await readLibrary(account.id) : undefined;
  if (!account && request.method === 'POST') {
    if (!siteJsonRequest(request)) return send(403, { error: 'Open recommendations from Afterframe.' });
    const parsed = await readJsonBody(request, 64000);
    if (parsed.tooLarge) return send(413, { error: 'Recommendation request is too large.' });
    if (parsed.invalid) return send(400, { error: 'Invalid recommendation request.' });
    library = parsed.value;
  }
  return send(200, await recommendations(library || undefined, tmdb, hasTmdbCredential()));
}

async function dispatchPreGetRoutes(request, response, pathname, searchParams, send) {
  if (pathname === '/api/airing-schedule' && request.method === 'GET') {
    return send(200, await weeklyAiringSchedule(searchParams, Date.now(), hasTmdbCredential() ? tmdb : null), publicCatalogCache);
  }
  if (pathname === '/api/anime-discovery' && request.method === 'GET') {
    return send(200, await seasonalAnime(searchParams, tmdb, hasTmdbCredential()), publicCatalogCache);
  }
  if (request.method === 'GET') {
    const malResult = await handleMalGetRoutes(pathname, searchParams, send);
    if (malResult !== UNHANDLED) return malResult;
  }
  if (pathname === '/api/recommendations' && ['GET', 'POST'].includes(request.method)) {
    return handleRecommendationsRoute(request, send);
  }
  if (pathname === '/api/recommendations/seed' && request.method === 'POST') {
    if (!siteJsonRequest(request)) return send(403, { error: 'Open Afterframe on its configured address to generate focused recommendations.' });
    const parsed = await readJsonBody(request, 65_536);
    if (parsed.tooLarge) return send(413, { error: 'Seed payload is too large.' });
    if (parsed.invalid || !parsed.value || !Array.isArray(parsed.value.seeds)) return send(400, { error: 'Choose at least one title to seed recommendations.' });
    const label = typeof parsed.value.label === 'string' ? parsed.value.label.slice(0, 120) : 'Focused picks';
    return send(200, await seededRecommendations(parsed.value.seeds, parsed.value.excluded, label, tmdb, hasTmdbCredential()));
  }
  const realtimeResult = await handleRealtimeRoutes(request, response, pathname, send);
  if (realtimeResult !== UNHANDLED) return realtimeResult;
  return UNHANDLED;
}

async function handleRealtimeRoutes(request, response, pathname, send) {
  if (pathname === '/api/party' && request.method === 'POST') {
    if (enforceRateLimit(request, response, 'realtime-create', { limit: 20, windowMs: 60_000 })) return;
    if (!siteJsonRequest(request)) return send(403, { error: 'Open Afterframe on its configured address to create a Watch Party.' });
    const parsed = await readJsonBody(request, 16_384);
    if (parsed.invalid) return send(400, { error: 'Invalid Watch Party payload.' });
    return send(200, realtimeHub.createParty(parsed.value || {}), { 'cache-control': 'no-store' });
  }
  const partyMatch = /^\/api\/party\/([A-Za-z0-9]{6})(?:\/(join|state|chat|leave|resync))?$/.exec(pathname);
  if (partyMatch) {
    const [, code, action] = partyMatch;
    if (!action && request.method === 'GET') {
      const room = realtimeHub.getParty(code);
      return room ? send(200, { room }, { 'cache-control': 'no-store' }) : send(404, { error: 'Watch Party room not found.' });
    }
    if (action && request.method === 'POST') {
      if (!siteJsonRequest(request)) return send(403, { error: 'Invalid origin.' });
      const parsed = await readJsonBody(request, 16_384);
      if (parsed.invalid) return send(400, { error: 'Invalid Watch Party request.' });
      if (action === 'join') {
        const joined = realtimeHub.joinParty(code, parsed.value?.name);
        return joined ? send(200, joined, { 'cache-control': 'no-store' }) : send(404, { error: 'Watch Party room not found.' });
      }
      if (action === 'leave') {
        realtimeHub.leaveParty(code, parsed.value?.memberToken || parsed.value?.memberId);
        return send(200, { ok: true }, { 'cache-control': 'no-store' });
      }
      if (action === 'state') {
        const res = realtimeHub.updatePartyState(code, parsed.value);
        return send(res.status, res.error ? { error: res.error } : { room: res.room }, { 'cache-control': 'no-store' });
      }
      if (action === 'resync') {
        const res = realtimeHub.requestPartyResync(code, parsed.value);
        return send(res.status, res.error ? { error: res.error } : { ok: true, room: res.room }, { 'cache-control': 'no-store' });
      }
      if (action === 'chat') {
        if (enforceRateLimit(request, response, 'party-chat', { limit: 60, windowMs: 60_000 })) return;
        const res = realtimeHub.postPartyChat(code, parsed.value);
        return send(res.status, res.error ? { error: res.error } : { message: res.message }, { 'cache-control': 'no-store' });
      }
    }
  }
  if (pathname === '/api/pair' && request.method === 'POST') {
    if (enforceRateLimit(request, response, 'realtime-create', { limit: 20, windowMs: 60_000 })) return;
    if (!siteJsonRequest(request)) return send(403, { error: 'Invalid origin.' });
    return send(200, realtimeHub.createPairSession(), { 'cache-control': 'no-store' });
  }
  const pairMatch = /^\/api\/pair\/([A-Za-z0-9]{6})(?:\/(command|now-playing))?$/.exec(pathname);
  if (pairMatch) {
    const [, code, action] = pairMatch;
    if (!action && request.method === 'GET') {
      const session = realtimeHub.getPairSession(code);
      return session ? send(200, session, { 'cache-control': 'no-store' }) : send(404, { error: 'Pairing code not found.' });
    }
    if (action && request.method === 'POST') {
      if (!siteJsonRequest(request)) return send(403, { error: 'Invalid origin.' });
      const parsed = await readJsonBody(request, 16_384);
      if (parsed.invalid) return send(400, { error: 'Invalid remote command.' });
      if (action === 'command') {
        const res = realtimeHub.sendPairCommand(code, parsed.value);
        return send(res.status, res.error ? { error: res.error } : res, { 'cache-control': 'no-store' });
      }
      if (action === 'now-playing') {
        const res = realtimeHub.updatePairNowPlaying(code, parsed.value);
        if (!res) return send(404, { error: 'Pairing code not found.' });
        if (res.forbidden) return send(403, { error: 'Invalid TV token.' });
        return send(200, res, { 'cache-control': 'no-store' });
      }
    }
  }
  return UNHANDLED;
}

async function handleComicsGetRoute(pathname, searchParams, send) {
  const result = await comicsApi(pathname, searchParams);
  let cacheHeaders = {};
  if (result.status === 200) {
    cacheHeaders = pathname === '/api/comics/genres' ? longCatalogCache : publicCatalogCache;
  }
  return send(result.status, result.body, cacheHeaders);
}

function parseEmnexStreamParams(searchParams) {
  const type = searchParams.get('type') || 'sub';
  if (type !== 'sub' && type !== 'dub') return { error: 'Invalid anime audio type.' };
  const idType = searchParams.get('idType') || 'anilist';
  if (idType !== 'anilist' && idType !== 'mal') return { error: 'Invalid anime identifier type.' };
  const provider = searchParams.get('provider')?.trim() || '';
  if (provider && !/^[A-Za-z0-9._-]{1,32}$/.test(provider)) return { error: 'Invalid anime server.' };
  return { type, idType, provider, refresh: searchParams.get('refresh') === '1' };
}

function sendEmnexError(error, send, notFoundMessage, unavailableMessage, includeBusy) {
  const status = error?.upstreamStatus;
  if (status === 404) return send(404, { error: notFoundMessage });
  if (status === 429) return send(429, { error: 'EmnexAnime is temporarily limiting requests. Try again shortly.' });
  if (includeBusy && status === 503) return send(503, { error: 'EmnexAnime is busy. Try again shortly.' });
  return send(502, { error: unavailableMessage });
}

async function handleEmnexStreamRoute(request, response, match, searchParams, send) {
  if (!hasEmnexKey()) return send(503, { error: 'EmnexAnime is not configured on this server.' });
  const params = parseEmnexStreamParams(searchParams);
  if (params.error) return send(400, { error: params.error });
  if (params.refresh && enforceRateLimit(request, response, 'anime-refresh', { limit: 6, windowMs: 60_000 })) return;
  const [, animeId, episode] = match;
  try {
    const stream = await emnexEpisode(Number(animeId), Number(episode), params);
    return send(200, stream);
  } catch (error) {
    return sendEmnexError(
      error,
      send,
      'No EmnexAnime stream is available for this episode.',
      'EmnexAnime stream is temporarily unavailable.',
      true,
    );
  }
}

async function handleEmnexServersRoute(match, searchParams, send) {
  if (!hasEmnexKey()) return send(503, { error: 'EmnexAnime is not configured on this server.' });
  const [, animeId, episode] = match;
  const idType = searchParams.get('idType') || 'anilist';
  if (idType !== 'anilist' && idType !== 'mal') return send(400, { error: 'Invalid anime identifier type.' });
  try {
    return send(200, await emnexServers(Number(animeId), Number(episode), idType));
  } catch (error) {
    return sendEmnexError(
      error,
      send,
      'No EmnexAnime servers were found for this episode.',
      'EmnexAnime servers are temporarily unavailable.',
      false,
    );
  }
}

async function handleAnimeSourceRoute(match, searchParams, send) {
  const [, type, id] = match;
  const season = searchParams.get('s') || '';
  const episode = searchParams.get('e') || '';
  if (type === 'tv' && (!/^\d{1,4}$/.test(season) || !/^[1-9]\d{0,3}$/.test(episode))) {
    return send(400, { error: 'Invalid episode coordinates.' });
  }
  if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings.' });
  const title = await titleMetadata(type, id);
  if (!isAnimeTitle(title)) {
    return send(200, { source: null, emnex: hasEmnexKey() });
  }
  try {
    const episodeNumber = type === 'tv' ? Number(episode) : 1;
    return send(200, { source: await animeStreamSource(type, id, Number(season), episodeNumber), emnex: hasEmnexKey() });
  } catch {
    return send(502, { error: 'The anime player is temporarily unavailable.' });
  }
}

async function handleAnimeGetRoutes(request, response, pathname, searchParams, send) {
  const fillerRoute = /^\/api\/anime\/tv\/([1-9]\d{0,9})\/filler$/.exec(pathname);
  if (fillerRoute) {
    if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings to use the full catalog.' });
    const guide = await animeFillerGuide(Number(fillerRoute[1]), await titleMetadata('tv', fillerRoute[1]), {
      loadSeason: season => titleMetadata('tv', fillerRoute[1], String(season)),
    });
    return send(200, guide, guide.status === 'available' ? publicCatalogCache : { 'Cache-Control': 'public, max-age=60' });
  }
  const emnexStreamRoute = /^\/api\/anime\/stream\/([1-9]\d{0,9})\/([1-9]\d{0,4})$/.exec(pathname);
  if (emnexStreamRoute) return handleEmnexStreamRoute(request, response, emnexStreamRoute, searchParams, send);
  const emnexServersRoute = /^\/api\/anime\/servers\/([1-9]\d{0,9})\/([1-9]\d{0,4})$/.exec(pathname);
  if (emnexServersRoute) return handleEmnexServersRoute(emnexServersRoute, searchParams, send);
  const anime = /^\/api\/anime\/(movie|tv)\/([1-9]\d{0,9})$/.exec(pathname);
  if (anime) return handleAnimeSourceRoute(anime, searchParams, send);
  return UNHANDLED;
}

async function handleImdbAndFactsRoutes(request, response, pathname, searchParams, send) {
  if (pathname === '/api/imdb') {
    if (enforceRateLimit(request, response, 'imdb-lookup', { limit: 30, windowMs: 60_000 })) return;
    return send(200, { rating: await imdbRating(searchParams.get('id'), searchParams.get('status') === '1') }, publicCatalogCache);
  }
  if (pathname === '/api/imdb/cached') {
    const keys = [...new Set((searchParams.get('titles') || '').split(','))].filter(key => /^(movie|tv):[1-9]\d{0,9}$/.test(key)).slice(0, 100);
    return send(200, keys.length ? await cachedFacts(keys) : { ratings: {}, facts: {} }, publicCatalogCache);
  }
  if (pathname === '/api/catalog/facts') {
    const keys = [...new Set((searchParams.get('titles') || '').split(','))].filter(key => /^(movie|tv):[1-9]\d{0,9}$/.test(key)).slice(0, 20);
    return send(200, { facts: keys.length && hasTmdbCredential() ? await catalogFacts(keys) : {} }, publicCatalogCache);
  }
  return UNHANDLED;
}

async function handleTitleExtraRoutes(pathname, send) {
  const related = /^\/api\/(movie|tv)\/([1-9]\d{0,9})\/related$/.exec(pathname);
  if (related) {
    if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings to use the full catalog.' });
    const [, type, id] = related;
    const data = await cacheMetadata(`related:${type}:${id}`, 12 * 3600000, () => tmdb(`/${type}/${id}/recommendations`, { language: 'en-US', page: 1 }));
    return send(200, { results: data.results.filter(item => !item.adult).slice(0, 8).map(item => ({ ...item, media_type: type })) }, publicCatalogCache);
  }
  const ratingsMapRoute = /^\/api\/tv\/([1-9]\d{0,9})\/ratings-map$/.exec(pathname);
  if (ratingsMapRoute) {
    if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings to use the full catalog.' });
    return send(200, await tvRatingsMap(ratingsMapRoute[1]), publicCatalogCache);
  }
  const universeRoute = /^\/api\/title\/(movie|tv)\/([1-9]\d{0,9})\/universe$/.exec(pathname);
  if (universeRoute) {
    if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings to use the full catalog.' });
    return send(200, await titleUniverse(universeRoute[1], universeRoute[2], { tmdb, titleMetadata }), publicCatalogCache);
  }
  const collectionRoute = /^\/api\/collection\/([1-9]\d{0,9})$/.exec(pathname);
  if (collectionRoute) {
    if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings to use the full catalog.' });
    return send(200, await movieCollection(collectionRoute[1], tmdb), publicCatalogCache);
  }
  return UNHANDLED;
}

async function handleSegmentsAndArchiveRoutes(pathname, searchParams, send) {
  if (pathname === '/api/segments') {
    const result = await loadSegments(searchParams);
    return send(result.status, result.body, result.status === 200 ? longCatalogCache : {});
  }
  if (pathname.startsWith('/api/archive/')) {
    const id = pathname.slice('/api/archive/'.length);
    const item = archiveIdPattern.test(id) ? await archiveEdition(id) : null;
    return item ? send(200, item, publicCatalogCache) : send(404, { error: 'A playable licensed video is unavailable for this Archive item.' });
  }
  return UNHANDLED;
}

async function handleSearchRoute(searchParams, page, send) {
  const query = searchParams.get('q')?.trim().slice(0, 180);
  if (!query) return send(200, { results: [] });
  const type = searchParams.get('type');
  const endpoint = ['movie', 'tv'].includes(type) ? type : 'multi';
  const data = await tmdb(`/search/${endpoint}`, { query, language: 'en-US', include_adult: 'false', page });
  const filters = catalogFilters(searchParams);
  const results = data.results.filter(item => !item.adult && (endpoint !== 'multi' || ['movie', 'tv'].includes(item.media_type)))
    .map(item => ({ ...item, media_type: endpoint === 'multi' ? item.media_type : endpoint }))
    .filter(item => {
      const anime = isAnimeTitle(item);
      if (type === 'anime') return anime;
      if ((type === 'tv' || type === 'movie') && filters.category !== 'Anime' && anime) return false;
      return true;
    })
    .filter(item => matchesCatalog({ year: (item.release_date || item.first_air_date || '').slice(0, 4), genreIds: item.genre_ids, originalLanguage: item.original_language, originCountries: item.origin_country }, filters));
  return send(200, { results, nextPage: page < Math.min(data.total_pages, 500) ? page + 1 : null }, publicCatalogCache);
}

async function handleBrowseRoute(searchParams, page, send) {
  const type = searchParams.get('type');
  if (!['movie', 'tv', 'anime'].includes(type)) return send(400, { error: 'Choose movies, TV shows, or anime.' });
  const filters = catalogFilters(searchParams);
  const collection = searchParams.get('collection');
  if (collection === 'new' && !searchParams.has('sort')) filters.sort = 'newest';
  if (type === 'anime') {
    return send(200, await discover('tv', page, { ...filters, category: 'Anime' }, collection), publicCatalogCache);
  }
  return send(200, await discover(type, page, filters, collection), publicCatalogCache);
}

async function handleHomeRoute(searchParams, _page, send) {
  /** @type {readonly [string, string, string, string, string][]} */
  const collections = [
    ['newMovies', 'movie', 'newest', 'new', ''],
    ['newTV', 'tv', 'newest', 'new', ''],
    ['anime', 'tv', 'popular', '', 'Anime'],
  ];
  const load = ([, type, sort, collection, category]) => discover(type, 1, { sort, category, decade: 0 }, collection);
  const section = searchParams.get('section');
  if (section !== null) {
    const selected = collections.find(([key]) => key === section);
    return selected ? send(200, await load(selected), publicCatalogCache) : send(400, { error: 'Choose a home section.' });
  }
  const sections = await Promise.allSettled(collections.map(load));
  return send(200, Object.fromEntries(sections.flatMap((entry, index) =>
    entry.status === 'fulfilled' ? [[collections[index][0], entry.value.results]] : [])), publicCatalogCache);
}

async function handleTrendingRoute(searchParams, page, send) {
  const type = searchParams.get('type');
  if (type === 'anime') {
    const [allData, tvData] = await Promise.all([
      cacheMetadata(`trending:all:${page}`, 15 * 60000, () => tmdb('/trending/all/week', { language: 'en-US', page })),
      cacheMetadata(`trending:tv:${page}`, 15 * 60000, () => tmdb('/trending/tv/week', { language: 'en-US', page })),
    ]);
    const merged = new Map();
    for (const item of [
      ...allData.results.filter(entry => !entry.adult && ['movie', 'tv'].includes(entry.media_type)),
      ...tvData.results.filter(entry => !entry.adult).map(entry => ({ ...entry, media_type: 'tv' })),
    ]) {
      if (!isAnimeTitle(item)) continue;
      const key = `${item.media_type}:${item.id}`;
      if (!merged.has(key)) merged.set(key, item);
    }
    const maxPages = Math.min(Math.max(allData.total_pages || 1, tvData.total_pages || 1), 500);
    return send(200, { results: [...merged.values()], nextPage: page < maxPages ? page + 1 : null }, publicCatalogCache);
  }
  const endpoint = ['movie', 'tv'].includes(type) ? type : 'all';
  const data = await cacheMetadata(`trending:${endpoint}:${page}`, 15 * 60000, () => tmdb(`/trending/${endpoint}/week`, { language: 'en-US', page }));
  const results = data.results
    .filter(item => !item.adult && (endpoint !== 'all' || ['movie', 'tv'].includes(item.media_type)))
    .filter(item => endpoint === 'all' || !isAnimeTitle(item))
    .map(item => ({ ...item, media_type: endpoint === 'all' ? item.media_type : endpoint }));
  return send(200, { results, nextPage: page < Math.min(data.total_pages, 500) ? page + 1 : null }, publicCatalogCache);
}

const CATALOG_COLLECTION_HANDLERS = {
  '/api/search': handleSearchRoute,
  '/api/browse': handleBrowseRoute,
  '/api/home': handleHomeRoute,
  '/api/trending': handleTrendingRoute,
};

async function handleTmdbCatalogRoutes(pathname, searchParams, send) {
  const personRoute = /^\/api\/person\/([1-9]\d{0,9})$/.exec(pathname);
  const studioRoute = /^\/api\/studio\/([1-9]\d{0,9})$/.exec(pathname);
  const route = /^\/api\/(movie|tv)\/([1-9]\d{0,9})(?:(?:\/season\/(\d{1,4}))|(\/playback))?$/.exec(pathname);
  const isCollection = Object.hasOwn(CATALOG_COLLECTION_HANDLERS, pathname);
  if (!route && !personRoute && !studioRoute && !isCollection) return send(404, { error: 'Not found.' });
  if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings to use the full catalog.' });
  const page = Number(searchParams.get('page') || 1);
  if (!Number.isInteger(page) || page < 1 || page > 500) return send(400, { error: 'That catalog page is unavailable.' });
  if (personRoute) return send(200, await personMetadata(personRoute[1]), publicCatalogCache);
  if (studioRoute) return send(200, await studioMetadata(studioRoute[1], page), publicCatalogCache);
  if (isCollection) return CATALOG_COLLECTION_HANDLERS[pathname](searchParams, page, send);
  const [, type, id, season, playback] = route;
  return send(200, await (playback ? basicTitle(type, id) : titleMetadata(type, id, season)), publicCatalogCache);
}

async function dispatchGetRoutes(request, response, pathname, searchParams, send) {
  if (pathname === '/api/comics' || pathname.startsWith('/api/comics/')) {
    return handleComicsGetRoute(pathname, searchParams, send);
  }
  const animeResult = await handleAnimeGetRoutes(request, response, pathname, searchParams, send);
  if (animeResult !== UNHANDLED) return animeResult;
  const imdbResult = await handleImdbAndFactsRoutes(request, response, pathname, searchParams, send);
  if (imdbResult !== UNHANDLED) return imdbResult;
  const extraResult = await handleTitleExtraRoutes(pathname, send);
  if (extraResult !== UNHANDLED) return extraResult;
  const segmentResult = await handleSegmentsAndArchiveRoutes(pathname, searchParams, send);
  if (segmentResult !== UNHANDLED) return segmentResult;
  return handleTmdbCatalogRoutes(pathname, searchParams, send);
}

export async function handleApi(request, response, url) {
  const send = (statusCode, body, extraHeaders = {}) => json(response, statusCode, body, extraHeaders, request);
  const { pathname, searchParams } = url;
  if (pathname === '/api/health' && request.method === 'GET') return handleHealthRoute(send);
  if (enforceApiRateLimit(request, response, pathname)) return;
  if (pathname === '/api/status' && request.method === 'GET') return send(200, connectionStatus());
  if (request.method === 'GET') {
    const partyEvents = /^\/api\/party\/([A-Za-z0-9]{6})\/events$/.exec(pathname);
    if (partyEvents) {
      const token = searchParams.get('token') || '';
      if (!realtimeHub.subscribeParty(partyEvents[1], request, response, token)) return send(404, { error: 'Watch Party room not found.' });
      return;
    }
    const pairEvents = /^\/api\/pair\/([A-Za-z0-9]{6})\/events$/.exec(pathname);
    if (pairEvents) {
      if (!realtimeHub.subscribePair(pairEvents[1], request, response)) return send(404, { error: 'Pairing code not found.' });
      return;
    }
  }
  if (pathname === '/api/account' || pathname.startsWith('/api/account/')) {
    return handleAccountRoute(request, response, pathname, send);
  }
  if (pathname === '/api/connection' && request.method === 'POST') {
    return handleConnectionRoute(request, response);
  }
  if (pathname === '/api/import/mal/preview' && request.method === 'POST') {
    if (!siteJsonRequest(request)) return send(403, { error: 'Open Afterframe on its configured address to import your list.' });
    const parsed = await readJsonBody(request, 100000);
    const entries = parsed.value?.entries;
    if (parsed.tooLarge) return send(413, { error: 'This import batch is too large.' });
    if (parsed.invalid || !Array.isArray(entries) || !entries.length || entries.length > 10 || !entries.every(validMalEntry)) return send(400, { error: 'Invalid MAL import entries.' });
    if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings before importing.' });
    const controller = new AbortController();
    const cancel = () => { if (!response.writableEnded) controller.abort(); };
    response.once('close', cancel);
    try {
      const results = await resolveMalImportEntries(entries, { signal: controller.signal });
      return send(200, { results }, { 'cache-control': 'no-store' });
    } finally { response.off('close', cancel); }
  }
  const preGet = await dispatchPreGetRoutes(request, response, pathname, searchParams, send);
  if (preGet !== UNHANDLED) return preGet;
  if (request.method !== 'GET') return send(405, { error: 'Method unavailable.' });
  return dispatchGetRoutes(request, response, pathname, searchParams, send);
}

function isAllowedHost(request) {
  const railwayHealth = request.headers.host === 'healthcheck.railway.app'
    && request.method === 'GET'
    && request.url === '/api/health';
  if (railwayHealth) return true;
  return publicOrigin ? request.headers.host === publicOrigin.host : localHosts.has(request.headers.host);
}

function attachApiLogging(request, response, pathname) {
  if (!publicOrigin || !pathname.startsWith('/api/')) return;
  const requestId = randomUUID();
  const started = performance.now();
  response.setHeader('x-request-id', requestId);
  response.once('finish', () => console.log(JSON.stringify({
    requestId, method: request.method, path: pathname,
    status: response.statusCode, durationMs: Math.round(performance.now() - started),
  })));
}

async function streamComicPage(request, response, pathname) {
  if (enforceRateLimit(request, response, 'comic-media', { limit: 300, windowMs: 60_000 })) return;
  const controller = new AbortController();
  response.once('close', () => { if (!response.writableEnded) controller.abort(); });
  const image = await comicPageResponse(pathname, controller.signal);
  if (!image?.body) return json(response, 404, { error: 'Comic page unavailable.' });
  const normalizedType = image.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (!allowedImageTypes.has(normalizedType)) {
    await image.body.cancel();
    return json(response, 502, { error: 'Comic page unavailable.' });
  }
  const length = image.headers.get('content-length');
  response.writeHead(200, {
    'content-type': normalizedType,
    ...(length && /^\d+$/.test(length) ? { 'content-length': length } : {}),
    'cache-control': 'private, max-age=1800',
    'cross-origin-resource-policy': 'same-origin',
  });
  if (request.method === 'HEAD') {
    await image.body.cancel();
    return response.end();
  }
  return pipeline(Readable.fromWeb(image.body), response);
}

async function streamComicCover(request, response, pathname) {
  if (enforceRateLimit(request, response, 'comic-media', { limit: 300, windowMs: 60_000 })) return;
  const controller = new AbortController();
  response.once('close', () => { if (!response.writableEnded) controller.abort(); });
  const cover = await comicCoverResponse(pathname, controller.signal);
  if (!cover?.body) return json(response, 404, { error: 'Comic cover unavailable.' });
  const length = cover.headers.get('content-length');
  response.writeHead(200, {
    'content-type': 'image/jpeg',
    ...(length && /^\d+$/.test(length) ? { 'content-length': length } : {}),
    'cache-control': 'public, max-age=86400',
  });
  if (request.method === 'HEAD') {
    await cover.body.cancel();
    return response.end();
  }
  return pipeline(Readable.fromWeb(cover.body), response);
}

async function handleArchiveStream(request, response, pathname) {
  if (enforceRateLimit(request, response, 'stream', { limit: 60, windowMs: 60_000 })) return;
  if (activeArchiveStreams >= maxConcurrentArchiveStreams) {
    return json(response, 503, { error: 'Too many active streams. Try again shortly.' });
  }
  activeArchiveStreams++;
  try {
    return await relayArchive(request, response, pathname, json);
  } finally {
    activeArchiveStreams = Math.max(0, activeArchiveStreams - 1);
  }
}

async function routeNonApiRequest(request, response, url) {
  if (!['GET', 'HEAD'].includes(request.method)) return json(response, 405, { error: 'Method unavailable.' });
  if (/^\/(?:legacy|player)\/?$/.test(url.pathname)) {
    response.writeHead(302, { location: `/${url.search}`, 'cache-control': 'no-store' });
    return response.end();
  }
  if (url.pathname.startsWith('/comic-page/')) return streamComicPage(request, response, url.pathname);
  if (url.pathname.startsWith('/comic-cover/')) return streamComicCover(request, response, url.pathname);
  if (/^\/stream\/[\w.-]+(?:\/[\w-]+)?$/.test(url.pathname)) return handleArchiveStream(request, response, url.pathname);
  return serveFile(request, response, url.pathname, json);
}

function handleRequestError(response, error) {
  if (response.destroyed) return;
  if (response.headersSent) return response.destroy();
  if (error.statusCode === 400) return json(response, 400, { error: error.message });
  const status = error.upstreamStatus;
  if (status === 401 || status === 403) return json(response, 401, { error: 'The catalog rejected the API credential.' });
  if (status === 404) return json(response, 404, { error: 'This title was not found.' });
  if (status === 429) return json(response, 429, { error: 'The catalog is temporarily limiting requests. Try again shortly.' });
  return json(response, 502, { error: 'The source is temporarily unavailable.' });
}

export function createApiServer() {
  return createServer(async (request, response) => {
    applySecurityHeaders(response);
    if (!isAllowedHost(request)) {
      return json(response, 403, { error: 'Use the configured address to open Afterframe.' });
    }
    try {
      const url = new URL(request.url, 'http://localhost');
      attachApiLogging(request, response, url.pathname);
      if (url.pathname.startsWith('/api/')) return await handleApi(request, response, url);
      return await routeNonApiRequest(request, response, url);
    } catch (error) {
      return handleRequestError(response, error);
    }
  });
}

export async function startApiServer() {
  await loadInitialCredentials();
  imdbDataset.start();
  const server = createApiServer();
  const stopRefresh = refreshMetadataPeriodically(async key => {
    const match = key.match(/^title:v2:(movie|tv):(\d{1,10}):(\d{0,4})$/);
    if (match && hasTmdbCredential()) await titleMetadata(match[1], match[2], match[3], true);
  });
  const stopReleases = monitorReleases(
    async id => {
      const details = await cacheMetadata(`release:${id}`, 10 * 60000, () => tmdb(`/tv/${id}`, { language: 'en-US' }));
      if (!isAnimeTitle(details)) return details;
      return enrichAnimeDetails(id, details, season => rawTitleMetadata('tv', id, String(season))).catch(() => details);
    },
    hasTmdbCredential,
    (id, season) => titleMetadata('tv', id, season),
    async (comicId, language) => {
      const res = await comicsApi(`/api/comics/${comicId}/chapters`, new URLSearchParams({ lang: language, scope: 'native' }));
      const list = Array.isArray(res?.body?.results) ? res.body.results : [];
      const latest = list.at(-1);
      return latest ? { id: latest.id, label: latest.label || 'New chapter', at: latest.publishedAt || '' } : null;
    },
  );
  server.listen(port, process.env.AFTERFRAME_HOST || '127.0.0.1', () => console.log(`Afterframe API is listening on port ${port}`));

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopRefresh();
    stopReleases();
    server.close(async () => {
      await Promise.allSettled([closeAccountStorage(), closeMetadataPool(), imdbDataset.close()]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}

const isEntrypoint = process.argv[1] && new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href === import.meta.url;
if (isEntrypoint) await startApiServer();
