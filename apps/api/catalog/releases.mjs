import { readFile } from 'node:fs/promises';
import { claimReleaseBatch, comicReleaseTargets, comicSnapshotKey, releaseSnapshot, releaseSnapshots, releaseTargets, requiresReopen, storeComicReleaseEvents, storeReleaseEvents } from '../accounts/accounts.mjs';

const checkInterval = 15 * 60000;

export function releaseCacheTtl(details) {
  // Keep checking active and uncertain schedules at the original cadence.
  const next = details?.next_episode_to_air?.air_date;
  if (!next && ['Ended', 'Canceled'].includes(details?.status)) return 12 * 3600000;
  const air = Date.parse(next);
  if (Number.isFinite(air) && air > Date.now() + 2 * 86400000) return 6 * 3600000;
  return checkInterval - 60_000;
}

function isConfirmedEpisode(entry, season, episode, previous, maxDate) {
  const number = entry?.episode_number;
  const entrySeason = entry?.season_number;
  if (!Number.isSafeInteger(entrySeason) || entrySeason < 1 || !Number.isSafeInteger(number) || number < 1) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.air_date || '') || entry.air_date < previous.date || entry.air_date > maxDate) return false;
  if (entrySeason === season) {
    return number <= episode && (season !== previous.season || number > previous.episode);
  }
  return entrySeason === previous.season && previous.season > 0 && number > previous.episode;
}

export function releaseEvents(seriesId, last, previous, now = new Date(), confirmed = []) {
  if (last === null && !previous) return { snapshot: { date: '', season: 0, episode: 0 }, events: [] };
  const date = last?.air_date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date > now.toISOString().slice(0, 10)
    || !Number.isSafeInteger(last.season_number) || last.season_number < 1 || !Number.isSafeInteger(last.episode_number) || last.episode_number < 1) return { snapshot: previous, events: [] };
  const { season_number: season, episode_number: episode } = last;
  const snapshot = { date, season, episode };
  if (!previous) return { snapshot, events: [] };
  if (date < previous.date || season < previous.season || (season === previous.season && episode <= previous.episode)) return { snapshot: previous, events: [] };
  const episodes = new Map();
  for (const entry of [...confirmed, last]) {
    if (!isConfirmedEpisode(entry, season, episode, previous, date)) continue;
    const epKey = `${entry.season_number}:${entry.episode_number}`;
    episodes.set(epKey, { season: entry.season_number, episode: entry.episode_number, airDate: entry.air_date });
  }
  const ordered = [...episodes.values()].sort((a, b) => a.season - b.season || a.episode - b.episode);
  /** @type {Array<{ key: string; message: string; preference: string; season: number; episode?: number }>} */
  const events = ordered.map(({ season: s, episode: n, airDate }) => ({
    key: `tmdb-${seriesId}-s${s}e${n}`,
    message: `Season ${s}, episode ${n} aired on ${airDate}.`,
    preference: 'notifyEpisodes',
    season: s,
    episode: n,
  }));
  if (season > previous.season) {
    events.push({
      key: `tmdb-${seriesId}-s${season}-start`,
      message: `Season ${season} has started airing.`,
      preference: 'notifySeasonStarts',
      season,
    });
  }
  return { snapshot, events };
}

async function verifiedAnnouncements() {
  const file = process.env.AFTERFRAME_ANNOUNCEMENTS_FILE;
  if (!file) return [];
  const input = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(input)) throw new Error('Expected an array of verified announcements.');
  return input.filter(entry => {
    const source = typeof entry?.source === 'string' ? URL.parse(entry.source) : null;
    return source?.protocol === 'https:' && !source.username && !source.password && Number.isSafeInteger(entry.seriesId) && entry.seriesId > 0
      && Number.isInteger(entry.season) && entry.season > 0;
  });
}

async function processAnnouncements(announcements, targets, delivered = null, index = 0) {
  if (index >= announcements.length) return;
  const { seriesId, season, source } = announcements[index];
  const followers = targets.get(seriesId);
  if (followers) {
    const key = `verified-${seriesId}-s${season}`;
    const seen = delivered?.get(key);
    const pending = seen ? followers.filter(follower => !seen.has(follower.accountId)) : followers;
    if (pending.length) {
      await storeReleaseEvents(seriesId, pending, previous => ({
        snapshot: previous,
        events: [{
          key,
          message: `Season ${season} was announced.`,
          preference: 'notifySeasonSchedules',
          source,
          season,
        }],
      }));
      if (delivered) {
        const nextSeen = seen ?? new Set();
        for (const follower of pending) nextSeen.add(follower.accountId);
        delivered.set(key, nextSeen);
      }
    }
  }
  await processAnnouncements(announcements, targets, delivered, index + 1);
}

export async function checkSeriesRelease(seriesId, followers, loadDetails, loadSeason, baselines = null) {
  try {
    const details = await loadDetails(seriesId);
    const now = new Date();
    const last = details.last_episode_to_air;
    const baseline = baselines ? baselines.get(seriesId) ?? null : await releaseSnapshot(seriesId);
    const change = releaseEvents(seriesId, last, baseline, now);
    // Unchanged shows only need a transaction if a completed record might
    // reopen. The transaction still checks the current saved and watched rows.
    if (change.snapshot === baseline && !change.events.length
      && !await requiresReopen(followers, last)) return;
    const crossedSeason = Boolean(change.events.length && baseline && baseline.season > 0 && last.season_number > baseline.season);
    const crossedMultiple = Boolean(change.events.length && last.episode_number > (last.season_number === baseline.season ? baseline.episode + 1 : 1));
    const confirmed = [];
    if (crossedMultiple) {
      const currentSeason = (await loadSeason(seriesId, last.season_number).catch(() => null))?.episodes || [];
      confirmed.push(...currentSeason);
    }
    if (crossedSeason) {
      const prevSeason = (await loadSeason(seriesId, baseline.season).catch(() => null))?.episodes || [];
      confirmed.push(...prevSeason);
    }
    await storeReleaseEvents(seriesId, followers, previous => releaseEvents(seriesId, last, previous, now, confirmed), last);
  } catch (error) {
    console.warn(`Release check failed for series ${seriesId}:`, error?.message || error);
  }
}

async function checkSeriesBatch(batch, targets, loadDetails, loadSeason) {
  const baselines = await releaseSnapshots(batch).catch(() => null);
  for (const seriesId of batch) {
    await checkSeriesRelease(seriesId, targets.get(seriesId), loadDetails, loadSeason, baselines);
  }
}

function parseChapterNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const numeric = Number(trimmed);
  return Number.isFinite(numeric) ? numeric : null;
}

export function comicReleaseEvents(comicId, latest, previous) {
  if (!latest?.id || !latest?.label) return { snapshot: previous, events: [] };
  const number = parseChapterNumber(latest.number);
  const snapshot = {
    id: latest.id,
    label: latest.label,
    ...(number !== null ? { number } : {}),
    at: latest.at || '',
  };
  if (!previous) return { snapshot, events: [] };
  const prevNumber = parseChapterNumber(previous.number);
  if (previous.id === snapshot.id) return { snapshot: previous, events: [] };
  if (prevNumber !== null && number !== null) {
    if (number <= prevNumber) return { snapshot: previous, events: [] };
  } else if (previous.at && snapshot.at && snapshot.at <= previous.at) {
    return { snapshot: previous, events: [] };
  }
  const safeId = String(latest.id).replace(/[^a-z0-9_-]/gi, '').slice(0, 48);
  const safeComic = String(comicId).replace(/[^a-z0-9_-]/gi, '').slice(0, 32);
  return {
    snapshot,
    events: [{
      key: `comic-${safeComic}-${safeId}`,
      message: `${latest.label} is now available.`,
      chapterId: latest.id,
      ...(number !== null ? { chapterNumber: number } : {}),
    }],
  };
}

export function createReleaseCheck(loadDetails, canLoad, loadSeason, loadComicLatest = null) {
  let running = false;
  const deliveredAnnouncements = new Map();
  async function checkComics() {
    if (typeof loadComicLatest !== 'function') return;
    const targets = await comicReleaseTargets();
    const keys = [...targets.keys()].sort();
    if (!keys.length) return;
    const batch = (await claimReleaseBatch('comic', keys, 12)).map(key => targets.get(key));
    const baselines = await releaseSnapshots(batch.map(t => comicSnapshotKey(t.comicId, t.language))).catch(() => null);
    for (const target of batch) {
      try {
        const latest = await loadComicLatest(target.comicId, target.language);
        if (latest) {
          const previous = baselines?.get(comicSnapshotKey(target.comicId, target.language));
          if (previous && comicReleaseEvents(target.comicId, latest, previous).snapshot === previous) continue;
          await storeComicReleaseEvents(target.comicId, target.language, target.followers, previous => comicReleaseEvents(target.comicId, latest, previous));
        }
      } catch (error) {
        console.warn(`Comic release check failed for ${target.comicId} (${target.language}):`, error?.message || error);
      }
    }
  }
  async function check() {
    if (running) return;
    running = true;
    try {
      const targets = await releaseTargets();
      const series = [...targets.keys()].sort((a, b) => a - b);
      const announcements = await verifiedAnnouncements().catch(() => {
        console.error('Unable to load the verified announcement feed.');
        return [];
      });
      await processAnnouncements(announcements, targets, deliveredAnnouncements);
      if (canLoad() && series.length) {
        const batch = await claimReleaseBatch('tv', series, 20);
        await checkSeriesBatch(batch, targets, loadDetails, loadSeason);
      }
      await checkComics();
    } finally { running = false; }
  }
  return check;
}

export function monitorReleases(check) {
  const run = () => {
    void check().catch(error => console.error('Unable to check followed series releases:', error?.message || error));
  };
  const timer = setInterval(run, checkInterval);
  timer.unref();
  run();
  return () => clearInterval(timer);
}
