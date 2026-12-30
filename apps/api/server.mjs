import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { catalogFilters, isAnimeTitle, matchesCatalog, recommendationBatchSize } from '@afterframe/shared/discover';
import { archiveEdition, archiveIdPattern } from './catalog/archive.mjs';
import { claimMetadataTrim, completeReleaseJob, scheduledJobStatus, accountApi, accountStorageHealth, clientAddress, closeAccountStorage, currentAccount, readLibrary, saveProviderCredential } from './accounts/accounts.mjs';
import { prewarmSeasonalAnime, recommendations, seasonalAnime, seededRecommendations } from './catalog/discovery.mjs';
import { movieCollection, titleUniverse } from './catalog/relations.mjs';
import { prewarmAnimeSchedule, weeklyAiringSchedule } from './catalog/airing.mjs';
import { createReleaseCheck, monitorReleases, releaseCacheTtl } from './catalog/releases.mjs';
import { animeFillerGuide } from './catalog/filler.mjs';
import { resolveMalImportEntries, validMalEntry } from './catalog/mal-import.mjs';
import { catalogAnimeRatingDetails, malRating } from './catalog/mal.mjs';
import { comicCoverResponse, comicPageResponse, comicsApi, latestComicChapter } from './comics/comics.mjs';
import { animeStreamSource, emnexEpisode, emnexServers, enrichAnimeDetails, hasEmnexKey } from './catalog/anime.mjs';
import { emnexMoviesStream, hasEmnexMoviesKey } from './catalog/emnex-movies.mjs';
import { trimStoredMetadata, cacheMetadata, cacheStats, cachedFacts, closeMetadataPool, imdbRating, refreshMetadataPeriodically, setOmdbKey, validateOmdbKey } from './catalog/metadata.mjs';
import { imdbDataset } from './catalog/imdb-dataset.mjs';
import { basicTitle, catalogFacts, connectionStatus, discover, hasTmdbCredential, loadInitialCredentials, personMetadata, rawTitleMetadata, setTmdbCredential, studioMetadata, titleMetadata, tmdb, tvRatingsMap } from './catalog/tmdb.mjs';
import { loadSegments } from './catalog/segments.mjs';
import { realtimeHub } from './realtime.mjs';
import { relayArchive } from './archive-stream.mjs';
import { checkGlobalCeiling, checkRateLimit } from './rate-limit.mjs';
import { serveFile } from './static.mjs';
import { applySecurityHeaders, compressBuffer, isPrivateIp, negotiateEncoding, publicOrigin } from './http-settings.mjs';
import { canSpendEgress, closeBudgetStore, createByteCapStream, flushBudgetStore, initBudgetStore, isFeatureDisabled } from './budget.mjs';
import { logSecurityEvent } from './security-log.mjs';

const port = Number(process.env.PORT || 4173);
const localPort = Number(process.env.AFTERFRAME_WEB_PORT || port);
const localHosts = new Set([`localhost:${localPort}`, `127.0.0.1:${localPort}`]);
const allowedImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);
const publicCatalogCache = { 'cache-control': 'public, max-age=60, stale-while-revalidate=300' };
const longCatalogCache = { 'cache-control': 'public, max-age=3600, stale-while-revalidate=3600' };
const catalogActivityWindow = 30 * 60_000;
let lastCatalogRequest = -Infinity;
let lastAnimeScheduleRequest = -Infinity;
let lastAnimeDiscoveryRequest = -Infinity;
let activeArchiveStreams = 0;
const activeArchiveByIp = new Map();
const maxConcurrentArchiveStreams = 6;
const maxConcurrentArchiveStreamsPerIp = 2;
let activeComicMedia = 0;
const activeComicMediaByIp = new Map();
const maxConcurrentComicMedia = 48;
const maxConcurrentComicMediaPerIp = 12;
const maxQueuedComicMedia = 128;
const maxQueuedComicMediaPerIp = 48;
const comicMediaQueueTimeoutMs = 8_000;
const comicMediaWaiters = [];
const maxComicPageBytes = 10 * 1024 * 1024;
const maxComicCoverBytes = 2 * 1024 * 1024;
const HEALTH_CACHE_TTL_MS = 5_000;
let cachedHealth = { ok: false, checkedAt: 0, inflight: null };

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

function isRailwayHealthRequest(request) {
  return request.headers?.host === 'healthcheck.railway.app'
    && request.method === 'GET'
    && request.url === '/api/health'
    && isPrivateIp(request.socket?.remoteAddress || '127.0.0.1');
}

async function getCachedHealth() {
  const now = Date.now();
  if (cachedHealth.checkedAt && now - cachedHealth.checkedAt < HEALTH_CACHE_TTL_MS) {
    return cachedHealth.ok;
  }
  if (!cachedHealth.inflight) {
    cachedHealth.inflight = accountStorageHealth()
      .then(() => { cachedHealth.ok = true; cachedHealth.checkedAt = Date.now(); return true; })
      .catch(() => { cachedHealth.ok = false; cachedHealth.checkedAt = Date.now(); return false; })
      .finally(() => { cachedHealth.inflight = null; });
  }
  return cachedHealth.inflight;
}

async function handleHealthRoute(request, response, send) {
  if (!isRailwayHealthRequest(request) && enforceRateLimit(request, response, 'health', { limit: 30, windowMs: 60_000 })) {
    return;
  }
  const ok = await getCachedHealth();
  return ok ? send(200, { status: 'ok' }) : send(503, { status: 'unavailable' });
}

function enforceApiRateLimit(request, response, pathname) {
  if (pathname === '/api/import/mal/preview' && request.method === 'POST') {
    return false;
  }
  const perIpLimited =
    pathname === '/api/account/import-mal' && request.method === 'POST'
      ? enforceRateLimit(request, response, 'mal-apply', { limit: 40, windowMs: 15 * 60000 })
      : pathname === '/api/account/import' && request.method === 'POST'
        ? enforceRateLimit(request, response, 'account-import', { limit: 40, windowMs: 15 * 60_000 })
        : pathname.startsWith('/api/party/')
          ? enforceRateLimit(request, response, 'party-api', { limit: 360, windowMs: 60_000 })
          : enforceRateLimit(request, response, 'api', { limit: 120, windowMs: 60_000 });
  if (perIpLimited) return true;
  const ceiling = checkGlobalCeiling();
  if (!ceiling.allowed) {
    void json(response, 429, { error: 'Afterframe is temporarily busy. Try again shortly.' }, { 'retry-after': String(ceiling.retryAfterSeconds) }, request);
    return true;
  }
  return false;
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

async function handleMalGetRoutes(request, response, pathname, searchParams, send) {
  const mal = /^\/api\/mal\/(anime|manga)\/([1-9]\d{0,9})$/.exec(pathname);
  if (mal) {
    return send(200, { rating: await malRating(mal[1], mal[2], searchParams.get('status') === '1') }, publicCatalogCache);
  }
  if (pathname === '/api/mal/manga/batch') {
    if (enforceRateLimit(request, response, 'mal-batch', { limit: 20, windowMs: 60_000 })) return;
    const ids = [...new Set((searchParams.get('ids') || '').split(','))].filter(id => /^[1-9]\d{0,9}$/.test(id)).slice(0, 24);
    const ratings = await fetchMalMangaRatings(ids);
    return send(200, { ratings }, publicCatalogCache);
  }
  const catalogMal = /^\/api\/mal\/catalog\/(movie|tv)\/([1-9]\d{0,9})$/.exec(pathname);
  if (catalogMal) {
    const seasonRaw = searchParams.get('season') || '1';
    if (!/^\d{1,4}$/.test(seasonRaw)) return send(400, { error: 'Invalid season.' });
    const season = Number(seasonRaw);
    let options;
    if (catalogMal[1] === 'tv' && hasTmdbCredential()) {
      const title = await basicTitle('tv', catalogMal[2]).catch(() => null);
      if (title) {
        options = { tvdbId: title?.external_ids?.tvdb_id, seasons: title?.seasons };
      }
    }
    const { rating, malId } = await catalogAnimeRatingDetails(catalogMal[1], catalogMal[2], season, searchParams.get('status') === '1', options);
    return send(200, { rating, ...(malId ? { malId } : {}) }, publicCatalogCache);
  }
  return UNHANDLED;
}

async function handleRecommendationsRoute(request, response, send) {
  if (request.method === 'POST' && enforceRateLimit(request, response, 'recommendations', { limit: 15, windowMs: 60_000 })) return;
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
    if (enforceRateLimit(request, response, 'airing-schedule', { limit: 20, windowMs: 60_000 })) return;
    if (searchParams.get('type') === 'anime') lastAnimeScheduleRequest = Date.now();
    return send(200, await weeklyAiringSchedule(searchParams, Date.now(), hasTmdbCredential() ? tmdb : null), publicCatalogCache);
  }
  if (pathname === '/api/anime-discovery' && request.method === 'GET') {
    if (enforceRateLimit(request, response, 'anime-discovery', { limit: 20, windowMs: 60_000 })) return;
    lastAnimeDiscoveryRequest = Date.now();
    return send(200, await seasonalAnime(searchParams, tmdb, hasTmdbCredential()), publicCatalogCache);
  }
  if (request.method === 'GET') {
    const malResult = await handleMalGetRoutes(request, response, pathname, searchParams, send);
    if (malResult !== UNHANDLED) return malResult;
  }
  if (pathname === '/api/recommendations' && ['GET', 'POST'].includes(request.method)) {
    return handleRecommendationsRoute(request, response, send);
  }
  if (pathname === '/api/recommendations/seed' && request.method === 'POST') {
    if (enforceRateLimit(request, response, 'recommendations', { limit: 15, windowMs: 60_000 })) return;
    if (!siteJsonRequest(request)) return send(403, { error: 'Open Afterframe on its configured address to generate focused recommendations.' });
    const parsed = await readJsonBody(request, 65_536);
    if (parsed.tooLarge) return send(413, { error: 'Seed payload is too large.' });
    if (parsed.invalid || !Array.isArray(parsed.value?.seeds) || !parsed.value.seeds.length) return send(400, { error: 'Choose at least one title.' });
    if (parsed.value.seeds.length > recommendationBatchSize) return send(400, { error: 'Too many titles in one request.' });
    const label = typeof parsed.value.label === 'string' ? parsed.value.label.slice(0, 120) : 'Focused picks';
    return send(200, await seededRecommendations(parsed.value.seeds, parsed.value.excluded, label, tmdb, hasTmdbCredential(), parsed.value.batch === true));
  }
  const realtimeResult = await handleRealtimeRoutes(request, response, pathname, send);
  if (realtimeResult !== UNHANDLED) return realtimeResult;
  return UNHANDLED;
}

function partyCookieName(code) {
  return `af_party_${String(code || '').toUpperCase()}`;
}

function readCookieValue(request, name) {
  const raw = request.headers?.cookie;
  if (typeof raw !== 'string' || !raw) return '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return '';
}

function setPartyCookie(response, code, memberToken) {
  if (!memberToken || typeof response.setHeader !== 'function') return;
  const upper = String(code || '').toUpperCase();
  // Keep the cookie valid beyond the four-hour SSE reconnect, even for idle guests.
  const flags = `Path=/api/party; HttpOnly; SameSite=Strict; Max-Age=18000${publicOrigin ? '; Secure' : ''}`;
  response.setHeader('Set-Cookie', `${partyCookieName(upper)}=${memberToken}; ${flags}`);
}

function clearPartyCookie(response, code) {
  if (typeof response.setHeader !== 'function') return;
  const upper = String(code || '').toUpperCase();
  const flags = `Path=/api/party; HttpOnly; SameSite=Strict; Max-Age=0${publicOrigin ? '; Secure' : ''}`;
  response.setHeader('Set-Cookie', `${partyCookieName(upper)}=; ${flags}`);
}

async function handleRealtimeRoutes(request, response, pathname, send) {
  if (pathname === '/api/party' && request.method === 'POST') {
    if (enforceRateLimit(request, response, 'realtime-create', { limit: 20, windowMs: 60_000 })) return;
    if (!siteJsonRequest(request)) return send(403, { error: 'Open Afterframe on its configured address to create a Watch Party.' });
    const parsed = await readJsonBody(request, 16_384);
    if (parsed.tooLarge) return send(413, { error: 'Watch Party payload is too large.' });
    if (parsed.invalid) return send(400, { error: 'Invalid Watch Party payload.' });
    const created = realtimeHub.createParty(parsed.value || {}, clientAddress(request));
    if (created.error) return send(created.status || 429, { error: created.error }, { 'cache-control': 'no-store' });
    setPartyCookie(response, created.code, created.memberToken);
    return send(200, created, { 'cache-control': 'no-store' });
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
      if (parsed.tooLarge) return send(413, { error: 'Watch Party request is too large.' });
      if (parsed.invalid) return send(400, { error: 'Invalid Watch Party request.' });
      const cookieToken = readCookieValue(request, partyCookieName(code));
      const payload = parsed.value && typeof parsed.value === 'object'
        ? { ...parsed.value, memberToken: parsed.value.memberToken || cookieToken }
        : { memberToken: cookieToken };
      if (action === 'join') {
        const joined = realtimeHub.joinParty(code, parsed.value?.name);
        if (!joined) return send(404, { error: 'Watch Party room not found.' });
        if (joined.full) return send(409, { error: 'This Watch Party room is full.' });
        setPartyCookie(response, joined.code, joined.memberToken);
        return send(200, joined, { 'cache-control': 'no-store' });
      }
      if (action === 'leave') {
        realtimeHub.leaveParty(code, payload.memberToken || parsed.value?.memberId);
        clearPartyCookie(response, code);
        return send(200, { ok: true }, { 'cache-control': 'no-store' });
      }
      if (action === 'state') {
        const res = realtimeHub.updatePartyState(code, payload);
        if (res.status === 200 && payload.memberToken) setPartyCookie(response, code, payload.memberToken);
        return send(res.status, res.error ? { error: res.error } : { room: res.room }, { 'cache-control': 'no-store' });
      }
      if (action === 'resync') {
        const res = realtimeHub.requestPartyResync(code, payload);
        if (res.status === 200 && payload.memberToken) setPartyCookie(response, code, payload.memberToken);
        return send(res.status, res.error ? { error: res.error } : { ok: true, room: res.room }, { 'cache-control': 'no-store' });
      }
      if (action === 'chat') {
        if (enforceRateLimit(request, response, 'party-chat', { limit: 60, windowMs: 60_000 })) return;
        const res = realtimeHub.postPartyChat(code, payload);
        if (res.status === 200 && payload.memberToken) setPartyCookie(response, code, payload.memberToken);
        return send(res.status, res.error ? { error: res.error } : { message: res.message }, { 'cache-control': 'no-store' });
      }
    }
  }
  if (pathname === '/api/pair' && request.method === 'POST') {
    if (enforceRateLimit(request, response, 'realtime-create', { limit: 20, windowMs: 60_000 })) return;
    if (!siteJsonRequest(request)) return send(403, { error: 'Invalid origin.' });
    const created = realtimeHub.createPairSession();
    if (created.error) return send(created.status || 503, { error: created.error }, { 'cache-control': 'no-store' });
    return send(200, created, { 'cache-control': 'no-store' });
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
      if (parsed.tooLarge) return send(413, { error: 'Remote command payload is too large.' });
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

async function handleComicsGetRoute(request, response, pathname, searchParams, send) {
  if (pathname === '/api/comics/counts' && enforceRateLimit(request, response, 'comics-counts', { limit: 15, windowMs: 60_000 })) return;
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
  if (error?.statusCode === 429) return send(429, { error: error.message || 'Daily anime stream lookup quota reached. Try again later.' });
  const status = error?.upstreamStatus;
  if (status === 404) return send(404, { error: notFoundMessage });
  if (status === 429) return send(429, { error: 'EmnexAnime is temporarily limiting requests. Try again shortly.' });
  if (includeBusy && status === 503) return send(503, { error: 'EmnexAnime is busy. Try again shortly.' });
  return send(502, { error: unavailableMessage });
}

async function handleEmnexStreamRoute(request, response, match, searchParams, send) {
  if (isFeatureDisabled('emnex')) return send(503, { error: 'EmnexAnime is temporarily disabled.' });
  if (!hasEmnexKey()) return send(503, { error: 'EmnexAnime is not configured on this server.' });
  if (enforceRateLimit(request, response, 'emnex-stream', { limit: 15, windowMs: 60_000 })) return;
  const params = parseEmnexStreamParams(searchParams);
  if (params.error) return send(400, { error: params.error });
  if (params.refresh && enforceRateLimit(request, response, 'anime-refresh', { limit: 6, windowMs: 60_000 })) return;
  const ip = clientAddress(request);
  const [, animeId, episode] = match;
  try {
    const stream = await emnexEpisode(Number(animeId), Number(episode), { ...params, clientIp: ip });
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

async function handleEmnexServersRoute(request, response, match, searchParams, send) {
  if (isFeatureDisabled('emnex')) return send(503, { error: 'EmnexAnime is temporarily disabled.' });
  if (!hasEmnexKey()) return send(503, { error: 'EmnexAnime is not configured on this server.' });
  if (enforceRateLimit(request, response, 'emnex-servers', { limit: 20, windowMs: 60_000 })) return;
  const [, animeId, episode] = match;
  const idType = searchParams.get('idType') || 'anilist';
  if (idType !== 'anilist' && idType !== 'mal') return send(400, { error: 'Invalid anime identifier type.' });
  const ip = clientAddress(request);
  try {
    return send(200, await emnexServers(Number(animeId), Number(episode), idType, false, { clientIp: ip }));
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
    const source = await animeStreamSource(type, id, Number(season), episodeNumber, {
      tvdbId: title?.external_ids?.tvdb_id,
      seasons: title?.seasons,
    });
    return send(200, { source, emnex: hasEmnexKey() });
  } catch {
    return send(502, { error: 'The anime player is temporarily unavailable.' });
  }
}

async function handleEmnexMoviesStreamRoute(request, response, match, searchParams, send) {
  if (isFeatureDisabled('emnexmovies')) return send(503, { error: 'EmnexMovies is temporarily disabled.' });
  if (!hasEmnexMoviesKey()) return send(503, { error: 'EmnexMovies is not configured on this server.' });
  if (enforceRateLimit(request, response, 'emnexmovies-stream', { limit: 15, windowMs: 60_000 })) return;
  const [, mediaType, tmdbId] = match;
  const refresh = searchParams.get('refresh') === '1';
  if (refresh && enforceRateLimit(request, response, 'movies-refresh', { limit: 6, windowMs: 60_000 })) return;
  let season;
  let episode;
  if (mediaType === 'tv') {
    const rawSeason = searchParams.get('s') || '';
    const rawEpisode = searchParams.get('e') || '';
    if (!/^[1-9]\d{0,3}$/.test(rawSeason) || !/^[1-9]\d{0,3}$/.test(rawEpisode)) {
      return send(400, { error: 'Invalid episode coordinates.' });
    }
    season = Number(rawSeason);
    episode = Number(rawEpisode);
  }
  const ip = clientAddress(request);
  try {
    const stream = await emnexMoviesStream(mediaType, Number(tmdbId), { season, episode, refresh, clientIp: ip });
    return send(200, stream);
  } catch (error) {
    if (error?.statusCode === 429) return send(429, { error: error.message || 'Daily movie stream lookup quota reached. Try again later.' });
    if (error?.statusCode === 400) return send(400, { error: error.message || 'Invalid request.' });
    const status = error?.upstreamStatus;
    if (status === 404) return send(404, { error: 'No EmnexMovies stream is available for this title.' });
    if (status === 429) return send(429, { error: 'EmnexMovies is temporarily limiting requests. Try again shortly.' });
    if (status === 503) return send(503, { error: 'EmnexMovies is busy. Try again shortly.' });
    return send(502, { error: 'EmnexMovies stream is temporarily unavailable.' });
  }
}

async function handleAnimeGetRoutes(request, response, pathname, searchParams, send) {
  const fillerRoute = /^\/api\/anime\/tv\/([1-9]\d{0,9})\/filler$/.exec(pathname);
  if (fillerRoute) {
    if (enforceRateLimit(request, response, 'anime-filler', { limit: 15, windowMs: 60_000 })) return;
    if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings to use the full catalog.' });
    const guide = await animeFillerGuide(Number(fillerRoute[1]), await titleMetadata('tv', fillerRoute[1]), {
      loadSeason: season => titleMetadata('tv', fillerRoute[1], String(season)),
    });
    return send(200, guide, guide.status === 'available' ? publicCatalogCache : { 'cache-control': 'public, max-age=60' });
  }
  const emnexStreamRoute = /^\/api\/anime\/stream\/([1-9]\d{0,9})\/([1-9]\d{0,4})$/.exec(pathname);
  if (emnexStreamRoute) return handleEmnexStreamRoute(request, response, emnexStreamRoute, searchParams, send);
  const emnexServersRoute = /^\/api\/anime\/servers\/([1-9]\d{0,9})\/([1-9]\d{0,4})$/.exec(pathname);
  if (emnexServersRoute) return handleEmnexServersRoute(request, response, emnexServersRoute, searchParams, send);
  const anime = /^\/api\/anime\/(movie|tv)\/([1-9]\d{0,9})$/.exec(pathname);
  if (anime) return handleAnimeSourceRoute(anime, searchParams, send);
  return UNHANDLED;
}

async function handleImdbAndFactsRoutes(request, response, pathname, searchParams, send) {
  if (pathname === '/api/imdb') {
    if (enforceRateLimit(request, response, 'imdb-lookup', { limit: 10, windowMs: 60_000 })) return;
    return send(200, { rating: await imdbRating(searchParams.get('id'), searchParams.get('status') === '1', clientAddress(request)) }, publicCatalogCache);
  }
  if (pathname === '/api/imdb/cached') {
    const keys = [...new Set((searchParams.get('titles') || '').split(','))].filter(key => /^(movie|tv):[1-9]\d{0,9}$/.test(key)).slice(0, 100);
    return send(200, keys.length ? await cachedFacts(keys) : { ratings: {}, facts: {} }, publicCatalogCache);
  }
  if (pathname === '/api/catalog/facts') {
    if (enforceRateLimit(request, response, 'catalog-facts', { limit: 20, windowMs: 60_000 })) return;
    const keys = [...new Set((searchParams.get('titles') || '').split(','))].filter(key => /^(movie|tv):[1-9]\d{0,9}$/.test(key)).slice(0, 20);
    return send(200, { facts: keys.length && hasTmdbCredential() ? await catalogFacts(keys) : {} }, publicCatalogCache);
  }
  return UNHANDLED;
}

async function handleTitleExtraRoutes(request, response, pathname, searchParams, send) {
  const related = /^\/api\/(movie|tv)\/([1-9]\d{0,9})\/related$/.exec(pathname);
  if (related) {
    if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings to use the full catalog.' });
    const [, type, id] = related;
    const data = await cacheMetadata(`related:${type}:${id}`, 12 * 3600000, () => tmdb(`/${type}/${id}/recommendations`, { language: 'en-US', page: 1 }));
    return send(200, { results: data.results.filter(item => !item.adult).slice(0, 8).map(item => ({ ...item, media_type: type })) }, publicCatalogCache);
  }
  const ratingsMapRoute = /^\/api\/tv\/([1-9]\d{0,9})\/ratings-map$/.exec(pathname);
  if (ratingsMapRoute) {
    if (enforceRateLimit(request, response, 'ratings-map', { limit: 20, windowMs: 60_000 })) return;
    if (!hasTmdbCredential()) return send(503, { error: 'Connect the catalog in Settings to use the full catalog.' });
    const season = searchParams.get('season');
    const page = searchParams.get('page');
    if ((season !== null && !/^[1-9]\d{0,3}$/.test(season)) || (page !== null && !/^(0|[1-9]\d{0,3})$/.test(page))) {
      return send(400, { error: 'Invalid ratings season or page.' });
    }
    return send(200, await tvRatingsMap(ratingsMapRoute[1], {
      season: Number(season || 0), page: Number(page || 0), clientIp: clientAddress(request),
    }), publicCatalogCache);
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

async function handleSegmentsAndArchiveRoutes(request, response, pathname, searchParams, send) {
  if (pathname === '/api/segments') {
    if (enforceRateLimit(request, response, 'segments', { limit: 30, windowMs: 60_000 })) return;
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
    const extraGenre = filters.category && filters.category !== 'Anime' ? filters.category : '';
    return send(200, await discover('tv', page, { ...filters, category: 'Anime', extraCategory: extraGenre }, collection), publicCatalogCache);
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
    return handleComicsGetRoute(request, response, pathname, searchParams, send);
  }
  const emnexMoviesRoute = /^\/api\/movies\/stream\/(movie|tv)\/([1-9]\d{0,9})$/.exec(pathname);
  if (emnexMoviesRoute) return handleEmnexMoviesStreamRoute(request, response, emnexMoviesRoute, searchParams, send);
  const animeResult = await handleAnimeGetRoutes(request, response, pathname, searchParams, send);
  if (animeResult !== UNHANDLED) return animeResult;
  const imdbResult = await handleImdbAndFactsRoutes(request, response, pathname, searchParams, send);
  if (imdbResult !== UNHANDLED) return imdbResult;
  const extraResult = await handleTitleExtraRoutes(request, response, pathname, searchParams, send);
  if (extraResult !== UNHANDLED) return extraResult;
  const segmentResult = await handleSegmentsAndArchiveRoutes(request, response, pathname, searchParams, send);
  if (segmentResult !== UNHANDLED) return segmentResult;
  return handleTmdbCatalogRoutes(pathname, searchParams, send);
}

export async function handleApi(request, response, url) {
  const send = (statusCode, body, extraHeaders = {}) => json(response, statusCode, body, extraHeaders, request);
  const { pathname, searchParams } = url;
  if (pathname === '/api/health' && request.method === 'GET') return handleHealthRoute(request, response, send);
  if (enforceApiRateLimit(request, response, pathname)) return;
  // Health probes, playback saves and background jobs aren't catalog activity.
  if (request.method === 'GET' && /^\/api\/(?:home|movie|tv|catalog|discover|search|anime-discovery|airing-schedule)(?:\/|$)/.test(pathname)) {
    lastCatalogRequest = Date.now();
  }
  if (pathname === '/api/status' && request.method === 'GET') {
    const monitor = searchParams.get('monitor') === '1' && process.env.AFTERFRAME_EXTERNAL_RELEASES === '1';
    return send(200, { ...connectionStatus(), providers: { binge: !isFeatureDisabled('binge'), emnexMovies: hasEmnexMoviesKey() && !isFeatureDisabled('emnexmovies') },
      ...(monitor ? { jobs: await scheduledJobStatus() } : {}) });
  }
  if (request.method === 'GET') {
    const partyEvents = /^\/api\/party\/([A-Za-z0-9]{6})\/events$/.exec(pathname);
    if (partyEvents) {
      if (enforceRateLimit(request, response, 'sse-connect', { limit: 20, windowMs: 60_000 })) return;
      const token = readCookieValue(request, partyCookieName(partyEvents[1]));
      const sub = realtimeHub.subscribeParty(partyEvents[1], request, response, token, clientAddress(request),
        () => setPartyCookie(response, partyEvents[1], token));
      if (sub === 'limit') return send(429, { error: 'Too many active Watch Party connections.' });
      if (sub === 'forbidden') return send(403, { error: 'Join this Watch Party room before subscribing to events.' });
      if (!sub) return send(404, { error: 'Watch Party room not found.' });
      return;
    }
    const pairEvents = /^\/api\/pair\/([A-Za-z0-9]{6})\/events$/.exec(pathname);
    if (pairEvents) {
      if (enforceRateLimit(request, response, 'sse-connect', { limit: 20, windowMs: 60_000 })) return;
      const sub = realtimeHub.subscribePair(pairEvents[1], request, response, clientAddress(request));
      if (sub === 'limit') return send(429, { error: 'Too many active TV pairing connections.' });
      if (!sub) return send(404, { error: 'Pairing code not found.' });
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
    const account = await currentAccount(request);
    const previewPolicy = account ? { limit: 80, windowMs: 15 * 60_000 } : { limit: 15, windowMs: 15 * 60_000 };
    if (enforceRateLimit(request, response, account ? 'mal-preview-auth' : 'mal-preview-anon', previewPolicy)) return;
    const ceiling = checkGlobalCeiling();
    if (!ceiling.allowed) {
      return send(429, { error: 'Afterframe is temporarily busy. Try again shortly.' }, { 'retry-after': String(ceiling.retryAfterSeconds) });
    }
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
  if (isRailwayHealthRequest(request)) return true;
  return publicOrigin ? request.headers.host === publicOrigin.host : localHosts.has(request.headers.host);
}

function isCrossSiteRequest(request) {
  const fetchSite = request.headers?.['sec-fetch-site'];
  return typeof fetchSite === 'string' && fetchSite.trim().toLowerCase() === 'cross-site';
}

const RATE_LIMIT_PATH_BUCKETS = new Set([
  '/api/health', '/api/status', '/api/account', '/api/connection', '/api/import',
  '/api/party', '/api/pair', '/api/comics', '/api/anime', '/api/movies', '/api/tv', '/api/movie',
  '/api/search', '/api/discover', '/api/airing-schedule', '/api/catalog', '/api/mal',
]);

function normalize429PathBucket(pathname) {
  const prefix = pathname.split('/').slice(0, 3).join('/');
  return RATE_LIMIT_PATH_BUCKETS.has(prefix) ? prefix : '/api/_other';
}

function attachApiLogging(request, response, pathname) {
  if (!publicOrigin || !pathname.startsWith('/api/')) return;
  const requestId = randomUUID();
  const started = performance.now();
  response.setHeader('x-request-id', requestId);
  response.once('finish', () => {
    if (pathname === '/api/health' && response.statusCode === 200 && performance.now() - started < 250) return;
    if (response.statusCode === 429) {
      logSecurityEvent('access_429', { path: normalize429PathBucket(pathname), ip: clientAddress(request) });
      return;
    }
    console.log(JSON.stringify({
      requestId, method: request.method, path: pathname,
      status: response.statusCode, durationMs: Math.round(performance.now() - started),
    }));
  });
}

function acquireIpSlot(ipMap, ip, limit) {
  const current = ipMap.get(ip) || 0;
  if (current >= limit) return false;
  ipMap.set(ip, current + 1);
  return true;
}

function releaseIpSlot(ipMap, ip) {
  const current = (ipMap.get(ip) || 1) - 1;
  if (current <= 0) ipMap.delete(ip);
  else ipMap.set(ip, current);
}

function tryAcquireComicMediaSlot(ip) {
  if (activeComicMedia >= maxConcurrentComicMedia) return false;
  const current = activeComicMediaByIp.get(ip) || 0;
  if (current >= maxConcurrentComicMediaPerIp) return false;
  activeComicMedia++;
  activeComicMediaByIp.set(ip, current + 1);
  return true;
}

function drainComicMediaWaiters() {
  if (!comicMediaWaiters.length || activeComicMedia >= maxConcurrentComicMedia) return;
  for (let i = 0; i < comicMediaWaiters.length && activeComicMedia < maxConcurrentComicMedia; ) {
    const waiter = comicMediaWaiters[i];
    if (tryAcquireComicMediaSlot(waiter.ip)) {
      comicMediaWaiters.splice(i, 1);
      waiter.accept();
      continue;
    }
    i++;
  }
}

function acquireComicMediaSlot(ip, response) {
  if (tryAcquireComicMediaSlot(ip)) return Promise.resolve(true);
  const queuedForIp = comicMediaWaiters.filter(waiter => waiter.ip === ip).length;
  if (comicMediaWaiters.length >= maxQueuedComicMedia || queuedForIp >= maxQueuedComicMediaPerIp) {
    return Promise.resolve(false);
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      response.off('close', onClose);
      resolve(ok);
    };
    const waiter = { ip, accept: () => finish(true) };
    const remove = () => {
      const idx = comicMediaWaiters.indexOf(waiter);
      if (idx !== -1) comicMediaWaiters.splice(idx, 1);
    };
    const onClose = () => {
      if (response.writableEnded) return;
      remove();
      finish(false);
    };
    const timer = setTimeout(() => {
      remove();
      finish(false);
    }, comicMediaQueueTimeoutMs);
    timer.unref?.();
    comicMediaWaiters.push(waiter);
    response.once('close', onClose);
  });
}

function releaseComicMediaSlot(ip) {
  activeComicMedia = Math.max(0, activeComicMedia - 1);
  releaseIpSlot(activeComicMediaByIp, ip);
  drainComicMediaWaiters();
}

async function streamComicPage(request, response, pathname) {
  if (isCrossSiteRequest(request)) return json(response, 403, { error: 'Cross-site media requests are not allowed.' });
  const budget = canSpendEgress('comic_proxy');
  if (!budget.allowed) return json(response, 503, { error: budget.message });
  if (enforceRateLimit(request, response, 'comic-media', { limit: 180, windowMs: 60_000 })) return;
  const ip = clientAddress(request);
  const queuedAt = performance.now();
  if (!(await acquireComicMediaSlot(ip, response))) {
    if (response.destroyed || response.writableEnded) return;
    console.warn(JSON.stringify({ event: 'comic-capacity', type: 'Page', waitMs: Math.round(performance.now() - queuedAt) }));
    return json(response, 503, { error: 'Too many active image requests. Try again shortly.' }, { 'retry-after': '3' });
  }
  const controller = new AbortController();
  response.once('close', () => { if (!response.writableEnded) controller.abort(); });
  try {
    const image = await comicPageResponse(pathname, controller.signal);
    if (!image?.body) return json(response, 404, { error: 'Comic page unavailable.' });
    const normalizedType = image.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!allowedImageTypes.has(normalizedType)) {
      await image.body.cancel();
      return json(response, 502, { error: 'Comic page unavailable.' });
    }
    const length = image.headers.get('content-length');
    if (length && Number(length) > maxComicPageBytes) {
      await image.body.cancel();
      return json(response, 413, { error: 'Comic page exceeds size limit.' });
    }
    const cap = request.method === 'HEAD' ? null : createByteCapStream(maxComicPageBytes, 'comic_proxy', Number(length));
    if (!cap && request.method !== 'HEAD') {
      await image.body.cancel();
      return json(response, 503, { error: 'Media bandwidth budget reached.' });
    }
    if (cap) response.once('close', () => cap.destroy());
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
    return await pipeline(Readable.fromWeb(image.body), cap, response);
  } finally {
    releaseComicMediaSlot(ip);
  }
}

async function streamComicCover(request, response, pathname) {
  if (isCrossSiteRequest(request)) return json(response, 403, { error: 'Cross-site media requests are not allowed.' });
  const budget = canSpendEgress('comic_proxy');
  if (!budget.allowed) return json(response, 503, { error: budget.message });
  if (enforceRateLimit(request, response, 'comic-cover', { limit: 240, windowMs: 60_000 })) return;
  const ip = clientAddress(request);
  const queuedAt = performance.now();
  if (!(await acquireComicMediaSlot(ip, response))) {
    if (response.destroyed || response.writableEnded) return;
    console.warn(JSON.stringify({ event: 'comic-capacity', type: 'Cover', waitMs: Math.round(performance.now() - queuedAt) }));
    return json(response, 503, { error: 'Too many active image requests. Try again shortly.' }, { 'retry-after': '3' });
  }
  const controller = new AbortController();
  response.once('close', () => { if (!response.writableEnded) controller.abort(); });
  try {
    const cover = await comicCoverResponse(pathname, controller.signal);
    if (!cover?.body) return json(response, 404, { error: 'Comic cover unavailable.' });
    const length = cover.headers.get('content-length');
    if (length && Number(length) > maxComicCoverBytes) {
      await cover.body.cancel();
      return json(response, 413, { error: 'Comic cover exceeds size limit.' });
    }
    const cap = request.method === 'HEAD' ? null : createByteCapStream(maxComicCoverBytes, 'comic_proxy', Number(length));
    if (!cap && request.method !== 'HEAD') {
      await cover.body.cancel();
      return json(response, 503, { error: 'Media bandwidth budget reached.' });
    }
    if (cap) response.once('close', () => cap.destroy());
    response.writeHead(200, {
      'content-type': 'image/jpeg',
      ...(length && /^\d+$/.test(length) ? { 'content-length': length } : {}),
      'cache-control': 'public, max-age=86400',
      'cross-origin-resource-policy': 'same-origin',
    });
    if (request.method === 'HEAD') {
      await cover.body.cancel();
      return response.end();
    }
    return await pipeline(Readable.fromWeb(cover.body), cap, response);
  } finally {
    releaseComicMediaSlot(ip);
  }
}

async function handleArchiveStream(request, response, pathname) {
  if (isCrossSiteRequest(request)) return json(response, 403, { error: 'Cross-site media requests are not allowed.' });
  if (enforceRateLimit(request, response, 'stream', { limit: 30, windowMs: 60_000 })) return;
  const ip = clientAddress(request);
  if (activeArchiveStreams >= maxConcurrentArchiveStreams || !acquireIpSlot(activeArchiveByIp, ip, maxConcurrentArchiveStreamsPerIp)) {
    return json(response, 503, { error: 'Too many active streams. Try again shortly.' });
  }
  activeArchiveStreams++;
  try {
    return await relayArchive(request, response, pathname, json);
  } finally {
    activeArchiveStreams = Math.max(0, activeArchiveStreams - 1);
    releaseIpSlot(activeArchiveByIp, ip);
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
  const server = createServer(async (request, response) => {
    applySecurityHeaders(response);
    if (!isAllowedHost(request)) {
      logSecurityEvent('host_rejected', { ip: clientAddress(request) });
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
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 512;
  return server;
}

const releaseCheck = createReleaseCheck(
  async id => {
    const details = await cacheMetadata(`release:${id}`, releaseCacheTtl, () => tmdb(`/tv/${id}`, { language: 'en-US' }));
    if (!isAnimeTitle(details)) return details;
    return enrichAnimeDetails(id, details, season => rawTitleMetadata('tv', id, String(season))).catch(() => details);
  },
  hasTmdbCredential,
  (id, season) => titleMetadata('tv', id, season),
  (comicId, language) => latestComicChapter(comicId, language),
);

async function runReleaseWorker() {
  const deadline = setTimeout(() => {
    console.error('Release worker exceeded its nine-minute deadline');
    process.exit(1);
  }, 9 * 60000);
  try {
    await loadInitialCredentials();
    if (!hasTmdbCredential()) throw new Error('Release worker requires TMDB credentials');
    await releaseCheck();
    await completeReleaseJob();
    if (await claimMetadataTrim()) await trimStoredMetadata();
    console.info(JSON.stringify({ event: 'release-check-complete', ...cacheStats() }));
  } finally {
    await Promise.all([closeAccountStorage(), closeMetadataPool(), imdbDataset.close()]);
    clearTimeout(deadline);
  }
}

export async function startApiServer() {
  if (process.env.NODE_ENV === 'production' && !publicOrigin && process.env.AFTERFRAME_ALLOW_LOCAL_PROD !== '1') {
    throw new Error('AFTERFRAME_ORIGIN must be set in production.');
  }
  await loadInitialCredentials();
  await initBudgetStore();
  imdbDataset.onDemand = true;
  // Sample locally. No client identifiers, URLs or external telemetry traffic.
  const sampleMemory = () => console.info(JSON.stringify({
    event: 'memory', ...process.memoryUsage(), ...cacheStats(), activeArchiveStreams, activeComicMedia,
  }));
  const memoryTimer = setInterval(sampleMemory, 15 * 60_000);
  memoryTimer.unref();
  sampleMemory();
  const server = createApiServer();
  const prewarmHotAnime = async () => {
    const now = Date.now();
    const tmdbClient = hasTmdbCredential() ? tmdb : null;
    if (now - lastAnimeScheduleRequest < catalogActivityWindow) await prewarmAnimeSchedule(now, tmdbClient);
    if (now - lastAnimeDiscoveryRequest < catalogActivityWindow) await prewarmSeasonalAnime(now, tmdbClient, Boolean(tmdbClient));
  };
  const stopRefresh = refreshMetadataPeriodically(async key => {
    const match = key.match(/^title:v2:(movie|tv):(\d{1,10}):(\d{0,4})$/);
    if (match && hasTmdbCredential()) await titleMetadata(match[1], match[2], match[3], true);
  }, prewarmHotAnime, () => Date.now() - lastCatalogRequest < catalogActivityWindow);
  const stopReleases = process.env.AFTERFRAME_EXTERNAL_RELEASES === '1' ? () => {} : monitorReleases(releaseCheck);
  server.listen(port, process.env.AFTERFRAME_HOST || '127.0.0.1', () => console.log(`Afterframe API is listening on port ${port}`));

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(memoryTimer);
    stopRefresh();
    stopReleases();
    realtimeHub.closeAll();
    void flushBudgetStore().catch(() => {});
    server.close(async () => {
      await Promise.allSettled([closeBudgetStore(), closeAccountStorage(), closeMetadataPool(), imdbDataset.close()]);
      process.exit(0);
    });
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}

const isEntrypoint = process.argv[1] && new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href === import.meta.url;
if (isEntrypoint) {
  if (process.argv.includes('--release-once')) await runReleaseWorker();
  else await startApiServer();
}
