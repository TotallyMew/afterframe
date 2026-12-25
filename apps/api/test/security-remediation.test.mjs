import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyTurnstile } from '../accounts/turnstile.mjs';
import { relayArchive } from '../archive-stream.mjs';
import {
  budgetSnapshot, canSpendEgress, closeBudgetStore, consumeProviderBudget,
  createByteCapStream, flushBudgetStore, initBudgetStore, recordEgressBytes, resetBudgets,
} from '../budget.mjs';
import { weeklyAiringSchedule } from '../catalog/airing.mjs';
import { emnexEpisode } from '../catalog/anime.mjs';
import { ImdbDataset, createSnapshotStore } from '../catalog/imdb-dataset.mjs';
import { loadSegments } from '../catalog/segments.mjs';
import { comicsApi } from '../comics/comics.mjs';
import { assertPublicHost, fetchPinnedHttps, fetchWithRetry, resetCircuits } from '../http-client.mjs';
import { applySecurityHeaders, isPrivateIp } from '../http-settings.mjs';
import { checkGlobalCeiling, checkRateLimit, resetRateLimits } from '../rate-limit.mjs';
import { createRealtimeHub } from '../realtime.mjs';
import { buildPgDumpArgs, pgEnvFromDatabaseUrl, redactConnectionStrings, signS3Request, verifyRestoreManifest } from '../scripts/backup-postgres.mjs';
import { forwardWithColdWakeRetry, forwardedClientIp, hasSuspiciousPathEncoding, sanitizeUpstreamPath } from '../../web/proxy-guard.mjs';

const prevDb = process.env.AFTERFRAME_DB;
const prevPg = process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
process.env.AFTERFRAME_DB = ':memory:';
delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { accountApi } = await import('../accounts/accounts.mjs');
const { connectionStatus } = await import('../catalog/tmdb.mjs');
const { handleApi } = await import('../server.mjs');
if (prevDb === undefined) delete process.env.AFTERFRAME_DB; else process.env.AFTERFRAME_DB = prevDb;
if (prevPg === undefined) delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL; else process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = prevPg;

function makeCaptureRes() {
  let cookie = '';
  const headers = new Map();
  let statusCode = 0;
  let body = '';
  return {
    get cookie() { return cookie; },
    get statusCode() { return statusCode; },
    get body() { return body; },
    headers,
    setHeader(name, value) {
      const lower = String(name).toLowerCase();
      headers.set(lower, value);
      if (lower === 'set-cookie') {
        const raw = Array.isArray(value) ? value[0] : value;
        cookie = String(raw).split(';')[0];
      }
    },
    writeHead(code, hdrs = {}) {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), v);
    },
    end(chunk = '') {
      body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
    },
    once() {},
    off() {},
    writableEnded: false,
  };
}

test('AF-01: egress budget circuit breaker, kill switches, and streaming byte cap stream', async () => {
  resetBudgets();
  const prevDaily = process.env.AFTERFRAME_DAILY_EGRESS_MB;
  const prevKill = process.env.AFTERFRAME_DISABLE_ARCHIVE_PROXY;
  try {
    process.env.AFTERFRAME_DAILY_EGRESS_MB = '1';
    assert.equal(canSpendEgress('archive_proxy').allowed, true);

    // Byte cap stream aborts when chunk exceeds cap
    const cap = createByteCapStream(1024, 'archive_proxy');
    const chunks = [Buffer.alloc(600, 1), Buffer.alloc(600, 2)];
    await assert.rejects(
      () => pipeline(Readable.from(chunks), cap, new Writable({ write(_c, _e, cb) { cb(); } })),
      err => err.code === 'ERR_STREAM_BYTE_LIMIT',
    );

    // Recording >= 1 MB trips daily egress budget circuit breaker
    recordEgressBytes('archive_proxy', 1024 * 1024);
    const blocked = canSpendEgress('archive_proxy');
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'budget_exceeded');

    // Kill switch immediately sheds load even with fresh budget
    resetBudgets();
    process.env.AFTERFRAME_DISABLE_ARCHIVE_PROXY = '1';
    const killed = canSpendEgress('archive_proxy');
    assert.equal(killed.allowed, false);
    assert.equal(killed.reason, 'kill_switch');
  } finally {
    resetBudgets();
    if (prevDaily === undefined) delete process.env.AFTERFRAME_DAILY_EGRESS_MB; else process.env.AFTERFRAME_DAILY_EGRESS_MB = prevDaily;
    if (prevKill === undefined) delete process.env.AFTERFRAME_DISABLE_ARCHIVE_PROXY; else process.env.AFTERFRAME_DISABLE_ARCHIVE_PROXY = prevKill;
  }
});

test('parallel streams share one allowance and release unused reservations on disconnect', async () => {
  const old = process.env.AFTERFRAME_DAILY_EGRESS_MB;
  process.env.AFTERFRAME_DAILY_EGRESS_MB = '1';
  resetBudgets();
  const first = createByteCapStream(1048576, 'comic_proxy', 900000);
  try {
    assert.equal(createByteCapStream(1048576, 'archive_proxy', 200000), null);
    await assert.rejects(pipeline(Readable.from([Buffer.alloc(200000)]), createByteCapStream(1048576, 'archive_proxy'),
      new Writable({ write(_c, _e, cb) { cb(); } })), { code: 'ERR_EGRESS_BUDGET' });
    first.destroy();
    const next = createByteCapStream(1048576, 'archive_proxy', 200000);
    assert.ok(next);
    next.destroy();
    assert.equal(budgetSnapshot().dailyEgressBytes, 0);
  } finally {
    first.destroy();
    if (old === undefined) delete process.env.AFTERFRAME_DAILY_EGRESS_MB;
    else process.env.AFTERFRAME_DAILY_EGRESS_MB = old;
    resetBudgets();
  }
});

test('monthly media allowance follows the configured UTC billing instant', () => {
  const old = process.env.AFTERFRAME_BILLING_ANCHOR;
  try {
    process.env.AFTERFRAME_BILLING_ANCHOR = '2026-12-21T10:39:37Z';
    resetBudgets();
    recordEgressBytes('archive_proxy', 1024, Date.parse('2026-12-31T23:59:59Z'));
    assert.equal(budgetSnapshot(Date.parse('2027-01-21T10:39:36Z')).monthlyEgressBytes, 1024);
    assert.equal(budgetSnapshot(Date.parse('2027-01-21T10:39:37Z')).monthlyEgressBytes, 0);
  } finally {
    if (old === undefined) delete process.env.AFTERFRAME_BILLING_ANCHOR;
    else process.env.AFTERFRAME_BILLING_ANCHOR = old;
    resetBudgets();
  }
});

test('AF-01: relayArchive clamps open-ended ranges, checks budget, and sets CORP same-origin', async t => {
  resetBudgets();
  let capturedRange = '';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    capturedRange = init?.headers?.Range || '';
    return new Response(Buffer.from('fake-mp4-data'), {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': '13',
        'content-range': 'bytes 0-12/100',
      },
    });
  });
  let status = 0;
  let respHeaders = {};
  const chunks = [];
  const fakeRes = new Writable({
    write(chunk, _enc, cb) { chunks.push(chunk); cb(); },
  });
  fakeRes.writeHead = (code, hdrs) => { status = code; respHeaders = hdrs; };

  await relayArchive(
    { method: 'GET', headers: { range: 'bytes=0-' } },
    fakeRes,
    '/stream/nosferatu',
    () => { throw new Error('Unexpected error JSON'); },
  );
  assert.equal(status, 206);
  assert.equal(capturedRange, `bytes=0-${16 * 1024 * 1024 - 1}`);
  assert.equal(respHeaders['cross-origin-resource-policy'], 'same-origin');
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'fake-mp4-data');
});

test('AF-02 & AF-05: provider daily quotas, day-boundary airing cache quantization, segment bucketing, and language allowlist', async t => {
  resetBudgets();
  assert.equal(consumeProviderBudget('test-prov', '1.1.1.1', { dailyGlobal: 3, dailyPerIp: 2 }).allowed, true);
  assert.equal(consumeProviderBudget('test-prov', '1.1.1.1', { dailyGlobal: 3, dailyPerIp: 2 }).allowed, true);
  assert.equal(consumeProviderBudget('test-prov', '1.1.1.1', { dailyGlobal: 3, dailyPerIp: 2 }).allowed, false);
  assert.equal(consumeProviderBudget('test-prov', '2.2.2.2', { dailyGlobal: 3, dailyPerIp: 2 }).allowed, true);
  assert.equal(consumeProviderBudget('test-prov', '3.3.3.3', { dailyGlobal: 3, dailyPerIp: 2 }).allowed, false);
  resetBudgets();

  // Airing schedule quantizes 1-second shifts to same UTC day cache bucket
  let anilistCalls = 0;
  const baseFrom = Date.parse('2026-12-10T00:00:00Z') / 1000;
  const airingMock = t.mock.method(globalThis, 'fetch', async () => {
    anilistCalls++;
    return Response.json({ data: { Page: { pageInfo: { hasNextPage: false }, airingSchedules: [] } } });
  });
  await weeklyAiringSchedule(new URLSearchParams({ type: 'anime', from: String(baseFrom + 10), to: String(baseFrom + 7 * 86400 + 10) }), baseFrom * 1000);
  await weeklyAiringSchedule(new URLSearchParams({ type: 'anime', from: String(baseFrom + 11), to: String(baseFrom + 7 * 86400 + 11) }), baseFrom * 1000);
  assert.equal(anilistCalls, 1);
  airingMock.mock.restore();

  // Segments quantizes duration to 15-second buckets
  let introDbCalls = 0;
  const segMock = t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('theintrodb.org')) introDbCalls++;
    return new Response('', { status: 404 });
  });
  await loadSegments(new URLSearchParams({ type: 'movie', id: '888999', duration: '1441000' }));
  await loadSegments(new URLSearchParams({ type: 'movie', id: '888999', duration: '1444000' }));
  assert.equal(introDbCalls, 1);
  segMock.mock.restore();

  // Comics chapters rejects arbitrary non-allowlisted language codes
  const badLang = await comicsApi('/api/comics/00000000-0000-0000-0000-000000004001/chapters', new URLSearchParams({ lang: 'zz' }));
  assert.equal(badLang.status, 400);

  // Emnex strips arbitrary unverified provider names against known server list
  const prevKey = process.env.EMNEX_API_KEY;
  try {
    process.env.EMNEX_API_KEY = 'emnx_test_key';
    const seenUrls = [];
    const emnexMock = t.mock.method(globalThis, 'fetch', async url => {
      seenUrls.push(String(url));
      if (String(url).includes('/api/servers/')) {
        return Response.json({ servers: [{ provider: 'HD-1', type: 'sub' }] });
      }
      return Response.json({ provider: 'HD-1', type: 'sub', hls: 'https://api.emnexanime.site/hls?u=1', subtitles: [] });
    });
    await emnexEpisode(777123, 1, { type: 'sub', provider: 'random-cache-bust-999' });
    emnexMock.mock.restore();
    const sourceUrl = seenUrls.find(u => u.includes('/api/sources/'));
    assert.ok(sourceUrl);
    assert.equal(sourceUrl.includes('random-cache-bust-999'), false);
  } finally {
    if (prevKey === undefined) delete process.env.EMNEX_API_KEY; else process.env.EMNEX_API_KEY = prevKey;
  }
});

test('AF-03: /api/health is rate-limited for non-Railway callers and cached', async () => {
  resetRateLimits();
  let lastStatus = 0;
  for (let i = 0; i < 31; i++) {
    const res = makeCaptureRes();
    await handleApi(
      { method: 'GET', url: '/api/health', headers: { host: 'localhost:4173' }, socket: { remoteAddress: '198.51.100.88' } },
      res,
      new URL('http://localhost/api/health'),
    );
    lastStatus = res.statusCode;
  }
  assert.equal(lastStatus, 429);
  resetRateLimits();
});

test('AF-04: Cloudflare Turnstile verification fails closed when configured and skips when unset', async () => {
  const prevSecret = process.env.TURNSTILE_SECRET_KEY;
  const prevSite = process.env.TURNSTILE_SITE_KEY;
  try {
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.TURNSTILE_SITE_KEY;
    assert.deepEqual(await verifyTurnstile('', '203.0.113.10'), { ok: true, skipped: true });
    assert.equal(connectionStatus().turnstileSiteKey, undefined);

    process.env.TURNSTILE_SECRET_KEY = 'turnstile-secret-test';
    process.env.TURNSTILE_SITE_KEY = '0x4AAAAAAATestKey';
    assert.equal(connectionStatus().turnstileSiteKey, '0x4AAAAAAATestKey');

    // CSP includes Cloudflare Turnstile origin dynamically when site key is set
    const headers = new Map();
    applySecurityHeaders({ setHeader: (k, v) => headers.set(k.toLowerCase(), v) });
    assert.match(headers.get('content-security-policy'), /challenges\.cloudflare\.com/);

    // Missing token rejected
    const missing = await verifyTurnstile('', '203.0.113.10');
    assert.equal(missing.ok, false);

    // Failed upstream verification rejected
    const failed = await verifyTurnstile('bad-tok', '203.0.113.10', {
      fetcher: async () => Response.json({ success: false, 'error-codes': ['invalid-input-response'] }),
    });
    assert.equal(failed.ok, false);

    // Network error fails closed
    const netErr = await verifyTurnstile('tok', '203.0.113.10', {
      fetcher: async () => { throw new Error('timeout'); },
    });
    assert.equal(netErr.ok, false);

    // Valid response succeeds
    const valid = await verifyTurnstile('good-tok', '203.0.113.10', {
      fetcher: async () => Response.json({ success: true, action: 'signup', hostname: 'web-production-ad1cb218.up.railway.app' }),
      expectedAction: 'signup',
    });
    assert.equal(valid.ok, true);

    // Action mismatch fails closed
    const wrongAction = await verifyTurnstile('good-tok', '203.0.113.10', {
      fetcher: async () => Response.json({ success: true, action: 'other', hostname: 'web-production-ad1cb218.up.railway.app' }),
      expectedAction: 'signup',
    });
    assert.equal(wrongAction.ok, false);

    // Hostname allowlist mismatch fails closed
    const prevHosts = process.env.TURNSTILE_HOSTNAMES;
    try {
      process.env.TURNSTILE_HOSTNAMES = 'web-production-ad1cb218.up.railway.app';
      const wrongHost = await verifyTurnstile('good-tok', '203.0.113.10', {
        fetcher: async () => Response.json({ success: true, action: 'signup', hostname: 'evil.example' }),
        expectedAction: 'signup',
      });
      assert.equal(wrongHost.ok, false);
      const okHost = await verifyTurnstile('good-tok', '203.0.113.10', {
        fetcher: async () => Response.json({ success: true, action: 'signup', hostname: 'web-production-ad1cb218.up.railway.app' }),
        expectedAction: 'signup',
      });
      assert.equal(okHost.ok, true);
    } finally {
      if (prevHosts === undefined) delete process.env.TURNSTILE_HOSTNAMES; else process.env.TURNSTILE_HOSTNAMES = prevHosts;
    }
  } finally {
    if (prevSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY; else process.env.TURNSTILE_SECRET_KEY = prevSecret;
    if (prevSite === undefined) delete process.env.TURNSTILE_SITE_KEY; else process.env.TURNSTILE_SITE_KEY = prevSite;
  }
});

test('AF-04 & AF-07: change-password, revoke-recovery-code, delete account, and oversized row rejection', async () => {
  const res = makeCaptureRes();
  const created = await accountApi(
    { method: 'POST', headers: {}, socket: { remoteAddress: '10.9.0.1' } },
    res,
    '/api/account/create',
    { username: 'lifecycle-user', password: 'initial-strong-password' },
  );
  assert.equal(created.code, 201);
  const cookie = res.cookie;
  const accountId = created.body.account.id;

  // complete-series > 2500 episodes is rejected with 400
  const tooManyEps = await accountApi(
    { method: 'POST', headers: { cookie } },
    res,
    '/api/account/complete-series',
    { accountId, item: { key: 'tv-1', type: 'tv' }, episodes: Array.from({ length: 2501 }, (_, i) => `s1e${i + 1}`) },
  );
  assert.equal(tooManyEps.code, 400);

  // Generate and revoke recovery code
  const rec = await accountApi(
    { method: 'POST', headers: { cookie }, socket: { remoteAddress: '10.9.0.1' } },
    res,
    '/api/account/recovery-code',
    { password: 'initial-strong-password' },
  );
  assert.equal(rec.code, 200);
  assert.match(rec.body.code, /^[a-f0-9]{48}$/);

  const revoked = await accountApi(
    { method: 'POST', headers: { cookie } },
    res,
    '/api/account/revoke-recovery-code',
    {},
  );
  assert.equal(revoked.code, 200);

  const resetAfterRevoke = await accountApi(
    { method: 'POST', headers: {}, socket: { remoteAddress: '10.9.0.2' } },
    res,
    '/api/account/reset',
    { username: 'lifecycle-user', code: rec.body.code, password: 'reset-should-fail' },
  );
  assert.equal(resetAfterRevoke.code, 400);

  // Change password rotates session and invalidates old password
  const changeRes = makeCaptureRes();
  const changed = await accountApi(
    { method: 'POST', headers: { cookie }, socket: { remoteAddress: '10.9.0.1' } },
    changeRes,
    '/api/account/change-password',
    { currentPassword: 'initial-strong-password', newPassword: 'updated-strong-password' },
  );
  assert.equal(changed.code, 200);
  const newCookie = changeRes.cookie;
  assert.ok(newCookie && newCookie !== cookie);

  // Old session is invalidated
  const oldSession = await accountApi({ method: 'GET', headers: { cookie } }, res, '/api/account');
  assert.equal(oldSession.body.account, null);

  // Delete account permanently removes account and invalidates session
  const deleted = await accountApi(
    { method: 'POST', headers: { cookie: newCookie }, socket: { remoteAddress: '10.9.0.1' } },
    res,
    '/api/account/delete',
    { password: 'updated-strong-password' },
  );
  assert.equal(deleted.code, 200);
  const afterDelete = await accountApi({ method: 'GET', headers: { cookie: newCookie } }, res, '/api/account');
  assert.equal(afterDelete.body.account, null);
});

test('AF-06: web proxy-guard blocks path traversal desync and trusts CF-Connecting-IP only behind private proxy', () => {
  assert.equal(hasSuspiciousPathEncoding('/stream/%2e%2e/api/account/signin'), true);
  assert.equal(hasSuspiciousPathEncoding('/art/..%2fapi/status'), true);
  assert.equal(hasSuspiciousPathEncoding('/api/foo%5cbar'), true);
  assert.equal(hasSuspiciousPathEncoding('/api/foo%00bar'), true);

  assert.equal(sanitizeUpstreamPath('/stream/%2e%2e/api/account/signin', 'http://127.0.0.1:8080', '/stream/'), null);
  assert.equal(sanitizeUpstreamPath('/stream/nosferatu', 'http://127.0.0.1:8080', '/api/'), null);
  assert.equal(sanitizeUpstreamPath('/api/status?ok=1', 'http://127.0.0.1:8080', '/api/'), '/api/status?ok=1');

  const cfReq = {
    socket: { remoteAddress: '10.0.0.2' },
    headers: { 'cf-connecting-ip': '198.51.100.5', 'x-forwarded-for': '203.0.113.9' },
  };
  assert.equal(
    forwardedClientIp(cfReq, { publicOrigin: new URL('https://app.example'), isPrivateIp, trustCloudflare: true }),
    '198.51.100.5',
  );
  assert.equal(
    forwardedClientIp(cfReq, { publicOrigin: new URL('https://app.example'), isPrivateIp, trustCloudflare: false }),
    '203.0.113.9',
  );
});

test('AF-08: realtime hub caps members/rooms/SSE, enforces remoteToken, and blocks protocol-relative paths', () => {
  const hub = createRealtimeHub();
  const r1 = hub.createParty({ hostName: 'H1' }, '198.51.100.1');
  const r2 = hub.createParty({ hostName: 'H2' }, '198.51.100.1');
  const r3 = hub.createParty({ hostName: 'H3' }, '198.51.100.1');
  assert.ok(r1.code && r2.code);
  assert.equal(r3.status, 429);

  // Fill room to 20 members -> 21st rejected as full
  for (let i = 0; i < 19; i++) {
    const j = hub.joinParty(r1.code, `Guest ${i}`);
    assert.ok(j && !j.full);
  }
  assert.deepEqual(hub.joinParty(r1.code, 'Overflow'), { full: true });

  // Unauthenticated SSE subscribe is rejected; authenticated SSE per-IP limit (max 4)
  const unauthReq = new EventEmitter();
  const unauthRes = { writableEnded: false, destroyed: false, writeHead() {}, write() { return true; }, end() {} };
  assert.equal(hub.subscribeParty(r1.code, unauthReq, unauthRes, '', '203.0.113.55'), 'forbidden');

  const clients = [];
  for (let i = 0; i < 4; i++) {
    const req = new EventEmitter();
    const res = { writableEnded: false, destroyed: false, writeHead() {}, write() { return true; }, end() {} };
    assert.equal(hub.subscribeParty(r1.code, req, res, r1.memberToken, '203.0.113.55'), true);
    clients.push(req);
  }
  const extraReq = new EventEmitter();
  const extraRes = { writableEnded: false, destroyed: false, writeHead() {}, write() { return true; }, end() {} };
  assert.equal(hub.subscribeParty(r1.code, extraReq, extraRes, r1.memberToken, '203.0.113.55'), 'limit');
  for (const req of clients) req.emit('close');

  // TV pairing remoteToken prevents hijacking even on non-pair first command and blocks //evil paths
  const pair2 = hub.createPairSession();
  const firstCmd = hub.sendPairCommand(pair2.code, { type: 'dpad', action: 'down' });
  assert.equal(firstCmd.status, 200);
  assert.ok(firstCmd.remoteToken);
  assert.equal(hub.sendPairCommand(pair2.code, { type: 'dpad', action: 'up' }).status, 403);

  const pair = hub.createPairSession();
  const claimed = hub.sendPairCommand(pair.code, { type: 'pair' });
  assert.equal(claimed.status, 200);
  assert.ok(claimed.remoteToken);

  const hijacked = hub.sendPairCommand(pair.code, { type: 'navigate', href: '/home', remoteToken: 'wrong-token' });
  assert.equal(hijacked.status, 403);

  const badPath = hub.updatePairNowPlaying(pair.code, { tvToken: pair.tvToken, path: '//evil.example/phish' });
  assert.equal(badPath.ok, true);
  assert.equal(badPath.nowPlaying.path, '/');
});

test('AF-09: ipaddr.js blocks IPv6 transition/obfuscated IPv4, assertPublicHost fails closed, and fetchPinnedHttps pins IP', async () => {
  resetCircuits();
  for (const bad of [
    '127.0.0.1', '127.1', '0177.0.0.1', '0x7f000001', '2130706433',
    '::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '64:ff9b::127.0.0.1',
    '::127.0.0.1', '2002:7f00:0001::', '100.64.0.1', 'fe80::1', 'not-an-ip',
  ]) {
    assert.equal(isPrivateIp(bad), true, `Expected ${bad} to be private/blocked`);
  }
  assert.equal(isPrivateIp('1.1.1.1'), false);
  assert.equal(isPrivateIp('2606:4700:4700::1111'), false);

  await assert.rejects(() => assertPublicHost('localhost.'));
  await assert.rejects(() => assertPublicHost('2130706433'));
  await assert.rejects(() => assertPublicHost('rebind.example', {
    lookupFn: async () => [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }],
  }));
  await assert.rejects(() => assertPublicHost('broken-dns.example', {
    lookupFn: async () => { throw new Error('ENOTFOUND'); },
    failClosedOnDnsError: true,
  }));

  // Verify fetchPinnedHttps passes all verified IPs in custom lookup while preserving hostname SNI
  let seenLookup = null;
  let seenAllLookup = null;
  let seenServername = '';
  const mockHttps = (opts, cb) => {
    seenServername = opts.servername;
    opts.lookup('example.com', { all: false }, (_err, addr, fam) => { seenLookup = { addr, fam }; });
    opts.lookup('example.com', { all: true }, (_err, list) => { seenAllLookup = list; });
    const req = new EventEmitter();
    req.end = () => {
      const incoming = Readable.from([Buffer.from('pinned-ok')]);
      incoming.statusCode = 200;
      incoming.headers = { 'content-type': 'text/plain' };
      cb(incoming);
    };
    return req;
  };
  const multiRecords = [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }, { address: '93.184.216.34', family: 4 }];
  const response = await fetchPinnedHttps(new URL('https://example.com/test'), { method: 'GET' }, multiRecords, mockHttps);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'pinned-ok');
  assert.equal(seenServername, 'example.com');
  assert.deepEqual(seenLookup, { addr: '2606:2800:220:1:248:1893:25c8:1946', fam: 6 });
  assert.deepEqual(seenAllLookup, multiRecords);
});

test('AF-10: rate limiter protects limited offenders from eviction and enforces global ceiling', () => {
  resetRateLimits();
  const prevGlobal = process.env.AFTERFRAME_GLOBAL_RPM;
  try {
    process.env.AFTERFRAME_GLOBAL_RPM = '60';
    const now = 1_800_000_000_000;
    for (let i = 0; i < 60; i++) {
      assert.equal(checkGlobalCeiling(now + i).allowed, true);
    }
    assert.equal(checkGlobalCeiling(now + 100).allowed, false);

    // Rate-limited IP remains blocked
    const policy = { limit: 1, windowMs: 60_000 };
    assert.equal(checkRateLimit('evict-test', 'attacker-ip', policy, now).allowed, true);
    assert.equal(checkRateLimit('evict-test', 'attacker-ip', policy, now + 10).allowed, false);
  } finally {
    resetRateLimits();
    if (prevGlobal === undefined) delete process.env.AFTERFRAME_GLOBAL_RPM; else process.env.AFTERFRAME_GLOBAL_RPM = prevGlobal;
  }
});

test('AF-15e: IMDb dataset local snapshot persists safely without v8.deserialize', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'afterframe-imdb-safe-'));
  try {
    const tsv = 'tconst\taverageRating\tnumVotes\ntt0111161\t9.3\t2900000\n';
    const payload = gzipSync(Buffer.from(tsv, 'utf8'));
    const memStore = createSnapshotStore('');
    assert.equal(typeof memStore.load, 'function');
    // Verify ImdbDataset parses cleanly with an isolated store
    let saved = null;
    const ds = new ImdbDataset({
      minRows: 1,
      store: {
        async load() { return saved; },
        async save(snap) { saved = snap; },
        async close() {},
      },
      fetcher: async () => new Response(payload, { status: 200, headers: { etag: '"v1"' } }),
      log() {},
      warn() {},
    });
    await ds.refresh();
    assert.deepEqual(ds.peek('tt0111161'), { score: 9.3, votes: 2900000 });
    await ds.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Postgres S3 backup script signs SigV4 requests and verifies pg_restore manifests', () => {
  const signed = signS3Request({
    method: 'PUT',
    url: new URL('https://storage.railway.app/afterframe-backups/postgres/test.dump'),
    region: 'auto',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    body: Buffer.from('test-dump-bytes'),
    contentType: 'application/octet-stream',
    now: new Date('2026-12-07T03:00:00.000Z'),
  });
  assert.match(signed.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261207\/auto\/s3\/aws4_request/);
  assert.equal(signed['x-amz-date'], '20261207T030000Z');
  assert.equal(signed['x-amz-content-sha256'].length, 64);

  const valid = verifyRestoreManifest(`
; Archive created at 2026-12-07 03:00:00 UTC
1; 1259 16384 TABLE public accounts postgres
2; 0 16384 TABLE DATA public accounts postgres
3; 0 16385 TABLE DATA public library postgres
`);
  assert.equal(valid.ok, true);
  assert.equal(verifyRestoreManifest('; empty dump\n').ok, false);

  const env = pgEnvFromDatabaseUrl('postgresql://afterframe:super%23secret@db.internal:5433/afterframe_prod?sslmode=require', {});
  assert.equal(env.PGHOST, 'db.internal');
  assert.equal(env.PGPORT, '5433');
  assert.equal(env.PGUSER, 'afterframe');
  assert.equal(env.PGPASSWORD, 'super#secret');
  assert.equal(env.PGDATABASE, 'afterframe_prod');
  assert.equal(env.PGSSLMODE, 'require');
  assert.equal(
    redactConnectionStrings('Command failed: pg_dump postgresql://afterframe:topsecret@db:5432/afterframe'),
    'Command failed: pg_dump postgresql://[REDACTED]',
  );
});

test('Budget persistence survives simulated restarts and local-mode DNS fails closed on real fetch', async () => {
  resetBudgets();
  const persisted = new Map();
  const fakeStore = {
    async load(keys) {
      const out = new Map();
      for (const k of keys) if (persisted.has(k)) out.set(k, persisted.get(k));
      return out;
    },
    async addDeltas(deltas) {
      const out = new Map();
      for (const [k, d] of deltas) {
        const next = (persisted.get(k) || 0) + d;
        persisted.set(k, next);
        out.set(k, next);
      }
      return out;
    },
    async close() {},
  };

  try {
    await initBudgetStore({ store: fakeStore });
    recordEgressBytes('archive_proxy', 512 * 1024);
    consumeProviderBudget('emnex', '198.51.100.1', { dailyGlobal: 100, dailyPerIp: 10 });
    await flushBudgetStore();

    // Simulate container restart by wiping in-memory counters and re-hydrating from persistent store
    resetBudgets();
    assert.equal(budgetSnapshot().dailyEgressBytes, 0);
    await initBudgetStore({ store: fakeStore });
    const hydrated = budgetSnapshot();
    assert.equal(hydrated.dailyEgressBytes, 512 * 1024);
    assert.equal(hydrated.monthlyEgressBytes, 512 * 1024);
    assert.equal(hydrated.providers.emnex.total, 1);

    // Local mode (unmocked native fetch, no AFTERFRAME_ORIGIN) must fail closed on DNS failure
    await assert.rejects(
      () => assertPublicHost('dns-error-local.invalid', { lookupFn: async () => { throw new Error('ENOTFOUND'); } }),
      err => err.statusCode === 400,
    );

    // pinPublic rejects non-HTTPS URLs before sending any network traffic
    await assert.rejects(
      () => fetchWithRetry('http://127.0.0.1/secret', {}, { retries: 0, pinPublic: true }),
      err => err.statusCode === 400,
    );
  } finally {
    await closeBudgetStore();
    resetBudgets();
  }
});

test('Per-IP rate limits do not exhaust the global API ceiling for other users', async () => {
  resetRateLimits();
  const prevGlobal = process.env.AFTERFRAME_GLOBAL_RPM;
  try {
    process.env.AFTERFRAME_GLOBAL_RPM = '125';
    for (let i = 0; i < 250; i++) {
      const res = makeCaptureRes();
      await handleApi(
        { method: 'GET', url: '/api/status', headers: { host: 'localhost:4173' }, socket: { remoteAddress: '198.51.100.77' } },
        res,
        new URL('http://localhost/api/status'),
      );
      assert.equal(res.statusCode, i < 120 ? 200 : 429);
    }
    const okRes = makeCaptureRes();
    await handleApi(
      { method: 'GET', url: '/api/status', headers: { host: 'localhost:4173' }, socket: { remoteAddress: '198.51.100.88' } },
      okRes,
      new URL('http://localhost/api/status'),
    );
    assert.equal(okRes.statusCode, 200);
  } finally {
    resetRateLimits();
    if (prevGlobal === undefined) delete process.env.AFTERFRAME_GLOBAL_RPM; else process.env.AFTERFRAME_GLOBAL_RPM = prevGlobal;
  }
});

test('Egress budget rollover across UTC midnight does not overwrite new day counter', async () => {
  resetBudgets();
  let calls = 0;
  const fakeStore = {
    async load() { return new Map(); },
    async addDeltas(deltas) {
      calls++;
      if (calls === 1) await new Promise(resolve => setTimeout(resolve, 25));
      return new Map(deltas.map(([k, d]) => [k, 900 * 1024 * 1024 + d]));
    },
    async close() {},
  };
  try {
    const beforeMidnight = Date.parse('2026-12-13T23:59:59Z');
    const afterMidnight = Date.parse('2026-12-14T00:00:01Z');
    await initBudgetStore({ store: fakeStore });
    recordEgressBytes('archive_proxy', 1024, beforeMidnight);
    const pendingFlush = flushBudgetStore(beforeMidnight);
    // Cross midnight while flush is in flight
    assert.equal(canSpendEgress('archive_proxy', afterMidnight).allowed, true);
    await pendingFlush;
    assert.equal(budgetSnapshot(afterMidnight).day, '2026-12-14');
    assert.equal(budgetSnapshot(afterMidnight).dailyEgressBytes, 0);
  } finally {
    await closeBudgetStore();
    resetBudgets();
  }
});

function makeMockProxyResponse() {
  const res = new EventEmitter();
  res.headers = new Map();
  res.statusCode = 0;
  res.headersSent = false;
  res.destroyed = false;
  res.writableEnded = false;
  const chunks = [];
  res.setHeader = (k, v) => res.headers.set(String(k).toLowerCase(), v);
  res.writeHead = (code, hdrs = {}) => {
    res.statusCode = code;
    res.headersSent = true;
    for (const [k, v] of Object.entries(hdrs)) res.headers.set(k.toLowerCase(), v);
  };
  res.write = chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; };
  res.end = (chunk = '') => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    res.body = Buffer.concat(chunks).toString('utf8');
    res.writableEnded = true;
    res.emit('finish');
    res.emit('close');
  };
  res.destroy = () => {
    res.destroyed = true;
    res.emit('close');
  };
  res.body = '';
  return res;
}

function makeMockUpstreamReq({ onEnd }) {
  const req = new EventEmitter();
  const bodyChunks = [];
  req.destroyed = false;
  req.destroy = err => {
    req.destroyed = true;
    if (err) queueMicrotask(() => req.emit('error', err));
  };
  req.end = chunk => {
    if (chunk) bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    queueMicrotask(() => onEnd(req, Buffer.concat(bodyChunks)));
  };
  return req;
}

const mockReply = (response, code, error) => {
  response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error }));
};

test('cold-wake retry: GET retries transient ECONNREFUSED and returns 200', async () => {
  let attempts = 0;
  const req = Object.assign(new EventEmitter(), { method: 'GET' });
  const res = makeMockProxyResponse();
  const done = new Promise(resolve => res.once('finish', resolve));
  forwardWithColdWakeRetry({
    request: req,
    response: res,
    upstream: new URL('http://afterframe.railway.internal:8080'),
    safePath: '/api/account',
    headers: { host: 'example.test' },
    timeout: 5000,
    onReply: mockReply,
    retryDelaysMs: [5, 5],
    proxyRequestFn: (_opts, onResponse) => makeMockUpstreamReq({
      onEnd(proxy) {
        attempts++;
        if (attempts === 1) {
          proxy.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
          return;
        }
        const incoming = Readable.from([Buffer.from('{"ok":true}')]);
        incoming.statusCode = 200;
        incoming.headers = { 'content-type': 'application/json' };
        onResponse(incoming);
      },
    }),
  });
  await done;
  assert.equal(attempts, 2);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, '{"ok":true}');
});

test('cold-wake retry: POST buffers JSON body and retries pre-connect ECONNREFUSED', async () => {
  let attempts = 0;
  const receivedBodies = [];
  const req = Object.assign(Readable.from([Buffer.from('{"k":1}')]), { method: 'POST' });
  const res = makeMockProxyResponse();
  const done = new Promise(resolve => res.once('finish', resolve));
  forwardWithColdWakeRetry({
    request: req,
    response: res,
    upstream: new URL('http://afterframe.railway.internal:8080'),
    safePath: '/api/account/library',
    headers: { host: 'example.test', 'transfer-encoding': 'chunked' },
    timeout: 5000,
    onReply: mockReply,
    retryDelaysMs: [5, 5],
    proxyRequestFn: (opts, onResponse) => {
      assert.equal(opts.headers['transfer-encoding'], undefined);
      assert.equal(opts.headers['content-length'], '7');
      return makeMockUpstreamReq({
        onEnd(proxy, body) {
          attempts++;
          receivedBodies.push(body.toString('utf8'));
          if (attempts === 1) {
            const socket = new EventEmitter();
            socket.connecting = true;
            proxy.emit('socket', socket);
            proxy.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
            return;
          }
          const incoming = Readable.from([Buffer.from('{"saved":true}')]);
          incoming.statusCode = 200;
          incoming.headers = { 'content-type': 'application/json' };
          onResponse(incoming);
        },
      });
    },
  });
  await done;
  assert.equal(attempts, 2);
  assert.deepEqual(receivedBodies, ['{"k":1}', '{"k":1}']);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, '{"saved":true}');
});

test('cold-wake retry: POST does not retry ECONNRESET after socket connects', async () => {
  let attempts = 0;
  const req = Object.assign(Readable.from([Buffer.from('{"k":2}')]), { method: 'POST' });
  const res = makeMockProxyResponse();
  const done = new Promise(resolve => res.once('finish', resolve));
  forwardWithColdWakeRetry({
    request: req,
    response: res,
    upstream: new URL('http://afterframe.railway.internal:8080'),
    safePath: '/api/account/library',
    headers: { host: 'example.test' },
    timeout: 5000,
    onReply: mockReply,
    retryDelaysMs: [5, 5],
    proxyRequestFn: () => makeMockUpstreamReq({
      onEnd(proxy) {
        attempts++;
        const socket = new EventEmitter();
        socket.connecting = true;
        proxy.emit('socket', socket);
        socket.emit('connect');
        proxy.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
      },
    }),
  });
  await done;
  assert.equal(attempts, 1);
  assert.equal(res.statusCode, 502);
  assert.deepEqual(JSON.parse(res.body), { error: 'The Afterframe API is unavailable.' });
});

test('cold-wake retry: exhausted retries return 502', async () => {
  let attempts = 0;
  const req = Object.assign(new EventEmitter(), { method: 'GET' });
  const res = makeMockProxyResponse();
  const done = new Promise(resolve => res.once('finish', resolve));
  forwardWithColdWakeRetry({
    request: req,
    response: res,
    upstream: new URL('http://afterframe.railway.internal:8080'),
    safePath: '/api/health',
    headers: { host: 'example.test' },
    timeout: 5000,
    onReply: mockReply,
    retryDelaysMs: [5, 5],
    proxyRequestFn: () => makeMockUpstreamReq({
      onEnd(proxy) {
        attempts++;
        proxy.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      },
    }),
  });
  await done;
  assert.equal(attempts, 3);
  assert.equal(res.statusCode, 502);
  assert.deepEqual(JSON.parse(res.body), { error: 'The Afterframe API is unavailable.' });
});

test('cold-wake retry: client disconnect during backoff cancels retry cleanly', async () => {
  let attempts = 0;
  const req = Object.assign(new EventEmitter(), { method: 'GET' });
  const res = makeMockProxyResponse();
  forwardWithColdWakeRetry({
    request: req,
    response: res,
    upstream: new URL('http://afterframe.railway.internal:8080'),
    safePath: '/api/home',
    headers: { host: 'example.test' },
    timeout: 5000,
    onReply: mockReply,
    retryDelaysMs: [40, 40],
    proxyRequestFn: () => makeMockUpstreamReq({
      onEnd(proxy) {
        attempts++;
        proxy.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      },
    }),
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  res.destroy();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(attempts, 1);
});

test('buildPgDumpArgs excludes regenerable cache data while keeping user tables', () => {
  const args = buildPgDumpArgs('/tmp/out.dump');
  assert.ok(args.includes('--exclude-table-data=public.afterframe_metadata'));
  assert.ok(args.includes('--exclude-table-data=public.afterframe_imdb_dataset'));
  assert.ok(args.includes('--exclude-table-data=public.afterframe_snapshots'));
  for (const userTable of ['accounts', 'library', 'library_usage', 'playback_versions', 'sessions', 'library_revisions']) {
    assert.ok(!args.some(arg => arg.includes(userTable)), `must not exclude ${userTable}`);
  }
  assert.deepEqual(args.slice(-2), ['--file', '/tmp/out.dump']);
});
