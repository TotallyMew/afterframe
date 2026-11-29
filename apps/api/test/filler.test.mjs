import assert from 'node:assert/strict';
import { test } from 'node:test';
import { animeFillerGuide, malFillerEpisodes, matchFillerByAirDate } from '../catalog/filler.mjs';

const details = { original_language: 'ja', genres: [{ id: 16 }], seasons: [
  { season_number: 0, episode_count: 3 }, { season_number: 1, episode_count: 2 }, { season_number: 2, episode_count: 2 },
] };
const rows = { 1: { filler: false, date: '2020-01-01', title: 'First' }, 2: { filler: true, date: '2020-01-08', title: 'Side story' },
  3: { filler: true, date: '2020-01-15', title: 'Extra' }, 4: { filler: false, date: '2020-01-22', title: 'Return' } };

test('filler guide maps MAL episodes to catalog seasons and verifies repartitioned seasons by air date', async () => {
  const guide = await animeFillerGuide(1, details, {
    resolveSource: async (_type, _id, season, episode) => season === 1 ? { malId: 20, episode } : null,
    loadEpisodes: async () => rows,
    loadSeason: async season => ({ episodes: [
      { season_number: season, episode_number: 1, air_date: '2020-01-15', name: 'Extra' },
      { season_number: season, episode_number: 2, air_date: '2020-01-22', name: 'Return' },
    ] }),
  });
  assert.equal(guide.status, 'available');
  assert.equal(guide.total, 4);
  assert.equal(guide.classified, 4);
  assert.equal(guide.fillerCount, 2);
  assert.deepEqual(guide.episodes, { s1e1: false, s1e2: true, s2e1: true, s2e2: false });
});

test('ambiguous broadcasts, missing mappings, provider failures and live action never fabricate filler flags', async () => {
  const sameDay = [{ ...rows[1], date: '2020-01-01' }, { ...rows[2], date: '2020-01-01' }];
  assert.equal(matchFillerByAirDate({ air_date: '2020-01-01', name: 'Different title' }, sameDay), undefined);
  assert.equal(matchFillerByAirDate({ air_date: '2020-01-01', name: 'SIDE STORY!' }, sameDay), true);
  assert.equal(matchFillerByAirDate({ name: 'Side story' }, sameDay), undefined);
  const guide = await animeFillerGuide(2, details, {
    resolveSource: async (_type, _id, season, episode) => ({ malId: season === 1 ? 21 : 22, episode }),
    loadEpisodes: async id => { if (id === 22) throw new Error('Unavailable'); return rows; },
  });
  assert.equal(guide.status, 'partial');
  assert.equal(guide.classified, 2);
  assert.equal(guide.fillerCount, 1);
  assert.equal(Object.hasOwn(guide.episodes, 's2e1'), false);
  const missing = await animeFillerGuide(3, details, { resolveSource: async () => null });
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.classified, 0);
  const liveAction = await animeFillerGuide(4, { ...details, original_language: 'en', genres: [{ id: 18 }] }, {
    resolveSource: async () => { throw new Error('Should not load non-anime'); },
  });
  assert.equal(liveAction.status, 'unavailable');
});

test('catalog seasons with absolute episode numbers retain their real playback keys', async () => {
  const guide = await animeFillerGuide(5, details, {
    resolveSource: async (_type, _id, season, episode) => season === 1 ? { malId: 20, episode } : null,
    loadEpisodes: async () => rows,
    loadSeason: async season => ({ episodes: season === 1 ? [
      { season_number: 1, episode_number: 1 }, { season_number: 1, episode_number: 2 },
    ] : [
      { season_number: 2, episode_number: 53, air_date: '2020-01-15', name: 'Extra' },
      { season_number: 2, episode_number: 54, air_date: '2020-01-22', name: 'Return' },
    ] }),
  });
  assert.equal(guide.status, 'available');
  assert.equal(guide.episodes.s2e53, true);
  assert.equal(guide.episodes.s2e54, false);
  assert.equal(Object.hasOwn(guide.episodes, 's2e1'), false);
});

test('filler provider paginates, preserves explicit false flags, and does not cache failures as zero filler', async t => {
  const calls = [];
  let fail = true;
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url.includes('/987654/')) {
      if (fail) return new Response(null, { status: 503 });
      return Response.json({ data: [{ mal_id: 1, filler: true }], pagination: { has_next_page: false } });
    }
    return Response.json({ data: url.endsWith('page=1') ? [
      { mal_id: 1, filler: false, recap: true }, { mal_id: 2, filler: true }, { mal_id: 3 },
    ] : [{ mal_id: 4, filler: false }], pagination: { has_next_page: url.endsWith('page=1') } });
  });
  const flags = await malFillerEpisodes(987653);
  assert.equal(flags[1].filler, false, 'recaps do not become filler');
  assert.equal(flags[2].filler, true);
  assert.equal(flags[3], undefined);
  assert.equal(flags[4].filler, false);
  assert.equal(calls.length, 2);
  await assert.rejects(malFillerEpisodes(987654));
  fail = false;
  assert.equal((await malFillerEpisodes(987654))[1].filler, true);
});
