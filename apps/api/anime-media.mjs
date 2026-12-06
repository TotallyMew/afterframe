import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fetchAnimeScraper } from './catalog/anime-scraper.mjs';
import { readTextWithLimit } from './http-client.mjs';

let active = 0;
export async function relayAnimeMedia(request, response, token, send) {
  if (!token || token.length > 12000 || !/^[\w-]+\.[\w-]+$/.test(token))
    return send(400, { error: 'Invalid anime media link.' });
  const range = request.headers.range;
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) return send(416, { error: 'Invalid byte range.' });
  if (active >= 16) return send(503, { error: 'Too many active anime streams.' });
  active++;
  let upstream;
  const cancel = () => {
    void upstream?.body?.cancel().catch(() => {});
  };
  response.once?.('close', cancel);
  try {
    upstream = await fetchAnimeScraper(`/v1/media/${token}`, { media: true, range });
    const mime = upstream.headers.get('content-type') || 'application/octet-stream';
    if (/mpegurl/i.test(mime)) {
      const manifest = (await readTextWithLimit(upstream, 2 * 1024 * 1024)).replaceAll(
        '/v1/media/',
        '/api/anime/media/',
      );
      response.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' });
      return response.end(request.method === 'HEAD' ? undefined : manifest);
    }
    const headers = { 'content-type': mime, 'cache-control': 'no-store' };
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(name);
      if (value) headers[name] = value;
    }
    response.writeHead(upstream.status, headers);
    if (request.method === 'HEAD') {
      await upstream.body?.cancel();
      return response.end();
    }
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
    else response.end();
  } catch (error) {
    if (response.headersSent) response.destroy?.();
    else
      return send([403, 404, 410, 416, 429, 503].includes(error.upstreamStatus) ? error.upstreamStatus : 502, {
        error: 'Anime stream is unavailable. Reload the episode.',
      });
  } finally {
    response.off?.('close', cancel);
    active--;
  }
}
