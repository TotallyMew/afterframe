import { cacheMetadata } from './metadata.mjs';
import { consumeProviderBudget } from '../budget.mjs';
import { fetchWithRetry, isCircuitOpen, readJsonWithLimit } from '../http-client.mjs';

const emnexMoviesOrigin = 'https://api.emnexmovies.cc';
const maxEmnexMoviesQueue = 16;
let emnexMoviesQueue = Promise.resolve();
let emnexMoviesQueueDepth = 0;
let lastEmnexMoviesAt = 0;

function emnexMoviesApiKey() {
  return process.env.EMNEX_MOVIES_API_KEY?.trim() || '';
}

export function hasEmnexMoviesKey() {
  return Boolean(emnexMoviesApiKey());
}

function fetchEmnexMovies(url, key, timeoutMs = 12_000) {
  if (isCircuitOpen('emnexmovies')) {
    return Promise.reject(Object.assign(new Error('EmnexMovies is temporarily unavailable.'), { upstreamStatus: 503, circuitOpen: true }));
  }
  if (emnexMoviesQueueDepth >= maxEmnexMoviesQueue) {
    return Promise.reject(Object.assign(new Error('EmnexMovies queue is busy.'), { upstreamStatus: 503 }));
  }
  emnexMoviesQueueDepth++;
  const run = async () => {
    const wait = Math.max(0, 350 - (Date.now() - lastEmnexMoviesAt));
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastEmnexMoviesAt = Date.now();
    return fetchWithRetry(url, {
      headers: { 'x-api-key': key, accept: 'application/json' },
      redirect: 'error',
    }, { timeoutMs, retries: 1, baseDelayMs: 1100, hostKey: 'emnexmovies' });
  };
  const next = emnexMoviesQueue.then(run, run).finally(() => { emnexMoviesQueueDepth = Math.max(0, emnexMoviesQueueDepth - 1); });
  emnexMoviesQueue = next.then(() => undefined, () => undefined);
  return next;
}

function sanitizeEmnexMoviesUrl(raw) {
  if (typeof raw !== 'string') return null;
  const parsed = URL.parse(raw);
  if (parsed?.origin !== emnexMoviesOrigin || parsed.username || parsed.password) return null;
  return parsed.href;
}

function chargeEmnexMoviesBudget(clientIp) {
  if (!clientIp) return;
  const budget = consumeProviderBudget('emnexmovies', clientIp, { dailyGlobal: 1500, dailyPerIp: 120 });
  if (!budget.allowed) {
    throw Object.assign(new Error('Daily movie stream lookup quota reached. Try again later.'), { statusCode: 429 });
  }
}

function isEnglishLang(lang) {
  return /^en(?:g|glish)?$/i.test(lang);
}

function sourcePriorityTier(resolution, lang) {
  if (resolution > 0) {
    if (!lang) return 0;
    if (isEnglishLang(lang)) return 1;
    return 2;
  }
  if (!lang || isEnglishLang(lang)) return 3;
  return 4;
}

function formatSourceLabel(index, quality, resolution, lang) {
  const detail = resolution > 0 ? `${resolution}p` : (quality || 'HD');
  const audioTag = lang || (resolution > 0 ? 'Multi' : '');
  return audioTag ? `Server ${index} · ${detail} ${audioTag}` : `Server ${index} · ${detail}`;
}

export function rankEmnexMovieSources(rawSources) {
  if (!Array.isArray(rawSources)) return [];
  const seen = new Set();
  const candidates = [];
  for (let i = 0; i < rawSources.length; i++) {
    const entry = rawSources[i];
    if (!entry || typeof entry !== 'object') continue;
    const rawUrl = typeof entry.url === 'string' ? entry.url : (typeof entry.streamUrl === 'string' ? entry.streamUrl : '');
    const hls = sanitizeEmnexMoviesUrl(rawUrl);
    if (!hls || seen.has(hls)) continue;
    const format = typeof entry.format === 'string' ? entry.format.trim().toLowerCase() : '';
    const type = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
    const parsed = URL.parse(hls);
    const looksHls = format === 'hls' || type === 'hls' || parsed?.pathname === '/mhls' || parsed?.pathname?.endsWith('.m3u8');
    if (!looksHls) continue;
    seen.add(hls);
    const parsedRes = Number(entry.resolution);
    const resolution = Number.isFinite(parsedRes) && parsedRes > 0 ? Math.round(parsedRes) : 0;
    const quality = typeof entry.quality === 'string' && entry.quality.trim()
      ? entry.quality.trim().slice(0, 24)
      : (resolution > 0 ? `${resolution}p` : 'HD');
    const lang = typeof entry.lang === 'string' ? entry.lang.trim().slice(0, 40) : '';
    candidates.push({
      hls,
      quality,
      resolution,
      lang,
      tier: sourcePriorityTier(resolution, lang),
      order: i,
    });
  }
  candidates.sort((a, b) => (a.tier - b.tier) || (b.resolution - a.resolution) || (a.order - b.order));
  const concrete = candidates.filter(item => item.resolution > 0);
  const selected = concrete.length >= 2 ? concrete : candidates;
  return selected.map((item, idx) => ({
    id: `server-${idx + 1}`,
    label: formatSourceLabel(idx + 1, item.quality, item.resolution, item.lang),
    quality: item.quality,
    resolution: item.resolution,
    lang: item.lang,
    hls: item.hls,
  }));
}

function sanitizeSubtitles(rawSubs) {
  if (!Array.isArray(rawSubs)) return [];
  const seen = new Set();
  const subtitles = [];
  for (const entry of rawSubs) {
    const subUrl = sanitizeEmnexMoviesUrl(entry?.url);
    const lang = typeof entry?.lang === 'string' ? entry.lang.trim().slice(0, 80) : '';
    if (!subUrl || !lang || seen.has(subUrl)) continue;
    seen.add(subUrl);
    subtitles.push({ lang, url: subUrl, default: Boolean(entry?.default) });
  }
  return subtitles;
}

/**
 * Resolve ranked, sanitized EmnexMovies v2 HLS sources for a movie or TV episode.
 * @param {'movie' | 'tv'} type
 * @param {number | string} tmdbId
 * @param {{ season?: number; episode?: number; refresh?: boolean; clientIp?: string }} [options]
 */
export async function emnexMoviesStream(type, tmdbId, { season, episode, refresh = false, clientIp = '' } = {}) {
  const key = emnexMoviesApiKey();
  if (!key) throw Object.assign(new Error('EmnexMovies is not configured.'), { statusCode: 503 });
  if (type !== 'movie' && type !== 'tv') {
    throw Object.assign(new Error('Invalid media type.'), { statusCode: 400 });
  }
  const numericId = Number(tmdbId);
  if (!Number.isSafeInteger(numericId) || numericId < 1) {
    throw Object.assign(new Error('Invalid title ID.'), { statusCode: 400 });
  }
  const numericSeason = type === 'tv' ? Number(season) : 0;
  const numericEpisode = type === 'tv' ? Number(episode) : 0;
  if (type === 'tv' && (!Number.isSafeInteger(numericSeason) || numericSeason < 1 || !Number.isSafeInteger(numericEpisode) || numericEpisode < 1)) {
    throw Object.assign(new Error('Invalid episode coordinates.'), { statusCode: 400 });
  }
  const cacheKey = `emnex-movies-source:v1:${type}:${numericId}:${numericSeason}:${numericEpisode}`;
  return cacheMetadata(cacheKey, 15 * 60_000, async () => {
    chargeEmnexMoviesBudget(clientIp);
    const url = type === 'movie'
      ? new URL(`/api/v2/sources/movie/${numericId}`, emnexMoviesOrigin)
      : new URL(`/api/v2/sources/tv/${numericId}`, emnexMoviesOrigin);
    if (type === 'tv') {
      url.searchParams.set('season', String(numericSeason));
      url.searchParams.set('episode', String(numericEpisode));
    }
    const response = await fetchEmnexMovies(url, key, 12_000);
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error('EmnexMovies stream is unavailable.'), { upstreamStatus: response.status });
    }
    const data = await readJsonWithLimit(response, 512 * 1024);
    const rawSources = Array.isArray(data?.sources) ? data.sources : (Array.isArray(data?.processedSources) ? data.processedSources : []);
    const sources = rankEmnexMovieSources(rawSources);
    if (!sources.length) {
      throw Object.assign(new Error('EmnexMovies did not return a playable stream.'), { upstreamStatus: 404 });
    }
    const rawSubs = Array.isArray(data?.subtitles) ? data.subtitles : (Array.isArray(data?.captions) ? data.captions : []);
    return {
      adFree: data?.adFree !== false,
      sources,
      subtitles: sanitizeSubtitles(rawSubs),
    };
  }, refresh);
}
