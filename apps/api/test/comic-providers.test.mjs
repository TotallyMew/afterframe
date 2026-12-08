import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atsuChapters, atsuPageList } from '../comics/atsumaru.mjs';
import { pillChapters, pillPageList } from '../comics/mangapill.mjs';
import { comicPageResponse, comicsApi } from '../comics/comics.mjs';
import { comicChapterIdPattern } from '@afterframe/shared/comic-ids';
import { comicEditionCredit } from '@afterframe/shared/comic-display';
import { isPersistableMetadataKey } from '../catalog/metadata.mjs';

const item = (id, format = 'manga') => ({ id, title: `Fixture Manga ${id}`, aliases: [`Fixture Manga ${id}`], romanized: [], format, year: 2000 });
const document = (id, extra = {}) => ({ id, title: 'Fixture Manga', medium: 'Comic', type: 'Manga', releaseYear: 2000, isAdult: false, ...extra });
const upload = (id, number, group = 'MainGroup', extra = {}) => ({ id, number, scanlationMangaId: group, pageCount: 2, title: `Chapter ${number}`, ...extra });
const pages = (series, chapter) => [1, 0].map(number => ({ number, image: `/static/pages/${series}/${chapter}/${number}.webp` }));
const html = body => new Response(body, { headers: { 'content-type': 'text/html' } });
const pillSearch = (id = '321', title = 'Fixture Manga') => `<title>Search Manga - Mangapill</title><a href="/manga/${id}/fixture"><div class="font-black line-clamp-2">${title}</div></a>`;
const pillListing = (id = '321', type = 'manga', title = 'Fixture Manga') => `<h1>${title}</h1><label>Type</label><div>${type}</div><label>Year</label><div>2000</div>
  <div id="chapters"><a href="/chapters/${id}-1500/fixture-chapter-1.5">Chapter 1.5</a>
  <a href="/chapters/999-1000/other-chapter-1">Chapter 1</a>
  <a href="/chapters/${id}-1000/fixture-chapter-1">Chapter 1</a>
  <a href="/chapters/${id}-1000/fixture-chapter-1">Chapter 1</a></div>`;
const pillReader = (id = '321') => `<img src="https://cdn.readdetectiveconan.com/cover.jpg">
  <img class="js-page" data-src="https://cdn.readdetectiveconan.com/file/mangap/${id}/1000/1.jpg">
  <img class="js-page" data-src="https://cdn.readdetectiveconan.com/file/mangap/${id}/1000/2.jpg">`;

test('Atsumaru matches the comic format and selects stable, consistent English editions', async t => {
  const series = 'CaseSeriesA';
  const fixture = item('atsu-editions', 'manhwa');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.Referer, 'https://atsu.moe/');
    if (url.pathname.endsWith('/search')) return Response.json({ hits: [
      { document: document('Novel', { medium: 'Novel' }) },
      { document: document('WrongFormat') },
      { document: document('Color', { type: 'Manwha', title: 'Fixture Manga (Color)', otherNames: ['Fixture Manga'] }) },
      { document: document(series, { type: 'Manwha' }) },
    ].map(({ document }) => ({ document: { ...document, title: document.title.replace('Fixture Manga', fixture.title) } })) });
    if (url.pathname.endsWith('/allChapters')) {
      assert.equal(url.searchParams.get('mangaId'), series);
      return Response.json({ chapters: [
        upload('OldOfficial', 1, 'OfficialGroup', { official: true, createdAt: 1000 }),
        upload('NewOfficial', 1, 'OfficialGroup', { official: true, createdAt: 2000 }),
        upload('MainOne', 1), upload('MainTwo', 2), upload('MainThree', 3), upload('MainFraction', 2.5), upload('MainZero', 0),
        upload('OtherTwo', 2, 'OtherGroup', { createdAt: 9999 }),
        upload('Spanish', 99, 'MainGroup', { language: 'es' }),
        { number: 100, pageCount: 2 },
      ] });
    }
    assert.equal(url.pathname, '/api/read/chapter');
    assert.equal(url.searchParams.get('mangaId'), series);
    assert.equal(url.searchParams.get('chapterId'), 'NewOfficial');
    return Response.json({ readChapter: { id: 'NewOfficial', number: 1, pages: pages(series, 'NewOfficial') } });
  });
  const chapters = await atsuChapters(fixture);
  assert.deepEqual(chapters.map(chapter => chapter.number), ['0', '1', '2', '2.5', '3']);
  assert.equal(chapters[1].id, `atsu-${series}~1`);
  assert.equal(chapters[1].upstreamId, undefined);
  assert.equal(chapters[1].title, '');
  assert.equal(comicEditionCredit(chapters[1]), 'Atsumaru · Official');
  assert.ok(chapters.every(chapter => chapter.language === 'en' && comicChapterIdPattern.test(chapter.id)));
  assert.deepEqual(await atsuPageList(fixture, chapters[1].id), [
    `https://cdn.atsu.moe/static/pages/${series}/NewOfficial/0.webp`,
    `https://cdn.atsu.moe/static/pages/${series}/NewOfficial/1.webp`,
  ]);
});

test('Atsumaru refuses ambiguous titles, novels, adult titles, colored variants, and wrong years', async t => {
  let hits = [];
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.pathname.endsWith('/search'));
    return Response.json({ hits });
  });
  for (const [index, entries] of [
    [document('DuplicateA'), document('DuplicateB')],
    [document('Novel', { medium: 'Novel' })],
    [document('Adult', { isAdult: true })],
    [document('Color', { title: 'Fixture Manga (Color)', otherNames: ['Fixture Manga'] })],
    [document('WrongYear', { releaseYear: 2001 })],
  ].entries()) {
    const fixture = item(`atsu-no-match-${index}`);
    hits = entries.map(document => ({ document: {
      ...document, title: document.title.replace('Fixture Manga', fixture.title), otherNames: [fixture.title],
    } }));
    assert.deepEqual(await atsuChapters(fixture), []);
  }
  const before = fetch.mock.callCount();
  assert.deepEqual(await atsuChapters(item('atsu-comic', 'comic')), []);
  assert.equal(fetch.mock.callCount(), before);
  await assert.rejects(atsuPageList(item('invalid'), 'atsu-../../bad'), /unavailable/);
});

test('Atsumaru rejects incomplete, foreign-host, foreign-chapter, and non-English reader manifests', async t => {
  let series;
  let reader;
  let fixture;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('/search')) return Response.json({ hits: [{ document: document(series, { title: fixture.title }) }] });
    if (url.pathname.endsWith('/allChapters')) return Response.json({ chapters: [upload('ChapterA', 1)] });
    return Response.json({ readChapter: reader });
  });
  for (let index = 0; index < 6; index++) {
    series = `InvalidPages${index}`;
    fixture = item(`atsu-invalid-${index}`);
    reader = { id: 'ChapterA', number: 1, pages: pages(series, 'ChapterA') };
    if (index === 0) reader.pages.pop();
    if (index === 1) reader.pages[0].image = 'https://untrusted.example/page.webp';
    if (index === 2) reader.pages[0].image = `/static/pages/${series}/OtherChapter/1.webp`;
    if (index === 3) reader.pages[0].number = 3;
    if (index === 4) reader.language = 'es';
    if (index === 5) reader.pages[0].image = reader.pages[1].image;
    await assert.rejects(atsuPageList(fixture, `atsu-${series}~1`), /unavailable/);
  }
});

test('Atsumaru reports schema failures and does not cache them as missing chapters', async t => {
  let broken = true;
  const fixture = item('atsu-retry');
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('/search')) return Response.json({ hits: [{ document: document('RetrySeries', { title: fixture.title }) }] });
    return Response.json(broken ? { unexpected: [] } : { chapters: [upload('RetryChapter', 1)] });
  });
  await assert.rejects(atsuChapters(fixture), /unavailable/);
  broken = false;
  assert.equal((await atsuChapters(fixture)).length, 1);
});

test('Atsumaru preserves chapter links when its selected upload is replaced', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const fixture = item('atsu-replacement');
  let upstreamId = 'OriginalUpload';
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('/search')) return Response.json({ hits: [{ document: document('StableSeries', { title: fixture.title }) }] });
    if (url.pathname.endsWith('/allChapters')) return Response.json({ chapters: [upload(upstreamId, 1)] });
    return Response.json({ readChapter: { id: upstreamId, number: 1, pages: pages('StableSeries', upstreamId) } });
  });
  const before = (await atsuChapters(fixture))[0];
  assert.match((await atsuPageList(fixture, before.id))[0], /OriginalUpload/);
  upstreamId = 'ReplacementUpload';
  t.mock.timers.tick(5 * 60_000 + 1);
  const after = (await atsuChapters(fixture))[0];
  assert.equal(after.id, before.id);
  assert.match((await atsuPageList(fixture, before.id))[0], /ReplacementUpload/);
});

test('MangaPill validates series metadata, chapter ownership, ordering, and reader-only images', async t => {
  const fixture = item('pill-fixture');
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === '/search') {
      assert.equal(url.searchParams.get('type'), 'manga');
      return html(pillSearch('321', fixture.title));
    }
    if (url.pathname.startsWith('/manga/')) return html(pillListing('321', 'manga', fixture.title));
    assert.equal(url.pathname, '/chapters/321-1000/fixture-chapter-1');
    return html(pillReader());
  });
  const chapters = await pillChapters(fixture);
  assert.deepEqual(chapters.map(chapter => chapter.number), ['1', '1.5']);
  assert.ok(chapters.every(chapter => chapter.language === 'en' && comicChapterIdPattern.test(chapter.id)));
  assert.equal(comicEditionCredit(chapters[0]), 'MangaPill');
  assert.deepEqual(await pillPageList(fixture, 'pill-321-1000'), [
    'https://cdn.readdetectiveconan.com/file/mangap/321/1000/1.jpg',
    'https://cdn.readdetectiveconan.com/file/mangap/321/1000/2.jpg',
  ]);
  await assert.rejects(pillPageList(fixture, 'pill-999-1000'), /unavailable/);
});

test('MangaPill skips manhwa and rejects novel listings and malformed search responses', async t => {
  let broken = false;
  const fixture = item('pill-novel');
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === '/search') return html(broken ? '<title>Challenge</title>' : pillSearch('322', fixture.title));
    return html(pillListing('322', 'novel', fixture.title));
  });
  assert.deepEqual(await pillChapters(item('pill-manhwa', 'manhwa')), []);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await pillChapters(fixture), []);
  broken = true;
  const unmatched = { ...item('pill-broken'), title: 'Another Query', aliases: [] };
  await assert.rejects(pillChapters(unmatched), /unavailable/);
});

test('MangaPill rejects foreign image hosts, another chapter directory, and missing pages', async t => {
  let series;
  let imageMarkup;
  let fixture;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === '/search') return html(pillSearch(series, fixture.title));
    if (url.pathname.startsWith('/manga/')) return html(pillListing(series, 'manga', fixture.title));
    return html(imageMarkup);
  });
  for (let index = 0; index < 3; index++) {
    series = String(400 + index);
    fixture = item(`pill-pages-${index}`);
    const url = index === 0 ? 'https://untrusted.example/1.jpg'
      : `https://cdn.readdetectiveconan.com/file/mangap/${series}/${index === 1 ? '9999' : '1000'}/${index === 2 ? 2 : 1}.jpg`;
    imageMarkup = `<img class="js-page" data-src="${url}">`;
    await assert.rejects(pillPageList(fixture, `pill-${series}-1000`), /unavailable/);
  }
});

test('API and image proxy preserve Atsumaru IDs, enforce title ownership, and supply trusted MangaPill headers', async t => {
  const id = '00000000-0000-0000-0000-000000009000';
  const seenImages = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.hostname === 'api.mangadex.org') {
      if (url.pathname.endsWith('/feed')) return Response.json({ result: 'ok', data: [], total: 0 });
      return Response.json({ result: 'ok', data: {
        id, attributes: { title: { en: 'API Fixture Manga' }, originalLanguage: 'ja', contentRating: 'safe', year: 2000 }, relationships: [],
      } });
    }
    if (url.hostname === 'atsu.moe') {
      if (url.pathname.endsWith('/search')) return Response.json({ hits: [{ document: document('MixedCaseApi', { title: 'API Fixture Manga' }) }] });
      if (url.pathname.endsWith('/allChapters')) return Response.json({ chapters: [upload('MixedRawId', 1)] });
      assert.equal(url.searchParams.get('mangaId'), 'MixedCaseApi');
      assert.equal(url.searchParams.get('chapterId'), 'MixedRawId');
      return Response.json({ readChapter: { id: 'MixedRawId', number: 1, pages: pages('MixedCaseApi', 'MixedRawId') } });
    }
    if (url.hostname === 'mangapill.com') {
      if (url.pathname === '/search') return html(pillSearch('500', 'API Fixture Manga'));
      if (url.pathname.startsWith('/manga/')) return html(pillListing('500', 'manga', 'API Fixture Manga'));
      return html(pillReader('500'));
    }
    if (['cdn.atsu.moe', 'cdn.readdetectiveconan.com'].includes(url.hostname)) {
      seenImages.push(url.href);
      assert.equal(init.headers.Referer, url.hostname === 'cdn.readdetectiveconan.com' ? 'https://mangapill.com/' : undefined);
      return new Response('page', { headers: { 'content-type': 'image/webp' } });
    }
    return html('Unavailable');
  });
  const list = await comicsApi(`/api/comics/${id}/chapters`, new URLSearchParams({ all: '1' }));
  assert.equal(list.status, 200);
  assert.equal(list.body.totalChapters, 2);
  for (const chapterId of ['atsu-MixedCaseApi~1', 'pill-500-1000']) {
    const response = await comicsApi(`/api/comics/${id}/chapters/${chapterId}`, new URLSearchParams());
    assert.equal(response.status, 200);
    assert.equal(response.body.chapter.id, chapterId);
    assert.equal(response.body.chapter.language, 'en');
    const image = await comicPageResponse(response.body.pages[0], new AbortController().signal);
    assert.equal(image.status, 200);
    assert.equal(await image.text(), 'page');
  }
  assert.equal(seenImages.length, 2);
  assert.equal((await comicsApi(`/api/comics/${id}/chapters/atsu-mixedcaseapi~1`, new URLSearchParams())).status, 404);
  assert.equal((await comicsApi(`/api/comics/${id}/chapters/pill-999-1000`, new URLSearchParams())).status, 404);
  assert.ok(isPersistableMetadataKey('comics:atsu:chapters:MixedCaseApi'));
  assert.ok(isPersistableMetadataKey('comics:pill:listing:500'));
  assert.equal(comicChapterIdPattern.test('atsu-Series~../1'), false);
  assert.equal(comicChapterIdPattern.test('pill-500-1000?url=https://evil.example'), false);
});
