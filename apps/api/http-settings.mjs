import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import ipaddr from 'ipaddr.js';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const publicOrigin = process.env.AFTERFRAME_ORIGIN ? new URL(process.env.AFTERFRAME_ORIGIN) : null;
if (publicOrigin && (publicOrigin.protocol !== 'https:' || publicOrigin.href !== `${publicOrigin.origin}/`)) {
  throw new Error('AFTERFRAME_ORIGIN must be an HTTPS origin.');
}

function buildContentPolicy() {
  const bingeFrame = ['1', 'true', 'on'].includes(process.env.AFTERFRAME_DISABLE_BINGE?.trim().toLowerCase()) ? '' : ' https://bingeapi.st';
  const turnstile = Boolean(process.env.TURNSTILE_SITE_KEY?.trim());
  const scriptSrc = turnstile ? "script-src 'self' https://challenges.cloudflare.com" : "script-src 'self'";
  const frameSrc = turnstile
    ? `frame-src${bingeFrame} https://cinesrc.st https://www.youtube-nocookie.com https://challenges.cloudflare.com`
    : `frame-src${bingeFrame} https://cinesrc.st https://www.youtube-nocookie.com`;
  const directives = [
    "default-src 'self'",
    scriptSrc,
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: https://image.tmdb.org https://s4.anilist.co https://static.tvmaze.com https://archive.org https://*.archive.org https://uploads.mangadex.org",
    "media-src 'self' blob: https://archive.org https://*.archive.org https://upload.wikimedia.org https://api.emnexanime.site https://api.emnexmovies.cc",
    "connect-src 'self' https://api.emnexanime.site https://api.emnexmovies.cc https://opensubtitles-v3.strem.io https://subs5.strem.io https://subs.bright67.online https://uploads.mangadex.org",
    frameSrc,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ];
  if (publicOrigin) directives.push('upgrade-insecure-requests');
  return directives.join('; ');
}

export function applySecurityHeaders(response) {
  response.setHeader('content-security-policy', buildContentPolicy());
  response.setHeader('x-frame-options', 'DENY');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
  response.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (publicOrigin) response.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
}

export function negotiateEncoding(acceptEncoding) {
  if (typeof acceptEncoding !== 'string' || !acceptEncoding) return null;
  const lower = acceptEncoding.toLowerCase();
  if (/\bbr\b/.test(lower)) return 'br';
  if (/\bgzip\b/.test(lower)) return 'gzip';
  return null;
}

export async function compressBuffer(buffer, encoding) {
  if (!encoding || buffer.length < 1024) return { buffer, encoding: null };
  try {
    if (encoding === 'br') {
      const compressed = await brotliAsync(buffer, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
      });
      return compressed.length < buffer.length ? { buffer: compressed, encoding: 'br' } : { buffer, encoding: null };
    }
    if (encoding === 'gzip') {
      const compressed = await gzipAsync(buffer, { level: 6 });
      return compressed.length < buffer.length ? { buffer: compressed, encoding: 'gzip' } : { buffer, encoding: null };
    }
  } catch {
    // Fall back to uncompressed response if compression fails.
  }
  return { buffer, encoding: null };
}

export function isPrivateIp(address) {
  if (typeof address !== 'string' || !address) return true;
  const clean = address.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!clean) return true;
  try {
    const parsed = ipaddr.parse(clean);
    if (parsed.kind() === 'ipv6') {
      const v6 = /** @type {ipaddr.IPv6} */ (parsed);
      if (v6.isIPv4MappedAddress()) {
        return v6.toIPv4Address().range() !== 'unicast';
      }
      // Check NAT64 well-known prefix 64:ff9b::/96 (embedded IPv4 in last 32 bits)
      const parts = v6.parts;
      if (parts[0] === 0x0064 && parts[1] === 0xff9b && parts[2] === 0 && parts[3] === 0 && parts[4] === 0 && parts[5] === 0) {
        const embedded = ipaddr.fromByteArray([
          (parts[6] >> 8) & 0xff, parts[6] & 0xff,
          (parts[7] >> 8) & 0xff, parts[7] & 0xff,
        ]);
        if (embedded.range() !== 'unicast') return true;
      }
      // Reject IPv4-compatible ::/96 and 6to4 2002::/16 or any non-unicast range
      if (parts[0] === 0 && parts[1] === 0 && parts[2] === 0 && parts[3] === 0 && parts[4] === 0 && parts[5] === 0) {
        return true;
      }
      if (parts[0] === 0x2002) return true;
      return v6.range() !== 'unicast';
    }
    return parsed.range() !== 'unicast';
  } catch {
    // Fail closed on unparseable/malformed IP literals (e.g. octal/hex/shortened IPv4).
    return true;
  }
}
