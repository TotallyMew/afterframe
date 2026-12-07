// Isolated browser-test fixture. It never loads application credentials or databases.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
export const comicId = '00000000-0000-4000-8000-000000000001';
const chapters = [1, 2].map(number => ({ id: `00000000-0000-4000-8000-${String(number + 10).padStart(12, '0')}`, label: `Chapter ${number}`, number: String(number), language: 'en' }));
const comic = { id: comicId, key: `comic-${comicId}`, type: 'comic', title: 'The Offline Journey', format: 'manga', languages: ['en'], defaultLanguage: 'en', poster: `https://uploads.mangadex.org/covers/${comicId}/00000000-0000-4000-8000-000000000099.jpg.512.jpg` };
let accountId = 1;
let reading = {};
let mutations = [];
const json = (response, body) => { response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(body)); };
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    const path = url.pathname;
    if (path === '/__test/health') return json(response, { ok: true });
    if (path === '/__test/reset') { accountId = 1; reading = {}; mutations = []; return json(response, { ok: true }); }
    if (path === '/__test/account') { accountId = Number(url.searchParams.get('id')) || 1; return json(response, { ok: true }); }
    if (path === '/__test/state') return json(response, { reading, mutations });
    if (path === '/api/account') return json(response, { account: { id: accountId, username: `reader${accountId}` }, library: { reading: accountId === 1 ? reading : {} } });
    if (path === '/api/account/library') {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const mutation = JSON.parse(raw);
      if (mutation.accountId !== accountId) { response.writeHead(403); return response.end('{}'); }
      mutations.push(mutation);
      if (mutation.kind === 'reading' && accountId === 1) reading[mutation.key] = mutation.value;
      return json(response, { ok: true, stale: false });
    }
    if (path === '/api/status') return json(response, { connected: true });
    if (path === `/api/comics/${comicId}`) return json(response, comic);
    if (path === `/api/comics/${comicId}/chapters`) {
      const index = chapters.findIndex(ch => ch.id === url.searchParams.get('chapter'));
      return json(response, { results: chapters, neighbors: { previous: index > 0 ? { entry: chapters[index - 1], page: 1 } : null, next: index < chapters.length - 1 ? { entry: chapters[index + 1], page: 1 } : null } });
    }
    const chapter = chapters.find(ch => path === `/api/comics/${comicId}/chapters/${ch.id}`);
    if (chapter) return json(response, { chapter, pages: [1, 2, 3].map(page => `/comic-page/fixture/${chapter.id}/${page}.svg`) });
    if (path.startsWith('/comic-page/fixture/')) {
      response.writeHead(200, { 'content-type': 'image/svg+xml' });
      return response.end(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#e9e3d8"/><text x="60" y="100" fill="#24282b" font-size="32">Downloaded page ${path.split('/').pop()}</text></svg>`);
    }
    if (path.startsWith('/api/')) return json(response, { results: [] });
    const target = path === '/art/favicon.svg'
      ? fileURLToPath(new URL('../../../afterframe/public/art/favicon.svg', import.meta.url))
      : path.startsWith('/assets/') || path.startsWith('/icons/') || /^\/(?:sw\.js|manifest\.webmanifest)$/.test(path)
        ? resolve(dist, `.${path}`) : resolve(dist, 'index.html');
    if (target !== fileURLToPath(new URL('../../../afterframe/public/art/favicon.svg', import.meta.url)) && !target.startsWith(dist)) throw new Error('Invalid path');
    response.writeHead(200, { 'content-type': mime[extname(target)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    response.end(await readFile(target));
  } catch { response.writeHead(500); response.end('Fixture request failed.'); }
});
server.listen(4189, '127.0.0.1');
process.on('SIGTERM', () => server.close());
