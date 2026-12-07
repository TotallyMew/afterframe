import assert from 'node:assert/strict';
import { test } from 'node:test';
import { titleUniverse } from '../catalog/relations.mjs';

test('related titles use verified catalog links, deduplicate titles, and exclude seasons in the current series', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { Page: { media: [{
    id: 100, title: { english: 'Related fixture' }, startDate: { year: 2020 },
    relations: { edges: [1, 2, 3, 4].map(id => ({ relationType: 'SEQUEL', node: { id, type: 'ANIME', format: 'TV', title: { english: `Relation ${id}` } } })) },
  }] } } }));
  const result = await titleUniverse('tv', 990101, {
    tmdb: async () => ({}),
    titleMetadata: async () => ({ name: 'Related fixture', original_language: 'ja', genres: [{ id: 16 }], first_air_date: '2020-01-01' }),
    resolveCatalog: async () => new Map([
      [1, { catalog: 'tv/990101' }], [2, { catalog: 'movie/990102' }], [3, { catalog: 'movie/990102' }],
    ]),
  });
  assert.equal(result.watchOrder.length, 1);
  assert.deepEqual(result.watchOrder[0].catalog, { type: 'movie', id: 990102 });
});
