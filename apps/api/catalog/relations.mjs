import { isAnimeTitle } from '@afterframe/shared/discover';
import { fetchWithRetry, readJsonWithLimit } from '../http-client.mjs';
import { cacheMetadata } from './metadata.mjs';
import { animeCatalogTitles } from './anime.mjs';

const anilistEndpoint = 'https://graphql.anilist.co';
const mangadexApi = 'https://api.mangadex.org';

const relationQuery = `query($search: String, $type: MediaType) {
  Page(page: 1, perPage: 6) {
    media(search: $search, type: $type, isAdult: false) {
      id
      idMal
      type
      format
      episodes
      chapters
      volumes
      status
      startDate { year }
      title { romaji english }
      relations {
        edges {
          relationType(version: 2)
          node {
            id
            idMal
            type
            format
            status
            episodes
            chapters
            volumes
            startDate { year }
            title { romaji english }
            coverImage { large }
            siteUrl
          }
        }
      }
    }
  }
}`;

function normalizeCompare(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

async function queryAniListRelations(searchTitle, mediaType = 'ANIME', expectedYear = null) {
  if (!searchTitle) return null;
  const response = await fetchWithRetry(anilistEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query: relationQuery, variables: { search: searchTitle, type: mediaType } }),
  }, { timeoutMs: 8000, retries: 0, hostKey: 'anilist' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('AniList relations are temporarily unavailable.');
  }
  const payload = await readJsonWithLimit(response, 512 * 1024);
  if (Array.isArray(payload?.errors) && payload.errors.length) {
    throw new Error('AniList relations are temporarily unavailable.');
  }
  const candidates = Array.isArray(payload?.data?.Page?.media) ? payload.data.Page.media : [];
  if (!candidates.length) return null;
  const targetNorm = normalizeCompare(searchTitle);
  const scored = candidates.map(media => {
    let titleScore = 0;
    const names = [media.title?.english, media.title?.romaji].map(normalizeCompare).filter(Boolean);
    if (targetNorm) {
      if (names.includes(targetNorm)) titleScore = 6;
      else if (names.some(n => n.includes(targetNorm) || targetNorm.includes(n))) titleScore = 2;
    }
    if (titleScore === 0) return { media, score: 0 };
    let score = titleScore;
    if (expectedYear && media.startDate?.year) {
      const diff = Math.abs(media.startDate.year - expectedYear);
      if (diff === 0) score += 6;
      else if (diff === 1) score += 3;
      else if (diff >= 4) score -= 5;
    }
    return { media, score };
  }).sort((a, b) => b.score - a.score);
  return scored[0].score >= 2 ? scored[0].media : null;
}

async function matchMangaDexId(title, malId) {
  if (!title) return null;
  try {
    const url = new URL(`${mangadexApi}/manga`);
    url.searchParams.set('title', title);
    url.searchParams.set('limit', '6');
    url.searchParams.set('contentRating[]', 'safe');
    url.searchParams.append('contentRating[]', 'suggestive');
    const response = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, { timeoutMs: 7000, retries: 0, hostKey: 'mangadex' });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const payload = await readJsonWithLimit(response, 512 * 1024);
    const list = Array.isArray(payload?.data) ? payload.data : [];
    if (malId) {
      const byMal = list.find(entry => Number(entry?.attributes?.links?.mal) === Number(malId));
      if (byMal?.id) return byMal.id;
    }
    const normalized = normalizeCompare(title);
    if (!normalized) return null;
    const exact = list.find(entry => {
      const titles = [
        ...Object.values(entry?.attributes?.title ?? {}),
        ...(Array.isArray(entry?.attributes?.altTitles) ? entry.attributes.altTitles.flatMap(obj => Object.values(obj ?? {})) : []),
      ];
      return titles.some(candidate => typeof candidate === 'string' && normalizeCompare(candidate) === normalized);
    });
    return exact?.id ?? null;
  } catch {
    return null;
  }
}

export function estimateMangaHandoffChapter(animeEpisodes, mangaChapters) {
  if (!Number.isFinite(animeEpisodes) || animeEpisodes <= 0) return null;
  // Standard anime adaptations typically cover ~2-2.5 weekly manga chapters per episode.
  const estimated = Math.max(1, Math.round(animeEpisodes * 2.2));
  if (Number.isFinite(mangaChapters) && mangaChapters > 0) {
    if (estimated >= mangaChapters) return null;
    return estimated;
  }
  return estimated;
}

export async function movieCollection(collectionId, tmdb) {
  return cacheMetadata(`collection:v1:${collectionId}`, 12 * 3600000, async () => {
    const data = await tmdb(`/collection/${collectionId}`, { language: 'en-US' });
    const parts = (Array.isArray(data?.parts) ? data.parts : [])
      .filter(part => part && !part.adult && Number.isSafeInteger(part.id))
      .map(part => ({ ...part, media_type: 'movie' }))
      .sort((a, b) => {
        const da = a.release_date || '9999-99-99';
        const db = b.release_date || '9999-99-99';
        return da.localeCompare(db);
      });
    return {
      id: data.id,
      name: data.name || 'Collection',
      overview: data.overview || '',
      poster_path: data.poster_path || null,
      backdrop_path: data.backdrop_path || null,
      parts,
    };
  });
}

const watchOrderRelationTypes = new Set(['PREQUEL', 'PARENT', 'SEQUEL', 'SIDE_STORY', 'ALTERNATIVE', 'SPIN_OFF', 'SUMMARY']);
const relationRank = { PREQUEL: 1, PARENT: 2, SEQUEL: 3, SIDE_STORY: 4, SPIN_OFF: 5, ALTERNATIVE: 6, SUMMARY: 7 };

export async function titleUniverse(type, id, { tmdb, titleMetadata, resolveCatalog = animeCatalogTitles }) {
  let fallbackCollection = null;
  try {
    return await cacheMetadata(`universe:v2:${type}:${id}`, 12 * 3600000, async () => {
      const details = await titleMetadata(type, id);
      let collection = null;
      if (type === 'movie' && Number.isSafeInteger(details?.belongs_to_collection?.id)) {
        collection = await movieCollection(details.belongs_to_collection.id, tmdb).catch(() => null);
        fallbackCollection = collection;
      }

      const anime = isAnimeTitle(details);
      const titleName = details?.title || details?.name || '';
      let watchOrder = [];
      let mangaHandoff = null;
      let adaptations = [];

      if (anime && titleName) {
        const rawDate = details?.first_air_date || details?.release_date || '';
        const expectedYear = /^\d{4}/.test(rawDate) ? Number(rawDate.slice(0, 4)) : null;
        const media = await queryAniListRelations(titleName, 'ANIME', expectedYear);
      const edges = Array.isArray(media?.relations?.edges) ? media.relations.edges : [];
      const seenNodes = new Set();

      for (const edge of edges) {
        const node = edge?.node;
        const relationType = edge?.relationType;
        if (!node || !node.id || seenNodes.has(`${node.type}:${node.id}`)) continue;
        seenNodes.add(`${node.type}:${node.id}`);
        const label = node.title?.english || node.title?.romaji || 'Related title';
        const cover = typeof node.coverImage?.large === 'string' && node.coverImage.large.startsWith('https://s4.anilist.co/')
          ? node.coverImage.large
          : undefined;

        if (node.type === 'ANIME' && watchOrderRelationTypes.has(relationType)) {
          watchOrder.push({
            id: node.id,
            malId: node.idMal ?? null,
            relationType,
            title: label,
            format: node.format || 'TV',
            year: node.startDate?.year ?? undefined,
            episodes: node.episodes ?? undefined,
            status: node.status ?? undefined,
            cover,
            siteUrl: node.siteUrl,
          });
        } else if (node.type === 'MANGA' && (relationType === 'SOURCE' || relationType === 'ADAPTATION')) {
          const isMangaFormat = node.format === 'MANGA' || node.format === 'ONE_SHOT';
          if (isMangaFormat && !mangaHandoff) {
            const comicId = await matchMangaDexId(node.title?.romaji || label, node.idMal);
            const episodesCount = details?.number_of_episodes || media?.episodes || 0;
            const estimatedChapter = estimateMangaHandoffChapter(episodesCount, node.chapters);
            mangaHandoff = {
              anilistId: node.id,
              malId: node.idMal ?? null,
              comicId,
              title: label,
              format: node.format || 'MANGA',
              status: node.status ?? undefined,
              chapters: node.chapters ?? undefined,
              volumes: node.volumes ?? undefined,
              cover,
              relationType,
              estimatedChapter,
            };
          }
          adaptations.push({
            id: node.id,
            kind: node.format === 'NOVEL' ? 'Light Novel' : 'Manga',
            relationType,
            title: label,
            year: node.startDate?.year ?? undefined,
            cover,
            siteUrl: node.siteUrl,
          });
        } else if (relationType === 'ADAPTATION' || relationType === 'SOURCE' || relationType === 'ALTERNATIVE') {
          adaptations.push({
            id: node.id,
            kind: node.format || node.type || 'Related',
            relationType,
            title: label,
            year: node.startDate?.year ?? undefined,
            cover,
            siteUrl: node.siteUrl,
          });
        }
      }

      watchOrder.sort((a, b) => {
        const ra = relationRank[a.relationType] ?? 99;
        const rb = relationRank[b.relationType] ?? 99;
        if (ra !== rb) return ra - rb;
        return (a.year ?? 9999) - (b.year ?? 9999);
      });
      const verified = await resolveCatalog(watchOrder.map(entry => entry.id)).catch(() => new Map());
      const seenCatalog = new Set([`${type}/${id}`]);
      watchOrder = watchOrder.flatMap(entry => {
        const path = verified.get(entry.id)?.catalog;
        const match = /^(tv|movie)\/([1-9]\d*)$/.exec(path || '');
        if (!match || seenCatalog.has(path)) return [];
        seenCatalog.add(path);
        return [{ ...entry, catalog: { type: match[1], id: Number(match[2]) } }];
      });
    }

    return {
      collection,
      watchOrder: watchOrder.slice(0, 12),
      mangaHandoff,
      adaptations: adaptations.slice(0, 8),
    };
  });
  } catch {
    return {
      collection: fallbackCollection,
      watchOrder: [],
      mangaHandoff: null,
      adaptations: [],
    };
  }
}
