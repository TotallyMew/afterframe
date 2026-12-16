import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AFTERFRAME_DB = ':memory:';
delete process.env.DATABASE_URL;
delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
delete process.env.MAL_CLIENT_ID;
const { cacheMetadata, setOmdbKey } = await import('../catalog/metadata.mjs');
const { catalogFacts, extractHomeReleaseDate, titleMetadata } = await import('../catalog/tmdb.mjs');
setOmdbKey('fixture');

test('facts distinguish unrated titles from failed lookups and hydrate available scores', async t => {
  for (const id of [901, 902, 903]) {
    await cacheMetadata(`basic:movie:${id}:`, 3600000, async () => ({ id, imdb_id: `tt9000${id}`, genres: [{ id: 18 }] }));
  }
  t.mock.method(globalThis, 'fetch', async input => {
    const id = new URL(input).searchParams.get('i');
    if (id === 'tt9000901') return Response.json({ Response: 'True', imdbRating: '7.9', imdbVotes: '1,234' });
    if (id === 'tt9000902') return Response.json({ Response: 'True', imdbRating: 'N/A', imdbVotes: 'N/A' });
    return Response.json({ Response: 'False', Error: 'Request limit reached!' });
  });
  const facts = await catalogFacts(['movie:901', 'movie:902', 'movie:903']);
  assert.deepEqual(facts['movie-901'].rating, { score: 7.9, votes: 1234 });
  assert.equal(facts['movie-901'].ratingStatus, 'rated');
  assert.equal(facts['movie-902'].ratingStatus, 'unrated');
  assert.equal(facts['movie-903'].ratingStatus, 'unavailable');
});

test('titles without an IMDb ID are marked unrated even when OMDb is unconfigured', async () => {
  await cacheMetadata('basic:movie:905:', 3600000, async () => ({ id: 905, genres: [{ id: 18 }] }));
  setOmdbKey('');
  try {
    const facts = await catalogFacts(['movie:905']);
    assert.equal(facts['movie-905'].rating, null);
    assert.equal(facts['movie-905'].ratingStatus, 'unrated');
  } finally { setOmdbKey('fixture'); }
});

test('TV details and shelf facts derive season and episode totals without specials', async () => {
  const details = { id: 904, original_language: 'en', genres: [{ id: 18 }], number_of_seasons: 2, number_of_episodes: 14,
    seasons: [{ season_number: 0, episode_count: 4 }, { season_number: 1, episode_count: 10 }] };
  await cacheMetadata('title:v2:tv:904:', 3600000, async () => details);
  const result = await titleMetadata('tv', 904);
  assert.equal(result.number_of_seasons, 1);
  assert.equal(result.number_of_episodes, 10);
  assert.equal(result.seasons[0].season_number, 0);
  assert.equal((await catalogFacts(['tv:904']))['tv-904'].seasons, 1);
});

test('extractHomeReleaseDate exposes earliest Digital/Physical/TV date for movies and nulls theatrical-only releases', async () => {
  assert.equal(extractHomeReleaseDate({ id: 910 }), undefined);
  assert.equal(extractHomeReleaseDate({
    release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2026-12-15T00:00:00.000Z' }] }] },
  }), null);
  assert.equal(extractHomeReleaseDate({
    release_dates: {
      results: [
        { iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2026-12-15T00:00:00.000Z' }, { type: 5, release_date: '2027-03-01T00:00:00.000Z' }] },
        { iso_3166_1: 'GB', release_dates: [{ type: 4, release_date: '2027-02-10T00:00:00.000Z' }] },
      ],
    },
  }), '2027-02-10');

  await cacheMetadata('title:v2:movie:906:', 3600000, async () => ({
    id: 906,
    status: 'Released',
    release_date: '2026-12-15',
    release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2026-12-15T00:00:00.000Z' }] }] },
  }));
  const movieDetails = await titleMetadata('movie', 906);
  assert.equal(movieDetails.home_release_date, null);
  const movieFacts = await catalogFacts(['movie:906']);
  assert.equal(movieFacts['movie-906'].homeReleaseDate, null);

  await cacheMetadata('title:v2:movie:907:', 3600000, async () => ({
    id: 907,
    status: 'Released',
    release_date: '2026-12-15',
    release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 4, release_date: '2026-12-15T00:00:00.000Z' }] }] },
  }));
  assert.equal((await titleMetadata('movie', 907)).home_release_date, '2026-12-15');
  assert.equal((await catalogFacts(['movie:907']))['movie-907'].homeReleaseDate, '2026-12-15');
});
