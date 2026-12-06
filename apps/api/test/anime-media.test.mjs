import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { relayAnimeMedia } from '../anime-media.mjs';

class Capture extends Writable {
  chunks = [];
  status = 0;
  headers = {};
  headersSent = false;
  _write(chunk, _encoding, done) {
    this.chunks.push(Buffer.from(chunk));
    done();
  }
  writeHead(status, headers) {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
  }
  body() {
    return Buffer.concat(this.chunks).toString();
  }
}

test('Afterframe relays nested HLS URLs through its own origin and keeps scraper keys on the server', async (t) => {
  const prevUrl = process.env.ANIME_SCRAPER_URL;
  const prevKey = process.env.ANIME_SCRAPER_API_KEY;
  process.env.ANIME_SCRAPER_URL = 'http://anime:4180';
  process.env.ANIME_SCRAPER_API_KEY = 'server-only-key';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.ANIME_SCRAPER_URL;
    else process.env.ANIME_SCRAPER_URL = prevUrl;
    if (prevKey === undefined) delete process.env.ANIME_SCRAPER_API_KEY;
    else process.env.ANIME_SCRAPER_API_KEY = prevKey;
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), init });
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['x-api-key'], 'server-only-key');
    if (String(url).endsWith('master.signature'))
      return new Response(
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="/v1/media/key.signature"\n/v1/media/variant.signature\n',
        { headers: { 'content-type': 'application/vnd.apple.mpegurl' } },
      );
    return new Response('segment', {
      status: 206,
      headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-6/7', 'accept-ranges': 'bytes' },
    });
  });
  const invoke = async (token, headers = {}, method = 'GET') => {
    const response = new Capture();
    await relayAnimeMedia({ method, headers }, response, token, (status, body) => {
      response.writeHead(status, {});
      response.end(JSON.stringify(body));
    });
    return response;
  };
  const playlist = await invoke('master.signature');
  assert.equal(playlist.status, 200);
  assert.match(playlist.body(), /URI="\/api\/anime\/media\/key.signature"/);
  assert.match(playlist.body(), /\n\/api\/anime\/media\/variant.signature/);
  assert(!playlist.body().includes('server-only-key'));
  const segment = await invoke('segment.signature', { range: 'bytes=0-6' });
  assert.equal(segment.status, 206);
  assert.equal(segment.body(), 'segment');
  assert.equal(segment.headers['content-range'], 'bytes 0-6/7');
  assert.equal(calls.at(-1).init.headers.range, 'bytes=0-6');
  assert.equal((await invoke('segment.signature', {}, 'HEAD')).body(), '');
  assert.equal((await invoke('segment.signature', { range: 'bytes=0-1,4-5' })).status, 416);
  assert.equal((await invoke('https://evil.example/')).status, 400);
  assert(calls.every((call) => call.url.startsWith('http://anime:4180/v1/media/')));
});
