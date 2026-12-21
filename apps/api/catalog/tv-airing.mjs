import { cacheMetadata } from './metadata.mjs';
import { fetchWithRetry, readJsonWithLimit } from '../http-client.mjs';
import { isAnimeTitle } from '@afterframe/shared/discover';

const day = 86400;

function episodeShow(entry) {
  return entry?.show || entry?._embedded?.show;
}

function releaseDate(entry) {
  return /^\d{4}-\d{2}-\d{2}$/.test(entry.airdate || '') ? entry.airdate : new Date(Date.parse(entry.airstamp)).toISOString().slice(0, 10);
}

export function weeklyTvEntries(episodes) {
  const groups = new Map();
  for (const entry of episodes) {
    const show = episodeShow(entry);
    if (!Number.isSafeInteger(entry.id) || entry.id < 1 || !Number.isSafeInteger(show?.id) || show.type !== 'Scripted'
      || (entry.type && entry.type !== 'regular') || !Number.isFinite(Date.parse(entry.airstamp))
      || !Number.isSafeInteger(entry.season) || entry.season < 1
      || !Number.isSafeInteger(entry.number) || entry.number < 1) continue;
    const key = `${show.id}:${entry.season}`;
    const group = groups.get(key) || new Map();
    // A local broadcast and a streaming entry can describe the same episode.
    const previous = group.get(entry.number);
    if (!previous || Date.parse(entry.airstamp) < Date.parse(previous.airstamp)) group.set(entry.number, entry);
    groups.set(key, group);
  }
  const results = [];
  for (const group of groups.values()) {
    const entries = [...group.values()];
    const days = new Set(episodeShow(entries[0]).schedule?.days || []);
    if (days.size > 1) continue;
    const releases = new Map();
    for (const entry of entries) {
      const date = releaseDate(entry);
      releases.set(date, (releases.get(date) || 0) + 1);
    }
    // Allow double episodes, but exclude season dumps and observed daily releases.
    if ([...releases.values()].some(count => count >= 3)) continue;
    const dates = [...releases.keys()].sort().map(date => Date.parse(date) / 1000);
    const gaps = dates.slice(1).map((at, index) => at - dates[index]);
    const weekly = days.size === 1 || gaps.some(gap => gap >= 5 * day && gap <= 9 * day);
    if (weekly && gaps.every(gap => gap >= 5 * day)) results.push(...entries);
  }
  return results;
}

export async function tvCatalogMatch(show, tmdb) {
  if (!tmdb) throw new Error('Connect the catalog to load the TV schedule.');
  const identifiers = [
    ...(/^tt\d{7,10}$/.test(show.externals?.imdb || '') ? [['imdb_id', show.externals.imdb]] : []),
    ...(Number.isSafeInteger(show.externals?.thetvdb) && show.externals.thetvdb > 0 ? [['tvdb_id', String(show.externals.thetvdb)]] : []),
  ];
  if (!identifiers.length) return null;
  const key = identifiers.map(([source, id]) => `${source}:${id}`).join(':');
  return cacheMetadata(`tv-schedule-catalog:v1:${key}`, 30 * 60000, async () => {
    for (const [external_source, id] of identifiers) {
      const data = await tmdb(`/find/${id}`, { external_source, language: 'en-US' });
      if (!Array.isArray(data.tv_results)) throw new Error('The TV catalog lookup is temporarily unavailable. Please try again.');
      const matches = data.tv_results.filter(item => Number.isSafeInteger(item.id) && item.id > 0 && !item.adult);
      if (matches.length > 1) return null;
      if (!matches.length) continue;
      const details = await cacheMetadata(`tv-schedule-details:v1:${matches[0].id}`, 6 * 3600000,
        () => tmdb(`/tv/${matches[0].id}`, { language: 'en-US' }));
      // Provider category mistakes must not put anime, reality, or news back on this board.
      if (details.adult || details.type !== 'Scripted'
        || isAnimeTitle(details)) return null;
      return { catalog: `tv/${matches[0].id}`, seasons: details.seasons || [], poster: details.poster_path ? `https://image.tmdb.org/t/p/w185${details.poster_path}` : undefined };
    }
    return null;
  });
}

export async function tvSchedule(from, to, tmdb) {
  if (!tmdb) throw new Error('Connect the catalog to load the TV schedule.');
  const dates = [];
  // Fetch a +/-8 day window so weekly web/streaming series with empty schedule.days appear multiple times.
  for (let at = Math.floor(from / day) * day - 8 * day; at < to + 8 * day; at += day) {
    dates.push(new Date(at * 1000).toISOString().slice(0, 10));
  }
  const jobs = dates.flatMap(date => [
    `https://api.tvmaze.com/schedule?country=US&date=${date}`,
    `https://api.tvmaze.com/schedule/web?country=&date=${date}`,
  ]);
  const episodes = [];
  for (let index = 0; index < jobs.length; index += 4) {
    const batch = await Promise.all(jobs.slice(index, index + 4).map(url =>
      cacheMetadata(`weekly-tv:v1:${url}`, 30 * 60000, async () => {
        const response = await fetchWithRetry(url, { headers: { accept: 'application/json' } }, { timeoutMs: 12000, retries: 2, baseDelayMs: 1000, hostKey: 'tvmaze' });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('The TV airing schedule is temporarily unavailable. Please try again.');
        }
        const result = await readJsonWithLimit(response, 6 * 1024 * 1024);
        if (!Array.isArray(result)) throw new Error('The TV airing schedule is temporarily unavailable. Please try again.');
        return result;
      })));
    episodes.push(...batch.flat());
  }
  const eligible = weeklyTvEntries(episodes).filter(entry => Date.parse(entry.airstamp) / 1000 >= from && Date.parse(entry.airstamp) / 1000 < to);
  const shows = [...new Map(eligible.map(entry => { const show = episodeShow(entry); return [show.id, show]; })).values()];
  const mappings = new Map();
  let firstError = null;
  let errorCount = 0;
  let attemptCount = 0;
  for (let index = 0; index < shows.length; index += 4) {
    await Promise.all(shows.slice(index, index + 4).map(async show => {
      attemptCount++;
      try {
        mappings.set(show.id, await tvCatalogMatch(show, tmdb));
      } catch (error) {
        errorCount++;
        firstError ??= error;
        mappings.set(show.id, null);
      }
    }));
  }
  if (firstError && errorCount === attemptCount) throw firstError;
  const seen = new Set();
  return eligible.sort((a, b) => Date.parse(a.airstamp) - Date.parse(b.airstamp)).flatMap(entry => {
    const show = episodeShow(entry);
    const match = mappings.get(show.id);
    const season = match?.seasons.find(item => item.season_number === entry.season);
    if (!match || !season || !(season.episode_count >= entry.number)) return [];
    // A complete two-part miniseries is still a batch, rather than a weekly series.
    if (season.episode_count === 2 && eligible.filter(other => episodeShow(other).id === show.id && other.season === entry.season && releaseDate(other) === releaseDate(entry)).length === 2) return [];
    const key = `${match.catalog}:${entry.season}:${entry.number}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{
      id: `tvmaze-${entry.id}`, title: show.name, poster: match.poster || show.image?.medium,
      season: entry.season, episode: entry.number, airingAt: Date.parse(entry.airstamp) / 1000,
      timeKnown: Boolean(entry.airtime), network: show.network?.name || show.webChannel?.name,
      catalog: match.catalog, catalogSeason: entry.season,
    }];
  });
}
