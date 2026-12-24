import { expect, test, type Locator } from '@playwright/test';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

// A local media clock lets Chromium handle real seeking and WebVTT cue changes
// without relying on third-party streams or committing video fixtures.
function silentWav() {
  const samples = 8000 * 90;
  const data = Buffer.alloc(44 + samples, 128);
  data.write('RIFF');
  data.writeUInt32LE(samples + 36, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(8000, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples, 40);
  return data;
}

test.beforeEach(async ({ page }) => {
  await page.route('**/api/account', route => route.fulfill({ json: { account: null } }));
  await page.route('**/api/archive/phone', route => route.fulfill({ json: {
    key: 'archive-phone', title: 'A series with a particularly long title for a narrow screen', type: 'tv', year: 2020,
    episodes: [1, 2, 3].map(number => ({
      number, key: 'ep' + number, title: 'Episode ' + number, season: 1,
      media: { url: '/clock.wav', captions: '/test.vtt', segments: [{ kind: 'intro', start: 0, end: 15, autoSkip: false }] },
    })),
  } }));
  const wav = silentWav();
  await page.route('**/clock.wav', route => {
    const start = Number(route.request().headers().range?.match(/bytes=(\d+)/)?.[1] ?? 0);
    return route.fulfill({
      status: 206, contentType: 'audio/wav', body: wav.subarray(start),
      headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${wav.length - 1}/${wav.length}` },
    });
  });
  await page.route('**/test.vtt', route => route.fulfill({
    contentType: 'text/vtt',
    body: 'WEBVTT\n\n00:00.000 --> 00:15.000\nA long line of dialogue that wraps across multiple lines on a phone.\n\n' +
      '00:15.000 --> 01:20.000\nEven when the text spans four lines on a very small screen, the controls should leave enough room for every word.\n',
  }));
  await page.route('**/edition/archive-phone/watch/ep2', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'permissions-policy': 'fullscreen=()' } });
  });
  await page.goto('/edition/archive-phone/watch/ep2');
  await expect(page.getByRole('slider', { name: 'Seek' })).toBeEnabled();
  await page.locator('video').evaluate(video => video.pause());
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
});

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  expect(rect).not.toBeNull();
  return rect!;
}

test.describe('desktop theatre mode', () => {
  test.use({ hasTouch: false, isMobile: false, viewport: { width: 1919, height: 925 } });

  test('centres playback and keeps controls in view across theatre and fullscreen', async ({ page }) => {
    const video = page.locator('video');
    const original = await box(video);
    await page.locator('.af-topbar-theatre').click();
    await expect(page.locator('.af-player-page')).toHaveClass(/is-theatre/);
    for (const [width, height] of [[1919, 925], [1536, 732], [2560, 1080], [1280, 960], [1280, 480]]) {
      await page.setViewportSize({ width, height });
      const frame = await box(video);
      const play = await box(page.locator('.af-pause-center-play'));
      const controls = await box(page.locator('.af-player-controls'));
      expect(frame.width).toBe(width);
      expect(frame.height).toBeCloseTo(Math.min(width * 9 / 16, height - frame.y - 1), 0);
      await expect(video).toHaveCSS('object-fit', 'contain');
      expect(Math.abs(play.x + play.width / 2 - width / 2)).toBeLessThan(1);
      expect(Math.abs(controls.x + controls.width / 2 - width / 2)).toBeLessThan(1);
      expect(controls.y + controls.height).toBeLessThanOrEqual(height);
      expect(frame.y + frame.height).toBeLessThanOrEqual(height);
    }
    await page.setViewportSize({ width: 1919, height: 925 });
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await expect(page.locator('.af-watch-stage')).toHaveClass(/is-window-fullscreen/);
    expect(await box(video)).toEqual({ x: 0, y: 0, width: 1919, height: 925 });
    await page.keyboard.press('Escape');
    await expect(page.locator('.af-watch-stage')).not.toHaveClass(/is-window-fullscreen/);
    await page.locator('.af-topbar-theatre').click();
    expect(await box(video)).toEqual(original);
  });
});

test('phone player keeps navigation, undo, subtitles and seek targets separate', async ({ page }) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const transport = page.getByRole('region', { name: 'Touch playback controls' });
  await expect(transport.getByRole('button', { name: 'Previous episode', exact: true })).toBeVisible();
  await expect(transport.getByRole('button', { name: 'Next episode', exact: true })).toBeVisible();
  await button('More player options').tap();
  const options = page.getByRole('dialog', { name: 'Player options' });
  await expect(options.getByRole('button', { name: 'Previous episode', exact: true })).toBeVisible();
  await expect(options.getByRole('button', { name: 'Next episode', exact: true })).toBeVisible();
  await button('Watch Party').tap();
  await button('Close Watch Party').tap();
  await button('Subtitles').tap();
  await button('English (auto-generated)').tap();
  await button('Close subtitles').tap();
  const caption = page.locator('.af-player-caption');
  await expect(caption).toContainText('A long line');
  await button('Skip intro').tap();
  await expect(button('Undo')).toBeVisible();
  await expect(caption).toHaveText(/^(Even when)/);
  for (const [width, height] of [[320, 640], [360, 800], [390, 844], [844, 390]]) {
    await page.setViewportSize({ width, height });
    const title = await box(page.locator('.af-player-topbar-back'));
    const episodes = await box(button('Episodes'));
    expect(title.x + title.width).toBeLessThanOrEqual(episodes.x);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const video = await box(page.locator('video'));
    const undo = await box(button('Undo'));
    const play = await box(button('Play'));
    const cue = await box(caption);
    const seek = await box(page.getByRole('slider', { name: 'Seek' }));
    expect(Math.abs(play.x + play.width / 2 - video.x - video.width / 2)).toBeLessThan(1);
    expect(undo.height).toBeGreaterThanOrEqual(44);
    expect(undo.x + undo.width / 2).toBeGreaterThan(video.x + video.width / 2);
    expect(play.y + play.height).toBeLessThanOrEqual(cue.y);
    expect(cue.y + cue.height).toBeLessThanOrEqual(undo.y);
    expect(undo.y + undo.height).toBeLessThanOrEqual(seek.y + seek.height / 2);
    expect(seek.height).toBeGreaterThanOrEqual(44);
    expect(seek.y + seek.height + 44).toBeLessThanOrEqual(video.y + video.height);
  }
});

test('fallback fullscreen keeps background actions inert through sheet navigation', async ({ page }) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('Fullscreen').tap();
  await expect(page.locator('.af-watch-body')).toHaveAttribute('inert', '');
  await button('Playback settings').tap();
  await button('Close playback settings').tap();
  await button('Exit fullscreen').focus();
  await page.keyboard.press('Tab');
  await expect(page.locator('.af-watch-body :focus')).toHaveCount(0);
  await button('Exit fullscreen').tap();
  await expect(page.locator('.af-watch-body')).not.toHaveAttribute('inert', '');
  await expect(button('Mark watched')).toBeVisible();
});
