import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import pg from 'pg';

process.env.DATABASE_URL = 'postgres://localhost/unused';
const { closeMetadataPool } = await import('../catalog/metadata.mjs');
const day = 86_400_000;
const targets = { 'mal:50': { '1-12': '1-12' }, 'anilist:90': { '1-12': '1-12' } };
const payload = gzipSync(JSON.stringify({
  'tmdb_show:123:s1': targets,
  'tmdb_show:123:s2': targets,
  'tmdb_movie:456': targets,
}));

test('a restart reuses the saved anime index until its original expiry, preserving ambiguous matches', async t => {
  const { animeCatalogForMal, animeCatalogTitles, animeSource } = await import('../catalog/anime.mjs?restart');
  t.after(() => closeMetadataPool());
  const saved = Date.now() - day + 1000;
  let now = saved + day - 1000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(pg.Pool.prototype, 'query', async (sql, params) => {
    if (params?.[0] !== 'anime:mappings:v2') return { rows: [] };
    return { rows: [{ payload, etag: '"saved"', updated_at: String(saved) }] };
  });
  const validators = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    validators.push(init.headers['if-none-match']);
    return new Response(null, { status: 304 });
  });
  const expected = [{ type: 'tv', id: 123 }, { type: 'movie', id: 456 }];
  assert.deepEqual(await animeCatalogForMal(50), expected);
  assert.equal((await animeCatalogTitles([90])).get(90), null);
  assert.deepEqual(await animeSource('tv', 123, 2, 4), { id: 90, episode: 4 });
  assert.deepEqual(validators, []);
  now += 1001;
  assert.deepEqual(await animeCatalogForMal(50), expected);
  assert.deepEqual(validators, ['"saved"']);
});
