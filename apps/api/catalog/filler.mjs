import { isAnimeTitle } from '@afterframe/shared/discover';
import { animeMalSource } from './anime.mjs';
import { cacheMetadata } from './metadata.mjs';
import { fetchWithRetry, readJsonWithLimit } from '../http-client.mjs';

const source = { name: 'MyAnimeList via Tenrai', url: 'https://tenrai.org/' };
const maxFillerQueue = 16;
let episodeQueue = Promise.resolve();
let fillerQueueDepth = 0;

function fetchEpisodePage(id, page) {
  if (fillerQueueDepth >= maxFillerQueue) {
    return Promise.reject(Object.assign(new Error('Filler data queue is busy.'), { upstreamStatus: 503 }));
  }
  fillerQueueDepth++;
  const task = episodeQueue.then(async () => {
    const response = await fetchWithRetry(`https://api.tenrai.org/v1/anime/${id}/episodes?page=${page}`, {
      redirect: 'error',
    }, { timeoutMs: 6000, retries: 0, hostKey: 'tenrai' });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Filler data is temporarily unavailable.');
    }
    const body = await readJsonWithLimit(response, 2 * 1024 * 1024);
    if (!Array.isArray(body.data) || !body.pagination || typeof body.pagination.has_next_page !== 'boolean') {
      throw new Error('Could not read filler data.');
    }
    return body;
  }).finally(() => {
    fillerQueueDepth = Math.max(0, fillerQueueDepth - 1);
  });
  // Bound outbound traffic across simultaneous shows, not just each request.
  episodeQueue = task.then(() => new Promise(resolve => setTimeout(resolve, 350)), () => new Promise(resolve => setTimeout(resolve, 350)));
  return task;
}

export function malFillerEpisodes(id) {
  return cacheMetadata(`filler:mal:v2:${id}`, 24 * 3600000, async () => {
    const episodes = {};
    for (let page = 1; page <= 100; page++) {
      const body = await fetchEpisodePage(id, page);
      for (const episode of body.data) {
        if (Number.isSafeInteger(episode.mal_id) && episode.mal_id > 0 && typeof episode.filler === 'boolean') {
          episodes[episode.mal_id] = { filler: episode.filler, title: typeof episode.title === 'string' ? episode.title : '',
            date: typeof episode.aired === 'string' ? episode.aired.slice(0, 10) : '' };
        }
      }
      if (!body.pagination.has_next_page) return episodes;
    }
    throw new Error('Filler episode list exceeded the supported size.');
  });
}

function normalizedTitle(title) {
  return typeof title === 'string' ? title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') : '';
}

export function matchFillerByAirDate(episode, records) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(episode.air_date || '')) return undefined;
  const sameDate = records.filter(record => record.date === episode.air_date);
  if (sameDate.length === 1) return sameDate[0].filler;
  const title = normalizedTitle(episode.name);
  const sameTitle = title ? sameDate.filter(record => normalizedTitle(record.title) === title) : [];
  return sameTitle.length === 1 ? sameTitle[0].filler : undefined;
}

export async function animeFillerGuide(id, details, { resolveSource = animeMalSource, loadEpisodes = malFillerEpisodes, loadSeason = undefined } = {}) {
  if (!isAnimeTitle(details)) return { status: 'unavailable', episodes: {}, total: 0, classified: 0, fillerCount: 0, source };
  const entries = (details.seasons ?? []).filter(season => Number.isSafeInteger(season.season_number) && season.season_number > 0
    && Number.isSafeInteger(season.episode_count) && season.episode_count > 0);
  const total = entries.reduce((sum, season) => sum + season.episode_count, 0);
  if (!total || total > 10000) return { status: 'unavailable', episodes: {}, total, classified: 0, fillerCount: 0, source };
  const catalogEpisodes = new Map();
  for (let start = 0; start < entries.length; start += 4) {
    await Promise.all(entries.slice(start, start + 4).map(async season => {
      try {
        const data = loadSeason ? await loadSeason(season.season_number) : { episodes: Array.from({ length: season.episode_count }, (_, index) => ({ season_number: season.season_number, episode_number: index + 1 })) };
        const unique = new Map();
        for (const episode of data.episodes ?? []) {
          if (episode.season_number === season.season_number && Number.isSafeInteger(episode.episode_number) && episode.episode_number > 0) unique.set(episode.episode_number, episode);
        }
        catalogEpisodes.set(season.season_number, [...unique.values()]);
      } catch { /* A failed season lookup cannot establish episode numbering. */ }
    }));
  }
  const mappings = [];
  for (const season of entries) {
    const rows = catalogEpisodes.get(season.season_number) ?? [];
    for (let start = 0; start < rows.length; start += 25) {
      const batch = await Promise.all(rows.slice(start, start + 25).map(async row => {
        const episode = row.episode_number;
        const mapped = await resolveSource('tv', id, season.season_number, episode, {
          tvdbId: details?.external_ids?.tvdb_id,
          seasons: details?.seasons,
        });
        return mapped && Number.isSafeInteger(mapped.malId) && mapped.malId > 0 && Number.isSafeInteger(mapped.episode) && mapped.episode > 0
          ? { key: `s${season.season_number}e${episode}`, ...mapped } : null;
      }));
      mappings.push(...batch.filter(Boolean));
    }
  }
  const flags = new Map();
  for (const malId of new Set(mappings.map(mapping => mapping.malId))) {
    try { flags.set(malId, await loadEpisodes(malId)); }
    catch { /* Keep unclassified episodes; never infer that they are filler. */ }
  }
  const episodes = {};
  for (const mapping of mappings) {
    const flag = flags.get(mapping.malId)?.[mapping.episode]?.filler;
    if (typeof flag === 'boolean') episodes[mapping.key] = flag;
  }
  // Catalog providers sometimes repartition a long-running anime into seasons
  // after the ID mapping was published. Verify missing rows against the known
  // series' episode dates, disambiguating same-day broadcasts by exact title.
  if (loadSeason && flags.size) {
    const records = [...flags.values()].flatMap(list => Object.values(list));
    for (const season of entries) {
      for (const episode of catalogEpisodes.get(season.season_number) ?? []) {
        if (Object.hasOwn(episodes, `s${season.season_number}e${episode.episode_number}`)) continue;
        const flag = matchFillerByAirDate(episode, records);
        if (typeof flag === 'boolean') episodes[`s${season.season_number}e${episode.episode_number}`] = flag;
      }
    }
  }
  const classified = Object.keys(episodes).length;
  return { status: classified === total ? 'available' : classified ? 'partial' : 'unavailable', episodes, total, classified,
    fillerCount: Object.values(episodes).filter(Boolean).length, source };
}
