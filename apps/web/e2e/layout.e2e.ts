import { expect, test } from '@playwright/test';

const comicId = '00000000-0000-4000-8000-000000000001';
const title = 'The Unforgettable Adventures of the Midnight Express and the Last Conductor';

test.use({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });

test.beforeEach(async ({ request }) => { await request.get('/__test/reset'); });

test('resume actions and library filters stay inside narrow phone cards and fields', async ({ page }) => {
  const item = { id: 120, type: 'tv', key: 'tv-120', title };
  const comic = { id: comicId, key: 'comic-' + comicId, type: 'comic', format: 'manga', title };
  const now = Date.now();
  const library = {
    saved: { [item.key]: { ...item, added: now }, [comic.key]: { ...comic, added: now } },
    progress: { [item.key]: { item, episode: { season: 1, number: 2, title }, time: 1200, duration: 5400, updated: now } },
    reading: { [comic.key]: { item: comic, chapter: '00000000-0000-4000-8000-000000000011', label: 'Chapter 1', page: 1, updated: now } },
  };
  await page.route('**/api/account', route => route.fulfill({ json: { account: { id: 1, username: 'reader' }, library } }));
  await page.goto('/');
  const dismiss = page.locator('.af-up-next-dismiss');
  await expect(dismiss.first()).toBeVisible();
  expect(await dismiss.evaluateAll(buttons => buttons.every(button =>
    button.getBoundingClientRect().right <= button.closest('article')!.getBoundingClientRect().right
  ))).toBe(true);

  for (const path of ['/watchlist', '/reading']) {
    await page.goto(path);
    const selects = page.locator('.af-lib-filter-bar .af-field-group .af-select-trigger');
    await expect(selects.first()).toBeVisible();
    expect(await selects.evaluateAll(fields => fields.every(field =>
      field.getBoundingClientRect().width <= field.closest('.af-field-group')!.getBoundingClientRect().width + 1
    ))).toBe(true);
  }
});

test('long chapter titles fit their rows in portrait and short landscape', async ({ page }) => {
  await page.route('**/api/comics/*/chapters?**', async route => {
    const response = await route.fetch();
    const data = await response.json();
    for (const chapter of data.results) chapter.title = title;
    await route.fulfill({ response, json: data });
  });
  await page.goto('/comic/' + comicId + '/read/00000000-0000-4000-8000-000000000011');
  await page.locator('button[aria-label*="chapters" i]').first().click();
  const rows = page.locator('.af-reader-chapter-item');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText(title);
  for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }]) {
    await page.setViewportSize(viewport);
    await expect.poll(() => rows.evaluateAll(items => items.every(item =>
      item.scrollHeight <= item.clientHeight + 1 && item.scrollWidth <= item.clientWidth + 1
    ))).toBe(true);
  }
});

test('watch party chat stays within the phone viewport', async ({ page }) => {
  const room = {
    code: 'ABC123', hostId: 'a', hostOnly: true, playback: { path: '', title, time: 0, paused: true },
    messages: [], members: [{ id: 'a', name: 'Alexandria Mountainside' }, { id: 'b', name: 'Midnight Dreamer' }],
  };
  await page.route('**/api/party**', route => route.fulfill({ json: { room, code: room.code, memberId: 'a', memberToken: 'fixture' } }));
  await page.goto('/party');
  await page.getByRole('button', { name: 'Create Watch Party' }).click();
  const chat = page.locator('.af-party-lobby-chat .af-party-chat-form');
  await expect(chat).toBeVisible();
  expect(await chat.evaluate(form => form.scrollWidth <= form.clientWidth &&
    document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('landscape filter fields are reachable above the apply action', async ({ page }) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await page.goto('/movies');
  await page.getByRole('button', { name: /Filters/i }).first().click();
  const sheet = page.locator('.af-filter-sheet');
  const decade = sheet.locator('.af-field-group').filter({ hasText: 'Decade' }).locator('.af-select-trigger');
  await expect(decade).toBeInViewport({ ratio: 1 });
  await decade.click({ trial: true });
  const submit = sheet.getByRole('button', { name: 'Apply filters' });
  await submit.scrollIntoViewIfNeeded();
  await submit.click({ trial: true });
});

test('short screens can scroll through release notes to the footer', async ({ page }) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await page.goto('/');
  await expect(page.locator('.af-account')).toBeVisible();
  await page.evaluate(() => { window.dispatchEvent(new Event('afterframe-open-whats-new')); });
  const modal = page.locator('.af-whats-new-modal');
  await expect(modal).toBeVisible();
  const release = modal.locator('.af-whats-new-release h3').first();
  await release.scrollIntoViewIfNeeded();
  await expect(release).toBeInViewport({ ratio: 1 });
  await modal.getByRole('button', { name: 'Got it' }).click();
  await expect(modal).toBeHidden();
});
