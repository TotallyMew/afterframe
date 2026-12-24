import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { archiveCatalog, archiveFileUrl } from '@afterframe/shared/catalog';
import { canSpendEgress, createByteCapStream } from './budget.mjs';
import { archiveEdition, archiveIdPattern } from './catalog/archive.mjs';
import { fetchPublic } from './http-client.mjs';

const catalog = new Map(archiveCatalog.map(item => [item.key, item]));
const maxArchiveRedirects = 5;
const maxArchiveChunkBytes = 16 * 1024 * 1024;
const maxArchiveResponseBytes = 25 * 1024 * 1024;
const maxStreamDurationMs = 60_000;

function isAllowedArchiveHost(hostname) {
  const host = hostname.toLowerCase();
  return host === 'archive.org' || host.endsWith('.archive.org') || host === 'upload.wikimedia.org';
}

function normalizeArchiveRange(rangeHeader) {
  if (!rangeHeader) return { ok: true, header: '' };
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2])) return { ok: false, header: '' };
  if (match[1] && !match[2]) {
    const start = Number(match[1]);
    if (!Number.isSafeInteger(start) || start < 0) return { ok: false, header: '' };
    return { ok: true, header: `bytes=${start}-${start + maxArchiveChunkBytes - 1}` };
  }
  if (match[1] && match[2]) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return { ok: false, header: '' };
    const clampedEnd = Math.min(end, start + maxArchiveChunkBytes - 1);
    return { ok: true, header: `bytes=${start}-${clampedEnd}` };
  }
  const suffix = Number(match[2]);
  if (!Number.isSafeInteger(suffix) || suffix < 1) return { ok: false, header: '' };
  return { ok: true, header: `bytes=-${Math.min(suffix, maxArchiveChunkBytes)}` };
}

async function fetchArchiveWithRedirects(startUrl, method, headers, signal) {
  let current = new URL(startUrl);
  for (let hop = 0; hop <= maxArchiveRedirects; hop++) {
    if (current.protocol !== 'https:' || current.username || current.password || !isAllowedArchiveHost(current.hostname)) {
      throw new Error('Archive redirect target is not allowed.');
    }
    const upstream = await fetchPublic(current, { method, signal, headers, redirect: 'manual' });
    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get('location');
      await upstream.body?.cancel();
      if (!location || hop === maxArchiveRedirects) throw new Error('Archive redirect limit exceeded.');
      current = new URL(location, current);
      continue;
    }
    return upstream;
  }
  throw new Error('Archive redirect limit exceeded.');
}

async function resolveArchiveStream(pathname) {
  const [, , key, episodeKey] = pathname.split('/');
  const item = catalog.get(key);
  const archiveId = key.startsWith('archive-') ? key.slice('archive-'.length) : '';
  const edition = !item && !episodeKey && archiveIdPattern.test(archiveId) ? await archiveEdition(archiveId) : null;
  const media = episodeKey
    ? item?.episodes?.find(episode => episode.key === episodeKey)?.media
    : item?.media || edition?.media;
  return { item, media };
}

async function handleRangeNotSatisfiable(upstream, response, sendJson) {
  const contentRange = upstream.headers.get('content-range');
  await upstream.body?.cancel();
  const extra = contentRange && /^bytes \*\/\d+$/.test(contentRange) ? { 'content-range': contentRange } : {};
  return sendJson(response, 416, { error: 'Requested range not satisfiable.' }, extra);
}

function buildStreamHeaders(upstream, item, type) {
  const headers = {
    'cache-control': item ? 'private, max-age=3600' : 'no-store',
    'content-type': type,
    'cross-origin-resource-policy': 'same-origin',
  };
  for (const name of ['content-length', 'content-range', 'accept-ranges', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}

export async function relayArchive(request, response, pathname, sendJson) {
  const budget = canSpendEgress('archive_proxy');
  if (!budget.allowed) {
    return sendJson(response, 503, { error: budget.message });
  }
  const { item, media } = await resolveArchiveStream(pathname);
  if (!media) return sendJson(response, 404, { error: 'Archive stream unavailable.' });
  const url = archiveFileUrl(media);
  const normalizedRange = normalizeArchiveRange(request.headers.range);
  if (!normalizedRange.ok) return sendJson(response, 416, { error: 'Invalid byte range.' });
  const effectiveRange = normalizedRange.header || (request.method === 'GET' ? `bytes=0-${maxArchiveChunkBytes - 1}` : '');

  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), 18_000);
  response.once('close', () => {
    if (!response.writableEnded) controller.abort();
  });
  let upstream;
  try {
    upstream = await fetchArchiveWithRedirects(
      url,
      request.method,
      effectiveRange ? { Range: effectiveRange } : {},
      controller.signal,
    );
  } catch {
    if (response.destroyed || response.writableEnded) return;
    return sendJson(response, 502, { error: 'The video source could not serve this stream.' });
  } finally {
    clearTimeout(connectTimer);
  }
  if (upstream.status === 416) {
    return handleRangeNotSatisfiable(upstream, response, sendJson);
  }
  const type = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (![200, 206].includes(upstream.status) || !type?.startsWith('video/')) {
    await upstream.body?.cancel();
    return sendJson(response, 502, { error: 'The video source could not serve this stream.' });
  }
  const declaredLength = Number(upstream.headers.get('content-length'));
  if (request.method !== 'HEAD' && Number.isFinite(declaredLength) && declaredLength > maxArchiveResponseBytes) {
    await upstream.body?.cancel();
    return sendJson(response, 413, { error: 'Requested video chunk exceeds proxy limit. Use direct playback.' });
  }
  if (request.method === 'HEAD' || !upstream.body) {
    response.writeHead(upstream.status, buildStreamHeaders(upstream, item, type));
    await upstream.body?.cancel();
    return response.end();
  }
  const cap = createByteCapStream(maxArchiveResponseBytes, 'archive_proxy', declaredLength);
  if (!cap) {
    await upstream.body.cancel();
    return sendJson(response, 503, { error: 'Media bandwidth budget reached.' });
  }
  const streamTimer = setTimeout(() => {
    controller.abort();
    if (!response.writableEnded) response.destroy();
  }, maxStreamDurationMs);
  streamTimer.unref();
  try {
    response.writeHead(upstream.status, buildStreamHeaders(upstream, item, type));
    await pipeline(Readable.fromWeb(upstream.body), cap, response);
  } finally {
    cap.destroy();
    clearTimeout(streamTimer);
  }
}
