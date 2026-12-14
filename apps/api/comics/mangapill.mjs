import { cacheMetadata } from '../catalog/metadata.mjs';
import { decodeHtml, htmlAttribute, normalizedTitle, seriesQueries, sourceHtml, titleMatcher } from './comic-sources.mjs';
import { chapterNumberSource } from '@afterframe/shared/comic-ids';

const origin = 'https://mangapill.com';
const cdn = 'https://cdn.readdetectiveconan.com';
const minute = 60_000;
const seriesPath = /^\/manga\/([1-9]\d{0,9})\/([a-z0-9-]{1,240})$/;
const chapterPath = new RegExp(`^/chapters/([1-9]\\d{0,9})-(\\d{1,16})/([a-z0-9.-]{1,240}-chapter-(${chapterNumberSource}))$`);

function unavailable() { return new Error('MangaPill is temporarily unavailable.'); }

function search(query) {
  return cacheMetadata(`comics:pill:search:${query}`, 60 * minute, async () => {
    const html = await sourceHtml(`${origin}/search?${new URLSearchParams({ q: query, type: 'manga', status: '' })}`, 'MangaPill');
    if (!/<title>\s*Search Manga\b/i.test(html)) throw unavailable();
    const results = new Map();
    let seriesLinks = 0;
    for (const [, attributes, body] of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const path = htmlAttribute(attributes, 'href');
      const match = seriesPath.exec(path);
      if (!match) continue;
      seriesLinks++;
      const title = /<div\b[^>]*class="[^"]*\bfont-black\b[^"]*"[^>]*>([^<]+)<\/div>/i.exec(body)?.[1];
      if (title) results.set(match[1], { id: match[1], path, title: decodeHtml(title) });
    }
    if (seriesLinks && !results.size) throw unavailable();
    return [...results.values()];
  });
}

function extractDivBody(html, openTagEnd) {
  const tagPattern = /<\/?div\b[^>]*>/gi;
  tagPattern.lastIndex = openTagEnd;
  let depth = 1;
  let match;
  while ((match = tagPattern.exec(html))) {
    depth += match[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(openTagEnd, match.index);
  }
  return html.slice(openTagEnd);
}

function listing(series) {
  return cacheMetadata(`comics:pill:listing:${series.id}`, 5 * minute, async () => {
    const html = await sourceHtml(`${origin}${series.path}`, 'MangaPill');
    const title = decodeHtml(/<h1\b[^>]*>([^<]+)<\/h1>/i.exec(html)?.[1] || '');
    const format = /<label\b[^>]*>\s*Type\s*<\/label>\s*<div\b[^>]*>\s*([^<]+)<\/div>/i.exec(html)?.[1]?.trim().toLowerCase();
    const year = Number(/<label\b[^>]*>\s*Year\s*<\/label>\s*<div\b[^>]*>\s*(\d{4})\s*<\/div>/i.exec(html)?.[1]) || null;
    if (!title || !format) throw unavailable();
    const entries = new Map();
    const chapterMatch = /<div\b[^>]*\bid="chapters"[^>]*>/i.exec(html);
    if (!chapterMatch) throw unavailable();
    const chapterHtml = extractDivBody(html, chapterMatch.index + chapterMatch[0].length);
    for (const [, attributes, label] of chapterHtml.matchAll(/<a\b([^>]*)>([^<]*)<\/a>/gi)) {
      const path = htmlAttribute(attributes, 'href');
      const match = chapterPath.exec(path);
      if (!match || match[1] !== series.id) continue;
      const [, manga, id, , number] = match;
      const normalized = String(Number(number));
      const expected = new RegExp(`^Chapter\\s+${chapterNumberSource}$`, 'i');
      const text = decodeHtml(label);
      if (!expected.test(text) || Number(text.replace(/^Chapter\s+/i, '')) !== Number(number)) continue;
      // The site orders preferred uploads first; keep one edition per chapter number.
      if (!entries.has(normalized)) entries.set(normalized, {
        id: `pill-${manga}-${id}`, label: `Chapter ${normalized}`, number: normalized, title: '', language: 'en', groups: [], path,
      });
    }
    return { title, format, year, entries: [...entries.values()].sort((a, b) => Number(a.number) - Number(b.number)) };
  });
}

function findSeries(item) {
  return cacheMetadata(`comics:pill:match:${item.id}`, 12 * 60 * minute, async () => {
    const matches = titleMatcher(item);
    for (const query of seriesQueries(item)) {
      const candidates = (await search(query)).filter(entry => matches(entry.title));
      const exact = candidates.filter(entry => normalizedTitle(entry.title) === normalizedTitle(item.title));
      const eligible = exact.length ? exact : candidates;
      if (eligible.length > 3) return null;
      const checked = await Promise.allSettled(eligible.map(async series => ({ series, data: await listing(series) })));
      const matching = checked.filter(result => result.status === 'fulfilled' && result.value.data.format === 'manga'
        && matches(result.value.data.title) && (!item.year || item.year === result.value.data.year));
      if (matching.length === 1) return matching[0].value.series;
      if (matching.length > 1) return null;
      if (checked.length && checked.every(result => result.status === 'rejected')) throw checked[0].reason;
    }
    return null;
  });
}

export async function pillChapters(item) {
  if (item.format !== 'manga') return [];
  const series = await findSeries(item);
  if (!series) return [];
  const data = await listing(series);
  if (data.format !== 'manga') return [];
  return data.entries.map(({ path, ...chapter }) => chapter);
}

export async function pillPageList(item, chapterId) {
  if (item.format !== 'manga') throw new Error('MangaPill only supports manga.');
  const series = await findSeries(item);
  const chapter = series && (await listing(series)).entries.find(entry => entry.id === chapterId);
  if (!chapter) throw new Error('This MangaPill chapter is unavailable for this title.');
  return cacheMetadata(`comics:pill:pages:${chapterId}`, 10 * minute, async () => {
    const html = await sourceHtml(`${origin}${chapter.path}`, 'MangaPill');
    const pages = [];
    const [, manga, id] = chapterPath.exec(chapter.path);
    const prefix = `/file/mangap/${manga}/${id}/`;
    for (const [tag] of html.matchAll(/<img\b[^>]*>/gi)) {
      if (!htmlAttribute(tag, 'class').split(/\s+/).includes('js-page')) continue;
      const url = URL.parse(htmlAttribute(tag, 'data-src') || htmlAttribute(tag, 'src'));
      if (url?.origin !== cdn || url.username || url.password || url.search || url.hash || !url.pathname.startsWith(prefix)
        || !/^\d+\.(?:jpe?g|png|webp|avif)$/i.test(url.pathname.slice(prefix.length))) throw unavailable();
      const number = Number(/^(\d+)\./.exec(url.pathname.slice(prefix.length))[1]);
      if (number !== pages.length + 1) throw unavailable();
      pages.push(url.href);
    }
    if (!pages.length) throw unavailable();
    return pages;
  });
}
