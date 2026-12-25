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

test.describe('landscape phone layouts', () => {
  test('search modal results remain readable and header controls stay touch-sized at 780x360 and 844x390', async ({ page }) => {
    const sampleResults = Array.from({ length: 6 }, (_, i) => ({
      id: 200 + i,
      media_type: 'tv',
      name: `Midnight Express ${i + 1}`,
      title: `Midnight Express ${i + 1}`,
      first_air_date: '2024-05-01',
      overview: 'Atmospheric series.',
    }));
    await page.route('**/api/search**', route => route.fulfill({ json: { results: sampleResults, page: 1, total_pages: 1, total_results: 6 } }));
    await page.route('**/api/account', route => route.fulfill({ json: { account: { id: 1, username: 'reader', displayName: 'Reader' }, library: {} } }));

    for (const vp of [{ width: 780, height: 360 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(vp);
      await page.goto('/');
      await expect(page.locator('.af-mobile-nav')).toBeHidden();
      const headerButtons = page.locator('.af-header .af-tools button:visible, .af-header .af-tools a:visible');
      expect(await headerButtons.evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().height >= 42))).toBe(true);

      await page.evaluate(() => window.dispatchEvent(new Event('afterframe-open-search')));
      const modal = page.locator('.af-search-modal');
      await expect(modal).toBeVisible();
      await modal.locator('input').fill('Midnight');
      const firstResult = modal.locator('.af-search-result').first();
      await expect(firstResult).toBeVisible();
      const box = await modal.evaluate(el => ({
        scrollH: el.scrollHeight,
        clientH: el.clientHeight,
        overflowY: getComputedStyle(el).overflowY,
      }));
      expect(box.overflowY).toBe('auto');
      expect(await firstResult.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(40);
      await page.keyboard.press('Escape');
    }
  });

  test('library card menu and filter popover clamp inside landscape phone viewport', async ({ page }) => {
    const now = Date.now();
    const item = { id: 120, type: 'tv', key: 'tv-120', title, watchStatus: 'watching' };
    const library = {
      saved: { 'tv-120': { ...item, added: now } },
      ratings: { 'tv-120': { item, score: 9, scale: 10, updated: now } },
      folders: {
        f1: { id: 'f1', name: 'Favorites', color: 'ember', items: ['tv-120'], created: now, updated: now },
        f2: { id: 'f2', name: 'Rewatch', color: 'sage', items: [], created: now, updated: now },
      },
    };
    await page.route('**/api/account', route => route.fulfill({ json: { account: { id: 1, username: 'reader' }, library } }));
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/watchlist');

    const moreBtn = page.locator('.af-card-more').first();
    await expect(moreBtn).toBeVisible();
    await moreBtn.click();
    const cardMenu = page.locator('.af-popover-popup.af-card-menu');
    await expect(cardMenu).toBeVisible();
    const menuRect = await cardMenu.evaluate(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, overflowY: getComputedStyle(el).overflowY };
    });
    expect(menuRect.top).toBeGreaterThanOrEqual(-1);
    expect(menuRect.bottom).toBeLessThanOrEqual(391);
    expect(menuRect.overflowY).toBe('auto');
    await page.keyboard.press('Escape');

    const filterBtn = page.locator('.af-more-filters-trigger').first();
    await filterBtn.click();
    const filterPopover = page.locator('.af-popover-popup.af-filter-popover');
    await expect(filterPopover).toBeVisible();
    const filterRect = await filterPopover.evaluate(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, overflowY: getComputedStyle(el).overflowY };
    });
    expect(filterRect.top).toBeGreaterThanOrEqual(-1);
    expect(filterRect.bottom).toBeLessThanOrEqual(391);
    expect(filterRect.overflowY).toBe('auto');
  });

  test('trailer modal keeps close button on one row and fits inside landscape viewport', async ({ page }) => {
    await page.route('**/api/tv/120', route => route.fulfill({ json: {
      id: 120, media_type: 'tv', type: 'tv', name: title, title,
      first_air_date: '2024-05-12', overview: 'Synopsis',
      videos: { results: [{ id: 'v1', key: 'dQw4w9WgXcQ', name: 'Trailer', site: 'YouTube', type: 'Trailer', official: true }] },
      seasons: [{ season_number: 1, name: 'Season 1', episode_count: 1 }],
    } }));
    await page.route('**/api/tv/120/season/1', route => route.fulfill({ json: { episodes: [] } }));
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/tv/120');
    await page.locator('.af-trailer-btn').click();
    const modal = page.locator('.af-trailer-modal');
    await expect(modal).toBeVisible();
    const check = await modal.evaluate(el => {
      const head = el.querySelector('.af-trailer-head')!;
      const titleRect = head.querySelector('h2, [data-title]')!.getBoundingClientRect();
      const closeRect = head.querySelector('button')!.getBoundingClientRect();
      const frameRect = el.querySelector('.af-trailer-frame')!.getBoundingClientRect();
      const modalRect = el.getBoundingClientRect();
      return {
        sameRow: Math.abs((titleRect.top + titleRect.height / 2) - (closeRect.top + closeRect.height / 2)) < 12,
        frameBottom: frameRect.bottom,
        modalBottom: modalRect.bottom,
        vh: window.innerHeight,
      };
    });
    expect(check.sameRow).toBe(true);
    expect(check.modalBottom).toBeLessThanOrEqual(check.vh + 1);
    expect(check.frameBottom).toBeLessThanOrEqual(check.vh + 1);
  });

  test('comic reader floating HUD capsules do not overlap at 568x320', async ({ page }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    await page.goto(`/comic/${comicId}/read/00000000-0000-4000-8000-000000000011`);
    await page.waitForSelector('.af-reader-shell');
    const hidden = await page.locator('.af-reader-shell.is-hud-hidden').count();
    if (hidden) await page.locator('.af-reader-stage').tap({ position: { x: 284, y: 160 } });
    const floats = await page.evaluate(() => {
      const rect = (sel: string) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      };
      return {
        chapter: rect('.af-reader-float-chapter'),
        dock: rect('.af-reader-dock'),
        bottom: rect('.af-reader-float-bottom'),
      };
    });
    expect(floats.chapter).not.toBeNull();
    expect(floats.dock).not.toBeNull();
    expect(floats.bottom).not.toBeNull();
    expect(floats.dock!.top).toBeGreaterThanOrEqual(floats.chapter!.bottom - 1);
    expect(floats.dock!.bottom).toBeLessThanOrEqual(floats.bottom!.top + 1);
  });

  test('minimised player aligns surrounding content, styles folder picker, avoids scroll jumps, and keeps watch party chat usable', async ({ page }) => {
    const now = Date.now();
    const samples = 8000 * 30;
    const wav = Buffer.alloc(44 + samples, 128);
    wav.write('RIFF'); wav.writeUInt32LE(samples + 36, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32);
    wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(samples, 40);

    await page.route('**/clock.wav', route => route.fulfill({
      status: 206, contentType: 'audio/wav', body: wav,
      headers: { 'accept-ranges': 'bytes', 'content-range': `bytes 0-${wav.length - 1}/${wav.length}` },
    }));
    await page.route('**/test.vtt', route => route.fulfill({ contentType: 'text/vtt', body: 'WEBVTT\n\n00:00.000 --> 00:15.000\nLine one.\n' }));
    await page.route('**/api/account', route => route.fulfill({ json: {
      account: { id: 1, username: 'reader', displayName: 'Reader' },
      library: {
        folders: { f1: { id: 'f1', name: 'Favorites', color: 'ember', items: [], created: now, updated: now } },
        saved: {}, watched: {}, ratings: {}, progress: {}, reading: {}, history: {},
      },
    } }));
    await page.route('**/api/archive/phone', route => route.fulfill({ json: {
      key: 'archive-phone', title, type: 'tv', year: 2020,
      episodes: [1, 2].map(n => ({ number: n, key: `ep${n}`, title: `Episode ${n}`, season: 1, duration: 24, media: { url: '/clock.wav', captions: '/test.vtt', segments: [] } })),
    } }));
    await page.route('**/api/party**', route => route.fulfill({ json: {
      code: 'ABC123', memberId: 'a', memberToken: 'tok',
      room: { code: 'ABC123', hostId: 'a', hostOnly: true, playback: { path: '/edition/archive-phone/watch/ep1', title, time: 0, paused: true }, messages: [], members: [{ id: 'a', name: 'Reader', isHost: true }] },
    } }));

    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/edition/archive-phone/watch/ep1');
    await expect(page.locator('.af-video-box')).toBeVisible();
    await page.locator('video').evaluate(v => v.pause());

    const widths = await page.evaluate(() => ({
      topbarW: Math.round(document.querySelector('.af-player-topbar')!.getBoundingClientRect().width),
      bodyW: Math.round(document.querySelector('.af-watch-body')!.getBoundingClientRect().width),
      actionHeights: [...document.querySelectorAll('.af-now-playing-actions button, .af-now-playing-actions .af-select-trigger')].map(el => el.getBoundingClientRect().height),
    }));
    expect(Math.abs(widths.bodyW - widths.topbarW)).toBeLessThanOrEqual(2);
    expect(widths.actionHeights.every(h => h >= 42)).toBe(true);

    // FolderPickerPopover must have real library.css styling on a fresh player load
    const folderTrigger = page.locator('.af-now-playing-actions .af-folder-trigger');
    await folderTrigger.scrollIntoViewIfNeeded();
    await folderTrigger.click();
    const swatchSize = await page.locator('.af-folder-swatch').first().evaluate(el => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height };
    });
    expect(swatchSize.w).toBeGreaterThanOrEqual(16);
    expect(swatchSize.h).toBeGreaterThanOrEqual(16);
    await page.keyboard.press('Escape');

    // Closing Subtitles sheet at 667x375 must not scroll the video off-screen
    await page.setViewportSize({ width: 667, height: 375 });
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.getByRole('button', { name: 'Subtitles', exact: true }).tap();
    await page.getByRole('button', { name: 'Close subtitles', exact: true }).tap();
    const videoTop = await page.locator('.af-video-box').evaluate(el => el.getBoundingClientRect().top);
    expect(videoTop).toBeGreaterThanOrEqual(0);

    // Starting Watch Party keeps chat input reachable inside panel and does not focus .af-skip
    await page.setViewportSize({ width: 844, height: 390 });
    await page.getByRole('button', { name: 'More player options', exact: true }).click();
    await page.getByRole('button', { name: 'Watch Party' }).click();
    await page.getByRole('button', { name: 'Start a new Watch Party' }).click();
    const panel = page.locator('.af-party-panel');
    await expect(panel).toBeVisible();
    const partyCheck = await panel.evaluate(el => {
      const pr = el.getBoundingClientRect();
      const input = el.querySelector('.af-party-chat-form input')!.getBoundingClientRect();
      const skipFocused = document.activeElement?.classList.contains('af-skip') ?? false;
      return { inputBottom: input.bottom, panelBottom: pr.bottom, skipFocused };
    });
    expect(partyCheck.skipFocused).toBe(false);
    expect(partyCheck.inputBottom).toBeLessThanOrEqual(partyCheck.panelBottom + 1);
  });
});
