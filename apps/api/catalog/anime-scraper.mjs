import { cacheMetadata } from './metadata.mjs';
import { fetchWithRetry, readTextWithLimit } from '../http-client.mjs';

function configuration() {
  const raw = process.env.ANIME_SCRAPER_URL?.trim();
  if (!raw) return null;
  const url = new URL(raw);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error('Invalid ANIME_SCRAPER_URL. Use the service origin.');
  return { origin: url.origin, key: process.env.ANIME_SCRAPER_API_KEY?.trim() || '' };
}

export function hasAnimeScraper() {
  try {
    return Boolean(configuration());
  } catch {
    return false;
  }
}

export async function fetchAnimeScraper(path, { media = false, range = '' } = {}) {
  const config = configuration();
  if (!config) throw Object.assign(new Error('Anime scraper is not configured.'), { upstreamStatus: 503 });
  const target = new URL(path, config.origin);
  if (target.origin !== config.origin || !target.pathname.startsWith(media ? '/v1/media/' : '/v1/catalog/'))
    throw new Error('Invalid scraper path.');
  const response = await fetchWithRetry(target, {
    headers: {
      accept: media ? '*/*' : 'application/json',
      ...(config.key ? { 'x-api-key': config.key } : {}),
      ...(range ? { range } : {}),
    },
    redirect: 'error',
  }, { timeoutMs: media ? 20000 : 24000, retries: 0, hostKey: 'anime-scraper' });
  if (!response.ok && response.status !== 416) {
    await response.body?.cancel();
    throw Object.assign(new Error('Anime scraper is unavailable.'), { upstreamStatus: response.status });
  }
  return response;
}

function mediaPath(value) {
  return typeof value === 'string' && /^\/v1\/media\/[\w-]+\.[\w-]+$/.test(value) && value.length < 12000
    ? value.replace('/v1/media/', '/api/anime/media/')
    : null;
}

export async function scraperServers(id, episode, idType = 'anilist') {
  const config = configuration();
  const path = `/v1/catalog/${idType}/${id}/servers?episode=${episode}`;
  return cacheMetadata(`anime-scraper:servers:v1:${config?.origin}:${idType}:${id}:${episode}`, 60000, async () => {
    const response = await fetchAnimeScraper(path);
    const data = JSON.parse(await readTextWithLimit(response, 1024 * 1024));
    return {
      servers: (Array.isArray(data.servers) ? data.servers : []).filter(
        (s) => /^[a-z0-9-]{1,32}$/.test(s?.provider) && ['sub', 'dub'].includes(s?.type),
      ),
    };
  });
}

export async function scraperEpisode(
  id,
  episode,
  { type = 'sub', provider = '', idType = 'anilist', refresh = false } = {},
) {
  const config = configuration();
  const params = new URLSearchParams({
    episode: String(episode),
    type,
    ...(provider ? { provider } : {}),
    ...(refresh ? { refresh: '1' } : {}),
  });
  return cacheMetadata(
    `anime-scraper:stream:v1:${config?.origin}:${idType}:${id}:${episode}:${type}:${provider}`,
    30000,
    async () => {
      const response = await fetchAnimeScraper(`/v1/catalog/${idType}/${id}/stream?${params}`);
      const data = JSON.parse(await readTextWithLimit(response, 1024 * 1024));
      const hls = mediaPath(data?.hls);
      if (!hls || !['sub', 'dub'].includes(data.type))
        throw Object.assign(new Error('Scraper returned an invalid stream.'), { upstreamStatus: 502 });
      const timing = (value) =>
        Number.isFinite(value?.start) && Number.isFinite(value?.end) && value.start >= 0 && value.end > value.start + 1
          ? { start: value.start, end: value.end }
          : null;
      return {
        hls,
        type: data.type,
        provider: typeof data.provider === 'string' ? data.provider.slice(0, 32) : 'anime-scraper',
        subtitles: (Array.isArray(data.subtitles) ? data.subtitles : []).flatMap((entry) => {
          const url = mediaPath(entry?.url);
          return url && typeof entry.lang === 'string' && entry.lang.trim()
            ? [{ url, lang: entry.lang.trim().slice(0, 80), default: entry.default === true }]
            : [];
        }),
        intro: timing(data.intro),
        outro: timing(data.outro),
        servers: (Array.isArray(data.servers) ? data.servers : []).filter(
          (s) => /^[a-z0-9-]{1,32}$/.test(s?.provider) && ['sub', 'dub'].includes(s?.type),
        ),
        availableTypes: { sub: data.availableTypes?.sub === true, dub: data.availableTypes?.dub === true },
        ...(['sub', 'dub'].includes(data.fallbackFrom) ? { fallbackFrom: data.fallbackFrom } : {}),
      };
    },
    refresh,
  );
}
