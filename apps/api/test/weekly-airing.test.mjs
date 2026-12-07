import assert from 'node:assert/strict';
import { test } from 'node:test';
import { weeklyAiringSchedule, weeklyAnimeEntries } from '../catalog/airing.mjs';
import { fallbackAnimeCatalog, stripAnimeSeasonTitle } from '../catalog/discovery.mjs';

const from = Date.parse('2026-11-22T00:00:00Z') / 1000;
const to = from + 7 * 86400;
const now = from * 1000;
const params = (type, offset = 0) => new URLSearchParams({ type, from: String(from + offset), to: String(to + offset) });
const json = data => new Response(JSON.stringify(data), { status: 200 });

test('rejects invalid or unbounded schedule requests before fetching', async context => {
  const fetchMock = context.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected fetch'); });
  for (const input of [new URLSearchParams(), params('movie'), new URLSearchParams({ type: 'tv', from: String(from), to: String(from + 100) }), params('anime', 40 * 86400)]) {
    await assert.rejects(weeklyAiringSchedule(input, now), error => error.statusCode === 400);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('paginates anime, maps catalog seasons, filters adult entries and excludes the next week', async context => {
  const pages = [];
  const episode = (id, number, airingAt, isAdult = false) => ({ id, episode: number, airingAt, media: { id: 123, isAdult, countryOfOrigin: 'JP', format: 'TV', title: { english: 'Example anime' }, coverImage: { extraLarge: 'https://s4.anilist.co/extra-large.jpg', large: 'https://s4.anilist.co/large.jpg' } } });
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('anibridge')) return json({
      'tmdb_show:456:s2': { 'anilist:123': { '1-12': '1-12' } },
      'tmdb_show:789:s1': { 'tvdb_show:100:s1': { '1-24': '1-24' }, 'tvdb_show:100:s2': { '25-48': '1-24' } },
    });
    const { variables, query } = JSON.parse(options.body);
    assert.match(query, /coverImage\s*\{\s*extraLarge\s+large\s*\}/);
    pages.push(variables.page);
    assert.equal(variables.from, from - 8 * 86400);
    return json({ data: { Page: { pageInfo: { hasNextPage: variables.page === 1 }, airingSchedules: variables.page === 1
      ? [episode(0, 2, from - 7 * 86400), episode(1, 3, from), episode(2, 4, from + 20, true)]
      : [episode(1, 3, from), episode(4, 4, to)] } } });
  });
  const result = await weeklyAiringSchedule(params('anime'), now);
  assert.deepEqual(pages, [1, 2]);
  assert.deepEqual(result.results.map(entry => entry.id), ['anilist-1']);
  assert.equal(result.results[0].catalog, 'tv/456');
  assert.equal(result.results[0].catalogSeason, 2);
  assert.equal(result.results[0].poster, 'https://s4.anilist.co/extra-large.jpg');
});

test('only Japanese weekly series are eligible; batch drops, movies, daily series and companion minis are excluded', () => {
  const series = (id, changes = {}) => ({ id, countryOfOrigin: 'JP', format: 'TV', duration: 24, episodes: 12, ...changes });
  const episodes = (media, dates) => dates.map((offset, index) => ({ id: `${media.id}-${index}`, media, episode: index + 1, airingAt: from + offset * 86400 }));
  const input = [
    ...episodes(series(1), [-7, 0, 7]),
    ...episodes(series(2, { countryOfOrigin: 'CN' }), [-7, 0, 7]),
    ...episodes(series(3, { format: 'ONA', title: { english: 'Fool Night' } }), Array(12).fill(0)),
    ...episodes(series(4, { format: 'MOVIE', episodes: 1 }), [0]),
    ...episodes(series(5), [-1, 0, 1, 2, 7]),
    ...episodes(series(6, { format: 'ONA', duration: 2, relations: { edges: [{ relationType: 'PARENT', node: { type: 'ANIME' } }] } }), [-7, 0, 7]),
    ...episodes(series(7, { format: 'ONA' }), [-7, 0, 7]),
    ...episodes(series(8, { isAdult: true }), [-7, 0, 7]),
    ...episodes(series(9, { episodes: 2 }), [0, 0]),
    ...episodes(series(10), [-28, 0, 28]),
    ...episodes(series(11, { format: 'TV_SHORT', title: { english: 'Example Omake Shorts' } }), [-7, 0, 7]),
    ...episodes(series(12, { format: 'ONA', duration: 1, tags: [{ name: 'VTuber', rank: 90 }] }), [-7, 0, 7]),
    ...episodes(series(13, { format: 'ONA', tags: [{ name: 'Advertisement', rank: 80 }] }), [-7, 0, 7]),
    ...episodes(series(14, { format: 'TV_SHORT', duration: 5, tags: [{ name: 'Kids', rank: 90 }] }), [-7, 0, 7]),
    ...episodes(series(15, { format: 'TV', tags: [{ name: 'VTuber', rank: 90 }] }), [-7, 0, 7]),
    ...episodes(series(16, { format: 'TV_SHORT', duration: 5 }), [-7, 0, 7]),
    ...episodes(series(17, { tags: [{ name: 'Kids', rank: 100 }] }), [-7, 0, 7]),
    ...episodes(series(18, { tags: [{ name: 'Kids', rank: 20 }, { name: 'Primarily Child Cast', rank: 100 }] }), [-7, 0, 7]),
  ];
  assert.deepEqual([...new Set(weeklyAnimeEntries(input).map(entry => entry.media.id))], [1, 7, 15, 18]);
  assert.deepEqual([...new Set(weeklyAnimeEntries(input, { includeShortsAndKids: true }).map(entry => entry.media.id))], [1, 7, 14, 15, 16, 17, 18]);
});

test('catalog fallback rejects live-action namesakes and loosely similar anime titles', async () => {
  const result = await fallbackAnimeCatalog({ id: 900003, format: 'TV', title: { english: 'Example' } }, async () => ({ results: [
    { id: 1, name: 'Example', genre_ids: [18], original_language: 'ja' },
    { id: 2, name: 'Example of an Unrelated Show', genre_ids: [16], original_language: 'ja' },
  ] }));
  assert.equal(result, null);
});

test('season matching uses parent titles and aliases while cour/part numbers never replace the season', async () => {
  assert.deepEqual(stripAnimeSeasonTitle('Example Season 3 Part 2'), { baseTitle: 'Example', season: 3 });
  assert.deepEqual(stripAnimeSeasonTitle('Example 2nd Cour'), { baseTitle: 'Example', season: null });
  const queries = [];
  const result = await fallbackAnimeCatalog({ id: 900001, format: 'TV', title: { english: 'Unknown Name Season 3', romaji: 'Other Name 3rd Season' }, synonyms: ['Catalog Name Season 3'] }, async (path, values) => {
    if (path === '/tv/321') return { seasons: [1, 2, 3].map(season_number => ({ season_number, episode_count: 12 })) };
    assert.equal(path, '/search/tv');
    queries.push(values.query);
    return { results: values.query === 'Catalog Name' ? [{ id: 321, name: 'Catalog Name', genre_ids: [16], original_language: 'ja' }] : [] };
  });
  assert.deepEqual(result, { catalog: 'tv/321', season: 3 });
  assert.deepEqual(queries, ['Unknown Name', 'Other Name', 'Catalog Name']);
});

test('weekly schedules resolve unmapped season-qualified anime through the parent catalog', async context => {
  const offsetSec = 1 * 86400;
  const start = from + offsetSec;
  context.mock.method(globalThis, 'fetch', async () => json({ data: { Page: { pageInfo: { hasNextPage: false }, airingSchedules: [-7, 0, 7].map((offset, index) => ({
    id: 500 + index, episode: index + 1, airingAt: start + offset * 86400,
    media: { id: 900002, countryOfOrigin: 'JP', format: 'TV', title: { english: 'Blue Box Season 2' } },
  })) } } }));
  const result = await weeklyAiringSchedule(params('anime', offsetSec), now, async path => path === '/tv/259140'
    ? { seasons: [{ season_number: 1, episode_count: 37 }] }
    : { results: [{ id: 259140, name: 'Blue Box', genre_ids: [16], original_language: 'ja' }] });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].catalog, 'tv/259140');
  assert.equal(result.results[0].catalogSeason, 1);
});

test('fallback season validation preserves supported virtual anime seasons', async () => {
  const result = await fallbackAnimeCatalog({ id: 900004, format: 'TV', title: { english: 'Virtual Example Season 2' } }, async path => path === '/tv/789'
    ? { seasons: [{ season_number: 1, episode_count: 48 }] }
    : { results: [{ id: 789, name: 'Virtual Example', genre_ids: [16], original_language: 'ja' }] });
  assert.deepEqual(result, { catalog: 'tv/789', season: 2 });
});

test('year-qualified remakes match the correct Japanese version rather than older or foreign namesakes', async () => {
  const queries = [];
  const result = await fallbackAnimeCatalog({ id: 900010, countryOfOrigin: 'JP', format: 'TV', title: { romaji: 'Doraemon (2005)' } }, async (path, values) => {
    queries.push(values.query);
    return { results: [
      { id: 1, name: 'Doraemon', original_language: 'ja', genre_ids: [16], first_air_date: '1979-04-02', popularity: 100 },
      { id: 2, name: 'Doraemon', original_language: 'zh', genre_ids: [16], first_air_date: '2005-04-25', popularity: 200 },
      { id: 3, name: 'Doraemon', original_language: 'ja', genre_ids: [16], first_air_date: '2005-04-22' },
    ] };
  });
  assert.deepEqual(queries, ['Doraemon']);
  assert.deepEqual(result, { catalog: 'tv/3', season: null });
});

test('verified numbered sequels and TV qualifiers use their parent-series names', async () => {
  const sequel = { id: 900011, countryOfOrigin: 'JP', format: 'TV_SHORT', title: { romaji: 'GelPiyo 2' }, relations: { edges: [
    { relationType: 'PREQUEL', node: { type: 'ANIME', title: { romaji: 'GelPiyo', native: 'ゲルぴよ' } } },
  ] } };
  const result = await fallbackAnimeCatalog(sequel, async (path, values) => path === '/tv/11'
    ? { seasons: [{ season_number: 1, episode_count: 20 }] }
    : { results: values.query === 'GelPiyo' ? [{ id: 11, name: 'GelPiyo', original_language: 'ja', genre_ids: [16] }] : [] });
  assert.deepEqual(result, { catalog: 'tv/11', season: 1 });
  const qualified = await fallbackAnimeCatalog({ ...sequel, id: 900012, title: { romaji: 'Example (TV) 2nd Season' }, relations: undefined }, async (path, values) => path === '/tv/12'
    ? { seasons: [{ season_number: 2, episode_count: 12 }] }
    : { results: values.query === 'Example' ? [{ id: 12, name: 'Example', original_language: 'ja', genre_ids: [16] }] : [] });
  assert.deepEqual(qualified, { catalog: 'tv/12', season: 2 });
});

test('unrelated prequels are never used to guess a spin-off catalog match', async () => {
  const queries = [];
  const result = await fallbackAnimeCatalog({ id: 900013, format: 'TV', title: { english: 'Different Story' }, relations: { edges: [
    { relationType: 'PREQUEL', node: { type: 'ANIME', title: { english: 'Original Story' } } },
  ] } }, async (path, values) => { queries.push(values.query); return { results: [] }; });
  assert.equal(result, null);
  assert.deepEqual(queries, ['Different Story']);
  assert.deepEqual(stripAnimeSeasonTitle('Example -Second Season-'), { baseTitle: 'Example', season: 2 });
});

test('temporary catalog failures are retried instead of cached as unavailable', async () => {
  const item = { id: 900014, format: 'TV', title: { english: 'Retry Example' } };
  assert.equal(await fallbackAnimeCatalog(item, async () => { throw new Error('Temporary failure'); }), null);
  const result = await fallbackAnimeCatalog(item, async () => ({ results: [{ id: 14, name: 'Retry Example', genre_ids: [16], original_language: 'ja' }] }));
  assert.equal(result.catalog, 'tv/14');
});

test('a split cour reuses its verified prequel catalog season, rather than inventing a new season', async context => {
  const offsetSec = 2 * 86400;
  const start = from + offsetSec;
  context.mock.method(globalThis, 'fetch', async () => json({ data: { Page: { pageInfo: { hasNextPage: false }, airingSchedules: [-7, 0, 7].map((offset, index) => ({
    id: 700 + index, episode: index + 1, airingAt: start + offset * 86400,
    media: { id: 900015, countryOfOrigin: 'JP', format: 'TV', title: { english: 'Example Second Season', romaji: 'Example Second Season Part 2' }, relations: { edges: [
      { relationType: 'PREQUEL', node: { id: 123, type: 'ANIME', title: { english: 'Example Second Season' } } },
    ] } },
  })) } } }));
  const result = await weeklyAiringSchedule(params('anime', offsetSec), now);
  assert.equal(result.results[0].catalog, 'tv/456');
  assert.equal(result.results[0].catalogSeason, 2);
});

test('unmatched weekly anime are hidden by default and remain available through an explicit opt-in', async context => {
  const offsetSec = 3 * 86400;
  const start = from + offsetSec;
  context.mock.method(globalThis, 'fetch', async () => json({ data: { Page: { pageInfo: { hasNextPage: false }, airingSchedules: [-7, 0, 7].map((offset, index) => ({
    id: 800 + index, episode: index + 1, airingAt: start + offset * 86400,
    media: { id: 900016, countryOfOrigin: 'JP', format: 'TV', title: { english: 'Unmatched weekly anime' } },
  })) } } }));
  const request = params('anime', offsetSec);
  const hidden = await weeklyAiringSchedule(request, now);
  assert.deepEqual(hidden.results, []);
  assert.equal(hidden.unavailableCount, 1);
  request.set('includeUnavailable', '1');
  const included = await weeklyAiringSchedule(request, now);
  assert.equal(included.results.length, 1);
  assert.equal(included.unavailableCount, 1);
});

test('shorts and children’s anime need their own opt-in, independently of catalog availability', async context => {
  const offsetSec = 4 * 86400;
  const start = from + offsetSec;
  const media = [
    { id: 123, title: { english: 'Main weekly anime' }, format: 'TV' },
    { id: 900017, title: { english: 'Weekly short' }, format: 'TV_SHORT' },
    { id: 900018, title: { english: 'Children’s weekly anime' }, format: 'TV', tags: [{ name: 'Kids', rank: 100 }] },
    { id: 900019, title: { english: 'Unmatched children’s anime' }, format: 'TV', tags: [{ name: 'Kids', rank: 100 }] },
  ];
  context.mock.method(globalThis, 'fetch', async () => json({ data: { Page: { pageInfo: { hasNextPage: false }, airingSchedules: media.flatMap(item => [-7, 0, 7].map((offset, index) => ({
    id: `${item.id}-${index}`, episode: index + 1, airingAt: start + offset * 86400, media: { countryOfOrigin: 'JP', ...item },
  }))) } } }));
  const tmdb = async (path, values) => ({ results: ['Weekly short', 'Children’s weekly anime'].includes(values.query)
    ? [{ id: 17, name: values.query, original_language: 'ja', genre_ids: [16] }] : [] });
  const request = params('anime', offsetSec);
  const normal = await weeklyAiringSchedule(request, now, tmdb);
  assert.deepEqual(normal.results.map(item => item.title), ['Main weekly anime']);
  assert.equal(normal.unavailableCount, 0);
  request.set('includeUnavailable', '1');
  assert.deepEqual((await weeklyAiringSchedule(request, now, tmdb)).results, normal.results);
  request.set('includeShortsAndKids', '1');
  const all = await weeklyAiringSchedule(request, now, tmdb);
  assert.equal(all.results.length, 4);
  assert.equal(all.unavailableCount, 1);
  request.delete('includeUnavailable');
  const catalogOnly = await weeklyAiringSchedule(request, now, tmdb);
  assert.equal(catalogOnly.results.length, 3);
  assert.ok(catalogOnly.results.every(item => item.catalog));
});

test('combines TV broadcasts and streaming, deduplicates episodes and respects timezone boundaries', async context => {
  const urls = [];
  const start = from + 60;
  const episode = (id, airingAt) => ({ id, number: id, season: 1, airtime: '19:00', airstamp: new Date(airingAt * 1000).toISOString(), show: {
    id: 42, type: 'Scripted', name: 'Example TV', schedule: { days: ['Sunday'] }, externals: { imdb: 'tt1234567' }, webChannel: { name: 'Stream' },
  } });
  context.mock.method(globalThis, 'fetch', async url => {
    urls.push(String(url));
    return json([episode(1, start - 1), episode(2, start), episode(3, start + 7 * 86400)]);
  });
  const result = await weeklyAiringSchedule(params('tv', 60), now, async path => path.startsWith('/find/')
    ? { tv_results: [{ id: 456 }] } : { type: 'Scripted', seasons: [{ season_number: 1, episode_count: 10 }] });
  assert.deepEqual(result.results.map(entry => entry.id), ['tvmaze-2']);
  assert.ok(urls.some(url => url.includes('/schedule?country=US')));
  assert.ok(urls.some(url => url.includes('/schedule/web?country=&')));
  assert.ok(urls.some(url => url.endsWith('2026-11-21')));
  assert.equal(result.results[0].network, 'Stream');
  assert.equal(result.results[0].catalog, 'tv/456');
  assert.equal(result.results[0].catalogSeason, 1);
});

test('provider failures reject instead of returning a misleading empty week', async context => {
  context.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  await assert.rejects(weeklyAiringSchedule(params('anime', 5 * 86400), now), /temporarily unavailable/);
});
