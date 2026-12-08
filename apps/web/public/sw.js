const SHELL_CACHE = 'afterframe-shell-__AFTERFRAME_BUILD__';
const SHELL_URLS = ['/', '/manifest.webmanifest', '/art/favicon.svg', '/icons/icon-192.png', /* afterframe:offline-assets */];
const MAX_ASSET_ENTRIES = 80;

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // Installation is atomic: a failed shell download must not replace a working reader.
    await cache.addAll(SHELL_URLS.map(url => new Request(url, { cache: 'reload', credentials: 'omit' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    // Keep the preceding build while open tabs may still request its lazy chunks.
    const old = (await caches.keys()).filter(key => key.startsWith('afterframe-shell-') && key !== SHELL_CACHE);
    await Promise.all(old.slice(0, -1).map(key => caches.delete(key)));
    await self.registration.navigationPreload?.enable().catch(() => {});
  })());
});

self.addEventListener('message', event => {
  if (event.data?.type === 'AFTERFRAME_OFFLINE_READY') {
    event.ports[0]?.postMessage({ ready: true });
  }
});

async function navigationResponse(event) {
  const cache = await caches.open(SHELL_CACHE);
  let serverError = false;
  let lastResponse = null;
  try {
    let response = await event.preloadResponse || await fetch(event.request);
    if (response.status >= 500) {
      await new Promise(resolve => setTimeout(resolve, 900));
      response = await fetch(event.request);
    }
    if (response.ok || response.status < 500) return response;
    serverError = true;
    lastResponse = response;
  } catch { /* The same shell also opens saved reader deep links. */ }
  const shell = await cache.match('/');
  if (shell) {
    const path = new URL(event.request.url).pathname;
    if (!serverError && (path === '/' || path === '/home')) return Response.redirect(new URL('/downloads', self.location.origin), 302);
    return shell;
  }
  if (lastResponse) return lastResponse;
  return new Response('Afterframe is unavailable. Reconnect once to prepare offline reading.', {
    status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

async function assetResponse(request, event) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request) || await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    event.waitUntil((async () => {
      await cache.put(request, response.clone());
      const optional = (await cache.keys()).filter(key => !SHELL_URLS.includes(new URL(key.url).pathname));
      await Promise.all(optional.slice(0, -MAX_ASSET_ENTRIES).map(key => cache.delete(key)));
    })());
  }
  return response;
}

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Account responses and catalog/media requests never enter the shell cache.
  if (/^\/(?:api|stream|comic-page|comic-cover)\//.test(url.pathname)) return;
  if (request.mode === 'navigate') {
    event.respondWith(navigationResponse(event));
  } else if (url.pathname.startsWith('/assets/') || SHELL_URLS.includes(url.pathname)) {
    event.respondWith(assetResponse(request, event));
  }
});
