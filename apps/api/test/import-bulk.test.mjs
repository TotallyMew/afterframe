import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';

process.env.AFTERFRAME_DB = ':memory:';
if (process.env.AFTERFRAME_TEST_POSTGRES_URL) process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL = process.env.AFTERFRAME_TEST_POSTGRES_URL;
else delete process.env.AFTERFRAME_ACCOUNTS_DATABASE_URL;
const { accountApi, readLibrary, closeAccountStorage } = await import('../accounts/accounts.mjs');
const postgres = Boolean(process.env.AFTERFRAME_TEST_POSTGRES_URL);

async function fixture(username) {
  let cookie;
  const response = { setHeader: (_name, value) => { cookie = value.split(';')[0]; } };
  const call = (path, body) => accountApi({ method: 'POST', headers: { cookie } }, response, `/api/account/${path}`, body);
  const created = await call('create', { username, password: 'fixture-password-only' });
  assert.equal(created.code, 201);
  return { accountId: created.body.account.id, call };
}

test('large MAL save batches use constant database round trips and preserve revisions on retry', async t => {
  const { accountId, call } = await fixture('bulk-mal-fixture');
  const item = { key: 'tv-1', id: 1, type: 'tv', title: 'Series "quoted" \\ 日本語' };
  const now = Date.now();
  const watched = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`tv-1/cinesrc-s1e${index + 1}`, { item, updated: now }]));
  let queries = 0;
  let writes = 0;
  let queryMock;
  if (postgres) {
    const originalQuery = pg.Client.prototype.query;
    queryMock = t.mock.method(pg.Client.prototype, 'query', function (...args) {
      queries++;
      if (/INSERT INTO (?:library|playback_versions)/.test(args[0])) writes++;
      const delay = Number(process.env.AFTERFRAME_TEST_QUERY_DELAY_MS) || 0;
      if (!delay) return originalQuery.apply(this, args);
      // Exercise real PostgreSQL through simulated remote-database latency.
      if (typeof args.at(-1) === 'function') {
        setTimeout(() => originalQuery.apply(this, args), delay);
        return;
      }
      return new Promise(resolve => setTimeout(resolve, delay)).then(() => originalQuery.apply(this, args));
    });
  }
  const started = performance.now();
  const imported = await call('import-mal', { accountId, library: { watched } });
  const elapsedMs = Math.round(performance.now() - started);
  queryMock?.mock.restore();
  assert.equal(imported.code, 200);
  assert.equal(imported.body.totalImported, 200);
  assert.equal(imported.body.skipped, 0);
  assert.equal(Object.keys(imported.body.library.watched).length, 200);
  assert.equal(imported.body.library.watched['tv-1/cinesrc-s1e200'].item.title, item.title);
  if (postgres) {
    assert.equal(writes, 2, 'The whole batch needs one library write and one revision write');
    assert.ok(queries <= 10, `A 200-item batch must not issue per-item queries (received ${queries})`);
    t.diagnostic(`200 watched episodes: ${queries} queries, ${writes} writes, ${elapsedMs} ms`);
  }

  const stale = await call('library', { accountId, kind: 'watched', key: 'tv-1/cinesrc-s1e200', value: null, at: now - 1 });
  assert.equal(stale.body.stale, true, 'Imported revisions protect against older edits');
  const retry = await call('import-mal', { accountId, library: { watched } });
  assert.equal(retry.body.totalImported, 0);
  assert.equal(retry.body.skipped, 200);
  assert.equal(Object.keys(retry.body.library.watched).length, 200);

  await call('library', { accountId, kind: 'ratings', key: item.key, value: { item, score: 9, scale: 10, updated: now + 10 }, at: now + 10 });
  const merged = await call('import-mal', { accountId, library: {
    saved: { [item.key]: { ...item, watchStatus: 'completed', added: now, updated: now } },
    ratings: { [item.key]: { item, score: 5, scale: 10, updated: now } },
    watched: { 'invalid key': { item, updated: now } },
  } });
  assert.equal(merged.body.totalImported, 1);
  assert.equal(merged.body.skipped, 2);
  assert.equal(merged.body.library.saved[item.key].watchStatus, 'completed');
  assert.equal(merged.body.library.ratings[item.key].score, 9, 'Newer ratings survive retries');
});

test('bulk writes roll back episode rows if revision storage fails', { skip: !postgres }, async t => {
  const { accountId, call } = await fixture('bulk-rollback-fixture');
  const item = { key: 'movie-2', id: 2, type: 'movie', title: 'Rollback fixture' };
  const originalQuery = pg.Client.prototype.query;
  const queryMock = t.mock.method(pg.Client.prototype, 'query', function (...args) {
    if (/INSERT INTO playback_versions/.test(args[0])) return Promise.reject(new Error('Simulated revision write failure'));
    return originalQuery.apply(this, args);
  });
  await assert.rejects(call('import-mal', { accountId, library: { watched: { [item.key]: { item, updated: Date.now() } } } }), /Simulated revision write failure/);
  queryMock.mock.restore();
  assert.deepEqual(Object.keys((await readLibrary(accountId)).watched), []);
});

test('saves a large MAL import across episode, rating, and title batches without losing earlier batches', async () => {
  const { accountId, call } = await fixture('full-mal-fixture');
  const now = Date.now();
  const titles = Array.from({ length: 112 }, (_, index) => ({ key: `tv-${index + 1}`, id: index + 1, type: 'tv', title: `Series ${index + 1}` }));
  const operations = Array.from({ length: 3959 }, (_, index) => {
    const item = titles[index % titles.length];
    return { kind: 'watched', key: `${item.key}/cinesrc-s1e${Math.floor(index / titles.length) + 1}`, value: { item, updated: now } };
  });
  for (const item of titles.slice(0, 103)) operations.push({ kind: 'ratings', key: item.key, value: { item, score: 8, scale: 10, updated: now } });
  for (const item of titles) operations.push({ kind: 'saved', key: item.key, value: { ...item, added: now, updated: now, watchStatus: 'watching' } });
  let imported = 0;
  for (let start = 0; start < operations.length; start += 200) {
    const library = {};
    for (const { kind, key, value } of operations.slice(start, start + 200)) (library[kind] ??= {})[key] = value;
    const last = start + 200 >= operations.length;
    const result = await call('import-mal', { accountId, library, includeLibrary: last });
    assert.equal(result.code, 200);
    assert.equal(Boolean(result.body.library), last);
    assert.equal(result.body.skipped, 0);
    imported += result.body.totalImported;
  }
  const library = await readLibrary(accountId);
  assert.equal(imported, 4174);
  assert.equal(Object.keys(library.watched).length, 3959);
  assert.equal(Object.keys(library.saved).length, 112);
  assert.equal(Object.keys(library.ratings).length, 103);
});

test.after(async () => { await closeAccountStorage(); });
