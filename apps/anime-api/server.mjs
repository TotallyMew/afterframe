import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { HiAnimeSource } from './sources/hianime.mjs';
import { CatalogResolver } from './catalog.mjs';
import { MediaRelay } from './media.mjs';
import { ScraperError, requireValue } from './errors.mjs';

function authorize(actual, key) {
  if (!key) return true;
  const supplied = Buffer.from(String(actual || ''));
  const expected = Buffer.from(key);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function createAnimeServer({
  source = new HiAnimeSource({ origin: process.env.ANIME_SOURCE_ORIGIN || 'https://hianime.fm' }),
  relay = new MediaRelay({ secret: process.env.ANIME_MEDIA_SECRET || undefined }),
  resolver = new CatalogResolver(source),
  apiKey = process.env.ANIME_SCRAPER_API_KEY || '',
} = {}) {
  if (process.env.NODE_ENV === 'production' && (!apiKey || !process.env.ANIME_MEDIA_SECRET)) {
    throw new Error('ANIME_SCRAPER_API_KEY and ANIME_MEDIA_SECRET must be set in production.');
  }
  let active = 0;
  const rates = new Map();
  const rateSweep = setInterval(() => {
    const now = Date.now();
    for (const [ip, value] of rates) if (value.reset <= now) rates.delete(ip);
  }, 30_000);
  rateSweep.unref?.();
  const server = createServer(async (req, res) => {
    const send = (status, value, headers = {}) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        ...headers,
      });
      res.end(req.method === 'HEAD' ? undefined : Buffer.isBuffer(value) ? value : JSON.stringify(value));
    };
    let counted = false;
    try {
      requireValue((req.url || '').length <= 16000, 'Request URL is too long.');
      const url = new URL(req.url, 'http://localhost');
      if (!['GET', 'HEAD'].includes(req.method))
        return send(405, { error: 'Read-only API.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, HEAD' });
      if (url.pathname === '/health')
        return send(200, { status: 'ok', service: 'afterframe-anime', source: source.id });
      const media = /^\/v1\/media\/([\w.-]+)$/.exec(url.pathname);
      if (!media && !authorize(req.headers['x-api-key'], apiKey))
        return send(401, { error: 'Invalid API key.', code: 'UNAUTHORIZED' });
      const now = Date.now();
      const ip = req.socket.remoteAddress || 'unknown';
      let rate = rates.get(ip);
      if (!rate || rate.reset <= now) {
        if (!rate && rates.size >= 10000) {
          for (const [k, v] of rates) if (v.reset <= now) rates.delete(k);
          if (rates.size >= 10000) return send(503, { error: 'Rate limiter is full.', code: 'BUSY' });
        }
        rate = { count: 0, mediaCount: 0, reset: now + 60000 };
        rates.set(ip, rate);
      }
      if (media) {
        if (++rate.mediaCount > 180)
          return send(429, { error: 'Too many media requests.', code: 'RATE_LIMITED' }, { 'retry-after': '60' });
      } else if (++rate.count > 120) {
        return send(429, { error: 'Too many requests.', code: 'RATE_LIMITED' }, { 'retry-after': '60' });
      }
      if (active >= 16)
        return send(503, { error: 'Scraper is busy. Retry shortly.', code: 'BUSY' }, { 'retry-after': '2' });
      active++;
      counted = true;
      if (media) {
        const result = await relay.get(media[1], req.headers.range);
        return send(result.status, result.body, result.headers);
      }
      if (url.pathname === '/v1/sources')
        return send(200, {
          sources: [
            {
              id: source.id,
              origin: source.origin,
              capabilities: ['search', 'details', 'episodes', 'sub', 'dub', 'hls', 'subtitles'],
            },
          ],
        });
      if (url.pathname === '/v1/search')
        return send(
          200,
          await source.search(url.searchParams.get('q') || '', Number(url.searchParams.get('page') || 1)),
        );
      const anime = /^\/v1\/anime\/([a-z0-9-]+)(?:\/(episodes|servers|stream))?$/.exec(url.pathname);
      const catalog = /^\/v1\/catalog\/(anilist|mal)\/([1-9]\d{0,8})(?:\/(servers|stream))?$/.exec(url.pathname);
      if (!anime && !catalog) return send(404, { error: 'Route not found.', code: 'NOT_FOUND' });
      const action = anime?.[2] || catalog?.[3] || '';
      const episode = url.searchParams.get('episode') || '1';
      if (action === 'stream' || action === 'servers')
        requireValue(/^[1-9]\d{0,4}(?:\.\d{1,2})?$/.test(episode), 'Invalid episode number.');
      const type = url.searchParams.get('type') || 'sub';
      const provider = url.searchParams.get('provider') || '';
      const refresh = url.searchParams.get('refresh') === '1';
      requireValue(['sub', 'dub'].includes(type), 'Invalid audio type.');
      requireValue(!provider || /^[a-z0-9-]{1,32}$/.test(provider), 'Invalid server.');
      if (refresh && (rate.refreshCount = (rate.refreshCount || 0) + 1) > 6)
        return send(429, { error: 'Too many refresh requests.', code: 'RATE_LIMITED' }, { 'retry-after': '60' });
      const match = catalog ? await resolver.resolve(catalog[1], catalog[2]) : null;
      const id = anime?.[1] || match.id;
      if (catalog && !action) return send(200, match);
      if (!action) return send(200, await source.details(id));
      if (action === 'episodes') return send(200, { episodes: await source.episodes(id) });
      if (action === 'servers')
        return send(200, {
          servers: (await source.servers(id, episode)).map(({ provider, type }) => ({ provider, type })),
        });
      return send(200, relay.publish(await source.stream(id, episode, { type, provider, refresh })));
    } catch (error) {
      const known = error instanceof ScraperError;
      send(known ? error.status : 502, {
        code: known ? error.code : 'SOURCE_UNAVAILABLE',
        error: known ? error.message : 'The source could not be reached. Retry later.',
      });
    } finally {
      if (counted) active--;
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 256;
  server.on('close', () => clearInterval(rateSweep));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.ANIME_HOST || '127.0.0.1';
  const port = Number(process.env.ANIME_PORT || 4180);
  const server = createAnimeServer();
  server.listen(port, host, () => console.log(`Afterframe Anime scraper listening on ${host}:${port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}
