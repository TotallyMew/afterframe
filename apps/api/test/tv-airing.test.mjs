import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tvCatalogMatch, tvSchedule, weeklyTvEntries } from '../catalog/tv-airing.mjs';

const from = Date.parse('2026-11-22T00:00:00Z') / 1000;
const series = (id, extra = {}) => ({ id, name: `Series ${id}`, type: 'Scripted', schedule: { days: ['Sunday'] }, ...extra });
const episodes = (show, offsets, extra = {}) => offsets.map((offset, index) => ({
  id: show.id * 100 + index + 1, number: index + 1, season: 1, type: 'regular', airstamp: new Date((from + offset * 86400) * 1000).toISOString(),
  airtime: '20:00', show, ...extra,
}));
const details = { type: 'Scripted', original_language: 'en', genres: [{ id: 18 }], seasons: [{ season_number: 1, episode_count: 12 }], poster_path: '/poster.jpg' };

test('TV eligibility keeps weekly scripted series and rejects other types, daily series, dumps, and specials', () => {
  const input = [
    ...episodes(series(1), [0, 7]),
    ...['News', 'Sports', 'Talk Show', 'Reality', 'Documentary', 'Animation', 'Game Show'].flatMap((type, index) => episodes(series(index + 2, { type }), [0, 7])),
    ...episodes(series(10, { schedule: { days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'] } }), [0]),
    ...episodes(series(11), [0, 1, 2]),
    ...episodes(series(12), [0, 0, 0]),
    ...episodes(series(13), [0, 7], { type: 'significant_special', number: null }),
    ...episodes(series(14, { schedule: { days: [] } }), [0]),
    ...episodes(series(15, { schedule: { days: [] } }), [0, 7]),
    ...episodes(series(16), [0, 0]),
    ...episodes(series(17), [0], { season: 0 }),
    ...episodes(series(18), [0], { airstamp: 'invalid' }),
    ...episodes(series(19), [0], { id: null }),
  ];
  assert.deepEqual([...new Set(weeklyTvEntries(input).map(entry => entry.show.id))], [1, 15, 16]);
});

test('premieres and finales retain an explicit weekly schedule and duplicate broadcast/streaming entries collapse', () => {
  const [entry] = episodes(series(20), [0]);
  const duplicate = { ...entry, id: 99999, airstamp: new Date((from + 3600) * 1000).toISOString(), show: undefined, _embedded: { show: entry.show } };
  assert.deepEqual(weeklyTvEntries([duplicate, entry, entry]), [entry]);
});

test('catalog lookup uses exact external IDs, falls back to TVDB, and never guesses by title', async () => {
  const calls = [];
  const result = await tvCatalogMatch(series(30, { externals: { imdb: 'tt9000030', thetvdb: 900030 } }), async (path, params) => {
    calls.push({ path, params });
    if (path === '/find/tt9000030') return { tv_results: [], movie_results: [{ id: 30 }] };
    if (path === '/find/900030') return { tv_results: [{ id: 900030 }] };
    return details;
  });
  assert.equal(result.catalog, 'tv/900030');
  assert.equal(result.poster, 'https://image.tmdb.org/t/p/w185/poster.jpg');
  assert.deepEqual(calls.slice(0, 2).map(call => [call.path, call.params.external_source]), [['/find/tt9000030', 'imdb_id'], ['/find/900030', 'tvdb_id']]);
  assert.equal(await tvCatalogMatch(series(31), async () => { throw new Error('Must not search'); }), null);
});

test('catalog classification rejects anime, unscripted matches, adult entries, and ambiguous external IDs', async () => {
  for (const [index, changes] of [
    { original_language: 'ja', genres: [{ id: 16 }] }, { type: 'Reality' }, { adult: true },
  ].entries()) {
    assert.equal(await tvCatalogMatch(series(40 + index, { externals: { imdb: `tt900004${index}` } }), async path => path.startsWith('/find/')
      ? { tv_results: [{ id: 900040 + index }] } : { ...details, ...changes }), null);
  }
  assert.equal(await tvCatalogMatch(series(43, { externals: { imdb: 'tt9000043' } }), async () => ({ tv_results: [{ id: 43 }, { id: 44 }] })), null);
});

test('temporary catalog errors are not stored as missing matches', async () => {
  const show = series(50, { externals: { imdb: 'tt9000050' } });
  await assert.rejects(tvCatalogMatch(show, async () => { throw new Error('Provider unavailable'); }));
  const result = await tvCatalogMatch(show, async path => path.startsWith('/find/') ? { tv_results: [{ id: 900050 }] } : details);
  assert.equal(result.catalog, 'tv/900050');
  await assert.rejects(tvCatalogMatch(series(51), null), /Connect the catalog/);
});

test('TV results require supported catalog seasons and episode numbers; full two-part drops stay excluded', async context => {
  const shows = [60, 61, 62, 63, 64].map(id => series(id, { externals: { imdb: `tt90000${id}` } }));
  const input = [
    ...episodes(shows[0], [0]),
    ...episodes(shows[1], [0], { season: 2 }),
    ...episodes(shows[2], [0], { number: 50 }),
    ...episodes(shows[3], [0, 0]),
    ...episodes(shows[4], [0]),
  ];
  context.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(input)));
  const result = await tvSchedule(from, from + 7 * 86400, async path => {
    if (path.startsWith('/find/')) return { tv_results: path.endsWith('64') ? [] : [{ id: Number(path.slice(-2)) + 900000 }] };
    return { ...details, seasons: [{ season_number: 1, episode_count: path.endsWith('63') ? 2 : 12 }] };
  });
  assert.deepEqual(result.map(entry => entry.title), ['Series 60']);
  assert.equal(result[0].catalogSeason, 1);
});

test('TVmaze throttling is retried and catalog failures reject instead of producing a healthy empty schedule', async context => {
  let calls = 0;
  const input = episodes(series(70, { externals: { imdb: 'tt9000070' } }), [14]);
  context.mock.method(globalThis, 'fetch', async () => ++calls === 1
    ? new Response('', { status: 429, headers: { 'retry-after': '0' } }) : new Response(JSON.stringify(input)));
  await assert.rejects(tvSchedule(from + 14 * 86400, from + 21 * 86400, async () => { throw new Error('Catalog unavailable'); }), /Catalog unavailable/);
  assert.ok(calls > 18);
});
