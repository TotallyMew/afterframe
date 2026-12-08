import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchWithRetry, isCircuitOpen, resetCircuits } from '../http-client.mjs';
import { isPersistableMetadataKey } from '../catalog/metadata.mjs';
import { titleUniverse } from '../catalog/relations.mjs';
import { prewarmAnimeSchedule, weeklyAiringSchedule } from '../catalog/airing.mjs';
import { createRealtimeHub } from '../realtime.mjs';

test('429 Too Many Requests counts toward circuit breaker and honors Retry-After', async t => {
  resetCircuits();
  t.mock.method(globalThis, 'fetch', async () => new Response('rate limited', {
    status: 429,
    headers: { 'retry-after': '10' },
  }));

  for (let i = 0; i < 2; i++) {
    const res = await fetchWithRetry('https://example.test/limited', {}, {
      retries: 0,
      hostKey: 'rate-limit-host',
      circuitThreshold: 2,
      circuitCooldownMs: 1000,
    });
    assert.equal(res.status, 429);
  }
  assert.equal(isCircuitOpen('rate-limit-host'), true);
  await assert.rejects(
    () => fetchWithRetry('https://example.test/limited', {}, { retries: 0, hostKey: 'rate-limit-host' }),
    error => Boolean(error.circuitOpen),
  );
  resetCircuits();
});

test('persistable metadata keys include AniList schedules, seasonal lineup, and hot catalog listings', () => {
  const expected = [
    'weekly-anime:v4:1700000000:1700604800:1',
    'anime-season:v4:{"page":1}',
    'anilist-schedule:12345',
    'weekly-tv:v1:https://api.tvmaze.com/schedule?country=US&date=2026-12-08',
    'trending:all:1',
    'discover:movie:{"page":1}',
    'comics:browse:limit=24',
    'comics:readable-updates:',
    'comics:feed:abc:en:0:',
    'comics:native-chapters:abc:en:',
    'comics:weeb:chapters:01abc',
  ];
  for (const key of expected) {
    assert.equal(isPersistableMetadataKey(key), true, `Expected ${key} to be persistable`);
  }
});

test('titleUniverse does not poison cache when AniList is unavailable and recovers once AniList returns', async t => {
  resetCircuits();
  let anilistUp = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!anilistUp) return new Response('maintenance', { status: 503 });
    return Response.json({
      data: {
        Page: {
          media: [{
            id: 555,
            title: { english: 'Recovery Test Anime' },
            startDate: { year: 2024 },
            relations: {
              edges: [{
                relationType: 'SEQUEL',
                node: { id: 556, type: 'ANIME', format: 'TV', title: { english: 'Recovery Test Anime 2' } },
              }],
            },
          }],
        },
      },
    });
  });

  const deps = {
    tmdb: async () => ({}),
    titleMetadata: async () => ({
      name: 'Recovery Test Anime',
      original_language: 'ja',
      genres: [{ id: 16 }],
      first_air_date: '2024-01-01',
    }),
    resolveCatalog: async () => new Map([[556, { catalog: 'tv/999556' }]]),
  };

  const duringOutage = await titleUniverse('tv', 999555, deps);
  assert.deepEqual(duringOutage.watchOrder, []);

  // Once AniList comes back, the unpoisoned key loads real data immediately.
  anilistUp = true;
  resetCircuits();
  const afterRecovery = await titleUniverse('tv', 999555, deps);
  assert.equal(afterRecovery.watchOrder.length, 1);
  assert.equal(afterRecovery.watchOrder[0].title, 'Recovery Test Anime 2');
});

test('weeklyAiringSchedule falls back to pre-warmed UTC week window for timezone-shifted requests during AniList outage', async t => {
  resetCircuits();
  const sundayUtc = Date.parse('2026-12-06T00:00:00Z') / 1000;
  const now = (sundayUtc + 2 * 86400) * 1000;
  let anilistUp = true;

  const makeEntry = (id, episode, airingAt) => ({
    id,
    episode,
    airingAt,
    media: {
      id: 777001,
      isAdult: false,
      countryOfOrigin: 'JP',
      format: 'TV',
      title: { english: 'Prewarmed Show' },
      coverImage: { extraLarge: 'https://s4.anilist.co/prewarmed.jpg' },
    },
  });

  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('anibridge')) {
      return Response.json({
        'tmdb_show:777001:s1': { 'anilist:777001': { '1-12': '1-12' } },
      });
    }
    if (!anilistUp) return new Response('maintenance', { status: 503 });
    return Response.json({
      data: {
        Page: {
          pageInfo: { hasNextPage: false },
          airingSchedules: [
            makeEntry(1, 1, sundayUtc - 6 * 86400),
            makeEntry(2, 2, sundayUtc + 86400),
            makeEntry(3, 3, sundayUtc + 8 * 86400),
          ],
        },
      },
    });
  });

  await prewarmAnimeSchedule(now, null);

  // Now AniList goes down, and a user in UTC+2 asks for their timezone-shifted week.
  anilistUp = false;
  const tzFrom = sundayUtc - 2 * 3600;
  const tzTo = tzFrom + 7 * 86400;
  const result = await weeklyAiringSchedule(
    new URLSearchParams({ type: 'anime', from: String(tzFrom), to: String(tzTo) }),
    now,
    null,
  );
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].title, 'Prewarmed Show');
  resetCircuits();
});

test('realtimeHub.closeAll broadcasts shutdown and closes active SSE responses', () => {
  const hub = createRealtimeHub();
  const created = hub.createParty({ hostName: 'Alice' });
  assert.ok('code' in created);

  const chunks = [];
  let ended = false;
  const fakeReq = { once() {} };
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    writeHead() {},
    write(chunk) { chunks.push(chunk); },
    end() { ended = true; this.writableEnded = true; },
  };

  const subscribed = hub.subscribeParty(created.code, fakeReq, fakeRes, '127.0.0.1', created.memberToken);
  assert.equal(subscribed, true);

  hub.closeAll();
  assert.equal(ended, true);
  assert.ok(chunks.some(c => c.includes('event: shutdown')));
  assert.equal(hub.getParty(created.code), null);
});
