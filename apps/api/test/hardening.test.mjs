import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { cacheMetadata, cachedRatings, peekMetadata, refreshMetadataPeriodically } from '../catalog/metadata.mjs';
import { comicsApi } from '../comics/comics.mjs';
import { assertPublicHost, fetchWithRetry, readTextWithLimit, resetCircuits } from '../http-client.mjs';
import { applySecurityHeaders, isPrivateIp } from '../http-settings.mjs';
import { relayArchive } from '../archive-stream.mjs';
import { checkRateLimit, resetRateLimits } from '../rate-limit.mjs';

const prevDb = process.env.AFTERFRAME_DB;
const prevPg = process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
process.env.AFTERFRAME_DB = ':memory:';
delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { accountApi, clientAddress } = await import('../accounts/accounts.mjs');
const { setTmdbCredential } = await import('../catalog/tmdb.mjs');
const { handleApi } = await import('../server.mjs');
if (prevDb === undefined) delete process.env.AFTERFRAME_DB; else process.env.AFTERFRAME_DB = prevDb;
if (prevPg === undefined) delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL; else process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = prevPg;

test('clientAddress respects rightmost X-Forwarded-For only when behind trusted proxy', () => {
  const prevTrust = process.env.AFTERFRAME_TRUST_PROXY;
  const prevOrigin = process.env.AFTERFRAME_ORIGIN;
  const prevWebPort = process.env.AFTERFRAME_WEB_PORT;
  try {
    delete process.env.AFTERFRAME_TRUST_PROXY;
    delete process.env.AFTERFRAME_ORIGIN;
    delete process.env.AFTERFRAME_WEB_PORT;
    const req = { socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-for': '203.0.113.1, 198.51.100.9' } };
    assert.equal(clientAddress(req), '10.0.0.5');

    process.env.AFTERFRAME_TRUST_PROXY = '1';
    assert.equal(clientAddress(req), '198.51.100.9');
  } finally {
    if (prevTrust === undefined) delete process.env.AFTERFRAME_TRUST_PROXY; else process.env.AFTERFRAME_TRUST_PROXY = prevTrust;
    if (prevOrigin === undefined) delete process.env.AFTERFRAME_ORIGIN; else process.env.AFTERFRAME_ORIGIN = prevOrigin;
    if (prevWebPort === undefined) delete process.env.AFTERFRAME_WEB_PORT; else process.env.AFTERFRAME_WEB_PORT = prevWebPort;
  }
});

test('concurrent sign-in attempts queue instead of failing with 429', async () => {
  const noopRes = { setHeader() {} };
  const created = await accountApi({ method: 'POST', headers: {} }, noopRes, '/api/account/create', { username: 'queue-user', password: 'strong-test-password' });
  assert.equal(created.code, 201);
  const results = await Promise.all([1, 2, 3].map(n => accountApi(
    { method: 'POST', headers: {}, socket: { remoteAddress: `127.0.0.${n}` } },
    noopRes,
    '/api/account/signin',
    { username: 'queue-user', password: 'strong-test-password' },
  )));
  assert.deepEqual(results.map(r => r.code), [200, 200, 200]);
});

test('unconfigured TMDb returns 503 for /related instead of 404', async () => {
  setTmdbCredential('');
  let statusCode = 0;
  let body = '';
  const response = {
    writeHead(code) { statusCode = code; },
    end(chunk) { body = chunk; },
  };
  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/movie/550/related'));
  assert.equal(statusCode, 503);
  assert.match(body, /Connect the catalog/);
});

test('metadata cache uses LRU eviction order', async () => {
  await cacheMetadata('lru-hot', 60_000, async () => 'hot-value');
  await cacheMetadata('lru-cold', 60_000, async () => 'cold-value');
  for (let i = 0; i < 605; i++) {
    if (i === 300) assert.equal(peekMetadata('lru-hot'), 'hot-value');
    await cacheMetadata(`lru-fill-${i}`, 60_000, async () => i);
  }
  assert.equal(peekMetadata('lru-hot'), 'hot-value');
  assert.equal(peekMetadata('lru-cold'), undefined);
});

test('large metadata entries evict by byte budget and replacements release their old cost', async () => {
  const large = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 9; i++) await cacheMetadata(`large-${i}`, 60_000, () => large);
  assert.equal(peekMetadata('large-0'), undefined);
  assert.equal(peekMetadata('large-8')?.length, large.length);
  for (let i = 0; i < 12; i++) await cacheMetadata('large-7', 60_000, () => large, true);
  assert.equal(peekMetadata('large-8')?.length, large.length);
});

test('scheduled metadata warmup skips idle periods and overlapping refreshes', async t => {
  let tick;
  t.mock.method(globalThis, 'setInterval', callback => {
    tick = callback;
    return { unref() {} };
  });
  let active = false, calls = 0;
  const stop = refreshMetadataPeriodically(async () => {}, async () => { calls++; }, () => active);
  try {
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 0);
    active = true;
    tick();
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
  } finally { stop(); }
});

test('idle trimming releases persisted metadata but retains failed writes and memory-only fallbacks', async t => {
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://localhost/unused';
  let tick;
  t.mock.method(globalThis, 'setInterval', callback => {
    tick = callback;
    return { unref() {} };
  });
  const rows = new Map();
  let queries = 0;
  t.mock.method(pg.Pool.prototype, 'query', async (sql, params) => {
    queries++;
    if (sql.includes('INSERT INTO afterframe_metadata')) {
      if (params[0] === 'basic:failed') throw new Error('Write failed');
      rows.set(params[0], { payload: JSON.parse(params[1]), expires_at: params[2] });
      return { rowCount: 1 };
    }
    if (sql.startsWith('SELECT payload')) return { rows: [rows.get(params[0])] };
    return { rows: [] };
  });
  const cache = await import('../catalog/metadata.mjs?idle-test');
  if (previous === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previous;
  const stop = cache.refreshMetadataPeriodically(async () => {}, null, () => false);
  try {
    const data = 'x'.repeat(800_000);
    for (const key of ['basic:failed', 'local-only', 'basic:stored']) await cache.cacheMetadata(key, 60_000, () => data);
    await new Promise(resolve => setImmediate(resolve));
    const beforeIdle = queries;
    tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(queries, beforeIdle, 'an idle trim needs no SQL');
    assert.equal(cache.peekMetadata('basic:failed')?.length, data.length);
    assert.equal(cache.peekMetadata('local-only')?.length, data.length);
    assert.equal(cache.peekMetadata('basic:stored'), undefined);
    const restored = await cache.cacheMetadata('basic:stored', 60_000, () => 'unexpected reload');
    assert.equal(restored.length, data.length);
  } finally {
    stop();
    await cache.closeMetadataPool();
  }
});

test('refresh skips payload reads and fetches even null stale fallbacks only after upstream failure', async t => {
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://localhost/unused';
  const cache = await import('../catalog/metadata.mjs?stale-test');
  if (previous === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previous;
  t.after(() => cache.closeMetadataPool());
  const reads = [];
  t.mock.method(pg.Pool.prototype, 'query', async (sql, params) => {
    if (!sql.startsWith('SELECT payload')) return { rows: [] };
    reads.push(sql);
    if (sql.includes('expires_at >')) return { rows: [] };
    return { rows: [{ payload: params[0] === 'basic:missing' ? null : 'old' }] };
  });
  const fail = () => { throw new Error('offline'); };
  assert.equal(await cache.cacheMetadata('basic:force', 1, () => 'new', true), 'new');
  assert.equal(reads.length, 0);
  assert.equal(await cache.cacheMetadata('basic:expired', 1, () => 'new'), 'new');
  assert.equal(reads.length, 1);
  assert.match(reads[0], /expires_at >/);
  assert.equal(await cache.cacheMetadata('basic:offline', 1, fail), 'old');
  assert.equal(await cache.cacheMetadata('basic:missing', 1, fail, true), null);
});

test('comic transcript file is cached by mtime and reloads when updated', async t => {
  const titleId = '00000000-0000-0000-0000-000000002001';
  const chapterId = '00000000-0000-0000-0000-000000002002';
  const hash = '0123456789abcdef0123456789abcdef';
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === `/manga/${titleId}`) {
      return Response.json({ result: 'ok', data: { id: titleId, attributes: { title: { en: 'Cached Transcript Comic' }, originalLanguage: 'en', contentRating: 'safe' }, relationships: [] } });
    }
    if (url.pathname === `/chapter/${chapterId}`) {
      return Response.json({ result: 'ok', data: { id: chapterId, attributes: { chapter: '1', translatedLanguage: 'en', pages: 1 }, relationships: [{ type: 'manga', id: titleId }] } });
    }
    return Response.json({ result: 'ok', baseUrl: 'https://uploads.mangadex.org', chapter: { hash, data: ['p1.jpg'], dataSaver: [] } });
  });
  const folder = await mkdtemp(join(tmpdir(), 'afterframe-tr-cache-'));
  const file = join(folder, 'transcripts.json');
  const prev = process.env.AFTERFRAME_COMIC_TRANSCRIPTS_FILE;
  try {
    process.env.AFTERFRAME_COMIC_TRANSCRIPTS_FILE = file;
    await writeFile(file, JSON.stringify({ [`${titleId}/${chapterId}`]: { pages: ['v1'] } }));
    const r1 = await comicsApi(`/api/comics/${titleId}/chapters/${chapterId}`, new URLSearchParams());
    assert.deepEqual(r1.body.transcript, { pages: ['v1'] });
    await writeFile(file, JSON.stringify({ [`${titleId}/${chapterId}`]: { pages: ['v2-updated'] } }));
    const r2 = await comicsApi(`/api/comics/${titleId}/chapters/${chapterId}`, new URLSearchParams());
    assert.deepEqual(r2.body.transcript, { pages: ['v2-updated'] });
  } finally {
    if (prev === undefined) delete process.env.AFTERFRAME_COMIC_TRANSCRIPTS_FILE; else process.env.AFTERFRAME_COMIC_TRANSCRIPTS_FILE = prev;
    await rm(file, { force: true });
    await rmdir(folder);
  }
});

test('account library accepts comic ratings and reading status updates', async () => {
  let cookie = '';
  const captureRes = {
    setHeader(name, value) {
      if (String(name).toLowerCase() === 'set-cookie') {
        const raw = Array.isArray(value) ? value[0] : value;
        cookie = String(raw).split(';')[0];
      }
    },
  };
  const created = await accountApi(
    { method: 'POST', headers: {} },
    captureRes,
    '/api/account/create',
    { username: 'comic-rater', password: 'strong-test-password' },
  );
  assert.equal(created.code, 201);
  assert.ok(cookie);

  const comicItem = { id: 'c-100', key: 'comic-c-100', type: 'comic', title: 'Berserk', format: 'manga' };
  const accountId = created.body.account.id;
  const saved = await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/library',
    { accountId, kind: 'saved', key: 'comic-c-100', value: { ...comicItem, watchStatus: 'watching', added: Date.now() } },
  );
  assert.equal(saved.code, 200);

  const rated = await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/library',
    { accountId, kind: 'ratings', key: 'comic-c-100', value: { score: 10, scale: 10, item: comicItem, updated: Date.now() } },
  );
  assert.equal(rated.code, 200);

  const account = await accountApi({ method: 'GET', headers: { cookie } }, captureRes, '/api/account');
  assert.equal(account.code, 200);
  assert.equal(account.body.library.saved['comic-c-100'].watchStatus, 'watching');
  assert.equal(account.body.library.ratings['comic-c-100'].score, 10);
});

test('GET /api/comics/:id/related returns related comics excluding self', async t => {
  const titleId = '00000000-0000-0000-0000-000000003001';
  const siblingId = '00000000-0000-0000-0000-000000003002';
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === `/manga/${titleId}`) {
      return Response.json({
        result: 'ok',
        data: {
          id: titleId,
          attributes: {
            title: { en: 'Primary Manga' },
            originalLanguage: 'ja',
            contentRating: 'safe',
            tags: [{ id: 'tag-action', attributes: { group: 'genre', name: { en: 'Action' } } }],
          },
          relationships: [],
        },
      });
    }
    if (url.pathname === '/manga') {
      return Response.json({
        result: 'ok',
        data: [
          { id: titleId, attributes: { title: { en: 'Primary Manga' }, originalLanguage: 'ja', contentRating: 'safe' }, relationships: [] },
          { id: siblingId, attributes: { title: { en: 'Sibling Manga' }, originalLanguage: 'ja', contentRating: 'safe' }, relationships: [] },
        ],
      });
    }
    return Response.json({ result: 'ok', data: [] });
  });

  const res = await comicsApi(`/api/comics/${titleId}/related`, new URLSearchParams());
  assert.equal(res.status, 200);
  assert.equal(res.body.results.length, 1);
  assert.equal(res.body.results[0].id, siblingId);
});

test('POST /api/account/import merges newer entries non-destructively and validates payloads', async () => {
  let cookie = '';
  const captureRes = {
    setHeader(name, value) {
      if (String(name).toLowerCase() === 'set-cookie') {
        const raw = Array.isArray(value) ? value[0] : value;
        cookie = String(raw).split(';')[0];
      }
    },
  };
  const created = await accountApi(
    { method: 'POST', headers: {} },
    captureRes,
    '/api/account/create',
    { username: 'importer-user', password: 'strong-test-password' },
  );
  assert.equal(created.code, 201);
  const accountId = created.body.account.id;
  const now = Date.now();

  await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/library',
    {
      accountId,
      kind: 'saved',
      key: 'movie-550',
      value: { key: 'movie-550', id: 550, type: 'movie', title: 'Fight Club', watchStatus: 'watching', added: now },
      at: now,
    },
  );

  const imported = await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/import',
    {
      accountId,
      library: {
        saved: {
          // Older than existing -> should be skipped
          'movie-550': { key: 'movie-550', id: 550, type: 'movie', title: 'Fight Club', watchStatus: 'planned', added: now - 5000 },
          // New title -> should be imported
          'movie-603': { key: 'movie-603', id: 603, type: 'movie', title: 'The Matrix', watchStatus: 'planned', added: now },
          // Invalid -> skipped
          'bad key!': { key: 'bad key!', type: 'invalid' },
        },
        ratings: {
          'movie-603': { score: 9, scale: 10, updated: now, item: { key: 'movie-603', id: 603, type: 'movie', title: 'The Matrix' } },
        },
      },
    },
  );
  assert.equal(imported.code, 200);
  assert.equal(imported.body.totalImported, 2);
  assert.equal(imported.body.skipped, 2);
  assert.equal(imported.body.library.saved['movie-550'].watchStatus, 'watching');
  assert.equal(imported.body.library.saved['movie-603'].title, 'The Matrix');
  assert.equal(imported.body.library.ratings['movie-603'].score, 9);
});

test('checkRateLimit enforces bucket limit and returns retryAfterSeconds', () => {
  resetRateLimits();
  const base = 1_700_000_000_000;
  const policy = { limit: 2, windowMs: 60_000 };
  assert.equal(checkRateLimit('test-scope', '10.0.0.1', policy, base).allowed, true);
  assert.equal(checkRateLimit('test-scope', '10.0.0.1', policy, base + 1000).allowed, true);
  const blocked = checkRateLimit('test-scope', '10.0.0.1', policy, base + 2000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 58);
  // Different IP is unaffected
  assert.equal(checkRateLimit('test-scope', '10.0.0.2', policy, base + 2000).allowed, true);
  // Window expiry resets quota
  assert.equal(checkRateLimit('test-scope', '10.0.0.1', policy, base + 61_000).allowed, true);
  resetRateLimits();
});

test('fetchWithRetry retries transient 503 and trips circuit breaker after repeated failures', async t => {
  resetCircuits();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) return new Response('busy', { status: 503 });
    return new Response('ok', { status: 200 });
  });
  const okRes = await fetchWithRetry('https://example.test/retry', {}, { retries: 1, baseDelayMs: 5, hostKey: 'retry-host' });
  assert.equal(okRes.status, 200);
  assert.equal(calls, 2);

  t.mock.method(globalThis, 'fetch', async () => { throw new Error('network down'); });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(() => fetchWithRetry('https://example.test/fail', {}, { retries: 0, hostKey: 'broken-host', circuitThreshold: 2, circuitCooldownMs: 60_000 }));
  }
  await assert.rejects(
    () => fetchWithRetry('https://example.test/fail', {}, { retries: 0, hostKey: 'broken-host', circuitThreshold: 2, circuitCooldownMs: 60_000 }),
    error => Boolean(error.circuitOpen),
  );
  resetCircuits();
});

test('EmnexAnime stream and server routes validate input, sanitize URLs, and require API key', async t => {
  const prevKey = process.env.EMNEX_API_KEY;
  const invoke = async path => {
    let statusCode = 0;
    let body = '';
    const response = {
      writeHead(code) { statusCode = code; },
      end(chunk) { body = chunk; },
    };
    await handleApi({ method: 'GET', headers: {} }, response, new URL(`http://localhost${path}`));
    return { statusCode, body: JSON.parse(body) };
  };
  try {
    delete process.env.EMNEX_API_KEY;
    const unconfigured = await invoke('/api/anime/stream/151807/1?type=sub');
    assert.equal(unconfigured.statusCode, 503);

    process.env.EMNEX_API_KEY = 'emnx_test_key';
    const badType = await invoke('/api/anime/stream/151807/1?type=raw');
    assert.equal(badType.statusCode, 400);

    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(init?.headers?.['x-api-key'], 'emnx_test_key');
      if (String(url).includes('/api/servers/')) {
        return Response.json({
          servers: [
            { provider: 'HD-2', type: 'sub' },
            { provider: 'HD-2', type: 'sub' },
            { provider: 'HD-1', type: 'dub' },
            { provider: 'bad server!', type: 'sub' },
          ],
        });
      }
      return Response.json({
        provider: 'HD-2',
        type: 'sub',
        hls: 'https://api.emnexanime.site/hls?u=abc',
        subtitles: [
          { lang: 'English', url: 'https://api.emnexanime.site/sub?u=en', default: true },
          { lang: 'Evil', url: 'https://evil.example/sub.vtt', default: false },
        ],
        intro: { start: 0, end: 0 },
        outro: { start: 1325, end: 1414 },
      });
    });

    const stream = await invoke('/api/anime/stream/151807/1?type=sub');
    assert.equal(stream.statusCode, 200);
    assert.equal(stream.body.provider, 'HD-2');
    assert.equal(stream.body.hls, 'https://api.emnexanime.site/hls?u=abc');
    assert.deepEqual(stream.body.subtitles, [{ lang: 'English', url: 'https://api.emnexanime.site/sub?u=en', default: true }]);
    assert.equal(stream.body.intro, null);
    assert.deepEqual(stream.body.outro, { start: 1325, end: 1414 });

    const servers = await invoke('/api/anime/servers/151807/1');
    assert.equal(servers.statusCode, 200);
    assert.deepEqual(servers.body.servers, [
      { provider: 'HD-2', type: 'sub' },
      { provider: 'HD-1', type: 'dub' },
    ]);

    const malStream = await invoke('/api/anime/stream/52299/1?type=sub&idType=mal');
    assert.equal(malStream.statusCode, 200);
    assert.equal(malStream.body.hls, 'https://api.emnexanime.site/hls?u=abc');
    assert.deepEqual(malStream.body.availableTypes, { sub: true, dub: true });

    // Sub-only episode: requesting dub returns sub with availableTypes.dub=false and fallbackFrom='dub'
    t.mock.method(globalThis, 'fetch', async url => {
      if (String(url).includes('/api/servers/')) {
        return Response.json({ servers: [{ provider: 'HD-1', type: 'sub' }] });
      }
      assert.match(String(url), /type=sub/);
      return Response.json({
        provider: 'HD-1',
        type: 'sub',
        hls: 'https://api.emnexanime.site/hls?u=subonly',
        subtitles: [],
        intro: null,
        outro: null,
      });
    });
    const subOnlyFallback = await invoke('/api/anime/stream/999001/1?type=dub');
    assert.equal(subOnlyFallback.statusCode, 200);
    assert.equal(subOnlyFallback.body.type, 'sub');
    assert.equal(subOnlyFallback.body.fallbackFrom, 'dub');
    assert.deepEqual(subOnlyFallback.body.availableTypes, { sub: true, dub: false });
  } finally {
    if (prevKey === undefined) delete process.env.EMNEX_API_KEY;
    else process.env.EMNEX_API_KEY = prevKey;
  }
});

test('emnexmovies route validates config/params, ranks concrete Multi/English HLS sources, strips untrusted URLs, and exposes CSP/status', async t => {
  const prevKey = process.env.EMNEX_MOVIES_API_KEY;
  const prevDisable = process.env.AFTERFRAME_DISABLE_EMNEX_MOVIES;
  const { handleApi } = await import('../server.mjs');
  const { applySecurityHeaders } = await import('../http-settings.mjs');
  const invoke = async path => {
    const req = { method: 'GET', url: path, headers: { host: 'localhost:4173' }, socket: { remoteAddress: '127.0.0.1' } };
    let statusCode = 200;
    let body = '';
    const headers = {};
    const res = {
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      writeHead(code, h = {}) { statusCode = code; Object.assign(headers, h); },
      end(chunk) { if (chunk) body += chunk; },
    };
    applySecurityHeaders(res);
    await handleApi(req, res, new URL(`http://localhost:4173${path}`));
    return { statusCode, headers, body: body ? JSON.parse(body) : null };
  };

  try {
    delete process.env.EMNEX_MOVIES_API_KEY;
    delete process.env.AFTERFRAME_DISABLE_EMNEX_MOVIES;
    const unconfigured = await invoke('/api/movies/stream/movie/550');
    assert.equal(unconfigured.statusCode, 503);
    const statusOff = await invoke('/api/status');
    assert.equal(statusOff.body.providers.emnexMovies, false);
    assert.match(statusOff.headers['content-security-policy'], /media-src[^;]*https:\/\/api\.emnexmovies\.cc/);
    assert.match(statusOff.headers['content-security-policy'], /connect-src[^;]*https:\/\/api\.emnexmovies\.cc/);

    process.env.EMNEX_MOVIES_API_KEY = 'emx_test_key';
    process.env.AFTERFRAME_DISABLE_EMNEX_MOVIES = '1';
    assert.equal((await invoke('/api/movies/stream/movie/550')).statusCode, 503);
    assert.equal((await invoke('/api/status')).body.providers.emnexMovies, false);
    delete process.env.AFTERFRAME_DISABLE_EMNEX_MOVIES;
    assert.equal((await invoke('/api/status')).body.providers.emnexMovies, true);

    assert.equal((await invoke('/api/movies/stream/tv/1396?s=0&e=1')).statusCode, 400);
    assert.equal((await invoke('/api/movies/stream/tv/1396?s=1')).statusCode, 400);

    let fetchCount = 0;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      fetchCount++;
      assert.equal(init?.headers?.['x-api-key'], 'emx_test_key');
      if (String(url).includes('/movie/550')) {
        return Response.json({
          adFree: true,
          sources: [
            { quality: 'HD', resolution: 0, lang: 'English', format: 'hls', url: 'https://api.emnexmovies.cc/mhls?u=hd_en' },
            { quality: '720p', resolution: 720, lang: 'Hindi', format: 'hls', url: 'https://api.emnexmovies.cc/mhls?u=720_hi' },
            { quality: '720p', resolution: 720, lang: 'English', format: 'hls', url: 'https://api.emnexmovies.cc/mhls?u=720_en' },
            { quality: '720p', resolution: 720, lang: '', format: 'hls', url: 'https://api.emnexmovies.cc/mhls?u=720_multi' },
            { quality: '1080p', resolution: 1080, lang: 'English', format: 'hls', url: 'https://evil.example/stream.m3u8' },
            { quality: '720p', resolution: 720, lang: 'English', format: 'hls', url: 'https://api.emnexmovies.cc/mhls?u=720_en' },
          ],
          subtitles: [
            { lang: 'English', url: 'https://api.emnexmovies.cc/sub/en.vtt', default: true },
            { lang: 'Evil', url: 'https://evil.example/bad.vtt', default: false },
          ],
        });
      }
      if (String(url).includes('/tv/1396?season=1&episode=1')) {
        return Response.json({
          adFree: true,
          sources: [
            { quality: '1080p', resolution: 1080, lang: 'English', format: 'hls', url: 'https://api.emnexmovies.cc/mhls?u=tv_1080' },
            { quality: 'HD', resolution: 0, lang: 'English', format: 'hls', url: 'https://api.emnexmovies.cc/mhls?u=tv_hd' },
          ],
          subtitles: [],
        });
      }
      return Response.json({ adFree: true, sources: [{ quality: 'HD', resolution: 0, format: 'hls', url: 'https://evil.example/nope.m3u8' }] });
    });

    const movie1 = await invoke('/api/movies/stream/movie/550');
    assert.equal(movie1.statusCode, 200);
    assert.equal(movie1.body.adFree, true);
    assert.deepEqual(
      movie1.body.sources.map(s => [s.id, s.hls, s.label]),
      [
        ['server-1', 'https://api.emnexmovies.cc/mhls?u=720_multi', 'Server 1 · 720p Multi'],
        ['server-2', 'https://api.emnexmovies.cc/mhls?u=720_en', 'Server 2 · 720p English'],
        ['server-3', 'https://api.emnexmovies.cc/mhls?u=720_hi', 'Server 3 · 720p Hindi'],
      ],
    );
    assert.deepEqual(movie1.body.subtitles, [{ lang: 'English', url: 'https://api.emnexmovies.cc/sub/en.vtt', default: true }]);

    const movie2 = await invoke('/api/movies/stream/movie/550');
    assert.equal(movie2.statusCode, 200);
    assert.equal(fetchCount, 1, 'cached response should avoid a duplicate upstream call');

    const tv = await invoke('/api/movies/stream/tv/1396?s=1&e=1');
    assert.equal(tv.statusCode, 200);
    assert.deepEqual(
      tv.body.sources.map(s => [s.id, s.hls, s.label]),
      [
        ['server-1', 'https://api.emnexmovies.cc/mhls?u=tv_1080', 'Server 1 · 1080p English'],
        ['server-2', 'https://api.emnexmovies.cc/mhls?u=tv_hd', 'Server 2 · HD English'],
      ],
    );

    const empty = await invoke('/api/movies/stream/movie/999999');
    assert.equal(empty.statusCode, 404);
  } finally {
    if (prevKey === undefined) delete process.env.EMNEX_MOVIES_API_KEY;
    else process.env.EMNEX_MOVIES_API_KEY = prevKey;
    if (prevDisable === undefined) delete process.env.AFTERFRAME_DISABLE_EMNEX_MOVIES;
    else process.env.AFTERFRAME_DISABLE_EMNEX_MOVIES = prevDisable;
  }
});

test('accounts sanitize malformed timestamps, check complete-series accountId, and isolate per-IP login rate limits', async () => {
  let cookie = '';
  const captureRes = {
    setHeader(name, value) {
      if (String(name).toLowerCase() === 'set-cookie') {
        const raw = Array.isArray(value) ? value[0] : value;
        cookie = String(raw).split(';')[0];
      }
    },
  };
  const created = await accountApi(
    { method: 'POST', headers: {}, socket: { remoteAddress: '10.1.0.1' } },
    captureRes,
    '/api/account/create',
    { username: 'ts-guard-user', password: 'strong-test-password' },
  );
  assert.equal(created.code, 201);
  const accountId = created.body.account.id;

  // Float / NaN / string timestamps must not crash SQLite/Postgres writes
  const writeBadTs = await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/library',
    {
      accountId,
      kind: 'saved',
      key: 'movie-101',
      value: { key: 'movie-101', id: 101, type: 'movie', title: 'Safe Timestamps', watchStatus: 'planned', added: 'not-a-number' },
      at: 'NaN',
    },
  );
  assert.equal(writeBadTs.code, 200);

  // complete-series enforces accountId match (409) and ignores invalid totalEpisodes
  await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/library',
    {
      accountId,
      kind: 'saved',
      key: 'tv-202',
      value: { key: 'tv-202', id: 202, type: 'tv', title: 'Series Fixture', totalEpisodes: 12, watchStatus: 'watching', added: Date.now() },
    },
  );
  const wrongAccount = await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/complete-series',
    { accountId: accountId + 999, item: { key: 'tv-202', type: 'tv' }, episodes: ['s1e1'] },
  );
  assert.equal(wrongAccount.code, 409);

  const badTotal = await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/complete-series',
    { accountId, item: { key: 'tv-202', type: 'tv', totalEpisodes: -5 }, episodes: ['s1e1'] },
  );
  assert.equal(badTotal.code, 200);
  assert.equal(badTotal.body.saved.totalEpisodes, 12);

  // Invalid recovery code format is rejected immediately with 400
  const badReset = await accountApi(
    { method: 'POST', headers: {}, socket: { remoteAddress: '10.1.0.2' } },
    captureRes,
    '/api/account/reset',
    { username: 'ts-guard-user', code: 'short', password: 'new-strong-password' },
  );
  assert.equal(badReset.code, 400);

  // 8 failed attempts from attacker IP rate-limit that IP without locking out legitimate user IP
  for (let i = 0; i < 8; i++) {
    await accountApi(
      { method: 'POST', headers: {}, socket: { remoteAddress: '198.51.100.77' } },
      captureRes,
      '/api/account/signin',
      { username: 'ts-guard-user', password: 'wrong-password-attempt' },
    );
  }
  const attackerBlocked = await accountApi(
    { method: 'POST', headers: {}, socket: { remoteAddress: '198.51.100.77' } },
    captureRes,
    '/api/account/signin',
    { username: 'ts-guard-user', password: 'strong-test-password' },
  );
  assert.equal(attackerBlocked.code, 429);

  const legitSignIn = await accountApi(
    { method: 'POST', headers: {}, socket: { remoteAddress: '203.0.113.42' } },
    captureRes,
    '/api/account/signin',
    { username: 'ts-guard-user', password: 'strong-test-password' },
  );
  assert.equal(legitSignIn.code, 200);
});

test('cachedRatings resolves title:v2: cache entries to cached IMDb ratings', async () => {
  await cacheMetadata('title:v2:movie:77777:', 60_000, async () => ({ external_ids: { imdb_id: 'tt7777777' } }));
  await cacheMetadata('imdb:tt7777777', 60_000, async () => ({ score: 8.6, votes: 12000 }));
  const ratings = await cachedRatings(['movie:77777']);
  assert.deepEqual(ratings['movie-77777'], { score: 8.6, votes: 12000 });
});

test('security hardening: redirect:error default, private IP/SSRF guards, byte limits, and headers', async t => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('::ffff:192.168.1.1'), true);
  assert.equal(isPrivateIp('fc00::1'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);

  await assert.rejects(() => assertPublicHost('127.0.0.1'));
  await assert.rejects(() => assertPublicHost('169.254.169.254'));
  await assert.rejects(() => assertPublicHost('localhost'));

  let capturedRedirect = '';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    capturedRedirect = init?.redirect;
    return new Response('ok', { status: 200 });
  });
  await fetchWithRetry('https://example.test/no-redirect');
  assert.equal(capturedRedirect, 'error');

  const big = new Response('a'.repeat(500), { headers: { 'content-type': 'text/html' } });
  await assert.rejects(() => readTextWithLimit(big, 100), /size limit/i);

  const headers = new Map();
  applySecurityHeaders({ setHeader: (k, v) => headers.set(k.toLowerCase(), v) });
  assert.equal(headers.get('x-frame-options'), 'DENY');
  assert.match(headers.get('content-security-policy'), /object-src 'none'/);
  const frameSources = headers.get('content-security-policy').split(';').find(directive => directive.trim().startsWith('frame-src ')).trim().split(/\s+/).slice(1);
  assert.deepEqual(frameSources, ['https://bingeapi.st', 'https://cinesrc.st', 'https://www.youtube-nocookie.com']);
  const previousBingeSwitch = process.env.AFTERFRAME_DISABLE_BINGE;
  try {
    process.env.AFTERFRAME_DISABLE_BINGE = '1';
    applySecurityHeaders({ setHeader: (k, v) => headers.set(k.toLowerCase(), v) });
    assert.ok(!headers.get('content-security-policy').includes('bingeapi.st'));
  } finally {
    if (previousBingeSwitch === undefined) delete process.env.AFTERFRAME_DISABLE_BINGE;
    else process.env.AFTERFRAME_DISABLE_BINGE = previousBingeSwitch;
  }
  assert.ok(headers.get('permissions-policy'));
});

test('relayArchive blocks non-archive redirects and never reflects upstream 416 HTML', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init?.redirect, 'manual');
    return new Response('<html>bad range</html>', {
      status: 416,
      headers: { 'content-type': 'text/html', 'content-range': 'bytes */1024' },
    });
  });
  let status = 0;
  let body = null;
  let extra = null;
  const fakeRes = { once() {}, writableEnded: false };
  await relayArchive(
    { method: 'GET', headers: { range: 'bytes=999999-' } },
    fakeRes,
    '/stream/nosferatu',
    (_res, code, payload, hdrs) => { status = code; body = payload; extra = hdrs; },
  );
  assert.equal(status, 416);
  assert.equal(body.error, 'Requested range not satisfiable.');
  assert.equal(extra['content-range'], 'bytes */1024');

  t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 302,
    headers: { location: 'http://169.254.169.254/latest/meta-data/' },
  }));
  status = 0;
  await relayArchive(
    { method: 'GET', headers: {} },
    fakeRes,
    '/stream/nosferatu',
    (_res, code, payload) => { status = code; body = payload; },
  );
  assert.equal(status, 502);
});

test('account API strips unknown fields, batches mark-episodes, and returns 304 on ETag match', async () => {
  let cookie = '';
  const captureRes = {
    setHeader(name, value) {
      if (String(name).toLowerCase() === 'set-cookie') {
        const raw = Array.isArray(value) ? value[0] : value;
        cookie = String(raw).split(';')[0];
      }
    },
  };
  const created = await accountApi(
    { method: 'POST', headers: {} },
    captureRes,
    '/api/account/create',
    { username: 'batch-etag-user', password: 'strong-test-password' },
  );
  assert.equal(created.code, 201);
  const accountId = created.body.account.id;

  const saved = await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/library',
    {
      accountId,
      kind: 'saved',
      key: 'tv-9001',
      value: { key: 'tv-9001', id: 9001, type: 'tv', title: 'Strip Test', watchStatus: 'watching', added: Date.now(), evilExtra: 'drop-me', originalLanguage: 'en', genreIds: [16], originCountries: ['JP', 'US', 'invalid', 123, { iso_3166_1: 'JP' }] },
    },
  );
  assert.equal(saved.code, 200);

  const batch = await accountApi(
    { method: 'POST', headers: { cookie } },
    captureRes,
    '/api/account/mark-episodes',
    { accountId, item: { key: 'tv-9001', id: 9001, type: 'tv', title: 'Strip Test' }, episodes: ['s1e1', 's1e2', 's1e3'] },
  );
  assert.equal(batch.code, 200);

  const firstGet = await accountApi({ method: 'GET', headers: { cookie } }, captureRes, '/api/account');
  assert.equal(firstGet.code, 200);
  assert.equal(firstGet.body.library.saved['tv-9001'].evilExtra, undefined);
  assert.equal(firstGet.body.library.saved['tv-9001'].originalLanguage, 'en');
  assert.deepEqual(firstGet.body.library.saved['tv-9001'].originCountries, ['JP', 'US']);
  assert.equal(Object.hasOwn(firstGet.body.library.watched, 'tv-9001/s1e2'), true);
  assert.ok(firstGet.headers?.etag);

  const secondGet = await accountApi(
    { method: 'GET', headers: { cookie, 'if-none-match': firstGet.headers.etag } },
    captureRes,
    '/api/account',
  );
  assert.equal(secondGet.code, 304);
});
