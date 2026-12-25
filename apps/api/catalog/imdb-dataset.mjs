import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import pg from 'pg';

const datasetUrl = 'https://datasets.imdbws.com/title.ratings.tsv.gz';
const day = 86400000;
const maxDownload = 32 * 1024 * 1024;
const maxExpanded = 128 * 1024 * 1024;
const idPattern = /^tt\d{7,12}$/;

// Typed arrays keep the complete dataset small; lookups need no database round trip.
async function parseImdbRatingsArrays(compressed, minRows = 1_000_000) {
  const capacity = 65536;
  const blocks = [];
  let count = 0, expanded = 0, previous = 0, ordered = true, header = false, wideIds = false;
  const source = Readable.from([compressed]);
  const gunzip = createGunzip();
  const limit = new Transform({ transform(chunk, _encoding, callback) {
    expanded += chunk.length;
    callback(expanded > maxExpanded ? new Error('IMDb dataset exceeds the expanded size limit.') : null, chunk);
  } });
  source.on('error', error => gunzip.destroy(error));
  gunzip.on('error', error => limit.destroy(error));
  const lines = createInterface({ input: source.pipe(gunzip).pipe(limit), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!header) {
        if (line !== 'tconst\taverageRating\tnumVotes') throw new Error('Invalid IMDb ratings header.');
        header = true;
        continue;
      }
      if (!line) continue;
      const fields = line.split('\t');
      const [id, rawScore, rawVotes] = fields;
      const numericId = Number(id?.slice(2));
      const score = Number(rawScore), votes = Number(rawVotes);
      if (fields.length !== 3 || !idPattern.test(id) || numericId < 1
        || !/^\d{1,2}\.\d$/.test(rawScore) || !(score > 0 && score <= 10)
        || !/^\d+$/.test(rawVotes) || !Number.isSafeInteger(votes) || votes < 1 || votes > 0xffffffff) {
        throw new Error('Invalid IMDb ratings row.');
      }
      if (count >= 5_000_000) throw new Error('IMDb dataset exceeds the row limit.');
      if (count && numericId <= previous) ordered = false;
      const isWide = numericId > 0xffffffff;
      if (isWide) wideIds = true;
      previous = numericId;
      if (count % capacity === 0) {
        blocks.push({
          ids: wideIds ? new Float64Array(capacity) : new Uint32Array(capacity),
          scores: new Uint8Array(capacity),
          votes: new Uint32Array(capacity),
        });
      }
      const block = blocks.at(-1), offset = count % capacity;
      if (isWide && block.ids instanceof Uint32Array) {
        block.ids = Float64Array.from(block.ids);
      }
      block.ids[offset] = numericId;
      block.scores[offset] = Math.round(score * 10);
      block.votes[offset] = votes;
      count++;
    }
  } finally {
    lines.close(); source.destroy(); gunzip.destroy(); limit.destroy();
  }
  if (!header || count < minRows) throw new Error('IMDb ratings download is incomplete.');
  // IMDb mixes seven- and eight-digit IDs. Sort once, then release the permutation
  // and parsing blocks instead of carrying both through every lookup.
  const ids = wideIds ? new Float64Array(count) : new Uint32Array(count);
  const scores = new Uint8Array(count), votes = new Uint32Array(count);
  const order = ordered ? null : new Uint32Array(count);
  if (order) {
    const idAt = i => blocks[Math.floor(i / capacity)].ids[i % capacity];
    for (let i = 0; i < count; i++) order[i] = i;
    order.sort((a, b) => idAt(a) - idAt(b));
  }
  for (let i = 0; i < count; i++) {
    const sourceIndex = order ? order[i] : i;
    const block = blocks[Math.floor(sourceIndex / capacity)], offset = sourceIndex % capacity;
    ids[i] = block.ids[offset];
    if (i && ids[i - 1] === ids[i]) throw new Error('Duplicate IMDb title in ratings dataset.');
    scores[i] = block.scores[offset];
    votes[i] = block.votes[offset];
  }
  blocks.length = 0;
  return { ids, scores, votes };
}

export async function parseImdbRatings(compressed, minRows = 1_000_000) {
  const { ids, scores, votes } = await parseImdbRatingsArrays(compressed, minRows);
  return ratingsIndex(ids, scores, votes);
}

// Parsing in a short-lived worker lets V8 reclaim temporary gunzip/parse buffers
// immediately when the worker exits instead of retaining them on a low-pressure heap.
export function parseImdbRatingsInWorker(compressed, minRows = 1_000_000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { imdbParseWorker: true, compressed, minRows },
    });
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      void worker.terminate().finally(() => fn(value));
    };
    worker.once('message', msg => {
      if (msg?.error) {
        done(reject, new Error(msg.error));
        return;
      }
      const ids = msg.wideIds ? new Float64Array(msg.ids) : new Uint32Array(msg.ids);
      const scores = new Uint8Array(msg.scores);
      const votes = new Uint32Array(msg.votes);
      done(resolve, ratingsIndex(ids, scores, votes));
    });
    worker.once('error', error => done(reject, error));
    worker.once('exit', code => {
      if (!settled) done(reject, new Error(`IMDb parser worker exited with code ${code}.`));
    });
  });
}

function ratingsIndex(ids, scores, votes) {
  const count = ids.length;
  return { count, rating(id) {
    if (!idPattern.test(id || '')) return null;
    const wanted = Number(id.slice(2));
    let low = 0, high = count - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (ids[middle] === wanted) return { score: scores[middle] / 10, votes: votes[middle] };
      if (ids[middle] < wanted) low = middle + 1;
      else high = middle - 1;
    }
    return null;
  } };
}

export function createSnapshotStore(database = process.env.DATABASE_URL?.trim()) {
  const payloadPath = fileURLToPath(new URL('../../../afterframe/data/imdb-ratings.tsv.gz', import.meta.url));
  const metaPath = fileURLToPath(new URL('../../../afterframe/data/imdb-ratings.meta.json', import.meta.url));
  const pool = database ? new pg.Pool({ connectionString: database, max: 1, connectionTimeoutMillis: 5000, statement_timeout: 30000 }) : null;
  pool?.on('error', () => {});
  let schema;
  async function ready() {
    schema ??= pool.query(`CREATE TABLE IF NOT EXISTS afterframe_imdb_dataset (
      id smallint PRIMARY KEY CHECK (id = 1), payload bytea NOT NULL, checked_at bigint NOT NULL,
      etag text, last_modified text
    )`).catch(error => { schema = undefined; throw error; });
    await schema;
  }
  return {
    async load() {
      if (!pool) {
        try {
          const [payload, rawMeta] = await Promise.all([readFile(payloadPath), readFile(metaPath, 'utf8')]);
          const meta = JSON.parse(rawMeta);
          if (!meta || typeof meta !== 'object' || !Number.isFinite(meta.checkedAt)) return null;
          return {
            payload,
            checkedAt: Number(meta.checkedAt),
            etag: typeof meta.etag === 'string' ? meta.etag : null,
            lastModified: typeof meta.lastModified === 'string' ? meta.lastModified : null,
          };
        } catch (error) {
          if (error?.code === 'ENOENT') return null;
          throw error;
        }
      }
      await ready();
      const result = await pool.query('SELECT payload, checked_at, etag, last_modified FROM afterframe_imdb_dataset WHERE id = 1');
      const row = result.rows[0];
      return row ? { payload: row.payload, checkedAt: Number(row.checked_at), etag: row.etag, lastModified: row.last_modified } : null;
    },
    async save(snapshot, unchanged = false) {
      if (!pool) {
        await mkdir(dirname(payloadPath), { recursive: true });
        if (!unchanged) {
          await writeFile(`${payloadPath}.tmp`, snapshot.payload);
          await rename(`${payloadPath}.tmp`, payloadPath);
        }
        const meta = JSON.stringify({
          checkedAt: Number(snapshot.checkedAt),
          etag: typeof snapshot.etag === 'string' ? snapshot.etag : null,
          lastModified: typeof snapshot.lastModified === 'string' ? snapshot.lastModified : null,
        });
        await writeFile(`${metaPath}.tmp`, meta, 'utf8');
        await rename(`${metaPath}.tmp`, metaPath);
        return;
      }
      await ready();
      if (unchanged) {
        await pool.query('UPDATE afterframe_imdb_dataset SET checked_at = $1 WHERE id = 1', [snapshot.checkedAt]);
        return;
      }
      await pool.query(`INSERT INTO afterframe_imdb_dataset (id, payload, checked_at, etag, last_modified)
        VALUES (1, $1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET
        payload = EXCLUDED.payload, checked_at = EXCLUDED.checked_at, etag = EXCLUDED.etag, last_modified = EXCLUDED.last_modified`,
      [snapshot.payload, snapshot.checkedAt, snapshot.etag, snapshot.lastModified]);
    },
    close() { return pool?.end(); },
  };
}

export class ImdbDataset {
  constructor({ store = createSnapshotStore(), fetcher = (url, options) => fetch(url, options), now = Date.now, minRows = 1_000_000,
    log = message => console.log(message), warn = message => console.warn(message) } = {}) {
    this.store = store; this.fetcher = fetcher; this.now = now; this.minRows = minRows; this.log = log; this.warn = warn;
  }
  index = null;
  snapshot = null;
  pending = null;
  restored = false;
  started = false;
  onDemand = false;
  controller = null;
  timer = null;
  stopped = false;
  retryAt = 0;
  unpersisted = false;

  peek(id) { return this.index?.rating(id); }

  // Only an outstanding storage retry needs the original compressed file.
  rememberPersisted({ checkedAt, etag, lastModified }) {
    this.snapshot = { checkedAt, etag, lastModified };
    this.unpersisted = false;
  }

  async ensureReady() {
    if (this.onDemand && !this.stopped && !this.started) this.start();
    if (!this.index && this.pending) {
      // Posters and the rest of the API remain usable during a slow first import.
      let timeout;
      await Promise.race([this.pending, new Promise(resolve => { timeout = setTimeout(resolve, 8000); })]).finally(() => clearTimeout(timeout));
    }
  }

  async rating(id) {
    await this.ensureReady();
    return this.peek(id);
  }

  refresh() {
    if (this.pending) return this.pending;
    if (this.stopped || this.now() < this.retryAt) return Promise.resolve();
    this.pending = this.update().catch(() => {
      this.retryAt = this.now() + 3600000;
      this.warn('IMDb dataset refresh failed; keeping the last good ratings and OMDb fallback.');
    }).finally(() => { this.pending = null; });
    return this.pending;
  }

  parsePayload(payload) {
    return payload.byteLength >= 512 * 1024
      ? parseImdbRatingsInWorker(payload, this.minRows).catch(() => parseImdbRatings(payload, this.minRows))
      : parseImdbRatings(payload, this.minRows);
  }

  async update() {
    if (!this.restored) {
      this.restored = true;
      try {
        const saved = await this.store.load();
        if (saved) {
          this.index = await this.parsePayload(saved.payload);
          this.rememberPersisted(saved);
          this.log(`IMDb dataset restored: ${this.index.count} ratings.`);
        }
      } catch { this.warn('IMDb dataset snapshot could not be restored; downloading a fresh copy.'); }
    }
    if (this.snapshot && this.now() - this.snapshot.checkedAt < day) {
      if (this.unpersisted) {
        await this.store.save(this.snapshot);
        this.rememberPersisted(this.snapshot);
      }
      return;
    }
    this.controller = new AbortController();
    const headers = {};
    if (this.snapshot?.etag) headers['If-None-Match'] = this.snapshot.etag;
    if (this.snapshot?.lastModified) headers['If-Modified-Since'] = this.snapshot.lastModified;
    const response = await this.fetcher(datasetUrl, { headers, redirect: 'error', signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(90000)]) });
    if (response.status === 304 && this.snapshot) {
      const snapshot = { ...this.snapshot, checkedAt: this.now() };
      await this.store.save(snapshot, !this.unpersisted);
      this.rememberPersisted(snapshot);
      return;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('IMDb dataset unavailable.');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > maxDownload) throw new Error('IMDb dataset exceeds the download size limit.');
      chunks.push(chunk);
    }
    const payload = Buffer.concat(chunks);
    chunks.length = 0;
    const index = await this.parsePayload(payload);
    if (this.index && index.count < this.index.count * 0.9) throw new Error('IMDb dataset unexpectedly lost ratings.');
    if (this.stopped) return;
    const snapshot = { payload, checkedAt: this.now(), etag: response.headers.get('etag'), lastModified: response.headers.get('last-modified') };
    // A storage outage must not throw away a successfully validated fresh download.
    this.index = index;
    try {
      await this.store.save(snapshot);
      this.rememberPersisted(snapshot);
    } catch {
      this.snapshot = snapshot;
      this.unpersisted = true;
      this.warn('IMDb ratings are ready; snapshot persistence will retry.');
    }
    this.log(`IMDb dataset imported: ${index.count} ratings (${bytes} compressed bytes).`);
  }

  start() {
    if (this.started) return;
    this.started = true;
    void this.refresh();
    this.timer = setInterval(() => { void this.refresh(); }, 3600000);
    this.timer.unref();
  }

  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    this.controller?.abort();
    await this.pending;
    await this.store.close();
  }
}

if (!isMainThread && workerData?.imdbParseWorker) {
  const bytes = workerData.compressed;
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  parseImdbRatingsArrays(input, workerData.minRows).then(({ ids, scores, votes }) => {
    parentPort.postMessage(
      { ids: ids.buffer, scores: scores.buffer, votes: votes.buffer, wideIds: ids instanceof Float64Array },
      [ids.buffer, scores.buffer, votes.buffer],
    );
  }, error => {
    parentPort.postMessage({ error: error instanceof Error ? error.message : 'IMDb dataset parse failed.' });
  });
}

export const imdbDataset = isMainThread ? new ImdbDataset() : null;
