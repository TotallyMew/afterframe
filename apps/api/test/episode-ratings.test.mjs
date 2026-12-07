import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AFTERFRAME_DB = ':memory:';
delete process.env.DATABASE_URL;
delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { cacheMetadata, setOmdbKey } = await import('../catalog/metadata.mjs');
const { imdbDataset } = await import('../catalog/imdb-dataset.mjs');
const { sliceVirtualSeason } = await import('../catalog/anime.mjs');
const { setTmdbCredential, tvRatingsMap } = await import('../catalog/tmdb.mjs');
const { handleApi } = await import('../server.mjs');
setTmdbCredential('fixture-credential');
setOmdbKey('');

const episode = number => ({ season_number: 1, episode_number: number, name: `Episode ${number}`,
  air_date: '2026-11-26', vote_average: number <= 5 ? 7 : 0, vote_count: number <= 5 ? 1 : 0 });

async function seedSeries(id, seasons) {
  await cacheMetadata(`title:v2:tv:${id}:`, 3600000, async () => ({ id, original_language: 'en', genres: [{ id: 18 }],
    seasons: seasons.map(season => ({ season_number: season.season_number, name: season.name, episode_count: season.episodes.length })) }));
  for (const season of seasons) await cacheMetadata(`title:v2:tv:${id}:${season.season_number}`, 3600000, async () => season);
}

test('fills all 12 Fool Night episode scores from IMDb, replacing low-vote TMDB scores and caching lookups', async t => {
  await seedSeries(326247, [{ season_number: 1, name: 'Season 1', episodes: Array.from({ length: 12 }, (_, i) => episode(i + 1)) }]);
  let active = 0, peak = 0, calls = 0;
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    assert.equal(url.hostname, 'api.themoviedb.org');
    assert.match(url.pathname, /\/tv\/326247\/season\/1\/episode\/\d+\/external_ids$/);
    const number = Number(url.pathname.split('/')[7]);
    active++; peak = Math.max(peak, active); calls++;
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    return Response.json({ imdb_id: `tt9000${String(number).padStart(3, '0')}` });
  });
  t.mock.method(imdbDataset, 'rating', async () => ({ score: 9.1, votes: 321 }));
  const result = await tvRatingsMap(326247);
  assert.equal(result.seasons[0].episodes.length, 12);
  for (const ep of result.seasons[0].episodes) {
    assert.equal(ep.vote_average, 9.1);
    assert.equal(ep.vote_count, 321);
    assert.equal(ep.rating_source, 'imdb');
    assert.match(ep.imdb_id, /^tt9000\d{3}$/);
  }
  assert.equal(calls, 12);
  assert.equal(peak, 4);
  assert.deepEqual(await tvRatingsMap(326247), result);
  assert.equal(calls, 12);
});

test('hydrates only the requested 30-episode page and supports another season', async t => {
  await seedSeries(99102, [
    { season_number: 1, name: 'Season 1', episodes: Array.from({ length: 62 }, (_, i) => episode(i + 1)) },
    { season_number: 2, name: 'Season 2', episodes: [episode(1)] },
  ]);
  const paths = [];
  t.mock.method(globalThis, 'fetch', async input => {
    paths.push(new URL(input).pathname);
    return Response.json({ imdb_id: 'tt9000102' });
  });
  t.mock.method(imdbDataset, 'rating', async () => ({ score: 8.8, votes: 100 }));
  const first = await tvRatingsMap(99102);
  assert.equal(paths.length, 30);
  assert.equal(first.seasons[0].episodes[29].rating_source, 'imdb');
  assert.equal(first.seasons[0].episodes[30].rating_source, null);
  const last = await tvRatingsMap(99102, { season: 1, page: 2 });
  assert.equal(paths.length, 32);
  assert.equal(last.seasons[0].episodes[61].rating_source, 'imdb');
  const second = await tvRatingsMap(99102, { season: 2 });
  assert.equal(second.seasons[1].episodes[0].rating_source, 'imdb');
  assert.match(paths.at(-1), /\/season\/2\/episode\/1\/external_ids$/);
});

test('uses original TMDB episode coordinates after anime virtual-season renumbering', async t => {
  const raw = { season_number: 1, episodes: [episode(25), episode(26)] };
  const virtual = sliceVirtualSeason(raw, { season: 2, start: 25, end: 48 });
  await seedSeries(99103, [virtual]);
  const paths = [];
  t.mock.method(globalThis, 'fetch', async input => {
    paths.push(new URL(input).pathname);
    return Response.json({ imdb_id: 'tt9000103' });
  });
  t.mock.method(imdbDataset, 'rating', async () => ({ score: 8.4, votes: 99 }));
  const result = await tvRatingsMap(99103, { season: 2 });
  assert.deepEqual(result.seasons[0].episodes.map(ep => [ep.episode_number, ep.rating_source]), [[1, 'imdb'], [2, 'imdb']]);
  assert.deepEqual(paths.sort(), ['/3/tv/99103/season/1/episode/25/external_ids', '/3/tv/99103/season/1/episode/26/external_ids']);
});

test('keeps labeled TMDB fallbacks and unrated episodes during missing-ID or provider failures, and retries partial pages', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await seedSeries(99104, [{ season_number: 1, name: 'Season 1', episodes: [
    episode(1), { ...episode(2), vote_average: 0, vote_count: 0 },
    { ...episode(3), air_date: '2099-01-01' }, { ...episode(4), air_date: null },
  ] }]);
  let calls = 0, recovered = false;
  t.mock.method(globalThis, 'fetch', async input => {
    calls++;
    const number = Number(new URL(input).pathname.split('/')[7]);
    return Response.json({ imdb_id: recovered || number === 2 ? 'tt9000104' : null });
  });
  t.mock.method(imdbDataset, 'rating', async () => {
    if (!recovered) throw new Error('IMDb unavailable');
    return { score: 8.9, votes: 80 };
  });
  const first = (await tvRatingsMap(99104)).seasons[0].episodes;
  assert.equal(calls, 2);
  assert.deepEqual(first.map(ep => ep.rating_source), ['tmdb', null, 'tmdb', 'tmdb']);
  assert.equal(first[1].vote_average, null);
  recovered = true;
  now += 3600001;
  const retry = (await tvRatingsMap(99104)).seasons[0].episodes;
  assert.equal(calls, 3);
  assert.deepEqual(retry.slice(0, 2).map(ep => ep.rating_source), ['imdb', 'imdb']);
});

test('rejects invalid ratings pages before making upstream requests', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upstream request'); });
  for (const query of ['season=-1', 'season=0', 'season=1x', 'page=-1', 'page=1.5', 'page=10000']) {
    let status, body;
    const response = { writeHead(code) { status = code; }, end(chunk) { body = JSON.parse(chunk); } };
    await handleApi({ method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.11' } }, response,
      new URL(`http://localhost/api/tv/326247/ratings-map?${query}`));
    assert.equal(status, 400);
    assert.equal(body.error, 'Invalid ratings season or page.');
  }
});
