import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AFTERFRAME_DB = ':memory:';
delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { cacheMetadata } = await import('../catalog/metadata.mjs');
const { setTmdbCredential } = await import('../catalog/tmdb.mjs');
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
};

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
