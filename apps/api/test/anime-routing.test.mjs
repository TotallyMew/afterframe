import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AFTERFRAME_DB = ':memory:';
delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { cacheMetadata } = await import('../catalog/metadata.mjs');
const { setTmdbCredential } = await import('../catalog/tmdb.mjs');
const { handleApi } = await import('../server.mjs');

test('English-language Japanese animation reaches the verified anime source route', async t => {
  setTmdbCredential('fixture-credential');
  t.mock.method(globalThis, 'fetch', async input => {
    if (String(input).includes('anibridge-mappings')) return Response.json({
      'tmdb_show:105248:s1': { 'anilist:120377': { '1-10': '1-10' }, 'mal:42310': { '1-10': '1-10' } },
    });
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
