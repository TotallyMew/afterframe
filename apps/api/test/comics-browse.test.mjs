import assert from 'node:assert/strict';
import { test } from 'node:test';
import { comicsApi } from '../comics/comics.mjs';

const uuid = number => `00000000-0000-0000-0000-${String(number).padStart(12, '0')}`;

test('browse sorts map to MangaDex orders and titles carry their latest chapter release', async t => {
  const requests = [];
  const latestId = uuid(900);
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url.pathname === '/chapter') {
      assert.deepEqual(url.searchParams.getAll('ids[]'), [latestId]);
      return Response.json({ result: 'ok', total: 1, data: [{
        id: latestId, attributes: { chapter: '0120.50', translatedLanguage: 'en', readableAt: '2026-11-26T10:00:00+00:00' }, relationships: [],
      }] });
    }
    assert.equal(url.pathname, '/manga');
    return Response.json({ result: 'ok', total: 1, data: [{
      id: uuid(1),
      attributes: { title: { en: 'Trending Fixture' }, originalLanguage: 'ja', latestUploadedChapter: latestId, tags: [] },
      relationships: [],
    }] });
  });

  const trending = await comicsApi('/api/comics', new URLSearchParams({ sort: 'trending', type: 'manhua' }));
  assert.equal(trending.status, 200);
  const [browse] = requests;
  assert.equal(browse.searchParams.get('order[followedCount]'), 'desc');
  assert.match(browse.searchParams.get('createdAtSince'), /^\d{4}-\d{2}-\d{2}T00:00:00$/);
  assert.equal(browse.searchParams.get('hasAvailableChapters'), 'true');
  assert.equal(trending.body.results[0].latestChapter, '120.5');
  assert.equal(trending.body.results[0].latestAt, '2026-11-26T10:00:00.000Z');

  requests.length = 0;
  await comicsApi('/api/comics', new URLSearchParams({ sort: 'newest', type: 'manhwa' }));
  assert.equal(requests[0].searchParams.get('order[createdAt]'), 'desc');
  assert.equal(requests[0].searchParams.get('createdAtSince'), null);

  requests.length = 0;
  await comicsApi('/api/comics', new URLSearchParams({ sort: 'rating', type: 'manga' }));
  assert.equal(requests[0].searchParams.get('order[rating]'), 'desc');
  assert.equal(requests[0].searchParams.get('hasAvailableChapters'), null);
});

test('non-English releases do not appear as the latest readable chapter on manga cards', async t => {
  const latestId = uuid(990);
  t.mock.method(globalThis, 'fetch', async url => Response.json(url.pathname === '/chapter' ? {
    result: 'ok', data: [{ id: latestId, attributes: { chapter: '200', translatedLanguage: 'es', readableAt: '2026-12-01T10:00:00Z' } }],
  } : {
    result: 'ok', total: 1, data: [{ id: uuid(991), relationships: [], attributes: {
      title: { en: 'English reader fixture' }, originalLanguage: 'ja', latestUploadedChapter: latestId,
    } }],
  }));
  const response = await comicsApi('/api/comics', new URLSearchParams({ q: 'English reader fixture' }));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.results[0].languages, ['en']);
  assert.equal(response.body.results[0].latestChapter, undefined);
  assert.equal(response.body.results[0].latestAt, undefined);
});
