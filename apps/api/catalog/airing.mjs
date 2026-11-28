import { cacheMetadata } from './metadata.mjs';
import { animeCatalogTitles } from './anime.mjs';
import { fallbackAnimeCatalog, stripAnimeSeasonTitle } from './discovery.mjs';

const day = 86400;
const animeQuery = `query($page:Int!, $from:Int!, $to:Int!) {
  Page(page:$page, perPage:50) {
    pageInfo { hasNextPage }
    airingSchedules(airingAt_greater:$from, airingAt_lesser:$to, sort:TIME) {
      id episode airingAt
      media {
        id isAdult countryOfOrigin format duration episodes title { english romaji native } synonyms coverImage { large }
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
  const response = await fetch(url, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { accept: 'application/json', ...options.headers },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('The airing schedule is temporarily unavailable. Please try again.');
  }
  return response.json();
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

async function animeSchedule(from, to, tmdb, includeShortsAndKids) {
  const episodes = [];
  // Paginate the schedule itself so multiple episodes and less popular titles are included.
  for (let page = 1; page <= 40; page++) {
    const data = await cacheMetadata(`weekly-anime:v3:${from}:${to}:${page}`, 15 * 60000, () =>
      providerJson('https://graphql.anilist.co', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        // Neighboring weeks distinguish weekly premieres/finales from batch or daily releases.
        body: JSON.stringify({ query: animeQuery, variables: { page, from: from - 8 * day, to: to + 8 * day } }),
      }));
    const result = data?.data?.Page;
    if (data.errors?.length || !Array.isArray(result?.airingSchedules)) {
      throw new Error('The anime airing schedule is temporarily unavailable. Please try again.');
    }
    episodes.push(...result.airingSchedules);
    if (!result.pageInfo?.hasNextPage) break;
    if (page === 40) throw new Error('The anime schedule is too large. Please try again later.');
  }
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
      poster: entry.media.coverImage?.large, episode: entry.episode, airingAt: entry.airingAt,
      timeKnown: true, catalog: match?.catalog, catalogSeason: match?.season,
    };
  });
}

async function tvSchedule(from, to) {
  // Include neighboring provider dates: broadcast and viewer timezones can differ by a day.
  const dates = [];
  for (let at = Math.floor(from / day) * day - day; at < to + day; at += day) {
    dates.push(new Date(at * 1000).toISOString().slice(0, 10));
  }
  const jobs = dates.flatMap(date => [
    `https://api.tvmaze.com/schedule?country=US&date=${date}`,
    `https://api.tvmaze.com/schedule/web?country=&date=${date}`,
  ]);
  const episodes = [];
  // Keep concurrent provider requests below TVmaze's rate limit.
  for (let index = 0; index < jobs.length; index += 4) {
    const batch = await Promise.all(jobs.slice(index, index + 4).map(url =>
      cacheMetadata(`weekly-tv:v1:${url}`, 30 * 60000, async () => {
        const result = await providerJson(url);
        if (!Array.isArray(result)) throw new Error('The TV airing schedule is temporarily unavailable. Please try again.');
        return result;
      })));
    episodes.push(...batch.flat());
  }
  return episodes.flatMap(entry => {
    const show = entry?.show || entry?._embedded?.show;
    const airingAt = Date.parse(entry?.airstamp) / 1000;
    if (!show || !Number.isFinite(airingAt)) return [];
    return [{
      id: `tvmaze-${entry.id}`, title: show.name || 'TV show', poster: show.image?.medium,
      season: entry.season, episode: entry.number, airingAt, timeKnown: Boolean(entry.airtime),
      network: show.network?.name || show.webChannel?.name,
    }];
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
  const entries = type === 'anime' ? await animeSchedule(from, to, tmdb, params.get('includeShortsAndKids') === '1') : await tvSchedule(from, to);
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
