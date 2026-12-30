import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.AFTERFRAME_DB = ':memory:';
if (process.env.AFTERFRAME_TEST_POSTGRES_URL) process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = process.env.AFTERFRAME_TEST_POSTGRES_URL;
else delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;

const { selectLatestComicChapter } = await import('../comics/comics.mjs');
const { comicReleaseEvents, releaseEvents, releaseCacheTtl } = await import('../catalog/releases.mjs');
const {
  accountApi,
  claimMetadataTrim,
  claimReleaseBatch,
  comicSnapshotKey,
  completeReleaseJob,
  scheduledJobStatus,
  comicReleaseTargets,
  readLibrary,
  releaseSnapshots,
  releaseTargets,
  storeComicReleaseEvents,
  storeReleaseEvents,
} = await import('../accounts/accounts.mjs');

test('release rotation survives restarts, concurrent claims and changes to followed keys', async () => {
  await completeReleaseJob();
  assert.equal((await scheduledJobStatus()).releases, true);
  assert.equal((await scheduledJobStatus(Date.now() + 51 * 60000)).releases, false);
  const keys = [2, 10, 11, 12, 21];
  const start = Date.now();
  const trims = await Promise.all([claimMetadataTrim(start), claimMetadataTrim(start)]);
  assert.equal(trims.filter(Boolean).length, 1);
  assert.equal(await claimMetadataTrim(start + 900000), false);
  assert.equal(await claimMetadataTrim(start + 3600000), true);
  const lane = 'test-' + start;
  const claims = await Promise.all([claimReleaseBatch(lane, keys, 2, start), claimReleaseBatch(lane, keys, 2, start)]);
  assert.deepEqual(claims.flat(), [2, 10]);
  assert.deepEqual(await claimReleaseBatch(lane, [1, 2, 11, 12, 21], 2, start + 900000), [11, 12]);
  assert.deepEqual(await claimReleaseBatch(lane, keys, 2, start + 1800000), [21]);
  assert.deepEqual(await claimReleaseBatch(lane, keys, 2, start + 2700000), [2, 10]);
  assert.ok(releaseCacheTtl({ status: 'Ended' }) > 3600000);
  assert.ok(releaseCacheTtl({ next_episode_to_air: { air_date: '2020-04-03' } }) < 900000);
});

test('selectLatestComicChapter picks highest numbered chapter past 50 and ignores unnumbered oneshots', () => {
  const entries = [
    ...Array.from({ length: 120 }, (_, i) => ({
      id: `ch-${i + 1}`,
      label: `Chapter ${i + 1}`,
      number: String(i + 1),
      releasedAt: `2026-01-01T00:${String(i % 60).padStart(2, '0')}:00.000Z`,
    })),
    { id: 'oneshot-1', label: 'Oneshot', number: null, releasedAt: '2026-05-01T00:00:00.000Z' },
    { id: 'ch-120-alt', label: 'Chapter 120', number: '120', releasedAt: '2026-04-01T00:00:00.000Z' },
  ];
  const latest = selectLatestComicChapter(entries);
  assert.deepEqual(latest, {
    id: 'ch-120-alt',
    label: 'Chapter 120',
    number: 120,
    at: '2026-04-01T00:00:00.000Z',
  });
});

test('comicReleaseEvents blocks duplicate scanlation group uploads and regressions', () => {
  const baseline = comicReleaseEvents('manga-1', { id: 'ch-10a', label: 'Chapter 10', number: 10, at: '2026-05-01T00:00:00Z' }, null);
  assert.equal(baseline.events.length, 0);

  // Alternate group uploads Chapter 10 with a different UUID -> no duplicate notification.
  const sameChapter = comicReleaseEvents('manga-1', { id: 'ch-10b', label: 'Chapter 10', number: 10, at: '2026-05-02T00:00:00Z' }, baseline.snapshot);
  assert.equal(sameChapter.events.length, 0);

  // Regression to an older chapter -> no notification.
  const older = comicReleaseEvents('manga-1', { id: 'ch-9', label: 'Chapter 9', number: 9, at: '2026-04-20T00:00:00Z' }, baseline.snapshot);
  assert.equal(older.events.length, 0);

  // Genuine Chapter 11 -> emits notification with chapter metadata.
  const fresh = comicReleaseEvents('manga-1', { id: 'ch-11', label: 'Chapter 11', number: 11, at: '2026-05-08T00:00:00Z' }, baseline.snapshot);
  assert.equal(fresh.events.length, 1);
  assert.equal(fresh.events[0].key, 'comic-manga-1-ch-11');
  assert.equal(fresh.events[0].chapterNumber, 11);
  assert.equal(fresh.events[0].chapterId, 'ch-11');
});

test('releaseEvents triggers on same-day UTC air date and captures season-boundary finale episodes', () => {
  const today = new Date('2026-11-10T08:00:00Z');
  const previous = { date: '2026-11-01', season: 1, episode: 11 };
  const last = { season_number: 2, episode_number: 1, air_date: '2026-11-10' };
  const confirmed = [
    { season_number: 1, episode_number: 12, air_date: '2026-11-08' },
  ];
  const { events, snapshot } = releaseEvents(500, last, previous, today, confirmed);
  assert.deepEqual(snapshot, { date: '2026-11-10', season: 2, episode: 1 });
  assert.deepEqual(events.map(e => e.key), ['tmdb-500-s1e12', 'tmdb-500-s2e1', 'tmdb-500-s2-start']);
  assert.equal(events[0].season, 1);
  assert.equal(events[0].episode, 12);

  // Tomorrow is still future -> no notification.
  const future = releaseEvents(500, { season_number: 2, episode_number: 2, air_date: '2026-11-11' }, snapshot, today);
  assert.equal(future.events.length, 0);
});

test('notification lifecycle: skip watched/read, read/dismiss/clear-read endpoints, and retention pruning', async () => {
  let cookie;
  const response = { setHeader: (_, value) => { cookie = value.split(';')[0]; } };
  const call = (path, body) => accountApi({ method: 'POST', headers: { cookie } }, response, `/api/account/${path}`, body);

  const created = await call('create', { username: 'notif-audit-user', password: 'strong-test-password' });
  assert.equal(created.code, 201);
  const accountId = created.body.account.id;
  const write = (kind, key, value, at = Date.now()) => call('library', { accountId, kind, key, value, at });

  const show = { key: 'tv-9001', id: 9001, type: 'tv', title: 'Andor', added: Date.now(), watchStatus: 'watching' };
  const comicId = '11111111-2222-4333-8444-555555555555';
  const comic = { key: `comic-${comicId}`, id: comicId, type: 'comic', title: 'Frieren', added: Date.now(), watchStatus: 'watching' };
  assert.equal((await write('saved', show.key, show)).code, 200);
  assert.equal((await write('saved', comic.key, comic)).code, 200);
  assert.equal((await write('watched', 'tv-9001/s2e1', { item: show, updated: Date.now() })).code, 200);
  const readChapterId = '22222222-3333-4444-8555-666666666666';
  const nextChapterId = '33333333-4444-4555-8666-777777777777';
  assert.equal((await write('reading', comic.key, {
    item: comic,
    chapter: readChapterId,
    label: 'Chapter 130',
    chapterNumber: 130,
    page: 10,
    language: 'es',
    listPage: 1,
    updated: Date.now(),
  })).code, 200);

  // Legacy non-English reading history still follows English chapter releases.
  const tvTargets = await releaseTargets();
  assert.ok(tvTargets.get(9001)?.some(f => f.accountId === accountId));
  const mangaTargets = await comicReleaseTargets();
  assert.ok(mangaTargets.get(`${comicId}:en`)?.followers.some(f => f.accountId === accountId));
  assert.equal(mangaTargets.has(`${comicId}:es`), false);

  // S2E1 is already watched -> skipped; S2E2 is unwatched -> stored with kind:'tv', season, episode.
  const followers = [{ accountId, title: show.title, watchKey: show.key }];
  await storeReleaseEvents(9001, followers, () => ({
    snapshot: { date: '2026-11-10', season: 2, episode: 2 },
    events: [
      { key: 'tmdb-9001-s2e1', message: 'Season 2, episode 1 aired on 2026-11-03.', preference: 'notifyEpisodes', season: 2, episode: 1 },
      { key: 'tmdb-9001-s2e2', message: 'Season 2, episode 2 aired on 2026-11-10.', preference: 'notifyEpisodes', season: 2, episode: 2 },
    ],
  }));
  let lib = await readLibrary(accountId);
  assert.equal(lib.notifications['tmdb-9001-s2e1'], undefined);
  assert.equal(lib.notifications['tmdb-9001-s2e2']?.kind, 'tv');
  assert.equal(lib.notifications['tmdb-9001-s2e2']?.season, 2);
  assert.equal(lib.notifications['tmdb-9001-s2e2']?.episode, 2);

  // Chapter 130 is already read -> skipped; Chapter 131 -> stored.
  const comicFollowers = [{ accountId, title: comic.title, watchKey: comic.key }];
  await storeComicReleaseEvents(comicId, 'en', comicFollowers, () => ({
    snapshot: { id: nextChapterId, label: 'Chapter 131', number: 131, at: '2026-11-10T00:00:00Z' },
    events: [
      { key: 'comic-already-read', message: 'Chapter 130 is now available.', chapterId: readChapterId, chapterNumber: 130 },
      { key: 'comic-ch-131', message: 'Chapter 131 is now available.', chapterId: nextChapterId, chapterNumber: 131 },
    ],
  }));
  lib = await readLibrary(accountId);
  assert.equal(lib.notifications['comic-already-read'], undefined);
  assert.equal(lib.notifications['comic-ch-131']?.kind, 'comic');
  const mangaId = comicSnapshotKey(comicId, 'en');
  const snapshots = await releaseSnapshots([9001, mangaId, 99999999]);
  assert.equal(snapshots.get(9001).episode, 2);
  assert.equal(snapshots.get(mangaId).id, nextChapterId);
  assert.equal(snapshots.has(99999999), false);

  // Single mark-read, dismiss, and clear-read endpoints.
  assert.equal((await call('notifications-read', { accountId, key: 'tmdb-9001-s2e2' })).code, 200);
  lib = await readLibrary(accountId);
  assert.equal(lib.notifications['tmdb-9001-s2e2']?.read, true);
  assert.equal(lib.notifications['comic-ch-131']?.read, false);

  assert.equal((await call('notifications-clear-read', { accountId })).code, 200);
  lib = await readLibrary(accountId);
  assert.equal(lib.notifications['tmdb-9001-s2e2'], undefined);
  assert.equal(lib.notifications['comic-ch-131']?.read, false);

  assert.equal((await call('notifications-dismiss', { accountId, key: 'comic-ch-131' })).code, 200);
  lib = await readLibrary(accountId);
  assert.equal(Object.keys(lib.notifications).length, 0);

  // Retention cap prunes excess notifications above 200.
  const bulkEvents = Array.from({ length: 215 }, (_, i) => ({
    key: `bulk-notif-${i + 1}`,
    message: `Season 3, episode ${i + 1} aired.`,
    preference: 'notifyEpisodes',
    season: 3,
    episode: i + 1,
  }));
  await storeReleaseEvents(9001, followers, () => ({ snapshot: null, events: bulkEvents }));
  lib = await readLibrary(accountId);
  assert.equal(Object.keys(lib.notifications).length, 200);
});
