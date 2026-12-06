import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { ScraperError } from './errors.mjs';

export function publicUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ScraperError('INVALID_URL', 'Invalid upstream URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new ScraperError('UNSAFE_URL', 'Only public HTTPS sources are supported.');
  }
  return url;
}

export function publicAddress(raw) {
  try {
    return ipaddr.process(raw).range() === 'unicast';
  } catch {
    return false;
  }
}

export async function resolvePublic(hostname, resolver = lookup) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await resolver(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((entry) => !publicAddress(entry.address))) {
    throw new ScraperError('UNSAFE_HOST', 'Private and reserved network destinations are blocked.');
  }
  return addresses.find((entry) => entry.family === 4) || addresses[0];
}

// Every redirect gets a new check, and DNS is pinned to the checked address for the connection.
export async function readPublic(
  raw,
  { headers = {}, method = 'GET', body, maxBytes = 4 * 1024 * 1024, timeout = 12000 } = {},
) {
  const deadline = AbortSignal.timeout(timeout);
  let url = publicUrl(raw);
  for (let hop = 0; hop <= 4; hop++) {
    deadline.throwIfAborted();
    const pinned = await Promise.race([
      resolvePublic(url.hostname),
      new Promise((_, reject) =>
        deadline.addEventListener('abort', () => reject(new ScraperError('TIMEOUT', 'Source timed out.', 504)), {
          once: true,
        }),
      ),
    ]);
    const result = await new Promise((resolve, reject) => {
      const req = request(
        url,
        {
          agent: false,
          method,
          signal: deadline,
          headers: { 'user-agent': 'AfterframeAnime/1.0', 'accept-encoding': 'identity', ...headers },
          lookup: (_host, options, done) =>
            options.all ? done(null, [pinned]) : done(null, pinned.address, pinned.family),
        },
        (response) => {
          const status = response.statusCode || 502;
          if ([301, 302, 303, 307, 308].includes(status)) {
            response.destroy();
            resolve({ status, headers: response.headers, body: Buffer.alloc(0), url: url.href });
            return;
          }
          const chunks = [];
          let bytes = 0;
          response.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > maxBytes)
              response.destroy(new ScraperError('TOO_LARGE', 'Source response exceeded the size limit.'));
            else chunks.push(chunk);
          });
          response.on('error', reject);
          response.on('end', () =>
            resolve({ status, headers: response.headers, body: Buffer.concat(chunks), url: url.href }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    if ([301, 302, 303, 307, 308].includes(result.status)) {
      if (!result.headers.location || hop === 4)
        throw new ScraperError('REDIRECT', 'Source redirected too many times.');
      url = publicUrl(new URL(result.headers.location, url).href);
      continue;
    }
    return result;
  }
}

export function expectOk(result) {
  if (result.status === 403 || result.status === 429)
    throw new ScraperError('SOURCE_BLOCKED', 'The source blocked or limited this server. Retry later.', 503);
  if (result.status === 404)
    throw new ScraperError('NOT_FOUND', 'The source does not have this title or episode.', 404);
  if (result.status < 200 || result.status >= 300)
    throw new ScraperError('SOURCE_UNAVAILABLE', 'The source is unavailable.');
  return result;
}
