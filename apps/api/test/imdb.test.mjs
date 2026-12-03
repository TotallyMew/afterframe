import assert from 'node:assert/strict';
import { test } from 'node:test';

delete process.env.DATABASE_URL;
const { cacheMetadata, cachedFacts, cachedRatings, imdbRating, setOmdbKey } = await import('../catalog/metadata.mjs');
const { imdbDataset } = await import('../catalog/imdb-dataset.mjs');
setOmdbKey('fixture-key');

test('official ratings override cached OMDb scores and cached misses, including shelf hydration without an OMDb key', async t => {
  await cacheMetadata('imdb:tt9000011', 7 * 86400000, async () => null);
  await cacheMetadata('imdb:tt9000012', 7 * 86400000, async () => ({ score: 5, votes: 100 }));
  await cacheMetadata('basic:movie:9911:', 3600000, async () => ({ imdb_id: 'tt9000011', status: 'Released' }));
  const official = { score: 6.1, votes: 2107 };
  t.mock.method(imdbDataset, 'peek', id => ['tt9000011', 'tt9000012'].includes(id) ? official : null);
  t.mock.method(globalThis, 'fetch', async () => { throw Error('OMDb must not be used for dataset hits'); });
  setOmdbKey('');
  try {
    assert.deepEqual(await imdbRating('tt9000011', true), official);
    assert.deepEqual(await imdbRating('tt9000012', true), official);
    assert.deepEqual(await cachedRatings(['movie:9911']), { 'movie-9911': official });
    assert.deepEqual(await cachedFacts(['movie:9911']), {
      ratings: { 'movie-9911': official },
      facts: { 'movie-9911': { rating: official, ratingStatus: 'rated', status: 'Released' } },
    });
  } finally { setOmdbKey('fixture-key'); }
});

test('unrated titles retry after an hour while real IMDb scores remain cached', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({ Response: 'True', imdbRating: calls === 1 ? 'N/A' : '8.2', imdbVotes: '12,345' });
  });
  assert.equal(await imdbRating('tt9000001'), null);
  now += 59 * 60000;
  assert.equal(await imdbRating('tt9000001'), null);
  assert.equal(calls, 1);
  now += 2 * 60000;
  assert.deepEqual(await imdbRating('tt9000001'), { score: 8.2, votes: 12345 });
  now += 86400000;
  assert.deepEqual(await imdbRating('tt9000001'), { score: 8.2, votes: 12345 });
  assert.equal(calls, 2);
});

test('old week-long missing-rating entries are refreshed immediately', async t => {
  await cacheMetadata('imdb:tt9000002', 7 * 86400000, async () => null);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ Response: 'True', imdbRating: '7.4', imdbVotes: '5,000' }));
  assert.deepEqual(await imdbRating('tt9000002'), { score: 7.4, votes: 5000 });
});

test('provider errors are retried instead of being cached as missing ratings', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return calls === 1 ? Response.json({ Response: 'False', Error: 'Request limit reached!' })
      : Response.json({ Response: 'True', imdbRating: '7.8', imdbVotes: '100' });
  });
  await assert.rejects(imdbRating('tt9000003', true), /lookup failed/);
  assert.deepEqual(await imdbRating('tt9000003'), { score: 7.8, votes: 100 });
});
