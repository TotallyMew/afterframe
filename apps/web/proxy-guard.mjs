import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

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
