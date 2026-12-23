import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasUnwatchedRelease } from '@afterframe/shared/library';

const now = Date.parse('2026-11-28T16:00:00Z');
const saved = { key: 'tv-99', id: 99, type: 'tv', title: 'Series', added: now - 86400000, watchStatus: 'completed', completedAt: now - 3600000 };
const last = { season_number: 2, episode_number: 1, air_date: '2026-11-28' };

test('only confirmed, unwatched releases reopen completed TV and anime series', () => {
  assert.equal(hasUnwatchedRelease(saved, {}, last, now), true);
  assert.equal(hasUnwatchedRelease({ ...saved, originalLanguage: 'ja' }, {}, last, now), true);
  for (const suffix of ['cinesrc-s2e1', 's2e1']) {
    assert.equal(hasUnwatchedRelease(saved, { [`tv-99/${suffix}`]: {} }, last, now), false);
  }
  for (const watchStatus of ['planned', 'watching', 'hold', 'dropped']) {
    assert.equal(hasUnwatchedRelease({ ...saved, watchStatus }, {}, last, now), false);
  }
  for (const episode of [null, { ...last, air_date: '2026-11-29' }, { ...last, air_date: '' }, { ...last, season_number: 0 }, { ...last, episode_number: 0 }]) {
    assert.equal(hasUnwatchedRelease(saved, {}, episode, now), false);
  }
  assert.equal(hasUnwatchedRelease({ ...saved, type: 'movie' }, {}, last, now), false);
  assert.equal(hasUnwatchedRelease({ ...saved, type: 'comic' }, {}, last, now), false);
  assert.equal(hasUnwatchedRelease({ ...saved, totalEpisodes: 100 }, {}, null, now), false);
});

test('release checks persist Watching without notifications or new events and protect newer edits', async () => {
  process.env.AFTERFRAME_DB = ':memory:';
  if (process.env.AFTERFRAME_TEST_POSTGRES_URL) process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = process.env.AFTERFRAME_TEST_POSTGRES_URL;
  else delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
  const { accountApi, readLibrary, releaseTargets, storeReleaseEvents } = await import('../accounts/accounts.mjs');
  const { checkSeriesRelease } = await import('../catalog/releases.mjs');
  let cookie;
  const response = { setHeader: (_, value) => { cookie = value.split(';')[0]; } };
  const call = (path, body) => accountApi({ method: 'POST', headers: { cookie } }, response, `/api/account/${path}`, body);
  const registration = await call('create', { username: 'series-status-fixture', password: 'fixture-password-only' });
  assert.equal(registration.code, 201);
  const accountId = registration.body.account.id;
  const write = (kind, key, value, at = Date.now()) => call('library', { accountId, kind, key, value, at });
  await write('preferences', 'notifyEpisodes', false);
  await write('preferences', 'notifySeasonStarts', false);
  const aired = { season_number: 2, episode_number: 1, air_date: new Date().toISOString().slice(0, 10) };
  const series = { ...saved, added: Date.now() - 86400000, completedAt: Date.now() - 3600000 };
  const savedAt = Date.now() - 1000;
  await write('saved', series.key, series, savedAt);
  await write('watched', 'tv-99/cinesrc-s1e1', { item: series, updated: Date.now() });
  const followers = [{ accountId, title: series.title, watchKey: series.key }];
  // An unchanged snapshot must still repair a completed record with an unseen episode.
  const poll = async () => checkSeriesRelease(99, (await releaseTargets()).get(99),
    async () => ({ last_episode_to_air: aired }), async () => ({ episodes: [] }));
  await storeReleaseEvents(99, [], () => ({
    snapshot: { date: aired.air_date, season: 2, episode: 1 }, events: [],
  }));
  await poll();
  let library = await readLibrary(accountId);
  assert.equal(library.saved[series.key].watchStatus, 'watching');
  assert.equal(library.saved[series.key].completedAt, undefined);
  assert.equal(library.saved[series.key].added, series.added);
  assert.ok(library.watched['tv-99/cinesrc-s1e1']);
  assert.deepEqual(Object.keys(library.notifications), []);
  assert.equal((await write('saved', series.key, series, savedAt)).body.stale, true);
  assert.equal((await releaseTargets()).get(99).find(f => f.accountId === accountId).completed, false);
  await poll();
  assert.deepEqual((await readLibrary(accountId)).saved[series.key], library.saved[series.key]);

  // Completing the now-aired episode keeps the series Completed on later polls.
  await write('watched', 'tv-99/cinesrc-s2e1', { item: series, updated: Date.now() });
  await write('saved', series.key, { ...series, completedAt: Date.now() }, Date.now() + 10);
  await poll();
  assert.equal((await readLibrary(accountId)).saved[series.key].watchStatus, 'completed');

  // A new season announcement cannot reopen it, nor can a future dated episode.
  await storeReleaseEvents(99, followers, () => ({ snapshot: null, events: [{ key: 'season-announcement', preference: 'notifySeasonSchedules', message: 'Season announced.' }] }));
  await storeReleaseEvents(99, followers, () => ({ snapshot: null, events: [] }), { ...aired, episode_number: 2, air_date: '2099-01-01' });
  library = await readLibrary(accountId);
  assert.equal(library.saved[series.key].watchStatus, 'completed');
  await write('saved', series.key, { ...series, watchStatus: 'dropped' }, Date.now() + 20);
  await storeReleaseEvents(99, followers, () => ({ snapshot: null, events: [] }), { ...aired, episode_number: 2 });
  assert.equal((await readLibrary(accountId)).saved[series.key].watchStatus, 'dropped');
});
