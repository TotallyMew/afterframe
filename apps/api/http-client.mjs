import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { isPrivateIp, publicOrigin } from './http-settings.mjs';

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_CIRCUITS = 100;
const DNS_CACHE_TTL_MS = 60_000;
const MAX_DNS_CACHE = 256;
const NATIVE_FETCH = globalThis.fetch;
const NUMERIC_IPV4_LIKE = /^(?:0x[\da-f]+|\d+|0[0-7]+)(?:\.(?:0x[\da-f]+|\d+|0[0-7]+)){0,3}$/i;

/** @type {Map<string, { failures: number; openUntil: number }>} */
const circuits = new Map();
/** @type {Map<string, { allowed: boolean; records: Array<{ address: string; family: number }>; expiresAt: number }>} */
const publicHostCache = new Map();

/**
 * Reject hostnames that are private/reserved IP literals, localhost, or resolve to private/reserved IPs.
 * Returns verified public DNS records when available for connection pinning.
 * @param {string} hostname
 * @param {{ lookupFn?: typeof lookup; failClosedOnDnsError?: boolean }} [options]
 * @returns {Promise<Array<{ address: string; family: number }>>}
 */
export async function assertPublicHost(hostname, options = {}) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw Object.assign(new Error('Refused request to non-public host.'), { statusCode: 400 });
  }
  const ipFamily = isIP(host);
  if (ipFamily || NUMERIC_IPV4_LIKE.test(host)) {
    if (isPrivateIp(host)) throw Object.assign(new Error('Refused request to private address.'), { statusCode: 400 });
    return ipFamily ? [{ address: host, family: ipFamily }] : [];
  }
  const now = Date.now();
  const lookupFn = options.lookupFn || lookup;
  const useCache = !options.lookupFn;
  if (useCache) {
    const cached = publicHostCache.get(host);
    if (cached && now < cached.expiresAt) {
      if (!cached.allowed) throw Object.assign(new Error('Refused request to private address.'), { statusCode: 400 });
      return cached.records;
    }
  }
  try {
    const records = await lookupFn(host, { all: true, verbatim: true });
    if (!Array.isArray(records) || records.length === 0) {
      throw Object.assign(new Error('Refused request to unresolved host.'), { statusCode: 400 });
    }
    const blocked = records.some(record => isPrivateIp(record.address));
    if (useCache) {
      if (publicHostCache.size >= MAX_DNS_CACHE) {
        const oldest = publicHostCache.keys().next().value;
        if (oldest) publicHostCache.delete(oldest);
      }
      publicHostCache.set(host, { allowed: !blocked, records: blocked ? [] : records, expiresAt: now + DNS_CACHE_TTL_MS });
    }
    if (blocked) throw Object.assign(new Error('Refused request to private address.'), { statusCode: 400 });
    return records;
  } catch (error) {
    if (error?.statusCode === 400) throw error;
    // Fail closed for every real network fetch (production AND local dev);
    // only allow unresolved test domains when globalThis.fetch is explicitly mocked in unit tests.
    const failClosed = options.failClosedOnDnsError ?? (globalThis.fetch === NATIVE_FETCH || Boolean(publicOrigin));
    if (failClosed) {
      throw Object.assign(new Error('Refused request to host whose DNS could not be verified.'), { statusCode: 400 });
    }
    return [];
  }
}

/**
 * Perform an HTTPS request pinned directly to previously validated public IPs
 * while preserving full TLS SNI and certificate verification for the target hostname.
 * @param {URL} url
 * @param {RequestInit} init
 * @param {{ address: string; family: number } | Array<{ address: string; family: number }>} records
 * @param {typeof httpsRequest} [requestImpl]
 * @returns {Promise<Response>}
 */
export function fetchPinnedHttps(url, init = {}, records, requestImpl = httpsRequest) {
  const pinned = Array.isArray(records) ? records : [records];
  return new Promise((resolve, reject) => {
    /** @type {Record<string, string>} */
    const headers = {};
    if (init.headers) {
      const normalized = new Headers(init.headers);
      normalized.forEach((value, key) => { headers[key] = value; });
    }
    const req = requestImpl({
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port ? Number(url.port) : 443,
      path: `${url.pathname}${url.search}`,
      method: init.method || 'GET',
      headers,
      servername: url.hostname,
      rejectUnauthorized: true,
      lookup(_hostname, opts, callback) {
        if (opts?.all) callback(null, pinned.map(r => ({ address: r.address, family: r.family })));
        else callback(null, pinned[0].address, pinned[0].family);
      },
    }, res => {
      const status = res.statusCode || 502;
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(key, item);
        } else if (value !== undefined) {
          responseHeaders.set(key, value);
        }
      }
      if (status >= 300 && status < 400 && (init.redirect || 'error') === 'error') {
        res.resume();
        reject(new TypeError('Unexpected redirect response.'));
        return;
      }
      const noBody = status === 204 || status === 304 || (init.method || 'GET').toUpperCase() === 'HEAD';
      if (noBody) res.resume();
      const body = noBody ? null : /** @type {any} */ (Readable.toWeb(res));
      resolve(new Response(body, { status, headers: responseHeaders }));
    });
    // An already-expired signal destroys the request before end(). Its async
    // error must have a listener too, otherwise a slow DNS lookup can crash the API.
    req.once('error', reject);
    const onAbort = () => {
      const reason = init.signal?.reason || new DOMException('Aborted', 'AbortError');
      req.destroy(reason instanceof Error ? reason : new Error('Aborted'));
    };
    if (init.signal) {
      if (init.signal.aborted) {
        onAbort();
        return;
      }
      init.signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => init.signal?.removeEventListener('abort', onAbort));
    }
    if (init.body && typeof init.body === 'string') req.end(init.body);
    else if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) req.end(init.body);
    else req.end();
  });
}

/**
 * Validate target URL is HTTPS on a verified public IP and execute a DNS-pinned request
 * in production (falling back to globalThis.fetch when fetch is mocked in unit tests).
 * @param {string | URL} targetUrl
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
export async function fetchPublic(targetUrl, init = {}) {
  const url = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw Object.assign(new Error('Refused request to non-HTTPS or credentialed URL.'), { statusCode: 400 });
  }
  const records = await assertPublicHost(url.hostname);
  /** @type {RequestInit} */
  const requestInit = { redirect: 'error', ...init };
  if (globalThis.fetch === NATIVE_FETCH) {
    if (!records.length) {
      throw Object.assign(new Error('Refused request to host without verified public DNS records.'), { statusCode: 400 });
    }
    return fetchPinnedHttps(url, requestInit, records);
  }
  return fetch(url, requestInit);
}

/**
 * Read a Response body as UTF-8 text while enforcing a strict maximum byte limit.
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
export async function readTextWithLimit(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new Error('Upstream response exceeded size limit.');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let exceeded = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        exceeded = true;
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    if (exceeded) {
      await reader.cancel();
      throw new Error('Upstream response exceeded size limit.');
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Read a Response body as JSON with a strict byte ceiling (defaults to 2 MiB).
 * @param {Response} response
 * @param {number} [maxBytes]
 */
export async function readJsonWithLimit(response, maxBytes = 2 * 1024 * 1024) {
  const text = await readTextWithLimit(response, maxBytes);
  return JSON.parse(text);
}

/**
 * @param {string | null} header
 * @param {number} [maxMs]
 * @returns {number | null}
 */
function parseRetryAfter(header, maxMs = 5000) {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(maxMs, Math.round(seconds * 1000));
  const dateMs = Date.parse(header) - Date.now();
  return Number.isFinite(dateMs) && dateMs > 0 ? Math.min(maxMs, dateMs) : null;
}

/**
 * @param {string} [hostKey]
 * @returns {boolean}
 */
export function isCircuitOpen(hostKey) {
  if (!hostKey) return false;
  const state = circuits.get(hostKey);
  return Boolean(state && Date.now() < state.openUntil);
}

function assertCircuitClosed(hostKey) {
  if (isCircuitOpen(hostKey)) {
    throw Object.assign(new Error(`${hostKey} is temporarily unavailable.`), { circuitOpen: true });
  }
}

function updateCircuitFromResponse(response, config) {
  if (!config.hostKey) return;
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after'), 120_000);
    const cooldownMs = retryAfterMs ? Math.max(config.circuitCooldownMs, retryAfterMs) : config.circuitCooldownMs;
    recordFailure(config.hostKey, config.circuitThreshold, cooldownMs);
    return;
  }
  if (response.ok || response.status < 500) {
    circuits.delete(config.hostKey);
  } else {
    recordFailure(config.hostKey, config.circuitThreshold, config.circuitCooldownMs);
  }
}

function backoffDelay(baseDelayMs, attempt) {
  return Math.round(baseDelayMs * (2 ** attempt) + Math.random() * 120);
}

function delayMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function attemptFetch(url, init, config, attempt) {
  const deadline = AbortSignal.timeout(config.timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  try {
    const response = config.pinPublic
      ? await fetchPublic(url, { redirect: 'error', ...init, signal })
      : await fetch(url, { redirect: 'error', ...init, signal });
    if (RETRYABLE_STATUSES.has(response.status) && attempt < config.retries) {
      const delay = parseRetryAfter(response.headers.get('retry-after')) ?? backoffDelay(config.baseDelayMs, attempt);
      await response.body?.cancel();
      await delayMs(delay);
      return attemptFetch(url, init, config, attempt + 1);
    }
    updateCircuitFromResponse(response, config);
    return response;
  } catch (error) {
    if (init.signal?.aborted || error?.statusCode === 400) throw error;
    if (attempt < config.retries) {
      await delayMs(backoffDelay(config.baseDelayMs, attempt));
      return attemptFetch(url, init, config, attempt + 1);
    }
    if (config.hostKey) recordFailure(config.hostKey, config.circuitThreshold, config.circuitCooldownMs);
    throw error;
  }
}

/**
 * @param {string | URL} url
 * @param {RequestInit} [init]
 * @param {{
 *   timeoutMs?: number;
 *   retries?: number;
 *   baseDelayMs?: number;
 *   hostKey?: string;
 *   circuitThreshold?: number;
 *   circuitCooldownMs?: number;
 *   pinPublic?: boolean;
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function fetchWithRetry(url, init = {}, options = {}) {
  const config = {
    timeoutMs: options.timeoutMs ?? 10_000,
    retries: options.retries ?? 1,
    baseDelayMs: options.baseDelayMs ?? 250,
    hostKey: options.hostKey,
    circuitThreshold: options.circuitThreshold ?? 4,
    circuitCooldownMs: options.circuitCooldownMs ?? 60_000,
    pinPublic: Boolean(options.pinPublic),
  };
  assertCircuitClosed(config.hostKey);
  return attemptFetch(url, init, config, 0);
}

/**
 * @param {string} hostKey
 * @param {number} threshold
 * @param {number} cooldownMs
 */
function recordFailure(hostKey, threshold, cooldownMs) {
  const current = circuits.get(hostKey) || { failures: 0, openUntil: 0 };
  current.failures += 1;
  if (current.failures >= threshold) {
    current.openUntil = Date.now() + cooldownMs;
  }
  circuits.delete(hostKey);
  if (circuits.size >= MAX_CIRCUITS) {
    const oldest = circuits.keys().next().value;
    if (oldest) circuits.delete(oldest);
  }
  circuits.set(hostKey, current);
}

export function resetCircuits() {
  circuits.clear();
  publicHostCache.clear();
}
