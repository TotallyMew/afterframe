import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AFTERFRAME_DB = ':memory:';
delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { cacheMetadata } = await import('../catalog/metadata.mjs');
const { setTmdbCredential } = await import('../catalog/tmdb.mjs');
const { animeCatalogTitles, animeMalSource } = await import('../catalog/anime.mjs');
const { handleApi } = await import('../server.mjs');

const mappingFixture = {
  'tmdb_show:105248:s1': { 'anilist:120377': { '1-10': '1-10' }, 'mal:42310': { '1-10': '1-10' } },
  'tmdb_show:67676:s1': {
    'anidb:12112:R': { '1-24': '1-24' },
    'anilist:21804': { '1-24': '1-120|-5' },
    'mal:33255': { '1-24': '1-120|-5' },
  },
  'tmdb_show:67676:s0': {
    'anilist:104580': { '1-2': '1|2' },
  },
  'tmdb_show:11841:s0': {
    'anilist:924': { '1': '1-43|-43' },
  },
  'tmdb_show:12971:s1': {
    'anilist:813': { '1-39': '1-39' },
    'mal:813': { '1-39': '1-39' },
    'tvdb_show:81472:s1': { '1-39': '1-39' },
  },
  'tvdb_show:81472:s0': {
    'anilist:894': { '1': '1' },
  },
  'tvdb_show:81472:s1': {
    'anilist:813': { '1-39': '1-39' },
    'mal:813': { '1-39': '1-39' },
    'tmdb_show:12971:s1': { '1-39': '1-39' },
  },
  'tvdb_show:81472:s2': {
    'anilist:813': { '1-35': '40-74' },
    'mal:813': { '1-35': '40-74' },
  },
  'tvdb_show:81472:s3': {
    'anilist:813': { '1-33': '75-107' },
  },
  'tmdb_show:9157:s1': {
    'anilist:2391': { '1-24': '1-24' },
    'tvdb_show:157211:s1': { '1-12': '1-12' },
  },
  'tvdb_show:157211:s2': {
    'anilist:2391': { '1-12': '1-12' },
    'tmdb_show:9157:s1': { '1-12': '13-24' },
  },
  'tmdb_show:99887:s1': {
    'anilist:55443': { '1-25': '1-25' },
    'tvdb_show:55443:s1': { '1-25': '1-25' },
  },
  'tvdb_show:55443:s2': {
    'anilist:55443': { '1-25': '26-50' },
  },
  'tvdb_show:55443:s3': {
    'anilist:55443': { '1-24': '51-74' },
  },
  'tmdb_show:312359:s1': {
    'anidb:19859:R': { '1-12': '1-12' },
    'tvdb_show:473154:s1': { '1-19': '1-19' },
  },
  'tvdb_show:473154:s1': {
    'anilist:206814': { '1-9': '1-9' },
    'mal:63367': { '1-9': '1-9' },
    'tmdb_show:312359:s1': { '1-19': '1-19' },
  },
  'tmdb_show:555001:s1': {
    'tvdb_show:555002:s2': { '13-24': '1-12' },
  },
  'tvdb_show:555002:s2': {
    'anilist:555003': { '1-12': '1-12' },
    'mal:555004': { '1-12': '1-12' },
  },
  'tmdb_show:43018:s1': {
    'anidb:288:R': { '1-96': '1-96' },
  },
  'anidb:288:R': {
    'anilist:1453': { '1-96': '1-96' },
    'mal:1453': { '1-96': '1-96' },
  },
  'tmdb_movie:1496207': {
    'tvdb_movie:35789': { '1': '1' },
  },
  'tvdb_movie:35789': {
    'anilist:999001': { '1': '1' },
    'mal:999002': { '1': '1' },
  },
  'tmdb_movie:48628': {
    'anidb:876:R': { '1': '1' },
  },
  'anidb:876:R': {
    'anilist:888001': { '1': '1' },
  },
  'tmdb_show:126437:s2': {
    'tvdb_show:407840:s2': { '1-24': '1-24' },
  },
  'tvdb_show:407840:s2': {
    'anilist:191788': { '1-12': '1-12' },
  },
  'tmdb_show:312360:s1': {
    'tvdb_show:473155:s1': { '1-19': '1-19' },
  },
  'tvdb_show:473155:s1': {
    'anilist:206815': { '1-9': '1-9' },
    'mal:63368': { '1-9': '1-9' },
  },
};

test('unchanged redirected mapping files reuse the index for a full day', async t => {
  const { animeCatalogTitles } = await import('../catalog/anime.mjs?conditional');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const validators = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (input.hostname === 'github.com') return new Response(null, {
      status: 302, headers: { location: 'https://release-assets.githubusercontent.com/mappings.json' },
    });
    validators.push(init.headers['if-none-match']);
    if (validators.length > 1) return new Response(null, { status: 304 });
    return Response.json(mappingFixture, { headers: { etag: '"mapping-1"' } });
  });
  const initial = await animeCatalogTitles([120377]);
  assert.equal(initial.get(120377).catalog, 'tv/105248');
  now += 25 * 3600000;
  assert.deepEqual(await animeCatalogTitles([120377]), initial);
  now += 3600000;
  assert.deepEqual(await animeCatalogTitles([120377]), initial);
  assert.deepEqual(validators, [undefined, '"mapping-1"']);
});

test('English-language Japanese animation reaches the verified anime source route', async t => {
  setTmdbCredential('fixture-credential');
  t.mock.method(globalThis, 'fetch', async input => {
    if (String(input).includes('anibridge-mappings')) return Response.json(mappingFixture);
    return Response.json({});
  });
  await cacheMetadata('title:v2:tv:105248:', 60000, async () => ({
    id: 105248, name: 'Cyberpunk: Edgerunners', original_language: 'en', origin_country: ['JP', 'PL', 'US'],
    genres: [{ id: 16 }], first_air_date: '2022-09-13', number_of_episodes: 10,
    seasons: [{ season_number: 1, episode_count: 10 }],
  }), true);
  let status;
  let body;
  const response = { writeHead(code) { status = code; }, end(chunk) { body = JSON.parse(chunk); } };
  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/105248?s=1&e=2'));
  assert.equal(status, 200);
  assert.deepEqual(body.source, { id: 120377, episode: 2, idType: 'anilist' });
});

test('compiled-episode negative ratios with 1:1 AniDB reference resolve streams while uncorroborated cuts stay rejected', async t => {
  setTmdbCredential('fixture-credential');
  t.mock.method(globalThis, 'fetch', async input => {
    if (String(input).includes('anibridge-mappings')) return Response.json(mappingFixture);
    return Response.json({});
  });
  await cacheMetadata('title:v2:tv:67676:', 60000, async () => ({
    id: 67676, name: 'The Disastrous Life of Saiki K.', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], first_air_date: '2016-07-04', number_of_episodes: 48,
    seasons: [{ season_number: 1, episode_count: 24 }],
  }), true);
  await cacheMetadata('title:v2:tv:11841:', 60000, async () => ({
    id: 11841, name: 'Uncorroborated Specials', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], first_air_date: '2000-01-01', number_of_episodes: 10,
    seasons: [{ season_number: 0, episode_count: 1 }],
  }), true);

  let status;
  let body;
  const response = { writeHead(code) { status = code; }, end(chunk) { body = JSON.parse(chunk); } };
  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/67676?s=1&e=5'));
  assert.equal(status, 200);
  assert.deepEqual(body.source, { id: 21804, episode: 5, idType: 'anilist' });

  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/11841?s=0&e=1'));
  assert.equal(status, 200);
  assert.equal(body.source, null);
});

test('falls back to aligned TVDB season mappings for Dragon Ball Z S2+ while rejecting specials, remaps, and mismatched splits', async t => {
  setTmdbCredential('fixture-credential');
  t.mock.method(globalThis, 'fetch', async input => {
    if (String(input).includes('anibridge-mappings')) return Response.json(mappingFixture);
    return Response.json({});
  });

  await cacheMetadata('title:v2:tv:12971:', 60000, async () => ({
    id: 12971, name: 'Dragon Ball Z', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], first_air_date: '1989-04-26', number_of_episodes: 291,
    external_ids: { tvdb_id: 81472 },
    seasons: [
      { season_number: 0, episode_count: 10 },
      { season_number: 1, episode_count: 39 },
      { season_number: 2, episode_count: 35 },
      { season_number: 3, episode_count: 33 },
    ],
  }), true);

  await cacheMetadata('title:v2:tv:9157:', 60000, async () => ({
    id: 9157, name: 'Remapped S1 Show', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], first_air_date: '2007-01-01', number_of_episodes: 24,
    external_ids: { tvdb_id: 157211 },
    seasons: [
      { season_number: 1, episode_count: 24 },
      { season_number: 2, episode_count: 12 },
    ],
  }), true);

  await cacheMetadata('title:v2:tv:99887:', 60000, async () => ({
    id: 99887, name: 'Mismatched Split Show', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], first_air_date: '2010-01-01', number_of_episodes: 99,
    external_ids: { tvdb_id: 55443 },
    seasons: [
      { season_number: 1, episode_count: 25 },
      { season_number: 2, episode_count: 50 },
      { season_number: 3, episode_count: 24 },
    ],
  }), true);

  let status;
  let body;
  const response = { writeHead(code) { status = code; }, end(chunk) { body = JSON.parse(chunk); } };

  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/12971?s=2&e=1'));
  assert.equal(status, 200);
  assert.deepEqual(body.source, { id: 813, episode: 40, idType: 'anilist' });

  const malSource = await animeMalSource('tv', '12971', 2, 1);
  assert.deepEqual(malSource, { malId: 813, episode: 40 });

  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/12971?s=0&e=1'));
  assert.equal(status, 200);
  assert.equal(body.source, null);

  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/9157?s=2&e=1'));
  assert.equal(status, 200);
  assert.equal(body.source, null);

  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/99887?s=3&e=1'));
  assert.equal(status, 200);
  assert.equal(body.source, null);
});

test('hops through aligned TVDB mappings when a direct TMDB entry lacks AniList/MAL targets', async t => {
  setTmdbCredential('fixture-credential');
  t.mock.method(globalThis, 'fetch', async input => {
    if (String(input).includes('anibridge-mappings')) return Response.json(mappingFixture);
    return Response.json({});
  });

  await cacheMetadata('title:v2:tv:312359:', 60000, async () => ({
    id: 312359, name: 'Dragon Ball Super: Beerus', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], first_air_date: '2026-10-11', number_of_episodes: 12,
    external_ids: { tvdb_id: 473154 },
    seasons: [{ season_number: 1, episode_count: 12 }],
  }), true);

  await cacheMetadata('title:v2:tv:555001:', 60000, async () => ({
    id: 555001, name: 'Offset TVDB Hop Test', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], first_air_date: '2025-01-01', number_of_episodes: 24,
    external_ids: { tvdb_id: 555002 },
    seasons: [{ season_number: 1, episode_count: 24 }],
  }), true);

  let status;
  let body;
  const response = { writeHead(code) { status = code; }, end(chunk) { body = JSON.parse(chunk); } };

  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/312359?s=1&e=1'));
  assert.equal(status, 200);
  assert.deepEqual(body.source, { id: 206814, episode: 1, idType: 'anilist' });

  assert.deepEqual(await animeMalSource('tv', '312359', 1, 1), { malId: 63367, episode: 1 });

  const catalog = await animeCatalogTitles([206814]);
  assert.equal(catalog.get(206814)?.catalog, 'tv/312359');

  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/312359?s=1&e=10'));
  assert.equal(status, 200);
  assert.equal(body.source, null);

  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/555001?s=1&e=15'));
  assert.equal(status, 200);
  assert.deepEqual(body.source, { id: 555003, episode: 3, idType: 'anilist' });
});

test('hops through AniDB and tvdb_movie mappings and extends stale ranges only for verified RELEASING single-entry anime', async t => {
  setTmdbCredential('fixture-credential');
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    if (url.includes('anibridge-mappings')) return Response.json(mappingFixture);
    if (url.includes('graphql.anilist.co')) {
      const payload = JSON.parse(init?.body || '{}');
      if (payload?.variables?.id === 206815) {
        return Response.json({
          data: { Media: { id: 206815, idMal: 63368, status: 'RELEASING', episodes: null, nextAiringEpisode: { episode: 12 } } },
        });
      }
      if (payload?.variables?.id === 191788) {
        return Response.json({
          data: { Media: { id: 191788, idMal: 59001, status: 'FINISHED', episodes: 24, nextAiringEpisode: null } },
        });
      }
    }
    return Response.json({});
  });

  await cacheMetadata('title:v2:tv:43018:', 60000, async () => ({
    id: 43018, name: 'Maison Ikkoku', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], first_air_date: '1986-03-26', number_of_episodes: 96,
    seasons: [{ season_number: 1, episode_count: 96 }],
  }), true);
  await cacheMetadata('title:v2:movie:1496207:', 60000, async () => ({
    id: 1496207, title: 'TVDB Hop Movie', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], release_date: '2025-01-01',
  }), true);
  await cacheMetadata('title:v2:movie:48628:', 60000, async () => ({
    id: 48628, title: 'AniDB Hop Movie', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], release_date: '2001-01-01',
  }), true);
  await cacheMetadata('title:v2:tv:126437:', 60000, async () => ({
    id: 126437, name: 'Aoashi', original_language: 'ja', origin_country: ['JP'],
    genres: [{ id: 16 }], first_air_date: '2022-04-09', number_of_episodes: 48,
    external_ids: { tvdb_id: 407840 },
    seasons: [{ season_number: 1, episode_count: 24 }, { season_number: 2, episode_count: 24 }],
  }), true);

  let status;
  let body;
  const response = { writeHead(code) { status = code; }, end(chunk) { body = JSON.parse(chunk); } };

  // AniDB hop for TV show
  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/tv/43018?s=1&e=1'));
  assert.equal(status, 200);
  assert.deepEqual(body.source, { id: 1453, episode: 1, idType: 'anilist' });

  // tvdb_movie and AniDB hops for movies
  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/movie/1496207'));
  assert.equal(status, 200);
  assert.deepEqual(body.source, { id: 999001, episode: 1, idType: 'anilist' });
  await handleApi({ method: 'GET', headers: {} }, response, new URL('http://localhost/api/anime/movie/48628'));
  assert.equal(status, 200);
  assert.deepEqual(body.source, { id: 888001, episode: 1, idType: 'anilist' });

  // RELEASING tail extension works for Ep 10 (<= nextAiringEpisode 12), rejected past 12 and on FINISHED shows
  const { animeStreamSource } = await import('../catalog/anime.mjs');
  assert.deepEqual(await animeStreamSource('tv', '312360', 1, 10, { tvdbId: 473155, seasons: [{ season_number: 1, episode_count: 12 }] }), {
    id: 206815, episode: 10, idType: 'anilist',
  });
  assert.equal(await animeStreamSource('tv', '312360', 1, 13, { tvdbId: 473155, seasons: [{ season_number: 1, episode_count: 19 }] }), null);
  assert.equal(await animeStreamSource('tv', '126437', 2, 13, { tvdbId: 407840, seasons: [{ season_number: 1, episode_count: 24 }, { season_number: 2, episode_count: 24 }] }), null);
});
