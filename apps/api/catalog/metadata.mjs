import { promisify } from 'node:util';
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import pg from 'pg';
import { consumeProviderBudget, resetProviderBudget } from '../budget.mjs';
import { fetchWithRetry, readTextWithLimit } from '../http-client.mjs';
import { imdbDataset } from './imdb-dataset.mjs';

const gzip = promisify(gzipCb);
const gunzip = promisify(gunzipCb);

const database = process.env.DATABASE_URL?.trim();
const pool = database ? new pg.Pool({ connectionString: database, max: 2, connectionTimeoutMillis: 2500, statement_timeout: 3500 }) : null;
pool?.on('error', () => { /* Metadata remains available from TMDb. */ });
let omdbKey = process.env.OMDB_API_KEY?.trim();
const requests = new Map();
const memory = new Map();
const writes = new Map();
const missingRatings = new Map();
const missingRatingsLimit = 500;
const missingRatingsTtl = 3 * 60_000;
const omdbMissingCache = new Map();
const omdbMissingLimit = 2000;
const omdbMissingTtl = 30 * 60_000;
let schema;
const maxOmdbDaily = 800;
const maxOmdbPerIpDaily = 20;
const refreshWindow = 36 * 3600000;
const MAX_PERSISTED_METADATA_ROWS = 10_000;
const MAX_STORED_PAYLOAD_BYTES = 64 * 1024 * 1024;
let writesSinceCleanup = 0;
const MAX_PERSISTED_PAYLOAD_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_GZIP_BYTES = 12 * 1024 * 1024;

const PERSISTABLE_KEY_PATTERN = /^(?:title:v2:|basic:|imdb:|comics:genres$|comics:title:|comics:related:|comics:chcount:|comics:browse:|comics:readable-updates:|comics:feed:|comics:native-chapters:|comics:weeb:|comics:scans:|comics:atsu:|comics:pill:|person:|studio:|collection:|universe:|ratings-map:|related:|filler:|mal:|aniskip:|introdb:|emnex-servers:|anilist-mal:|mal-anilist:|anilist-schedule:|weekly-anime:|anime-season:|weekly-tv:|trending:|discover:|tv-schedule-catalog:|tv-schedule-details:|release:)/;

export function isPersistableMetadataKey(key) {
  return typeof key === 'string' && key.length <= 240 && PERSISTABLE_KEY_PATTERN.test(key);
}

async function dbQuery(sql, values) {
  if (!pool) return;
  try {
    schema ??= pool.query(`CREATE TABLE IF NOT EXISTS afterframe_metadata (
      cache_key text PRIMARY KEY, payload jsonb NOT NULL, expires_at timestamptz NOT NULL
    );
    CREATE INDEX IF NOT EXISTS afterframe_metadata_expires ON afterframe_metadata (expires_at);
    CREATE TABLE IF NOT EXISTS afterframe_snapshots (
      snapshot_key text PRIMARY KEY, payload bytea NOT NULL, etag text, updated_at bigint NOT NULL
    )`).catch(error => { schema = undefined; throw error; });
    await schema;
    return await pool.query(sql, values);
  } catch {
    return undefined;
  }
}

export async function loadMetadataSnapshot(key) {
  if (!pool || typeof key !== 'string' || !key || key.length > 120) return null;
  const result = await dbQuery('SELECT payload, etag, updated_at FROM afterframe_snapshots WHERE snapshot_key = $1', [key]);
  const row = result?.rows?.[0];
  if (!row?.payload) return null;
  try {
    const raw = await gunzip(row.payload);
    return {
      data: JSON.parse(raw.toString('utf8')),
      etag: row.etag || '',
      updatedAt: Number(row.updated_at) || 0,
    };
  } catch {
    return null;
  }
}

export async function saveMetadataSnapshot(key, data, etag = '') {
  if (!pool || typeof key !== 'string' || !key || key.length > 120) return;
  try {
    const compressed = await gzip(Buffer.from(JSON.stringify(data), 'utf8'));
    if (compressed.byteLength > MAX_SNAPSHOT_GZIP_BYTES) return;
    await dbQuery(`
      INSERT INTO afterframe_snapshots (snapshot_key, payload, etag, updated_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT (snapshot_key) DO UPDATE SET payload = EXCLUDED.payload, etag = EXCLUDED.etag, updated_at = EXCLUDED.updated_at`,
    [key, compressed, etag || '', Date.now()]);
  } catch { /* Snapshot persistence is best-effort. */ }
}

const memoryLimit = 600;
// Full title responses include cast, artwork and videos. An entry count alone
// allows hundreds of large responses to stay resident for twelve hours.
const memoryByteLimit = 8 * 1024 * 1024;
const idleByteLimit = 2 * 1024 * 1024;
let memoryBytes = 0;

export function cacheStats() {
  return { entries: memory.size, serializedBytes: memoryBytes, loads: requests.size, writes: writes.size,
    ratings: imdbDataset.index?.count ?? 0, metadataClients: pool?.totalCount ?? 0 };
}

function evict(key) {
  const saved = memory.get(key);
  if (!saved) return;
  memoryBytes -= saved.bytes;
  memory.delete(key);
}

function writeMemory(key, payload, expires, serialized, persisted = false) {
  evict(key);
  if (key.startsWith('imdb:') || key.startsWith('title:v2:')) missingRatings.clear();
  const bytes = Buffer.byteLength(serialized ?? '', 'utf8');
  if (bytes > memoryByteLimit) return;
  while (memory.size >= memoryLimit || memoryBytes + bytes > memoryByteLimit) {
    evict(memory.keys().next().value);
  }
  memory.set(key, { payload, expires, bytes, persisted });
  memoryBytes += bytes;
}

function trimIdleMetadata() {
  const now = Date.now();
  for (const [key, entry] of memory) {
    // Keep stale fallbacks for upstream outages when no database backs them.
    if (entry.persisted && entry.expires <= now) evict(key);
  }
  for (const [key, entry] of memory) {
    if (memoryBytes <= idleByteLimit) break;
    if (entry.persisted) evict(key);
  }
}

export function peekMetadata(key) {
  const saved = memory.get(key);
  if (!saved || saved.expires <= Date.now()) return undefined;
  memory.delete(key);
  memory.set(key, saved);
  return saved.payload;
}

export async function readStaleMetadata(key) {
  const saved = memory.get(key);
  if (saved) return saved.payload;
  if (!isPersistableMetadataKey(key)) return undefined;
  const result = await dbQuery('SELECT payload FROM afterframe_metadata WHERE cache_key = $1', [key]);
  return result?.rows?.[0]?.payload;
}

export async function closeMetadataPool() {
  await Promise.allSettled([...writes.values()]);
  return pool?.end();
}

function persistMetadata(key, serialized, expires) {
  if (!pool || !isPersistableMetadataKey(key) || (writes.size >= 100 && !writes.has(key))) return;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSISTED_PAYLOAD_BYTES) return;
  const write = (writes.get(key) || Promise.resolve()).then(() => dbQuery(`
    INSERT INTO afterframe_metadata (cache_key, payload, expires_at) VALUES ($1, $2, $3)
    ON CONFLICT (cache_key) DO UPDATE SET
      payload = CASE WHEN afterframe_metadata.payload = EXCLUDED.payload
        THEN afterframe_metadata.payload ELSE EXCLUDED.payload END,
      expires_at = EXCLUDED.expires_at`,
  [key, serialized, new Date(expires)]));
  writes.set(key, write);
  const finish = result => {
    if (result?.rowCount) writesSinceCleanup++;
    if (writes.get(key) !== write) return;
    writes.delete(key);
    const entry = memory.get(key);
    if (result?.rowCount && entry?.expires === expires) entry.persisted = true;
  };
  void write.then(finish, finish);
}

export async function cacheMetadata(key, ttl, load, refresh = false) {
  const saved = memory.get(key);
  const now = Date.now();
  const isFresh = (payload, expires) => expires > now && (typeof ttl !== 'function' || expires <= now + ttl(payload));
  if (!refresh && saved && isFresh(saved.payload, saved.expires)) {
    memory.delete(key);
    memory.set(key, saved);
    return saved.payload;
  }
  if (requests.has(key)) return requests.get(key);
  const persistable = isPersistableMetadataKey(key);
  const pending = (async () => {
    // Let Postgres reject expired rows before reading large JSON payloads.
    // A forced refresh only needs the stored payload if the provider fails.
    const result = persistable && !refresh
      ? await dbQuery('SELECT payload, expires_at FROM afterframe_metadata WHERE cache_key = $1 AND expires_at > $2', [key, new Date(now)])
      : undefined;
    const stored = result?.rows[0];
    if (!refresh && stored && isFresh(stored.payload, stored.expires_at.getTime())) {
      writeMemory(key, stored.payload, stored.expires_at.getTime(), JSON.stringify(stored.payload), true);
      return stored.payload;
    }
    try {
      const payload = await load();
      const ttlMs = typeof ttl === 'function' ? ttl(payload) : ttl;
      if (ttlMs > 0) {
        const expires = Date.now() + ttlMs;
        const serialized = JSON.stringify(payload);
        writeMemory(key, payload, expires, serialized);
        if (persistable && serialized !== undefined) persistMetadata(key, serialized, expires);
      }
      return payload;
    } catch (error) {
      if (saved || stored) return saved ? saved.payload : stored.payload;
      if (pool && persistable) {
        const fallback = await dbQuery('SELECT payload FROM afterframe_metadata WHERE cache_key = $1', [key]);
        if (fallback?.rows?.length) return fallback.rows[0].payload;
      }
      throw error;
    }
  })().finally(() => requests.delete(key));
  requests.set(key, pending);
  return pending;
}

export async function imdbRating(id, strict = false, clientIp = '') {
  if (!/^tt\d{7,12}$/.test(id || '')) return null;
  const official = await imdbDataset.rating(id);
  if (official) return official;
  if (!omdbKey) {
    if (official === undefined && strict) throw new Error('IMDb ratings are temporarily unavailable.');
    return null;
  }
  const now = Date.now();
  const cachedMiss = omdbMissingCache.get(id);
  if (cachedMiss && cachedMiss > now) return null;
  return cacheMetadata(`imdb:${id}`, rating => rating ? 7 * 86400000 : 3600000, async () => {
    const budget = consumeProviderBudget('omdb', clientIp, {
      dailyGlobal: maxOmdbDaily,
      ...(clientIp ? { dailyPerIp: maxOmdbPerIpDaily } : {}),
    });
    if (!budget.allowed) {
      throw new Error(budget.scope === 'ip' ? 'OMDb per-client budget reached' : 'OMDb daily budget reached');
    }
    const response = await requestOmdb(omdbKey, id);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('OMDb unavailable');
    }
    const data = JSON.parse(await readTextWithLimit(response, 256 * 1024));
    if (data.Response !== 'True') {
      if (/not found/i.test(data.Error || '')) {
        if (omdbMissingCache.size >= omdbMissingLimit) {
          const oldest = omdbMissingCache.keys().next().value;
          if (oldest) omdbMissingCache.delete(oldest);
        }
        omdbMissingCache.set(id, Date.now() + omdbMissingTtl);
        return null;
      }
      throw new Error('OMDb lookup failed');
    }
    const score = Number(data.imdbRating);
    const votes = Number(String(data.imdbVotes || '').replaceAll(',', ''));
    return score > 0 && score <= 10 && Number.isInteger(votes) && votes > 0 ? { score, votes } : null;
  }).catch(error => {
    if (strict) {
      throw error;
    }
    return null;
  });
}

function requestOmdb(key, id, useCircuit = true) {
  const url = new URL('https://www.omdbapi.com/');
  url.search = new URLSearchParams({ apikey: key, i: id }).toString();
  return fetchWithRetry(url, { redirect: 'error' }, {
    timeoutMs: 4000,
    retries: 0,
    hostKey: useCircuit ? 'omdb' : undefined,
  });
}

export function hasOmdbKey() {
  return Boolean(omdbKey);
}

export function setOmdbKey(key) {
  if (omdbKey === key) return;
  omdbKey = key;
  resetProviderBudget('omdb');
}

export async function validateOmdbKey(key) {
  const response = await requestOmdb(key, 'tt0111161', false);
  const data = await response.json().catch(() => null);
  if (response.status === 429 || /limit/i.test(data?.Error || '')) {
    return { status: 429, error: 'OMDb has reached its request limit. Try again later.' };
  }
  if (response.status === 401 || response.status === 403 || /key/i.test(data?.Error || '')) {
    return { status: 401, error: 'OMDb rejected the API key.' };
  }
  if (response.ok && data?.Response === 'True') return null;
  return { status: 502, error: 'OMDb could not verify the API key. Try again later.' };
}

function collectMemoryRatings(keys, now) {
  const ratings = {};
  const facts = {};
  const missing = [];
  for (const key of keys) {
    const details = peekMetadata(`title:v2:${key}:`) || peekMetadata(`title:${key}:`) || peekMetadata(`basic:${key}:`);
    const id = details?.external_ids?.imdb_id || details?.imdb_id;
    const rating = imdbDataset.peek(id) || peekMetadata(`imdb:${id}`);
    const cardKey = key.replace(':', '-');
    if (rating) {
      ratings[cardKey] = rating;
      facts[cardKey] = { rating, ratingStatus: 'rated', ...(details?.status ? { status: details.status } : {}) };
    } else if ((missingRatings.get(key) || 0) <= now) {
      missing.push(key);
    }
  }
  return { ratings, facts, missing };
}

function recordMissingRating(key, now) {
  if (missingRatings.size >= missingRatingsLimit) {
    const oldest = missingRatings.keys().next().value;
    if (oldest) missingRatings.delete(oldest);
  }
  missingRatings.set(key, now + missingRatingsTtl);
}

export async function cachedFacts(keys) {
  if (keys.length) await imdbDataset.ensureReady();
  const now = Date.now();
  const { ratings, facts, missing } = collectMemoryRatings(keys, now);
  if (!missing.length) return { ratings, facts };
  const result = await dbQuery(`SELECT regexp_replace(t.cache_key, '^(?:title:v2:|title:|basic:)|:$', '', 'g') AS title,
      COALESCE(t.payload #>> '{external_ids,imdb_id}', t.payload ->> 'imdb_id') AS imdb_id,
      t.payload ->> 'status' AS status, r.payload
    FROM afterframe_metadata t LEFT JOIN afterframe_metadata r ON r.cache_key =
      'imdb:' || COALESCE(t.payload #>> '{external_ids,imdb_id}', t.payload ->> 'imdb_id')
    WHERE t.cache_key = ANY($1::text[])
    ORDER BY t.expires_at`,
  [missing.flatMap(key => [`title:v2:${key}:`, `title:${key}:`, `basic:${key}:`])]);
  for (const row of result?.rows || []) {
    const rating = imdbDataset.peek(row.imdb_id) || row.payload;
    const cardKey = row.title.replace(':', '-');
    if (rating) {
      ratings[cardKey] = rating;
      facts[cardKey] = { rating, ratingStatus: 'rated', ...(row.status ? { status: row.status } : {}) };
    }
  }
  if (!result || !imdbDataset.index) return { ratings, facts };
  for (const key of missing) {
    if (!ratings[key.replace(':', '-')]) recordMissingRating(key, now);
  }
  return { ratings, facts };
}

export async function cachedRatings(keys) {
  return (await cachedFacts(keys)).ratings;
}

async function refreshMetadataRows(rows, refreshTitle, index = 0) {
  if (index >= rows.length) return;
  const key = rows[index].cache_key;
  if (key.startsWith('imdb:')) {
    const imdbId = key.slice(5);
    const official = await imdbDataset.rating(imdbId).catch(() => null);
    const cachedMiss = omdbMissingCache.get(imdbId);
    if (official || !omdbKey || (cachedMiss && cachedMiss > Date.now())) {
      await dbQuery('DELETE FROM afterframe_metadata WHERE cache_key = $1', [key]);
    } else {
      await imdbRating(imdbId).catch(() => {});
    }
  } else {
    await refreshTitle(key).catch(() => {});
  }
  await refreshMetadataRows(rows, refreshTitle, index + 1);
}

// Sort only lengths and keys, never the entire JSON values.
export async function trimStoredMetadata() {
  if (!pool) return;
  const pending = writesSinceCleanup;
  const removed = await dbQuery(`WITH ranked AS (
    SELECT cache_key, expires_at,
      row_number() OVER priority AS position,
      sum(pg_column_size(payload)) OVER priority AS bytes
    FROM afterframe_metadata
    WINDOW priority AS (ORDER BY expires_at DESC, cache_key)
  ) DELETE FROM afterframe_metadata m USING ranked r
    WHERE m.cache_key = r.cache_key AND m.expires_at = r.expires_at
      AND (r.expires_at < now() - interval '7 days' OR r.position > $1 OR r.bytes > $2)`,
  [MAX_PERSISTED_METADATA_ROWS, MAX_STORED_PAYLOAD_BYTES]);
  if (removed) writesSinceCleanup = Math.max(0, writesSinceCleanup - pending);
}

export function refreshMetadataPeriodically(refreshTitle, extraRefresh = null, isActive = () => true) {
  if (!pool && !extraRefresh) return () => {};
  let running = false;
  async function refresh() {
    const active = isActive();
    if (!active) {
      trimIdleMetadata();
      // Ordinary idle ticks stay entirely in memory. A long stretch of
      // background release writes must still respect the disk cache bound.
      if (writesSinceCleanup < 500) return;
    }
    if (pool) {
      await trimStoredMetadata();
      if (!active) return;
      const result = await dbQuery(`SELECT cache_key FROM afterframe_metadata
        WHERE (cache_key LIKE 'title:v2:%' OR cache_key LIKE 'imdb:%')
        AND expires_at <= now() AND expires_at >= $1
        ORDER BY expires_at LIMIT 12`, [new Date(Date.now() - refreshWindow)]);
      await refreshMetadataRows(result?.rows || [], refreshTitle);
    }
    if (active && extraRefresh) await extraRefresh();
  }
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void refresh().catch(() => {
      console.warn('Background metadata refresh failed. Retrying on the next interval.');
    }).finally(() => { running = false; });
  }, 30 * 60000);
  timer.unref();
  return () => clearInterval(timer);
}
