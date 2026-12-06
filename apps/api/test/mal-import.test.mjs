import assert from 'node:assert/strict';
import { test } from 'node:test';
process.env.AFTERFRAME_DB = ':memory:';
if (process.env.AFTERFRAME_TEST_POSTGRES_URL) process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = process.env.AFTERFRAME_TEST_POSTGRES_URL;
else delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { resolveMalImportEntries, resolveMalImportEntry, validMalEntry } = await import('../catalog/mal-import.mjs');

const entry = { id: 10, title: 'Season 1', status: 'completed', watched: 2, total: 2, score: 8, updated: 100 };
const details = { id: 1, name: 'Series', genres: [{ id: 16 }], original_language: 'ja', number_of_episodes: 4,
  seasons: [{ season_number: 1, episode_count: 2 }, { season_number: 2, episode_count: 2 }], last_episode_to_air: { season_number: 2, episode_number: 1 } };

test('MAL preview resolves exact IDs and marks only the entry’s mapped, aired episodes', async () => {
  const result = await resolveMalImportEntry(entry, {
    findCatalog: async () => [{ type: 'tv', id: 1 }],
    loadTitle: async (_type, _id, season) => !season ? details : { episodes: [1, 2].map(number => ({ season_number: Number(season), episode_number: number, name: `Episode ${number}`, air_date: season === '2' && number === 2 ? '2099-01-01' : '2020-01-01' })) },
    resolveEpisode: async (_type, _id, season, episode) => ({ malId: season === 1 ? 10 : 11, episode }),
    loadMalEpisodes: async () => ({}),
  });
  assert.equal(result.item.key, 'tv-1');
  assert.equal(result.mappedWatched, 2);
  assert.deepEqual(result.watched, ['tv-1/cinesrc-s1e1', 'tv-1/cinesrc-s1e2']);
  assert.equal(result.aired.length, 3);
  assert.equal(result.coverageComplete, true);
});

test('ambiguous IDs and incomplete seasons stay explicit; absolute episode numbering is verified by date', async () => {
  assert.ok((await resolveMalImportEntry(entry, { findCatalog: async () => [{ type: 'tv', id: 1 }, { type: 'tv', id: 2 }] })).reason);
  const result = await resolveMalImportEntry({ ...entry, watched: 1, total: 1 }, {
    findCatalog: async () => [{ type: 'tv', id: 1 }],
    loadTitle: async (_type, _id, season) => !season ? details : season === '1' ? { episodes: [] } : { episodes: [
      { season_number: 2, episode_number: 53, name: 'Story', air_date: '2020-01-01' },
      { season_number: 2, episode_number: 54, name: 'Other story', air_date: '2020-01-08' },
    ] },
    resolveEpisode: async () => null,
    loadMalEpisodes: async () => ({ 1: { title: 'Story', date: '2020-01-01' } }),
  });
  assert.deepEqual(result.watched, ['tv-1/cinesrc-s2e53']);
  assert.equal(result.coverageComplete, false);
  assert.equal(validMalEntry({ ...entry, status: 'unknown' }), false);
  assert.equal(validMalEntry({ ...entry, watched: 10, total: 2 }), false);
  assert.equal(validMalEntry({ ...entry, total: 0 }), true);
});

test('movie completion creates a movie watched key and a missing score remains unscored', async () => {
  const result = await resolveMalImportEntry({ ...entry, score: 0 }, {
    findCatalog: async () => [{ type: 'movie', id: 2 }], loadTitle: async () => ({ ...details, id: 2, title: 'Film' }),
  });
  assert.deepEqual(result.watched, ['movie-2']);
  assert.equal(result.entry.score, 0);
});

test('long series load at most four seasons together and exact mappings never fetch MAL episode pages', async () => {
  const seasons = Array.from({ length: 12 }, (_, index) => ({ season_number: index + 1, episode_count: 2 }));
  let active = 0, peak = 0, fallbackCalls = 0;
  const result = await resolveMalImportEntry(entry, {
    findCatalog: async () => [{ type: 'tv', id: 1 }],
    loadTitle: async (_type, _id, season) => {
      if (!season) return { ...details, seasons };
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      if (season === '12') throw new Error('Season unavailable');
      return { episodes: [1, 2].map(number => ({ season_number: Number(season), episode_number: number, air_date: '2020-01-01' })) };
    },
    resolveEpisode: async (_type, _id, season, episode) => ({ malId: season === 1 ? 10 : 11, episode }),
    loadMalEpisodes: async () => { fallbackCalls++; return {}; },
  });
  assert.equal(peak, 4);
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(result.watched, ['tv-1/cinesrc-s1e1', 'tv-1/cinesrc-s1e2']);
  assert.equal(result.coverageComplete, false);
});

test('air-date fallback loads once for unmapped watched episodes and is unnecessary for planned entries', async () => {
  let fallbackCalls = 0;
  const options = {
    findCatalog: async () => [{ type: 'tv', id: 1 }],
    loadTitle: async (_type, _id, season) => !season ? { ...details, seasons: [details.seasons[0]] }
      : { episodes: [1, 2].map(number => ({ season_number: 1, episode_number: number, air_date: `2020-01-0${number}` })) },
    resolveEpisode: async () => null,
    loadMalEpisodes: async () => { fallbackCalls++; return { 1: { date: '2020-01-01' }, 2: { date: '2020-01-02' } }; },
  };
  const result = await resolveMalImportEntry(entry, options);
  assert.equal(fallbackCalls, 1);
  assert.equal(result.mappedWatched, 2);
  fallbackCalls = 0;
  const planned = await resolveMalImportEntry({ ...entry, status: 'planned', watched: 0 }, options);
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(planned.watched, []);
});

test('preview uses two workers, shares title requests, preserves order, and isolates entry failures', async () => {
  const entries = Array.from({ length: 10 }, (_, index) => ({ ...entry, id: index + 1 }));
  let active = 0, peak = 0, titleCalls = 0;
  const results = await resolveMalImportEntries(entries, {
    loadTitle: async () => { titleCalls++; await new Promise(resolve => setImmediate(resolve)); return details; },
    resolveEntry: async (row, { loadTitle }) => {
      active++; peak = Math.max(peak, active);
      await loadTitle('tv', 1);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      if (row.id === 3) throw new Error('Lookup unavailable');
      return { entry: row, item: { key: 'tv-1' } };
    },
  });
  assert.equal(peak, 2);
  assert.equal(titleCalls, 1);
  assert.deepEqual(results.map(result => result.entry.id), entries.map(row => row.id));
  assert.match(results[2].reason, /lookup failed/);
  assert.equal(results.filter(result => result.item).length, 9);
});

test('preview retries a season after a transient loadTitle failure instead of caching the rejection', async () => {
  let s2Attempts = 0;
  const results = await resolveMalImportEntries(
    [
      { ...entry, id: 10 },
      { ...entry, id: 11 },
      { ...entry, id: 12 },
    ],
    {
      loadTitle: async (_type, _id, season) => {
        if (!season) return details;
        if (season === '2') {
          s2Attempts++;
          if (s2Attempts === 1) throw new Error('Transient season error');
        }
        return { episodes: [1, 2].map(number => ({ season_number: Number(season), episode_number: number, name: `Episode ${number}`, air_date: '2020-01-01' })) };
      },
      resolveEntry: (row, { loadTitle, signal }) => resolveMalImportEntry(row, {
        findCatalog: async () => [{ type: 'tv', id: 1 }],
        loadTitle,
        resolveEpisode: async (_type, _id, season, episode) => ({ malId: season === 1 ? 10 : 12, episode }),
        loadMalEpisodes: async () => ({}),
        signal,
      }),
    },
  );
  assert.equal(s2Attempts, 2);
  assert.equal(results[0].coverageComplete, false);
  assert.equal(results[2].coverageComplete, true);
  assert.deepEqual(results[2].watched, ['tv-1/cinesrc-s2e1', 'tv-1/cinesrc-s2e2']);
});

test('cancelled previews stop scheduling additional titles and seasons', async () => {
  const controller = new AbortController();
  let titleCalls = 0;
  await assert.rejects(resolveMalImportEntries(Array.from({ length: 10 }, () => entry), {
    signal: controller.signal,
    resolveEntry: async () => {
      titleCalls++;
      await new Promise(resolve => setImmediate(resolve));
      controller.abort();
      return { entry };
    },
  }), { name: 'AbortError' });
  assert.equal(titleCalls, 2);

  const seasonController = new AbortController();
  let seasonCalls = 0;
  await assert.rejects(resolveMalImportEntry(entry, {
    signal: seasonController.signal,
    findCatalog: async () => [{ type: 'tv', id: 1 }],
    loadTitle: async (_type, _id, season) => {
      if (!season) return { ...details, seasons: Array.from({ length: 12 }, (_, index) => ({ season_number: index + 1, episode_count: 1 })) };
      seasonCalls++;
      await new Promise(resolve => setImmediate(resolve));
      seasonController.abort();
      return { episodes: [] };
    },
  }), { name: 'AbortError' });
  assert.equal(seasonCalls, 4);
});

test('mapped OVAs import into Specials without counting them as regular series completion', async () => {
  const result = await resolveMalImportEntry({ ...entry, total: 1, watched: 1 }, {
    findCatalog: async () => [{ type: 'tv', id: 1 }],
    loadTitle: async (_type, _id, season) => !season ? { ...details, seasons: [{ season_number: 0, episode_count: 1 }, { season_number: 1, episode_count: 1 }] }
      : { episodes: [{ season_number: Number(season), episode_number: 1, name: 'Episode', air_date: '2020-01-01' }] },
    resolveEpisode: async (_type, _id, season) => ({ malId: season === 0 ? 10 : 11, episode: 1 }),
    loadMalEpisodes: async () => ({}),
  });
  assert.deepEqual(result.watched, ['tv-1/cinesrc-s0e1']);
  assert.deepEqual(result.aired, ['tv-1/cinesrc-s1e1']);
});

test('account MAL imports preserve source season data, watched keys and 10-point scores while restricting import buckets', async () => {
  const { accountApi } = await import('../accounts/accounts.mjs');
  let cookie;
  const response = { setHeader: (_, value) => { cookie = value.split(';')[0]; } };
  const call = (path, body, method = 'POST') => accountApi({ method, headers: { cookie } }, response, `/api/account${path ? `/${path}` : ''}`, body);
  const created = await call('create', { username: 'mal-import-fixture', password: 'fixture-password-only' });
  assert.equal(created.code, 201);
  const accountId = created.body.account.id;
  const item = { key: 'tv-1', id: 1, type: 'tv', title: 'Series' };
  const now = Date.now();
  const result = await call('import-mal', { accountId, library: {
    saved: { 'tv-1': { ...item, added: now - 1000, updated: now, watchStatus: 'watching', malEntries: [{ ...entry, secret: 'drop-me' }] } },
    watched: { 'tv-1/cinesrc-s2e53': { item, updated: now } },
    ratings: { 'tv-1': { item, score: 8, scale: 10, updated: now } }, preferences: { autoplay: false },
  } });
  assert.equal(result.code, 200);
  assert.equal(result.body.library.saved['tv-1'].malEntries[0].id, 10);
  assert.equal(result.body.library.saved['tv-1'].malEntries[0].score, 8);
  assert.equal(result.body.library.saved['tv-1'].malEntries[0].secret, undefined);
  assert.equal(result.body.library.saved['tv-1'].updated, now);
  assert.equal(result.body.library.ratings['tv-1'].score, 8);
  assert.equal(result.body.library.ratings['tv-1'].scale, 10);
  assert.ok(result.body.library.watched['tv-1/cinesrc-s2e53']);
  assert.equal(result.body.library.preferences.autoplay, undefined);
  assert.equal((await call('import-mal', { accountId: accountId + 1, library: {} })).code, 409);
});
