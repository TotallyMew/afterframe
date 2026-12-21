import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';

process.env.AFTERFRAME_DB = ':memory:';
delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;

const { createRealtimeHub } = await import('../realtime.mjs');
const { cacheMetadata } = await import('../catalog/metadata.mjs');
const { setTmdbCredential } = await import('../catalog/tmdb.mjs');
const { animeMalSource, animeSource, animeVirtualEpisodeCoords, applyVirtualAnimeSeasons, virtualSeasonsFromTargets, emnexStream } = await import('../catalog/anime.mjs');
const { resolveMalImportEntry } = await import('../catalog/mal-import.mjs');
const { tvSchedule } = await import('../catalog/tv-airing.mjs');
const { budgetSnapshot, resetBudgets } = await import('../budget.mjs');
const { accountApi } = await import('../accounts/accounts.mjs');
const { createApiServer, handleApi } = await import('../server.mjs');
const { comicCoverResponse } = await import('../comics/comics.mjs');

function makeAccountRes() {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    setHeader(name, value) {
      if (String(name).toLowerCase() === 'set-cookie') {
        const raw = Array.isArray(value) ? value[0] : value;
        cookie = String(raw).split(';')[0];
      }
    },
  };
}

function localHttpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers: { host: '127.0.0.1:' + (process.env.AFTERFRAME_WEB_PORT || process.env.PORT || 4173) },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('Watch Party leaveParty closes departed SSE sockets and frees empty rooms immediately', () => {
  const hub = createRealtimeHub();
  const room1 = hub.createParty({ hostName: 'Alice', mediaPath: '/movie/1/watch', title: 'Dune' });
  const joined = hub.joinParty(room1.code, 'Bob');
  assert.ok(joined);

  const sseAlice = {
    req: new EventEmitter(),
    ended: false,
    res: { writableEnded: false, destroyed: false, writeHead() {}, write() { return true; }, end() { sseAlice.ended = true; this.writableEnded = true; } },
  };
  const sseBob = {
    req: new EventEmitter(),
    ended: false,
    res: { writableEnded: false, destroyed: false, writeHead() {}, write() { return true; }, end() { sseBob.ended = true; this.writableEnded = true; } },
  };
  hub.subscribeParty(room1.code, sseAlice.req, sseAlice.res, room1.memberToken);
  hub.subscribeParty(room1.code, sseBob.req, sseBob.res, joined.memberToken);

  hub.leaveParty(room1.code, room1.memberToken);
  assert.equal(sseAlice.ended, true);
  assert.equal(hub.getParty(room1.code)?.members.length, 1);

  hub.leaveParty(room1.code, joined.memberToken);
  assert.equal(sseBob.ended, true);
  assert.equal(hub.getParty(room1.code), null);
});

test('comic cover proxy queues >4 concurrent requests instead of rejecting with 503 and allows non-UUID filenames', async t => {
  t.mock.method(globalThis, 'fetch', async () => {
    await new Promise(resolve => setTimeout(resolve, 25));
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg', 'content-length': '4' },
    });
  });

  const nonUuidCover = await comicCoverResponse('/comic-cover/00000000-0000-0000-0000-000000000001/alt_cover-1.png.256.jpg');
  assert.ok(nonUuidCover && nonUuidCover.status === 200);
  await nonUuidCover.body?.cancel();

  const server = createApiServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    const responses = await Promise.all(
      Array.from({ length: 16 }, (_, idx) =>
        localHttpGet(address.port, `/comic-cover/00000000-0000-0000-0000-000000000001/cover-${idx}.jpg.256.jpg`)
      ),
    );
    for (const res of responses) {
      assert.equal(res.status, 200);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

// The mapping catalogue is shared across requests for a day.
const mapping = {
  'tmdb_show:88123:s1': { 'anilist:1001': { '1-12': '1-12' }, 'anilist:1002': { '13-24': '1-12' }, 'tvdb_show:88001:s1': { '1-12': '1-12' }, 'tvdb_show:88001:s2': { '13-24': '1-12' } },
  'tmdb_show:77123:s1': { 'anilist:7001': { '1-12': '1-12' }, 'mal:7001': { '1-12': '1-12' } },
  'tvdb_show:77999:s2': { 'anilist:7002': { '1-12': '1-12' }, 'mal:7002': { '1-12': '1-12' } },
};

test('multi-season TMDB anime without S2 mappings is not hijacked by S1 virtual season rules', async t => {
  setTmdbCredential('fixture-credential');
  t.mock.method(globalThis, 'fetch', async input => {
    if (String(input).includes('anibridge-mappings')) return Response.json(mapping);
    return Response.json({});
  });

  await cacheMetadata('title:v2:tv:88123:', 60000, async () => ({
    id: 88123,
    name: 'Split Multi-Season Test',
    original_language: 'ja',
    origin_country: ['JP'],
    genres: [{ id: 16 }],
    first_air_date: '2020-01-01',
    number_of_episodes: 24,
    seasons: [
      { season_number: 1, episode_count: 12 },
      { season_number: 2, episode_count: 12 },
    ],
  }), true);

  let status = 0;
  let body = null;
  const response = { writeHead(code) { status = code; }, end(chunk) { body = JSON.parse(chunk); } };
  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/88123?s=2&e=1'));
  assert.equal(status, 200);
  assert.equal(body.source, null);
  const { details } = applyVirtualAnimeSeasons(
    { seasons: [{ season_number: 1, episode_count: 24 }] },
    { episodes: Array.from({ length: 24 }, (_, i) => ({ episode_number: i + 1 })) },
    virtualSeasonsFromTargets(mapping['tmdb_show:88123:s1']),
  );
  assert.equal(details.seasons.length, 2);
  assert.deepEqual(await animeVirtualEpisodeCoords(88123, 2, 1, details), { season: 1, episode: 13 });
  assert.deepEqual(await animeSource('tv', 88123, '2', '1', details), { id: 1002, episode: 1 });
});

test('/api/mal/catalog/tv/:id coerces season query string to number and forwards TVDB/season metadata', async t => {
  const prevMalClientId = process.env.MAL_CLIENT_ID;
  process.env.MAL_CLIENT_ID = 'test-mal-client-id';
  t.after(() => {
    if (prevMalClientId === undefined) delete process.env.MAL_CLIENT_ID;
    else process.env.MAL_CLIENT_ID = prevMalClientId;
  });

  setTmdbCredential('fixture-credential');
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input);
    if (url.includes('anibridge-mappings')) return Response.json(mapping);
    if (url.includes('api.myanimelist.net/v2/anime/7002')) {
      return Response.json({ mean: 8.75 });
    }
    return Response.json({});
  });

  const seasons = [
    { season_number: 1, episode_count: 12 },
    { season_number: 2, episode_count: 12 },
  ];
  await cacheMetadata('title:v2:tv:77123:', 60000, async () => ({
    id: 77123,
    name: 'MAL Season Numeric Coercion Test',
    original_language: 'ja',
    origin_country: ['JP'],
    genres: [{ id: 16 }],
    first_air_date: '2021-01-01',
    external_ids: { tvdb_id: 77999 },
    seasons,
  }), true);

  const malS2 = await animeMalSource('tv', '77123', '2', '1', { tvdbId: 77999, seasons });
  assert.deepEqual(malS2, { malId: 7002, episode: 1 });

  let status = 0;
  let body = null;
  const response = { writeHead(code) { status = code; }, end(chunk) { body = JSON.parse(chunk); } };
  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/mal/catalog/tv/77123?season=2'));
  assert.equal(status, 200);
  assert.equal(body.malId, 7002);
  assert.equal(body.rating, 8.75);
});

test('MAL import keeps partial season episodes when fewer than season.episode_count exist', async () => {
  const details = {
    id: 9101,
    name: 'Currently Airing Anime',
    genres: [{ id: 16 }],
    original_language: 'ja',
    origin_country: ['JP'],
    number_of_episodes: 12,
    seasons: [{ season_number: 1, episode_count: 12 }],
    last_episode_to_air: { season_number: 1, episode_number: 2 },
  };
  const result = await resolveMalImportEntry(
    { id: 910, title: 'Currently Airing Anime', status: 'watching', watched: 2, total: 12, score: 0, updated: 100 },
    {
      findCatalog: async () => [{ type: 'tv', id: 9101 }],
      loadTitle: async (_type, _id, season) => !season ? details : {
        episodes: [
          { season_number: 1, episode_number: 1, name: 'Ep 1', air_date: '2020-01-01' },
          { season_number: 1, episode_number: 2, name: 'Ep 2', air_date: '2020-01-08' },
        ],
      },
      resolveEpisode: async (_type, _id, _s, episode) => ({ malId: 910, episode }),
      loadMalEpisodes: async () => ({}),
    },
  );
  assert.deepEqual(result.watched, ['tv-9101/cinesrc-s1e1', 'tv-9101/cinesrc-s1e2']);
  assert.equal(result.coverageComplete, false);
});

test('TV airing schedule isolates per-show TMDB errors while returning healthy shows', async context => {
  const nowSec = Math.floor(Date.parse('2026-12-10T00:00:00Z') / 1000);
  const showGood = { id: 801, name: 'Good Show', type: 'Scripted', schedule: { days: ['Thursday'] }, externals: { imdb: 'tt8000801' } };
  const showBad = { id: 802, name: 'Broken Show', type: 'Scripted', schedule: { days: ['Thursday'] }, externals: { imdb: 'tt8000802' } };
  const ep = (show) => ({
    id: show.id * 100 + 1,
    number: 1,
    season: 1,
    type: 'regular',
    airstamp: new Date(nowSec * 1000).toISOString(),
    airtime: '20:00',
    show,
  });
  context.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify([ep(showGood), ep(showBad)])));
  const result = await tvSchedule(nowSec - 3600, nowSec + 86400, async path => {
    if (path === '/find/tt8000802') throw new Error('Transient TMDB error');
    if (path === '/find/tt8000801') return { tv_results: [{ id: 8010 }] };
    return { type: 'Scripted', original_language: 'en', genres: [{ id: 18 }], seasons: [{ season_number: 1, episode_count: 10 }], poster_path: '/ok.jpg' };
  });
  assert.deepEqual(result.map(item => item.title), ['Good Show']);
});

test('Emnex budget is consumed only on cache miss and not on cached stream hits', async t => {
  const prevKey = process.env.EMNEX_API_KEY;
  process.env.EMNEX_API_KEY = 'test-key';
  t.after(() => {
    resetBudgets();
    if (prevKey === undefined) delete process.env.EMNEX_API_KEY; else process.env.EMNEX_API_KEY = prevKey;
  });

  resetBudgets();
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    provider: 'megacloud',
    type: 'sub',
    hls: 'https://api.emnexanime.site/video.m3u8',
    subtitles: [],
  }));

  const uniqueId = 987654 + Math.floor(Math.random() * 10000);
  const first = await emnexStream(uniqueId, 1, { type: 'sub', provider: 'megacloud', clientIp: '10.99.0.1' });
  assert.equal(first.provider, 'megacloud');
  assert.equal(budgetSnapshot().providers.emnex.total, 1);

  const second = await emnexStream(uniqueId, 1, { type: 'sub', provider: 'megacloud', clientIp: '10.99.0.1' });
  assert.equal(second.provider, 'megacloud');
  assert.equal(budgetSnapshot().providers.emnex.total, 1);
});

test('Account ETag changes after a same-byte-length library item update', async () => {
  const resCreate = makeAccountRes();
  const created = await accountApi(
    { method: 'POST', headers: { 'user-agent': 'NodeTest/1.0' }, socket: { remoteAddress: '10.30.0.1' } },
    resCreate,
    '/api/account/create',
    { username: 'etag-test-user', password: 'strong-password-9' },
  );
  assert.equal(created.code, 201);
  const cookie = resCreate.cookie;
  const accountId = created.body.account.id;
  const baseItem = { key: 'movie-55', id: 55, type: 'movie', title: 'Parity Movie', added: 1000000 };

  await accountApi(
    { method: 'POST', headers: { cookie } },
    makeAccountRes(),
    '/api/account/library',
    { accountId, kind: 'saved', key: 'movie-55', value: { ...baseItem, watchStatus: 'planned', updated: 1000000 }, at: 1000000 },
  );
  const firstGet = await accountApi({ method: 'GET', headers: { cookie } }, makeAccountRes(), '/api/account', {});
  assert.equal(firstGet.code, 200);
  const etag1 = firstGet.headers.etag;
  assert.ok(etag1);

  await accountApi(
    { method: 'POST', headers: { cookie } },
    makeAccountRes(),
    '/api/account/library',
    { accountId, kind: 'saved', key: 'movie-55', value: { ...baseItem, watchStatus: 'dropped', updated: 2000000 }, at: 2000000 },
  );
  const secondGet = await accountApi(
    { method: 'GET', headers: { cookie, 'if-none-match': etag1 } },
    makeAccountRes(),
    '/api/account',
    {},
  );
  assert.equal(secondGet.code, 200);
  assert.notEqual(secondGet.headers.etag, etag1);
});
