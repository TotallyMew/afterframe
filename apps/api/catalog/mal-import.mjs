import { animeCatalogForMal, animeMalSource } from './anime.mjs';
import { malFillerEpisodes } from './filler.mjs';
import { titleMetadata } from './tmdb.mjs';

const statuses = new Set(['planned', 'watching', 'completed', 'hold', 'dropped']);
export function validMalEntry(entry) {
  return entry && Number.isSafeInteger(entry.id) && entry.id > 0 && entry.id <= 999999999
    && typeof entry.title === 'string' && entry.title.length <= 300 && statuses.has(entry.status)
    && Number.isSafeInteger(entry.watched) && entry.watched >= 0 && entry.watched <= 10000
    && Number.isSafeInteger(entry.total) && entry.total >= 0 && entry.total <= 10000
    && (entry.total === 0 || entry.watched <= entry.total)
    && Number.isInteger(entry.score) && entry.score >= 0 && entry.score <= 10
    && Number.isFinite(entry.updated) && entry.updated >= 0;
}

function catalogItem(type, data) {
  const originCountries = Array.isArray(data.origin_country) && data.origin_country.length
    ? data.origin_country
    : Array.isArray(data.production_countries)
      ? data.production_countries.map(country => country?.iso_3166_1).filter(Boolean)
      : [];
  return { key: `${type}-${data.id}`, id: data.id, type, title: data.title || data.name,
    year: (data.release_date || data.first_air_date || '').slice(0, 4),
    ...(data.poster_path ? { poster: `https://image.tmdb.org/t/p/w342${data.poster_path}` } : {}),
    originalLanguage: data.original_language, genreIds: data.genres?.map(genre => genre.id),
    ...(originCountries.length ? { originCountries } : {}),
    ...(type === 'tv' ? { totalEpisodes: data.number_of_episodes } : {}),
  };
}

function airedEpisode(episode, last, today) {
  if (episode.air_date && !/^\d{4}-\d{2}-\d{2}$/.test(episode.air_date)) return false;
  if (episode.air_date && episode.air_date < today) return true;
  return (!episode.air_date || episode.air_date === today) && Boolean(last && (episode.season_number < last.season_number
    || (episode.season_number === last.season_number && episode.episode_number <= last.episode_number)));
}

function dateMatch(episode, records) {
  const normalize = text => String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const rows = Object.entries(records).filter(([, row]) => row.date && row.date === episode.air_date);
  if (rows.length === 1) return Number(rows[0][0]);
  const title = normalize(episode.name);
  const exact = title ? rows.filter(([, row]) => normalize(row.title) === title) : [];
  return exact.length === 1 ? Number(exact[0][0]) : null;
}

export async function resolveMalImportEntry(entry, {
  findCatalog = animeCatalogForMal, loadTitle = titleMetadata, resolveEpisode = animeMalSource, loadMalEpisodes = malFillerEpisodes,
  signal = undefined,
} = {}) {
  signal?.throwIfAborted();
  const candidates = await findCatalog(entry.id);
  signal?.throwIfAborted();
  if (candidates.length !== 1) return { entry, reason: candidates.length ? 'Multiple catalog matches; skipped to avoid importing the wrong title.' : 'No verified catalog match.' };
  const { type, id } = candidates[0];
  const details = await loadTitle(type, id);
  signal?.throwIfAborted();
  if (details.adult || !details.genres?.some(genre => genre.id === 16)) return { entry, reason: 'The catalog match is not an available animated title.' };
  const item = catalogItem(type, details);
  if (type === 'movie') return { entry, item, watched: entry.status === 'completed' ? [item.key] : [], aired: [], coverageComplete: true, mappedWatched: entry.status === 'completed' ? 1 : 0, expectedWatched: entry.status === 'completed' ? 1 : 0, position: 0 };
  const seasons = (details.seasons ?? []).filter(season => season.season_number >= 0 && season.episode_count > 0);
  if (seasons.reduce((sum, season) => sum + season.episode_count, 0) > 10000) return { entry, reason: 'This series exceeds the supported episode limit.' };
  // Most entries have exact ID mappings. Fetch the paginated MAL list only
  // when an episode actually needs the air-date fallback.
  let records;
  const watched = [], airedKeys = [], matchedMalEpisodes = new Set();
  const expectedWatched = entry.status === 'completed' ? entry.total || entry.watched : entry.watched;
  let coverageComplete = seasons.some(season => season.season_number > 0);
  let position = 0;
  const today = new Date().toISOString().slice(0, 10);
  for (let start = 0; start < seasons.length; start += 4) {
    signal?.throwIfAborted();
    const batch = seasons.slice(start, start + 4);
    const loaded = await Promise.allSettled(batch.map(season => loadTitle('tv', id, String(season.season_number))));
    signal?.throwIfAborted();
    for (const [index, season] of batch.entries()) {
      const result = loaded[index];
      const episodes = result.status === 'fulfilled' ? result.value.episodes : undefined;
      if (!Array.isArray(episodes) || episodes.length === 0) {
        if (season.season_number > 0) coverageComplete = false;
        continue;
      }
      if (episodes.length < season.episode_count && season.season_number > 0) coverageComplete = false;
      for (const episode of episodes) {
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(episode.episode_number) || episode.episode_number < 1 || episode.season_number !== season.season_number) continue;
        const key = `${item.key}/cinesrc-s${season.season_number}e${episode.episode_number}`;
        const aired = airedEpisode(episode, details.last_episode_to_air, today);
        if (aired && season.season_number > 0) airedKeys.push(key);
        const source = await resolveEpisode('tv', id, season.season_number, episode.episode_number, {
          tvdbId: details?.external_ids?.tvdb_id,
          seasons: details?.seasons,
        });
        signal?.throwIfAborted();
        if (!source && expectedWatched > 0 && aired) records ??= loadMalEpisodes(entry.id).catch(() => ({}));
        const number = source?.malId === entry.id ? source.episode : !source && records ? dateMatch(episode, await records) : null;
        if (!number) continue;
        position = Math.max(position, season.season_number * 100000 + episode.episode_number);
        if (number <= expectedWatched && aired) { watched.push(key); matchedMalEpisodes.add(number); }
      }
    }
  }
  return { entry, item, watched: [...new Set(watched)], aired: [...new Set(airedKeys)], coverageComplete,
    mappedWatched: matchedMalEpisodes.size, expectedWatched, position,
    ...(matchedMalEpisodes.size < expectedWatched ? { warning: `Only ${matchedMalEpisodes.size} of ${expectedWatched} watched episodes could be verified. Unmatched episodes are kept unwatched.` } : {}),
  };
}

export async function resolveMalImportEntries(entries, { resolveEntry = resolveMalImportEntry, loadTitle = titleMetadata, signal = undefined } = {}) {
  // Share title/season requests when multiple MAL seasons map to one series.
  const titles = new Map();
  const sharedTitle = (type, id, season) => {
    const key = `${type}:${id}:${season ?? ''}`;
    if (!titles.has(key)) {
      const pending = Promise.resolve().then(() => loadTitle(type, id, season));
      pending.catch(() => { if (titles.get(key) === pending) titles.delete(key); });
      titles.set(key, pending);
    }
    return titles.get(key);
  };
  const results = new Array(entries.length);
  let cursor = 0;
  async function worker() {
    while (cursor < entries.length) {
      signal?.throwIfAborted();
      const index = cursor++;
      const entry = entries[index];
      try { results[index] = await resolveEntry(entry, { loadTitle: sharedTitle, signal }); }
      catch {
        signal?.throwIfAborted();
        results[index] = { entry, reason: 'Catalog lookup failed. Retry the preview before importing this entry.' };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, entries.length) }, worker));
  return results;
}
