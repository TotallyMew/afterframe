import { cacheMetadata } from '../catalog/metadata.mjs';
import { normalizedTitle, seriesQueries, sourceJson, titleMatcher } from './comic-sources.mjs';

const origin = 'https://atsu.moe';
const cdn = 'https://cdn.atsu.moe';
const minute = 60_000;
const identifier = /^[A-Za-z0-9_-]{1,64}$/;
const chapterIdPattern = /^atsu-([A-Za-z0-9_-]{1,64})~(\d{1,5}(?:\.\d{1,4})?)$/;
const formats = new Map([['manga', 'manga'], ['manwha', 'manhwa'], ['manhwa', 'manhwa'], ['manhua', 'manhua']]);

function unavailable() { return new Error('Atsumaru is temporarily unavailable.'); }

function json(url) { return sourceJson(url, 'Atsumaru', `${origin}/`); }

function search(query) {
  return cacheMetadata(`comics:atsu:search:${query}`, 60 * minute, async () => {
    const params = new URLSearchParams({ q: query, query_by: 'title,englishTitle,otherNames', per_page: '40' });
    const result = await json(`${origin}/collections/manga/documents/search?${params}`);
    if (!Array.isArray(result?.hits)) throw unavailable();
    return result.hits.map(hit => hit?.document).filter(entry => entry && typeof entry.id === 'string' && identifier.test(entry.id)
      && typeof entry.title === 'string' && entry.medium === 'Comic' && !entry.hidden && !entry.isAdult
      && (!entry.mbContentRating || ['safe', 'suggestive'].includes(entry.mbContentRating.toLowerCase())))
      .map(entry => ({
        id: entry.id, title: entry.title, format: formats.get(entry.type?.toLowerCase()),
        year: Number(entry.releaseYear || entry.year) || null,
        aliases: [entry.englishTitle, ...(Array.isArray(entry.otherNames) ? entry.otherNames : [])].filter(value => typeof value === 'string'),
      }));
  });
}

function findSeries(item) {
  return cacheMetadata(`comics:atsu:match:${item.id}`, 12 * 60 * minute, async () => {
    const matches = titleMatcher(item);
    for (const query of seriesQueries(item)) {
      const candidates = (await search(query)).filter(entry => entry.format === item.format
        && (!item.year || entry.year === item.year)
        && (matches(entry.title) || (!/\b(?:colou?r(?:ed|ized)?|novel|volume)\b/i.test(entry.title) && entry.aliases.some(matches))));
      const exact = candidates.filter(entry => normalizedTitle(entry.title) === normalizedTitle(item.title));
      const eligible = [...new Map((exact.length ? exact : candidates).map(entry => [entry.id, entry])).values()];
      if (eligible.length === 1) return eligible[0];
      if (eligible.length > 1) return null;
    }
    return null;
  });
}

function selectEditions(rows, series) {
  const validShape = rows.filter(row => row && typeof row.id === 'string' && identifier.test(row.id)
    && typeof row.scanlationMangaId === 'string' && identifier.test(row.scanlationMangaId)
    && /^(?:\d{1,5})(?:\.\d{1,4})?$/.test(String(row.number)) && Number.isFinite(Number(row.number)));
  if (rows.length && !validShape.length) throw unavailable();
  const eligible = validShape.filter(row => Number.isInteger(row.pageCount) && row.pageCount > 0
    && (!row.language || row.language === 'en') && (!row.translatedLanguage || row.translatedLanguage === 'en'));
  const groups = new Map();
  for (const row of eligible) {
    if (!groups.has(row.scanlationMangaId)) groups.set(row.scanlationMangaId, { numbers: new Set(), official: new Set() });
    const group = groups.get(row.scanlationMangaId);
    group.numbers.add(Number(row.number));
    if (row.official === true) group.official.add(Number(row.number));
  }
  const ranking = [...groups].sort(([idA, a], [idB, b]) => b.official.size - a.official.size
    || b.numbers.size - a.numbers.size || idA.localeCompare(idB)).map(([id]) => id);
  const editions = new Map();
  const ordered = [...eligible].sort((a, b) => Number(b.official === true) - Number(a.official === true)
    || ranking.indexOf(a.scanlationMangaId) - ranking.indexOf(b.scanlationMangaId)
    || (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0) || a.id.localeCompare(b.id));
  for (const row of ordered) {
    const number = String(Number(row.number));
    if (editions.has(number)) continue;
    const date = Number(row.createdAt);
    const releasedAt = Number.isFinite(date) && date > 0 && !Number.isNaN(new Date(date).getTime()) ? new Date(date).toISOString() : undefined;
    const title = typeof row.title === 'string' && !/^(?:chapter\s*)?\d+(?:\.\d+)?$/i.test(row.title.trim()) ? row.title.trim() : '';
    editions.set(number, {
      // Public IDs follow the chapter number, so changing uploads preserves links and read history.
      id: `atsu-${series}~${number}`, upstreamId: row.id, label: `Chapter ${number}`, number, title, language: 'en', pageCount: row.pageCount,
      groups: row.official === true ? [{ id: row.scanlationMangaId, name: 'Official' }] : [],
      ...(releasedAt ? { releasedAt } : {}),
    });
  }
  return [...editions.values()].sort((a, b) => Number(a.number) - Number(b.number));
}

function chapterListing(series) {
  return cacheMetadata(`comics:atsu:chapters:${series.id}`, 5 * minute, async () => {
    const result = await json(`${origin}/api/manga/allChapters?${new URLSearchParams({ mangaId: series.id })}`);
    if (!Array.isArray(result?.chapters)) throw unavailable();
    return selectEditions(result.chapters, series.id);
  });
}

export async function atsuChapters(item) {
  if (!['manga', 'manhwa', 'manhua'].includes(item.format)) return [];
  const series = await findSeries(item);
  return series ? (await chapterListing(series)).map(({ upstreamId, ...chapter }) => chapter) : [];
}

export async function atsuPageList(item, chapterId) {
  const match = chapterIdPattern.exec(chapterId);
  const series = match && await findSeries(item);
  const chapter = series && series.id === match[1] && (await chapterListing(series)).find(entry => entry.id === chapterId);
  if (!chapter) throw new Error('This Atsumaru chapter is unavailable for this title.');
  const id = chapter.upstreamId;
  return cacheMetadata(`comics:atsu:pages:${series.id}:${id}`, 10 * minute, async () => {
    const params = new URLSearchParams({ mangaId: series.id, chapterId: id });
    const result = await json(`${origin}/api/read/chapter?${params}`);
    const entry = result?.readChapter;
    if (entry?.id !== id || Number(entry.number) !== Number(chapter.number) || (entry.language && entry.language !== 'en')
      || (entry.translatedLanguage && entry.translatedLanguage !== 'en') || !Array.isArray(entry.pages)
      || entry.pages.length !== chapter.pageCount) throw unavailable();
    const pages = [...entry.pages].sort((a, b) => a?.number - b?.number);
    const start = pages[0]?.number;
    if (start !== 0 && start !== 1) throw unavailable();
    return pages.map((page, index) => {
      const url = typeof page?.image === 'string' ? URL.parse(page.image, cdn) : null;
      const prefix = `/static/pages/${series.id}/${id}/`;
      if (!Number.isInteger(page?.number) || page.number !== start + index || url?.origin !== cdn
        || url.username || url.password || url.search || url.hash || !url.pathname.startsWith(prefix)
        || !/^\d+\.(?:webp|jpe?g|png|avif)$/i.test(url.pathname.slice(prefix.length))) throw unavailable();
      if (Number(url.pathname.slice(prefix.length).split('.')[0]) !== page.number) throw unavailable();
      return url.href;
    });
  });
}
