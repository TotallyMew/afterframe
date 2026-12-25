import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { ImdbDataset, parseImdbRatings, parseImdbRatingsInWorker } from '../catalog/imdb-dataset.mjs';

test('lazy ratings share one restore and never load on construction', async t => {
  let loads = 0;
  const dataset = new ImdbDataset({
    store: { load: async () => { loads++; return { checkedAt: Date.now(), payload }; }, close() {} },
    fetcher: async () => { throw new Error('unexpected download'); }, minRows: 1, log() {},
  });
  t.after(() => dataset.close());
  dataset.onDemand = true;
  assert.equal(loads, 0);
  await Promise.all([dataset.ensureReady(), dataset.rating('tt0000001'), dataset.ensureReady()]);
  assert.ok(dataset.index);
  assert.equal(loads, 1);
});

const header = 'tconst\taverageRating\tnumVotes\n';
const rows = 'tt0137523\t8.8\t2688463\ntt37267166\t6.1\t2107\n';
const payload = gzipSync(header + rows);
const response = (bytes = payload) => new Response(bytes, { headers: { etag: 'version-one', 'last-modified': 'Tue, 01 Dec 2026 00:55:06 GMT' } });
function fixture(options = {}) {
  let saved = null;
  const writes = [], warnings = [];
  const store = { load: async () => saved, save: async (value, unchanged) => { saved = value; writes.push({ value, unchanged }); }, close: async () => {} };
  const dataset = new ImdbDataset({ store, minRows: 1, log: () => {}, warn: message => warnings.push(message), ...options });
  return { dataset, store, writes, warnings };
}

test('compact index parses real TSV, supports unsorted and large IMDb IDs, and returns absent titles as null', async () => {
  const index = await parseImdbRatings(gzipSync(header + 'tt999999999999\t10.0\t12\n' + rows), 1);
  assert.equal(index.count, 3);
  assert.deepEqual(index.rating('tt37267166'), { score: 6.1, votes: 2107 });
  assert.deepEqual(index.rating('tt0137523'), { score: 8.8, votes: 2688463 });
  assert.deepEqual(index.rating('tt999999999999'), { score: 10, votes: 12 });
  assert.equal(index.rating('tt9999999'), null);
  assert.equal(index.rating('not-an-id'), null);
});

test('invalid headers, corrupt or truncated gzip, duplicate IDs, bad rows and incomplete datasets are rejected', async () => {
  for (const data of [gzipSync('html error page'), Buffer.from('not gzip'), payload.subarray(0, payload.length - 7),
    gzipSync(header + rows + rows), gzipSync(header + 'tt0137523\t99.9\t123\n'), gzipSync(header + 'tt0137523\t8.8\t-1\n')]) {
    await assert.rejects(parseImdbRatings(data, 1));
  }
  await assert.rejects(parseImdbRatings(payload, 1000000), /incomplete/);
});

test('first import is shared, validates before publication, and restores from persistent storage without a download', async () => {
  let fetches = 0;
  const { dataset, store, writes } = fixture({ fetcher: async (url, options) => {
    fetches++;
    assert.equal(url, 'https://datasets.imdbws.com/title.ratings.tsv.gz');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    return response();
  } });
  assert.equal(dataset.peek('tt0137523'), undefined);
  await Promise.all([dataset.refresh(), dataset.refresh()]);
  assert.equal(fetches, 1);
  assert.equal(writes.length, 1);
  assert.equal(dataset.snapshot.payload, undefined);
  assert.equal(writes[0].value.payload.byteLength, payload.byteLength);
  assert.deepEqual(dataset.peek('tt0137523'), { score: 8.8, votes: 2688463 });
  const restored = fixture({ store, fetcher: async () => { throw new Error('Fresh snapshot must not download'); } }).dataset;
  await restored.refresh();
  assert.equal(restored.index.count, 2);
  assert.equal(restored.snapshot.payload, undefined);
  assert.deepEqual(await restored.rating('tt37267166'), { score: 6.1, votes: 2107 });
  await restored.close(); await dataset.close();
});

test('daily conditional refresh honors HTTP 304 and retries outages hourly while retaining old ratings', async () => {
  let now = 1000000000, calls = 0;
  const { dataset, writes } = fixture({ now: () => now, fetcher: async (_url, options) => {
    calls++;
    if (calls === 1) return response();
    assert.equal(options.headers['If-None-Match'], 'version-one');
    assert.ok(options.headers['If-Modified-Since']);
    if (calls === 2) return new Response(null, { status: 304 });
    throw new Error('Network unavailable');
  } });
  await dataset.refresh();
  now += 23 * 3600000; await dataset.refresh(); assert.equal(calls, 1);
  now += 2 * 3600000; await dataset.refresh(); assert.equal(calls, 2);
  assert.equal(writes.at(-1).unchanged, true);
  now += 25 * 3600000; await dataset.refresh(); assert.equal(calls, 3);
  await dataset.refresh(); assert.equal(calls, 3);
  assert.equal(dataset.peek('tt37267166').score, 6.1);
  now += 3600001; await dataset.refresh(); assert.equal(calls, 4);
  await dataset.close();
});

test('corrupt replacement and unexpectedly smaller downloads never replace the last good snapshot', async () => {
  let now = 1000000000, calls = 0;
  const { dataset, writes } = fixture({ now: () => now, fetcher: async () => {
    calls++;
    return response(calls === 1 ? payload : calls === 2 ? Buffer.from('broken') : gzipSync(header + rows.split('\n')[0] + '\n'));
  } });
  await dataset.refresh();
  for (let attempt = 0; attempt < 2; attempt++) {
    now += 25 * 3600000; await dataset.refresh();
    assert.equal(dataset.index.count, 2);
    assert.equal(writes.length, 1);
  }
  await dataset.close();
});

test('a storage outage still serves fresh ratings and retries persistence without redownloading', async () => {
  let saves = 0, downloads = 0;
  const { dataset } = fixture({ store: { load: async () => null, close: async () => {}, save: async () => { if (++saves === 1) throw Error('DB outage'); } },
    fetcher: async () => { downloads++; return response(); } });
  await dataset.refresh();
  assert.equal(dataset.peek('tt0137523').score, 8.8);
  assert.equal(dataset.unpersisted, true);
  assert.equal(dataset.snapshot.payload.byteLength, payload.byteLength);
  await dataset.refresh();
  assert.equal(dataset.unpersisted, false);
  assert.equal(dataset.snapshot.payload, undefined);
  assert.equal(saves, 2); assert.equal(downloads, 1);
  await dataset.close();
});

test('a 304 refresh after a storage outage persists the full snapshot instead of updating a missing row', async () => {
  let saves = 0, downloads = 0, now = 1000000000;
  const unchangedFlags = [];
  const { dataset } = fixture({ now: () => now,
    store: { load: async () => null, close: async () => {}, save: async (_value, unchanged) => {
      unchangedFlags.push(Boolean(unchanged));
      if (++saves === 1) throw Error('DB outage');
    } },
    fetcher: async () => { downloads++; return downloads === 1 ? response() : new Response(null, { status: 304 }); } });
  await dataset.refresh();
  assert.equal(dataset.unpersisted, true);
  now += 25 * 3600000;
  await dataset.refresh();
  assert.equal(dataset.unpersisted, false);
  assert.deepEqual(unchangedFlags, [false, false]);
  await dataset.close();
});

test('startup readers wait for the first successful import and shutdown aborts a pending download', async () => {
  let release;
  const { dataset } = fixture({ fetcher: () => new Promise(resolve => { release = resolve; }) });
  dataset.start();
  await new Promise(resolve => setImmediate(resolve));
  const rating = dataset.rating('tt0137523');
  release(response());
  assert.equal((await rating).score, 8.8);
  await dataset.close();
  const other = fixture({ fetcher: (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))) }).dataset;
  other.start(); await new Promise(resolve => setImmediate(resolve));
  await other.close();
  assert.equal(other.index, null);
});

test('worker parser handles regular and wide IMDb IDs and rejects invalid gzip input', async () => {
  const regular = await parseImdbRatingsInWorker(payload, 1);
  assert.equal(regular.count, 2);
  assert.deepEqual(regular.rating('tt0137523'), { score: 8.8, votes: 2688463 });
  assert.equal(regular.rating('tt9999999'), null);

  const wide = await parseImdbRatingsInWorker(gzipSync(header + rows + 'tt999999999999\t9.5\t42\n'), 1);
  assert.equal(wide.count, 3);
  assert.deepEqual(wide.rating('tt999999999999'), { score: 9.5, votes: 42 });
  assert.deepEqual(wide.rating('tt37267166'), { score: 6.1, votes: 2107 });

  await assert.rejects(parseImdbRatingsInWorker(Buffer.from('not gzip'), 1));
});
