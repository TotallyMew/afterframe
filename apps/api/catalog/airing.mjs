import { cacheMetadata, readStaleMetadata } from './metadata.mjs';
import { animeCatalogTitles } from './anime.mjs';
import { fallbackAnimeCatalog, stripAnimeSeasonTitle } from './discovery.mjs';
import { tvSchedule } from './tv-airing.mjs';
import { fetchWithRetry, isCircuitOpen, readJsonWithLimit } from '../http-client.mjs';

const day = 86400;
const animeQuery = `query($page:Int!, $from:Int!, $to:Int!) {
  Page(page:$page, perPage:50) {
    pageInfo { hasNextPage }
    airingSchedules(airingAt_greater:$from, airingAt_lesser:$to, sort:TIME) {
      id episode airingAt
      media {
        id isAdult countryOfOrigin format duration episodes title { english romaji native } synonyms coverImage { extraLarge large }
        tags { name rank }
        relations { edges { relationType node { id type format title { english romaji native } } } }
      }
    }
  }
}`;

function invalid(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

async function providerJson(url, options = {}) {
  const response = await fetchWithRetry(url, {
    ...options, redirect: 'error',
    headers: { accept: 'application/json', ...options.headers },
  }, { timeoutMs: 12000, retries: 1, hostKey: 'anilist' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('The airing schedule is temporarily unavailable. Please try again.');
  }
  return readJsonWithLimit(response, 4 * 1024 * 1024);
}

export function weeklyAnimeEntries(episodes, { includeShortsAndKids = false } = {}) {
  const groups = new Map();
  for (const entry of episodes) {
    const media = entry?.media;
    if (!media || media.isAdult || media.countryOfOrigin !== 'JP'
      || !['TV', 'TV_SHORT', 'ONA'].includes(media.format) || media.episodes === 1) continue;
    const tags = new Set((media.tags || []).filter(tag => tag.rank >= 50).map(tag => tag.name));
    if (!includeShortsAndKids && (media.format === 'TV_SHORT' || tags.has('Kids'))) continue;
    const webExtra = media.format === 'ONA' && (tags.has('Advertisement')
      || (tags.has('VTuber') && media.duration > 0 && media.duration <= 5));
    if (webExtra) continue;
    // Short companion extras belong to the main title's specials, not its weekly season.
    const names = [...Object.values(media.title || {}), ...(media.synonyms || [])].join(' ');
    const companion = /\b(?:mini anime|omake|choitashi)\b/i.test(names)
      || (media.duration > 0 && media.duration <= 5 && media.relations?.edges?.some(edge =>
        edge.relationType === 'PARENT' && edge.node?.type === 'ANIME'));
    if (companion) continue;
    const group = groups.get(media.id) || new Map();
    if (Number.isSafeInteger(entry.episode) && Number.isSafeInteger(entry.airingAt)) group.set(entry.episode, entry);
    groups.set(media.id, group);
  }
  const results = [];
  for (const group of groups.values()) {
    const entries = [...group.values()].sort((a, b) => a.airingAt - b.airingAt || a.episode - b.episode);
    const releases = new Map();
    for (const entry of entries) releases.set(entry.airingAt, (releases.get(entry.airingAt) || 0) + 1);
    // Three or more episodes in one release, or an entire short season, is a batch drop.
    const batch = [...releases.values()].some(count => count >= 3 || (count > 1 && count === entries[0].media.episodes));
    const times = [...releases.keys()];
    const gaps = times.slice(1).map((at, index) => at - times[index]);
    const weekly = gaps.some(gap => gap >= 5 * day && gap <= 9 * day);
    if (!batch && weekly && gaps.every(gap => gap >= 5 * day)) results.push(...entries);
  }
  return results;
}

function splitCourMapping(media, mappings) {
  const names = [...Object.values(media.title || {}), ...(media.synonyms || [])].filter(Boolean);
  if (!names.some(name => /\b(?:part|cour)\s*[2-9]\b|\b[2-9](?:nd|rd|th)\s+cour\b|第[2-9]クール/i.test(name))) return null;
  const base = name => stripAnimeSeasonTitle(name).baseTitle.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const own = new Set(names.map(base));
  for (const edge of media.relations?.edges || []) {
    if (edge.relationType !== 'PREQUEL' || edge.node?.type !== 'ANIME') continue;
    const match = mappings.get(edge.node.id);
    if (match?.catalog?.startsWith('tv/') && Object.values(edge.node.title || {}).filter(Boolean).some(name => own.has(base(name)))) return match;
  }
  return null;
}

function canonicalUtcWeekRange(from) {
  const probe = new Date((from + 3 * day) * 1000);
  const sundayUtc = Date.UTC(probe.getUTCFullYear(), probe.getUTCMonth(), probe.getUTCDate() - probe.getUTCDay()) / 1000;
  return { weekFrom: sundayUtc, weekTo: sundayUtc + 7 * day };
}

async function readStaleAnimeWindow(dayFrom, dayTo) {
  const episodes = [];
  for (let page = 1; page <= 40; page++) {
    const data = await readStaleMetadata(`weekly-anime:v4:${dayFrom}:${dayTo}:${page}`);
    const result = data?.data?.Page;
    if (!Array.isArray(result?.airingSchedules)) return null;
    episodes.push(...result.airingSchedules);
    if (!result.pageInfo?.hasNextPage) return episodes;
  }
  return null;
}

async function fetchAnimeScheduleEpisodes(from, to) {
  const episodes = [];
  // Quantize cache keys to UTC day boundaries so 1-second shifts cannot bust AniList pagination.
  const dayFrom = Math.floor(from / day) * day;
  const dayTo = Math.ceil(to / day) * day;
  try {
    // Paginate the schedule itself so multiple episodes and less popular titles are included.
    for (let page = 1; page <= 40; page++) {
      const data = await cacheMetadata(`weekly-anime:v4:${dayFrom}:${dayTo}:${page}`, 15 * 60000, async () => {
        const payload = await providerJson('https://graphql.anilist.co', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          // Neighboring weeks distinguish weekly premieres/finales from batch or daily releases.
          body: JSON.stringify({ query: animeQuery, variables: { page, from: dayFrom - 8 * day, to: dayTo + 8 * day } }),
        });
        if (payload?.errors?.length || !Array.isArray(payload?.data?.Page?.airingSchedules)) {
          throw new Error('The anime airing schedule is temporarily unavailable. Please try again.');
        }
        return payload;
      });
      const result = data.data.Page;
      episodes.push(...result.airingSchedules);
      if (!result.pageInfo?.hasNextPage) break;
      if (page === 40) throw new Error('The anime schedule is too large. Please try again later.');
    }
    return episodes;
  } catch (error) {
    // Fall back to the pre-warmed canonical UTC week window (covers ±8 days across all timezones).
    const { weekFrom, weekTo } = canonicalUtcWeekRange(from);
    if (weekFrom !== dayFrom || weekTo !== dayTo) {
      const fallback = await readStaleAnimeWindow(weekFrom, weekTo);
      if (fallback?.length) return fallback;
    }
    throw error;
  }
}

async function animeSchedule(from, to, tmdb, includeShortsAndKids) {
  const episodes = await fetchAnimeScheduleEpisodes(from, to);
  const eligible = weeklyAnimeEntries(episodes, { includeShortsAndKids }).filter(entry => entry.airingAt >= from && entry.airingAt < to);
  const mappings = eligible.length
    ? await animeCatalogTitles([...new Set(eligible.flatMap(entry => [entry.media.id,
      ...(entry.media.relations?.edges || []).filter(edge => edge.relationType === 'PREQUEL' && edge.node?.type === 'ANIME').map(edge => edge.node.id),
    ]))]).catch(() => new Map())
    : new Map();
  const unmatched = [...new Map(eligible.filter(entry => !mappings.get(entry.media.id)).map(entry => [entry.media.id, entry.media])).values()];
  for (let index = 0; index < unmatched.length; index += 4) {
    await Promise.all(unmatched.slice(index, index + 4).map(async media => {
      const match = splitCourMapping(media, mappings) || await fallbackAnimeCatalog(media, tmdb);
      if (match) mappings.set(media.id, match);
    }));
  }
  return eligible.map(entry => {
    const resolved = mappings.get(entry.media.id);
    const match = /^tv\/[1-9]\d{0,9}$/.test(resolved?.catalog || '') ? resolved : null;
    return {
      id: `anilist-${entry.id}`, title: entry.media.title?.english || entry.media.title?.romaji || 'Anime',
      poster: entry.media.coverImage?.extraLarge || entry.media.coverImage?.large, episode: entry.episode, airingAt: entry.airingAt,
      timeKnown: true, catalog: match?.catalog, catalogSeason: match?.season, anilistId: entry.media.id,
    };
  });
}

export async function weeklyAiringSchedule(params, now = Date.now(), tmdb = null) {
  const type = params.get('type');
  const from = Number(params.get('from'));
  const to = Number(params.get('to'));
  if (type !== 'anime' && type !== 'tv') throw invalid('Choose an anime or TV schedule.');
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)
    || to - from < 6 * day || to - from > 8 * day
    || Math.abs(from - now / 1000) > 36 * day) {
    throw invalid('Choose a week within the previous or next four weeks.');
  }
  const entries = type === 'anime' ? await animeSchedule(from, to, tmdb, params.get('includeShortsAndKids') === '1') : await tvSchedule(from, to, tmdb);
  const seen = new Set();
  const results = entries.filter(entry => {
    if (!entry.id || !Number.isFinite(entry.airingAt) || entry.airingAt < from || entry.airingAt >= to || seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  }).sort((a, b) => a.airingAt - b.airingAt || a.title.localeCompare(b.title));
  if (type !== 'anime') return { results };
  const unavailableCount = new Set(results.filter(entry => !('catalog' in entry) || !entry.catalog).map(entry => entry.title)).size;
  return { results: params.get('includeUnavailable') === '1' ? results : results.filter(entry => 'catalog' in entry && entry.catalog), unavailableCount };
}

export async function prewarmAnimeSchedule(now = Date.now(), tmdb = null) {
  if (isCircuitOpen('anilist')) return;
  const current = new Date(now);
  const weekStart = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate() - current.getUTCDay()) / 1000;
  for (const offset of [0, 7 * day]) {
    if (isCircuitOpen('anilist')) break;
    const from = weekStart + offset;
    const to = from + 7 * day;
    await weeklyAiringSchedule(new URLSearchParams({ type: 'anime', from: String(from), to: String(to) }), now, tmdb).catch(() => {});
  }
}
