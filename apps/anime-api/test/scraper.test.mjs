import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import {
  HiAnimeSource,
  parseSearch,
  parseDetails,
  parseEpisodes,
  parseServers,
  decodePlayer,
} from '../sources/hianime.mjs';
import { Cache } from '../cache.mjs';
import { CatalogResolver } from '../catalog.mjs';
import { MediaRelay } from '../media.mjs';
import { createAnimeServer } from '../server.mjs';
import { publicUrl, publicAddress, resolvePublic, expectOk } from '../http.mjs';

const origin = 'https://hianime.fm';
const slug = 'sample-anime-481';
const embed = 'https://zokoanime.video/stream/mal/52991/1/sub';
const card = (id = slug, title = 'Sample &amp; Anime') =>
  `<div class="flw-item"><h3 class="film-name"><a href="/${id}" data-jname="サンプル">${title}</a></h3><img class="film-poster-img" src="https://images.example/poster.jpg"><div class="tick-sub">28</div><div class="tick-dub">12</div><span class="fdi-item">TV</span></div>`;
const search = `<div class="film_list-wrap">${card()}${card()}${card('https://evil.example/unsafe-44')}</div>`;
const episodes = `<a class="ep-item" data-id="9228" data-number="2" title="Second"></a><a class="ep-item ssl-item-filler" data-id="9227" data-number="1" title="First &amp; Last"></a>`;
const server = (type = 'sub', url = embed, name = 'ZokoAnime') =>
  `<div class="server-item" data-type="${type}" data-server-name="${name}" data-hash="${Buffer.from(url).toString('base64')}"></div>`;
const playerConfig = {
  src: 'https://video.example/title/master.m3u8?token=test',
  subtitles: [
    { src: 'https://video.example/en.vtt', label: 'English', default: true },
    { src: 'javascript:alert(1)', label: 'Bad' },
  ],
  skip: { intro: { start: 10, end: 85 }, outro: { start: 0, end: 0 } },
};
function player(config = playerConfig, key = 'fixture-key') {
  const data = Buffer.from(JSON.stringify(config));
  const mask = Buffer.from(key);
  for (let i = 0; i < data.length; i++) data[i] ^= mask[i % mask.length];
  return `<script>window.__P="${data.toString('base64')}"</script>`;
}
const response = (url, body, headers = { 'content-type': 'text/html' }, status = 200) => ({
  url,
  status,
  headers,
  body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
});

test('parses observed website card markup, decodes entities, deduplicates titles, rejects off-site links', () => {
  const parsed = parseSearch(search, origin);
  assert.equal(parsed.results.length, 1);
  assert.equal(parsed.results[0].title, 'Sample & Anime');
  assert.equal(parsed.results[0].japaneseTitle, 'サンプル');
  assert.deepEqual(parsed.results[0].episodes, { sub: 28, dub: 12 });
  assert.equal(parsed.hasNextPage, false);
  assert.throws(() => parseSearch('<html><title>Just a moment</title></html>', origin), { code: 'SOURCE_CHANGED' });
  assert.deepEqual(parseSearch('<div class="film_list-wrap"></div>', origin).results, []);
});

test('extracts details as text and sorts episodes while preserving episode IDs and filler flags', () => {
  const details = parseDetails(
    '<div class="anisc-detail"><h2 class="film-name">Sample Anime</h2><div class="film-description"><div class="text"><b>A story</b></div></div></div><div class="anisc-info"><div class="item-title"><span class="item-head">Aired:</span><span class="name">Sep 29, 2023 to Mar 22, 2024</span></div></div>',
    slug,
  );
  assert.equal(details.description, 'A story');
  assert.equal(details.year, 2023);
  assert.deepEqual(
    parseEpisodes(episodes).map((e) => [e.id, e.number, e.filler]),
    [
      ['9227', 1, true],
      ['9228', 2, false],
    ],
  );
  assert.throws(() => parseEpisodes('<a class="ep-item" data-id="3" data-number="NaN"></a>'), { code: 'NO_EPISODES' });
});

test('preserves nested text, lazy posters, pagination and episode titles in HTML fragments', () => {
  const parsed = parseSearch(search.replaceAll('src=', 'data-src=') +
    '<div class="pagination"><span class="page-item"><a rel="next">Next</a></span></div>', origin);
  assert.equal(parsed.hasNextPage, true);
  assert.equal(parsed.results[0].poster, 'https://images.example/poster.jpg');
  const [episode] = parseEpisodes('<a class="ep-item" data-id="7" data-number="1.5"><span class="ep-name">A <b>short</b> &amp; special</span></a>');
  assert.equal(episode.title, 'A short & special');
  assert.equal(episode.number, 1.5);
  assert.equal(episode.filler, false);
});

test('exposes only servers supported by the local extractor and safely decodes the player configuration', () => {
  const servers = parseServers(
    server() + server() + server('dub', embed.replace('/sub', '/dub')) + server('sub', 'https://unknown.example/embed'),
    new Set(['zokoanime.video']),
  );
  assert.deepEqual(
    servers.map((s) => [s.provider, s.type]),
    [
      ['zokoanime', 'sub'],
      ['zokoanime', 'dub'],
    ],
  );
  const decoded = decodePlayer(player(), 'fixture-key');
  assert.equal(decoded.hls, playerConfig.src);
  assert.deepEqual(decoded.subtitles, [{ lang: 'English', url: 'https://video.example/en.vtt', default: true }]);
  assert.deepEqual(decoded.intro, { start: 10, end: 85 });
  assert.equal(decoded.outro, null);
  assert.throws(() => decodePlayer(player(), 'wrong-key'), { code: 'SOURCE_CHANGED' });
  assert.throws(() => decodePlayer(player({ ...playerConfig, src: 'http://127.0.0.1/private' }), 'fixture-key'), {
    code: 'SOURCE_CHANGED',
  });
});

test('scrapes search → episodes → servers → embed → decoder directly, caches loads, and falls back dub to sub', async () => {
  const calls = [];
  const source = new HiAnimeSource({
    read: async (url) => {
      calls.push(url);
      const path = new URL(url).pathname;
      if (path === '/search') return response(url, search);
      if (path === '/api/theme/episode/list/481') return response(url, { status: true, html: episodes });
      if (path === '/api/theme/episode/servers') return response(url, { status: true, html: server() });
      if (path === '/core/obfuscate.js') return response(url, "const OBF_KEY = 'fixture-key';");
      if (url === embed) return response(url, player());
      throw new Error('Unexpected request: ' + url);
    },
  });
  const found = await source.search('sample');
  const first = await source.stream(found.results[0].id, 1, { type: 'dub' });
  assert.equal(first.type, 'sub');
  assert.equal(first.fallbackFrom, 'dub');
  assert.deepEqual(first.availableTypes, { sub: true, dub: false });
  assert.equal(first.hls, playerConfig.src);
  assert.deepEqual(
    (await source.servers(slug, 1)).map((s) => s.provider),
    ['zokoanime'],
  );
  await source.stream(slug, 1);
  assert.equal(calls.length, 5);
  await source.stream(slug, 1, { refresh: true });
  assert.equal(calls.length, 9, 'Refreshing reloads episodes, servers, player config and decoder');
  assert(calls.every((url) => [origin, 'https://zokoanime.video'].includes(new URL(url).origin)));
  await assert.rejects(source.stream(slug, 9), { code: 'NO_EPISODE' });
  await assert.rejects(source.stream(slug, 1, { type: 'raw' }), { code: 'INVALID_INPUT' });
  assert.throws(() => source.details('../secret'), { code: 'INVALID_INPUT' });
});

test('bounded single-flight cache shares work and permits retry after failure', async () => {
  const cache = new Cache(2);
  let count = 0;
  const load = async () => {
    count++;
    return 42;
  };
  assert.deepEqual(await Promise.all([cache.get('x', 1000, load), cache.get('x', 1000, load)]), [42, 42]);
  assert.equal(count, 1);
  assert.equal(await cache.get('x', 1000, () => 43, true), 43);
  await assert.rejects(
    cache.get('bad', 1000, () => {
      throw new Error('fail');
    }),
  );
  assert.equal(await cache.get('bad', 1000, () => 7), 7);
  await cache.get('third', 1000, () => 8);
  assert.equal(cache.entries.size, 2);
});

test('catalog matching rejects an exact-name wrong-ID candidate and accepts only the embedded MAL ID', async () => {
  const source = {
    id: 'hianime',
    search: async () => ({
      results: [
        { id: 'wrong-1', title: 'Sample Anime' },
        { id: slug, title: 'Other Title' },
      ],
    }),
    episodes: async () => [{ number: 1 }],
    servers: async (id) => [{ embed: id === 'wrong-1' ? embed.replace('52991', '123') : embed }],
  };
  const read = async (url, options) => {
    assert.equal(url, 'https://graphql.anilist.co');
    assert.equal(JSON.parse(options.body).variables.id, 154587);
    return response(url, {
      data: { Media: { id: 154587, idMal: 52991, title: { english: 'Sample Anime', romaji: 'Sample' } } },
    });
  };
  const resolver = new CatalogResolver(source, read);
  const match = await resolver.resolve('anilist', 154587);
  assert.equal(match.id, slug);
  source.servers = async () => [{ embed: embed.replace('52991', '123') }];
  await assert.rejects(new CatalogResolver(source, read).resolve('anilist', 154587), { code: 'NO_MATCH' });
});

test('network policy rejects private, mapped, reserved and mixed DNS records before connecting', async () => {
  for (const ip of [
    '127.0.0.1',
    '10.1.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '192.0.2.1',
    '::1',
    '::ffff:127.0.0.1',
    'fc00::1',
    '2002:7f00:1::',
  ])
    assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress('1.1.1.1'), true);
  for (const url of [
    'http://example.org',
    'https://a:b@example.org',
    'https://example.org:8080/a',
    'file:///etc/passwd',
  ])
    assert.throws(() => publicUrl(url));
  await assert.rejects(
    resolvePublic('example.org', async () => [
      { address: '1.1.1.1', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]),
    { code: 'UNSAFE_HOST' },
  );
  assert.deepEqual(await resolvePublic('example.org', async () => [{ address: '1.1.1.1', family: 4 }]), {
    address: '1.1.1.1',
    family: 4,
  });
  assert.throws(() => expectOk({ status: 403 }), { code: 'SOURCE_BLOCKED' });
});

test('media grants reject tampering and expiry, including host and referer changes', () => {
  let now = 1000;
  const relay = new MediaRelay({ secret: 'a'.repeat(32), now: () => now });
  const path = relay.sign(playerConfig.src, 'https://zokoanime.video/', 2000);
  const token = path.split('/').at(-1);
  assert.equal(relay.verify(token).url, playerConfig.src);
  const [data, signature] = token.split('.');
  const decoded = JSON.parse(Buffer.from(data, 'base64url'));
  decoded.url = 'https://127.0.0.1/secret';
  assert.throws(() => relay.verify(Buffer.from(JSON.stringify(decoded)).toString('base64url') + '.' + signature), {
    code: 'INVALID_GRANT',
  });
  now = 2000;
  assert.throws(() => relay.verify(token), { code: 'EXPIRED_GRANT' });
});

test('rewrites nested HLS variants, audio, subtitles, keys, maps and segments through signed grants', () => {
  const relay = new MediaRelay({ secret: 'a'.repeat(32) });
  const grant = { referer: 'https://zokoanime.video/', expires: Date.now() + 10000 };
  const manifest =
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio/en.m3u8"\n#EXT-X-KEY:METHOD=AES-128,URI="../key.bin?x=a%2Bb"\n#EXT-X-MAP:URI="init.mp4"\n720/index.m3u8\nhttps://cdn.example/segment.ts\n';
  const rewritten = relay.rewrite(manifest, 'https://video.example/title/master.m3u8', grant);
  const tokens = [...rewritten.matchAll(/\/v1\/media\/([\w-]+\.[\w-]+)/g)].map((m) => m[1]);
  assert.deepEqual(
    tokens.map((token) => relay.verify(token).url),
    [
      'https://video.example/title/audio/en.m3u8',
      'https://video.example/key.bin?x=a%2Bb',
      'https://video.example/title/init.mp4',
      'https://video.example/title/720/index.m3u8',
      'https://cdn.example/segment.ts',
    ],
  );
  assert(tokens.every((token) => relay.verify(token).expires === grant.expires));
  assert.throws(() => relay.rewrite('#EXTM3U\nfile:///etc/passwd', 'https://video.example/a', grant), {
    code: 'UNSAFE_URL',
  });
  assert.throws(() => relay.rewrite('#EXTM3U\n{$host}/part.ts', 'https://video.example/a', grant), {
    code: 'UNSUPPORTED_PLAYLIST',
  });
  assert.match(
    relay.rewrite('#EXTM3U\n#EXT-X-KEY:URI=key.bin,METHOD=AES-128', 'https://video.example/a', grant),
    /URI="\/v1\/media\//,
  );
  assert.throws(() => new MediaRelay({ secret: 'too-short' }), /at least 32 bytes/);
  assert.throws(
    () => relay.rewrite('#EXTM3U\nhttps://1.1.1.1/seg.ts', 'https://video.example/a', grant),
    { code: 'UNSAFE_URL' },
  );
  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(() => createAnimeServer({ apiKey: '' }), /ANIME_SCRAPER_API_KEY/);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
  }
});

test('media relay rewrites whole playlists, forwards segment ranges and preserves partial-content headers', async () => {
  const calls = [];
  const relay = new MediaRelay({
    read: async (url, options) => {
      calls.push({ url, options });
      return url.includes('.m3u8')
        ? response(url, '#EXTM3U\npart.ts', { 'content-type': 'application/vnd.apple.mpegurl' })
        : response(url, 'segment', { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-6/7' }, 206);
    },
  });
  const token = relay.sign(playerConfig.src, 'https://zokoanime.video/').split('/').at(-1);
  const playlist = await relay.get(token, 'bytes=0-2');
  assert.equal(calls[0].options.headers.range, undefined);
  const segmentToken = playlist.body.toString().split('\n')[1].split('/').at(-1);
  const segment = await relay.get(segmentToken, 'bytes=0-6');
  assert.equal(segment.status, 206);
  assert.equal(segment.headers['content-range'], 'bytes 0-6/7');
  assert.equal(calls[1].options.headers.range, 'bytes=0-6');
  await assert.rejects(relay.get(segmentToken, 'bytes=1-2,4-5'), { code: 'INVALID_RANGE' });
});

test('HTTP service validates requests, enforces API keys and serves signed media without exposing embed URLs', async (t) => {
  const source = {
    id: 'hianime',
    origin,
    search: async (q, page) => ({ results: [], q, page }),
    stream: async () => ({
      ...playerConfig,
      hls: playerConfig.src,
      subtitles: [],
      referer: 'https://zokoanime.video/',
      type: 'sub',
      provider: 'zokoanime',
    }),
  };
  const relay = new MediaRelay({
    read: async (url) => response(url, '#EXTM3U\npart.ts', { 'content-type': 'application/vnd.apple.mpegurl' }),
  });
  const server = createAnimeServer({ source, relay, apiKey: 'test-key' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/health')).status, 200);
  assert.equal((await fetch(base + '/v1/sources')).status, 401);
  const headers = { 'x-api-key': 'test-key' };
  assert.equal((await fetch(base + '/v1/sources', { headers })).status, 200);
  assert.equal((await fetch(base + '/v1/anime/sample-1/stream?type=raw', { headers })).status, 400);
  assert.equal((await fetch(base + '/v1/anime/sample-1/stream?episode=0', { headers })).status, 400);
  assert.equal((await fetch(base + '/v1/sources', { method: 'POST', headers })).status, 405);
  const stream = await (await fetch(base + '/v1/anime/sample-1/stream', { headers })).json();
  assert.match(stream.hls, /^\/v1\/media\//);
  assert.equal(stream.referer, undefined);
  const media = await fetch(base + stream.hls);
  assert.equal(media.status, 200);
  assert.match(await media.text(), /^#EXTM3U\n\/v1\/media\//);
  const head = await fetch(base + stream.hls, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});
