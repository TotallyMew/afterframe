import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { pipeline } from 'node:stream/promises';

export const proxyPrefixes = ['/api/', '/art/', '/stream/', '/comic-cover/', '/comic-page/'];
export const readOnlyProxyPrefixes = ['/art/', '/stream/', '/comic-cover/', '/comic-page/'];

const suspiciousEncodingPattern = /(?:%2e|%2f|%5c|%00|\.\.|\\|\0)/i;

export function hasSuspiciousPathEncoding(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return true;
  const rawPath = rawUrl.split(/[?#]/, 1)[0];
  return suspiciousEncodingPattern.test(rawPath);
}

export function matchProxyPrefix(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null;
  const rawPath = rawUrl.split(/[?#]/, 1)[0];
  return proxyPrefixes.find(prefix => rawPath.startsWith(prefix)) || null;
}

export function sanitizeUpstreamPath(rawUrl, upstream, expectedPrefix = '') {
  if (hasSuspiciousPathEncoding(rawUrl)) return null;
  try {
    const base = upstream instanceof URL ? upstream : new URL(upstream);
    const parsed = new URL(rawUrl, base);
    if (parsed.origin !== base.origin) return null;
    const matchedPrefix = proxyPrefixes.find(prefix => parsed.pathname.startsWith(prefix));
    if (!matchedPrefix) return null;
    if (expectedPrefix && matchedPrefix !== expectedPrefix) return null;
    const tail = parsed.pathname.slice(matchedPrefix.length);
    if (tail.includes('..') || tail.includes('\\')) return null;
    const encodedTail = tail
      .split('/')
      .map(segment => encodeURIComponent(decodeURIComponent(segment)))
      .join('/');
    const query = new URLSearchParams(parsed.search).toString();
    return query ? `${matchedPrefix}${encodedTail}?${query}` : `${matchedPrefix}${encodedTail}`;
  } catch {
    return null;
  }
}

function secretsMatch(actual, expected) {
  if (typeof actual !== 'string' || !expected) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function forwardedClientIp(request, {
  publicOrigin,
  isPrivateIp,
  trustCloudflare = false,
  cloudflareOriginSecret = '',
  trustProxyHops = 1,
}) {
  const remote = request.socket?.remoteAddress || '127.0.0.1';
  if (publicOrigin && isPrivateIp(remote)) {
    if (trustCloudflare && (!cloudflareOriginSecret || secretsMatch(request.headers['x-afterframe-cf-secret'], cloudflareOriginSecret))) {
      const cfIp = request.headers['cf-connecting-ip'];
      if (typeof cfIp === 'string') {
        const clean = cfIp.trim();
        if (clean && !/[\s,]/.test(clean) && clean.length <= 64 && isIP(clean) !== 0) return clean;
      }
    }
    const incoming = request.headers['x-forwarded-for'];
    if (typeof incoming === 'string' && incoming.trim()) {
      const parts = incoming.split(',').map(part => part.trim()).filter(Boolean);
      const hops = Math.max(1, Number(trustProxyHops) || 1);
      if (parts.length) return parts[Math.max(0, parts.length - hops)];
    }
  }
  return remote;
}

export const coldWakeRetryDelaysMs = [250, 500, 1000, 1500, 2000, 2000];

const RETRYABLE_UPSTREAM_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
]);

export function isRetryableUpstreamError(error, { idempotent, connected }) {
  return RETRYABLE_UPSTREAM_CODES.has(error?.code) && (idempotent || !connected);
}

function readBufferedBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      fn(value);
    };
    request.on('data', chunk => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        const error = Object.assign(new Error('Request body is too large.'), { code: 'ERR_BODY_TOO_LARGE' });
        finish(reject, error);
        request.destroy?.();
        return;
      }
      chunks.push(buf);
    });
    request.once('end', () => finish(resolve, Buffer.concat(chunks, total)));
    request.once('error', error => finish(reject, error));
    request.once('aborted', () => finish(reject, Object.assign(new Error('Client aborted.'), { code: 'ERR_CLIENT_ABORT' })));
  });
}

export function forwardWithColdWakeRetry({
  request,
  response,
  upstream,
  safePath,
  headers,
  timeout,
  isSse = false,
  activeSseResponses = null,
  onReply,
  copyHeaders = null,
  proxyRequestFn,
  retryDelaysMs = coldWakeRetryDelaysMs,
  maxBufferedBodyBytes = 2_097_152,
}) {
  const isReadMethod = request.method === 'GET' || request.method === 'HEAD';
  const reqHeaders = { ...headers };
  let settled = false;
  let clientClosed = false;
  let retryTimer = null;
  let currentProxy = null;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  if (isSse && activeSseResponses) activeSseResponses.add(response);
  response.once('close', () => {
    clientClosed = true;
    clearRetryTimer();
    if (isSse && activeSseResponses) activeSseResponses.delete(response);
    currentProxy?.destroy();
  });

  const sendAttempt = (attempt, body) => {
    if (settled || clientClosed || response.destroyed) return;
    let connected = false;
    const proxy = proxyRequestFn({
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port,
      method: request.method,
      path: safePath,
      headers: reqHeaders,
      timeout,
    }, incoming => {
      if (settled || clientClosed || response.destroyed) {
        incoming.resume?.();
        return;
      }
      settled = true;
      clearRetryTimer();
      const rawStatus = incoming.statusCode ?? 502;
      const statusCode = rawStatus >= 300 && rawStatus < 400 && rawStatus !== 304 ? 502 : rawStatus;
      copyHeaders?.(incoming.headers, response);
      response.writeHead(statusCode);
      pipeline(incoming, response).catch(() => response.destroy());
    });
    currentProxy = proxy;
    proxy.once('socket', socket => {
      if (socket?.connecting) {
        socket.once('connect', () => { connected = true; });
      } else {
        connected = true;
      }
    });
    proxy.once('timeout', () => {
      proxy.destroy(Object.assign(new Error('Upstream timeout'), { code: 'ETIMEDOUT' }));
    });
    proxy.once('error', error => {
      if (proxy !== currentProxy || settled || clientClosed || response.destroyed) return;
      if (response.headersSent) {
        settled = true;
        clearRetryTimer();
        response.destroy();
        return;
      }
      if (attempt < retryDelaysMs.length && isRetryableUpstreamError(error, { idempotent: isReadMethod, connected })) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          sendAttempt(attempt + 1, body);
        }, retryDelaysMs[attempt]);
        return;
      }
      settled = true;
      clearRetryTimer();
      onReply(response, 502, 'The Afterframe API is unavailable.');
    });
    if (body !== null) proxy.end(body);
    else proxy.end();
  };

  if (isReadMethod) {
    sendAttempt(0, null);
    return;
  }

  readBufferedBody(request, maxBufferedBodyBytes).then(body => {
    if (clientClosed || response.destroyed) return;
    reqHeaders['content-length'] = String(body.length);
    delete reqHeaders['transfer-encoding'];
    sendAttempt(0, body);
  }, error => {
    if (settled || clientClosed || response.destroyed) return;
    settled = true;
    if (error?.code === 'ERR_BODY_TOO_LARGE') {
      onReply(response, 413, 'Request body is too large.');
    } else if (error?.code !== 'ERR_CLIENT_ABORT') {
      onReply(response, 400, 'Invalid request body.');
    }
  });
}
