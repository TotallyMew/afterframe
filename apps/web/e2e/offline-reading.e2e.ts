import { expect, test } from '@playwright/test';

const comicId = '00000000-0000-4000-8000-000000000001';
const chapterId = (number: number) => `00000000-0000-4000-8000-${String(number + 10).padStart(12, '0')}`;
const readerUrl = (number: number) => `/comic/${comicId}/read/${chapterId(number)}`;

test.beforeEach(async ({ request }) => { await request.get('/__test/reset'); });

test('uses the sharper manga cover on a high-density display', async ({ browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  try {
    await context.route('**/comic-cover/**', route => {
      const width = route.request().url().endsWith('.512.jpg') ? 512 : 256;
      return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width * 1.5}"><rect width="100%" height="100%" fill="#d9c8ad"/><text x="20" y="60" font-size="24">${width}px cover</text></svg>` });
    });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:4189/comic/${comicId}`);
    const cover = page.locator('.af-comic-cover');
    await expect.poll(() => cover.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await expect.poll(() => cover.evaluate((image: HTMLImageElement) => image.currentSrc)).toContain('.512.jpg');
    await page.screenshot({ path: testInfo.outputPath('manga-cover-retina.png'), fullPage: true });
  } finally { await context.close(); }
});

test('download, close, reopen offline, navigate, resume and sync only to the same account', async ({ context, page, request }, testInfo) => {
  for (const number of [1, 2]) {
    await page.goto(readerUrl(number));
    await expect(page.getByAltText('Manga page 1')).toBeVisible();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Cache this chapter', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Chapter cached offline' })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Close reader menu' }).click();
  }
  await context.setOffline(true);
  await page.close();
  page = await context.newPage();
  await page.goto('/');
  await expect(page).toHaveURL(/\/downloads$/);
  await expect(page.getByRole('heading', { name: 'The Offline Journey' })).toBeVisible();
  await expect(page.locator('.af-download-row')).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath('downloads-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('downloads-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('link').filter({ has: page.getByText('Chapter 1', { exact: true }) }).click();
  await expect(page.getByAltText('Manga page 1')).toHaveJSProperty('naturalWidth', 600);
  await page.getByRole('button', { name: 'Next page', exact: true }).click();
  await expect(page.getByAltText('Manga page 2')).toHaveJSProperty('naturalWidth', 600);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('afterframe.offlineReading.1') || '{}')[`comic-00000000-0000-4000-8000-000000000001`]?.page)).toBe(2);
  await page.close();
  page = await context.newPage();
  await page.goto(readerUrl(1));
  await expect(page.getByAltText('Manga page 2')).toHaveJSProperty('naturalWidth', 600);
  await expect(page.getByRole('link', { name: 'Next chapter', exact: true }).first()).toBeVisible();
  await page.getByRole('link', { name: 'Next chapter', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: 'Chapter 2', exact: true })).toBeAttached();
  await expect(page.getByAltText('Manga page 1')).toHaveJSProperty('naturalWidth', 600);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('afterframe.pendingPlayback.1') || '{}')[`reading/comic-00000000-0000-4000-8000-000000000001`]?.value.chapter)).toBe(chapterId(2));
  await request.get('/__test/account?id=2');
  await context.setOffline(false);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('afterframe.offlineReaderOwner'))).toBe('2');
  await expect.poll(async () => (await (await request.get('/__test/state')).json()).mutations.filter((m: { kind: string; accountId: number }) => m.kind === 'reading' && m.accountId === 2).length).toBe(0);
  await request.get('/__test/account?id=1');
  await page.reload();
  await expect.poll(async () => (await (await request.get('/__test/state')).json()).reading[`comic-${comicId}`]?.chapter).toBe(chapterId(2));
  const cachedApiResponses = await page.evaluate(async () => {
    const urls = (await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).map(key => key.url)))).flat();
    return urls.filter(url => new URL(url).pathname.startsWith('/api/'));
  });
  expect(cachedApiResponses).toEqual([]);
  await context.setOffline(true);
  await page.goto('/downloads');
  await page.getByRole('button', { name: 'Remove Chapter 1 of The Offline Journey from downloads' }).click();
  await expect(page.locator('.af-download-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Remove Chapter 2 of The Offline Journey from downloads' }).click();
  await expect(page.getByRole('heading', { name: 'Take a chapter with you' })).toBeVisible();
});

test('upgrades existing chapter downloads without losing their images', async ({ page, context }) => {
  await page.goto('/whats-new');
  await page.evaluate(async ({ comicId, chapter }) => {
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('afterframe-offline-chapters', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('chapters', { keyPath: 'key' });
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('chapters', 'readwrite');
        tx.objectStore('chapters').put({ key: `${comicId}:${chapter}`, comicId, comicTitle: 'Previously downloaded manga', chapterId: chapter, chapterLabel: 'Chapter 1', language: 'en', pages: [{ url: '/old.png', blob: new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"/>'], { type: 'image/svg+xml' }) }], totalBytes: 100, cachedAt: 1 });
        tx.oncomplete = () => { open.result.close(); resolve(); };
      };
    });
    await navigator.serviceWorker.ready;
  }, { comicId, chapter: chapterId(1) });
  await page.goto('/downloads');
  await expect(page.getByRole('heading', { name: 'Previously downloaded manga' })).toBeVisible();
  await context.setOffline(true);
  await page.getByRole('link').filter({ has: page.getByText('Chapter 1', { exact: true }) }).click();
  await expect(page.getByAltText('Manga page 1')).toHaveJSProperty('naturalWidth', 600);
});
