import { isAnimeTitle } from '@afterframe/shared/discover';
import { animeMalSource, animeVirtualEpisodeCoords } from './anime.mjs';
import { cacheMetadata } from './metadata.mjs';
import { fetchWithRetry, readJsonWithLimit } from '../http-client.mjs';

const verifiedCuts = {
  // Wayward Pines, checked against the CineSrc streams including the closing logos.
  'cinesrc/tv/53425/2/1': {
    durationMs: 2622334,
    segments: [
      { kind: 'intro', start: 412.33, end: 457.097 },
      { kind: 'credits', start: 2583, end: null },
    ],
  },
  'cinesrc/tv/53425/2/2': {
    durationMs: 2633834,
    segments: [
      { kind: 'intro', start: 215.17, end: 259.511 },
      { kind: 'credits', start: 2594, end: null },
    ],
  },
  // Slow Horses S5E2, checked against the 47:55 CineSrc cut.
  'cinesrc/tv/95480/5/2': {
    durationMs: 2875957,
    segments: [
      { kind: 'intro', start: 490, end: 533.5 },
      { kind: 'credits', start: 2799.678, end: null },
    ],
  },
};

/** @type {Record<string, 'intro' | 'recap' | 'credits'>} */
const aniSkipKind = {
  op: 'intro',
  'mixed-op': 'intro',
  ed: 'credits',
  'mixed-ed': 'credits',
  recap: 'recap',
};

/** @type {readonly ('intro' | 'recap' | 'credits' | 'preview')[]} */
const segmentKindList = ['intro', 'recap', 'credits', 'preview'];
/** @type {ReadonlySet<'intro' | 'recap' | 'credits' | 'preview'>} */
const segmentKinds = new Set(segmentKindList);
const imdbIdPattern = /^tt\d{6,10}$/;

/**
 * @typedef {'intro' | 'recap' | 'credits' | 'preview'} SegmentKind
 * @typedef {'verified' | 'aniskip' | 'skipdb' | 'theintrodb' | 'introdb'} SegmentSource
 * @typedef {{ kind: SegmentKind, start: number, end: number, autoSkip: boolean, source: SegmentSource, score: number, hasPostCredits?: boolean, needsCutEvidence?: boolean }} SegmentCandidate
 * @typedef {{ kind: SegmentKind, start: number, end: number, autoSkip: boolean, source: SegmentSource }} SkipSegmentOut
 */

/**
 * Sanity guard so mis-timed community segments never swallow actual show content.
 * @param {SegmentKind} kind
 * @param {number} start
 * @param {number} end
 * @param {number} durationSec
 */
export function isReasonableSegment(kind, start, end, durationSec) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(durationSec) || durationSec <= 0) return false;
  if (start < 0 || end <= start || end > durationSec + 0.5) return false;
  const length = end - start;
  if (length < 5) return false;
  if (kind === 'intro') {
    return length <= 180 && length <= durationSec * 0.16 && start <= durationSec * 0.35;
  }
  if (kind === 'recap') {
    return length <= 240 && length <= durationSec * 0.18 && start <= durationSec * 0.25;
  }
  if (kind === 'credits') {
    return start >= durationSec * 0.65 && length <= durationSec * 0.35;
  }
  if (kind === 'preview') {
    return start >= durationSec * 0.65 && length <= 180;
  }
  return false;
}

// IntroDB is keyed only by IMDb ID and episode. A shorter release can have
// the same length of closing titles but place them well inside the last scene.
function hasShorterIntroDbCut(entries, durationSec) {
  const intro = entries.find(s => s.source === 'theintrodb' && s.kind === 'intro' && s.autoSkip);
  const otherIntro = entries.find(s => s.source === 'introdb' && s.kind === 'intro');
  if (!intro || !otherIntro || intro.start - otherIntro.start <= 4 || intro.end - otherIntro.end <= 4) return false;
  const outro = entries.find(s => s.source === 'introdb' && s.kind === 'credits');
  if (!outro || outro.hasPostCredits || durationSec - outro.end < 60) return false;
  return entries.some(s => s.source === 'theintrodb' && s.kind === 'credits'
    && s.end === durationSec && Math.abs((s.end - s.start) - (outro.end - outro.start)) <= 4);
}

function hasConflictingSource(entry, group) {
  if (entry.source === 'aniskip' || entry.source === 'verified') return false;
  const otherSources = new Set(group.filter(other => other.source !== entry.source).map(other => other.source));
  const checkEnd = entry.kind !== 'credits' && entry.kind !== 'preview';
  for (const source of otherSources) {
    const agrees = group.some(other =>
      other.source === source
      && Math.abs(other.start - entry.start) <= 4
      && (!checkEnd || Math.abs(other.end - entry.end) <= 4),
    );
    if (!agrees) return true;
  }
  return false;
}

function scoreConsensusGroup(group) {
  return group
    .map(entry => {
      const corroborated = group.some(other =>
        other.source !== entry.source
        && Math.abs(other.start - entry.start) <= 4
        && Math.abs(other.end - entry.end) <= 4,
      );
      const conflicted = hasConflictingSource(entry, group);
      return {
        ...entry,
        score: entry.score + (corroborated ? 15 : 0),
        autoSkip: conflicted ? false : (entry.autoSkip || corroborated),
      };
    })
    .sort((a, b) => b.score - a.score || Number(b.autoSkip) - Number(a.autoSkip));
}

function collectCreditSegments(scored, source) {
  const sameSource = scored
    .filter(entry => entry.source === source)
    .sort((a, b) => a.start - b.start);
  /** @type {SegmentCandidate[]} */
  const deduped = [];
  for (const seg of sameSource) {
    const last = deduped.at(-1);
    if (!last || seg.start >= last.end - 1) deduped.push(seg);
    else if (seg.score > last.score) deduped[deduped.length - 1] = seg;
  }
  return deduped.map(seg => ({ kind: seg.kind, start: seg.start, end: seg.end, autoSkip: seg.autoSkip, source: seg.source }));
}

/**
 * Merge skip segment candidates from multiple independent databases per kind.
 * Promotes autoSkip when two distinct sources agree on start/end within ±4s.
 * @param {SegmentCandidate[]} candidates
 * @param {number} durationSec
 * @returns {SkipSegmentOut[]}
 */
export function mergeSkipCandidates(candidates, durationSec) {
  const usable = candidates.filter(entry =>
    entry && segmentKinds.has(entry.kind)
    && isReasonableSegment(entry.kind, entry.start, Math.min(entry.end, durationSec), durationSec),
  ).map(entry => ({
    ...entry,
    end: Math.min(entry.end, durationSec),
  }));

  const valid = hasShorterIntroDbCut(usable, durationSec)
    ? usable.filter(entry => entry.source !== 'introdb')
    : usable.filter(entry => !entry.needsCutEvidence);
  /** @type {SkipSegmentOut[]} */
  const merged = [];
  for (const kind of segmentKindList) {
    const group = valid.filter(entry => entry.kind === kind);
    if (!group.length) continue;

    // Cross-source consensus: two independent databases agreeing within ±4s boosts score & confirms autoSkip.
    const scored = scoreConsensusGroup(group);
    const winner = scored[0];

    if (kind === 'credits') {
      merged.push(...collectCreditSegments(scored, winner.source));
    } else {
      merged.push({
        kind: winner.kind,
        start: winner.start,
        end: winner.end,
        autoSkip: winner.autoSkip,
        source: winner.source,
      });
    }
  }
  return merged;
}

/**
 * Resolve TMDB title context (IMDb ID, TVDB ID, seasons) from cached TMDB basic title metadata.
 * @param {'movie' | 'tv'} type
 * @param {string} id
 * @returns {Promise<{ imdbId: string | null, tvdbId: number | undefined, seasons: any, isAnime: boolean } | null>}
 */
async function resolveTitleContext(type, id) {
  const { basicTitle, hasTmdbCredential } = await import('./tmdb.mjs');
  if (!hasTmdbCredential()) return null;
  const details = await basicTitle(type, id).catch(() => null);
  const raw = details?.imdb_id || details?.external_ids?.imdb_id || '';
  return {
    imdbId: imdbIdPattern.test(raw) ? raw : null,
    tvdbId: details?.external_ids?.tvdb_id,
    seasons: details?.seasons,
    isAnime: isAnimeTitle(details),
  };
}

function resolveAbsoluteAnimeSeasonCoords(ctx, season, episode) {
  if (!ctx?.isAnime || !Array.isArray(ctx.seasons)) return null;
  const seasonNum = Number(season);
  const epNum = Number(episode);
  if (!Number.isSafeInteger(seasonNum) || seasonNum <= 1 || !Number.isSafeInteger(epNum) || epNum < 1) return null;
  const byNum = new Map();
  for (const entry of ctx.seasons) {
    if (Number.isSafeInteger(entry?.season_number) && Number.isSafeInteger(entry?.episode_count) && entry.episode_count > 0) {
      byNum.set(entry.season_number, entry.episode_count);
    }
  }
  const currentCount = byNum.get(seasonNum);
  if (currentCount > 0 && epNum > currentCount) return { season: '1', episode: String(epNum) };
  let prior = 0;
  for (let s = 1; s < seasonNum; s++) {
    const count = byNum.get(s);
    if (!count) return null;
    prior += count;
  }
  return { season: '1', episode: String(prior + epNum) };
}

function scoreAniSkipEntry(isMixed, reportedLen, durationSec) {
  if (!Number.isFinite(reportedLen) || reportedLen <= 0) {
    return { score: isMixed ? 60 : 68, autoSkip: false };
  }
  const diff = Math.abs(reportedLen - durationSec);
  if (diff > 12) return null;
  if (diff > 3.5) return { score: isMixed ? 64 : 74, autoSkip: false };
  return { score: isMixed ? 88 : 125, autoSkip: !isMixed };
}

function parseAniSkipEntry(entry, durationSec) {
  const skipType = String(entry?.skipType || '');
  const kind = aniSkipKind[skipType];
  const start = Number(entry?.interval?.startTime);
  const rawEnd = Number(entry?.interval?.endTime);
  if (!kind || !Number.isFinite(start) || !Number.isFinite(rawEnd)) return null;
  const end = Math.min(durationSec, rawEnd);
  const scored = scoreAniSkipEntry(skipType.startsWith('mixed-'), Number(entry?.episodeLength), durationSec);
  if (!scored || !isReasonableSegment(kind, start, end, durationSec)) return null;
  return { kind, start, end, autoSkip: scored.autoSkip, source: /** @type {SegmentSource} */ ('aniskip'), score: scored.score };
}

/**
 * Parse AniSkip v2 response entries into scored candidates.
 * @param {any} payload
 * @param {number} durationSec
 * @returns {SegmentCandidate[]}
 */
export function parseAniSkipPayload(payload, durationSec) {
  if (!payload?.found || !Array.isArray(payload.results)) return [];
  /** @type {SegmentCandidate[]} */
  const found = [];
  for (const entry of payload.results) {
    const parsed = parseAniSkipEntry(entry, durationSec);
    if (parsed) found.push(parsed);
  }
  return found;
}

/**
 * AniSkip v2: best-in-class anime opening/ending/recap database (keyed by MAL ID).
 * @param {'movie' | 'tv'} type
 * @param {string} id
 * @param {string} season
 * @param {string} episode
 * @param {number} durationSec
 * @returns {Promise<SegmentCandidate[]>}
 */
async function loadAniSkipSegments(type, id, season, episode, durationSec, mappingOptions = undefined) {
  const mapped = await animeMalSource(type, id, Number(season || 1), type === 'tv' ? Number(episode) : 1, mappingOptions).catch(() => null);
  if (!mapped?.malId) return [];
  const { malId } = mapped;
  // Fetch with episodeLength=0 so all crowdsourced cuts are returned and scored against durationSec locally.
  const payload = await cacheMetadata(`aniskip:v2:${malId}:${mapped.episode}`, 6 * 3600000, async () => {
    const url = new URL(`https://api.aniskip.com/v2/skip-times/${malId}/${mapped.episode}`);
    for (const skipType of ['op', 'ed', 'recap', 'mixed-op', 'mixed-ed']) {
      url.searchParams.append('types', skipType);
    }
    url.searchParams.set('episodeLength', '0');
    const response = await fetchWithRetry(url, { redirect: 'error' }, { timeoutMs: 4500, retries: 0, hostKey: 'aniskip' });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw new Error(`Segment source returned ${response.status}`);
    }
    return readJsonWithLimit(response, 512 * 1024);
  }).catch(() => null);
  return parseAniSkipPayload(payload, durationSec);
}

function bucketDurationSec(durationSec) {
  return Math.max(60, Math.floor(durationSec / 5) * 5 + 2);
}

function toMilliseconds(msValue, secValue) {
  const fallback = Number.isFinite(secValue) ? secValue * 1000 : Number.NaN;
  return Number(msValue ?? fallback);
}

function scoreSkipDbMatch(kind, match, adjusted, confidence) {
  if (match === 'exact') return { score: 94 + Math.min(5, confidence * 5), autoSkip: confidence >= 0.8 };
  if (match === 'shifted' || adjusted === true) {
    return { score: 84 + Math.min(5, confidence * 5), autoSkip: (kind === 'credits' || kind === 'preview') && confidence >= 0.8 };
  }
  if (match === 'out-of-range') return { score: 52, autoSkip: false };
  return { score: 72 + Math.min(6, confidence * 6), autoSkip: false };
}

function parseSkipDbEntry(entry, kind, durationSec) {
  if (!entry || typeof entry !== 'object') return null;
  const startMs = toMilliseconds(entry.start_ms, entry.start_sec);
  const endMs = toMilliseconds(entry.end_ms, entry.end_sec);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const match = String(entry.match || '');
  const maxOutOfRangeMs = (kind === 'intro' || kind === 'recap') ? 60000 : 20000;
  if (match === 'out-of-range' && Math.abs(Number(entry.offset_ms ?? 0)) > maxOutOfRangeMs) return null;
  const start = startMs / 1000;
  const end = Math.min(durationSec, endMs / 1000);
  if (!isReasonableSegment(kind, start, end, durationSec)) return null;
  const rawConfidence = entry.confidence === undefined || entry.confidence === null ? 0.7 : Number(entry.confidence);
  if (!Number.isFinite(rawConfidence) || rawConfidence < 0.65) return null;
  const { score, autoSkip } = scoreSkipDbMatch(kind, match, entry.adjusted, rawConfidence);
  return { kind, start, end, autoSkip, source: /** @type {SegmentSource} */ ('skipdb'), score };
}

/**
 * Parse SkipDB response into scored candidates.
 * @param {any} data
 * @param {number} durationSec
 * @returns {SegmentCandidate[]}
 */
export function parseSkipDbPayload(data, durationSec) {
  const segs = data?.segments;
  if (!segs || typeof segs !== 'object') return [];
  /** @type {readonly [string, SegmentKind][]} */
  const mapping = [['intro', 'intro'], ['recap', 'recap'], ['outro', 'credits'], ['preview', 'preview']];
  /** @type {SegmentCandidate[]} */
  const found = [];
  for (const [key, kind] of mapping) {
    const parsed = parseSkipDbEntry(segs[key], kind, durationSec);
    if (parsed) found.push(parsed);
  }
  return found;
}

/**
 * SkipDB (skipdb.tv): duration-aware skip segments with smart offset shifting for movies & TV.
 * @param {'movie' | 'tv'} type
 * @param {string | null} imdbId
 * @param {string} season
 * @param {string} episode
 * @param {number} durationSec
 * @returns {Promise<SegmentCandidate[]>}
 */
async function loadSkipDbSegments(type, imdbId, season, episode, durationSec) {
  if (!imdbId) return [];
  const roundedSec = bucketDurationSec(durationSec);
  const scope = type === 'tv' ? `${season}:${episode}` : 'movie';
  const cacheKey = `skipdb:v2:${imdbId}:${scope}:${roundedSec}`;
  const data = await cacheMetadata(cacheKey, 6 * 3600000, async () => {
    const url = new URL('https://api.skipdb.tv/api/segments');
    url.searchParams.set('imdb_id', imdbId);
    url.searchParams.set('duration', String(roundedSec));
    if (type === 'tv') {
      url.searchParams.set('season', season);
      url.searchParams.set('episode', episode);
    }
    const response = await fetchWithRetry(url, { redirect: 'error' }, { timeoutMs: 4500, retries: 0, hostKey: 'skipdb' });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw new Error(`Segment source returned ${response.status}`);
    }
    return readJsonWithLimit(response, 512 * 1024);
  }).catch(() => null);
  return parseSkipDbPayload(data, durationSec);
}

function theIntroDbBaseScore(exactCut, deltaMs) {
  if (exactCut) return 86;
  return deltaMs <= 10000 ? 68 : 58;
}

function parseTheIntroDbEntry(entry, kind, durationMs, durationSec, deltaMs, exactCut) {
  if (entry.start_ms != null && !Number.isFinite(entry.start_ms)) return null;
  if (!Number.isFinite(entry.end_ms) && ((kind !== 'credits' && kind !== 'preview') || entry.end_ms !== null)) return null;
  const start = (entry.start_ms ?? 0) / 1000;
  const end = (entry.end_ms === null ? durationMs : Math.min(entry.end_ms, durationMs)) / 1000;
  if (!isReasonableSegment(kind, start, end, durationSec)) return null;
  const votes = Number(entry.submission_count ?? 0);
  const confidence = Number(entry.confidence);
  const base = theIntroDbBaseScore(exactCut, deltaMs);
  const autoSkip = exactCut && votes >= 2 && confidence >= 0.78;
  return {
    kind, start, end, autoSkip, source: /** @type {SegmentSource} */ ('theintrodb'),
    score: base + Math.min(8, votes * 2) + Math.min(6, confidence * 6),
    needsCutEvidence: votes < 2 && confidence < 0.65,
  };
}

function parseTheIntroDbKind(data, kind, durationMs, durationSec, deltaMs, exactCut) {
  if ((kind === 'credits' || kind === 'preview') && deltaMs > 10000) return [];
  const entries = Array.isArray(data[kind]) ? data[kind] : [];
  const filtered = entries.filter(entry => {
    if (!Number.isFinite(entry?.confidence)) return false;
    const votes = Number(entry?.submission_count ?? 0);
    // Keep weak exact-cut terminal markers only for the cut comparison above.
    if (kind === 'credits' && exactCut && entry.end_ms === null && votes >= 1 && entry.confidence >= 0.6) return true;
    return entry.confidence >= 0.65 || (votes >= 2 && entry.confidence >= 0.6);
  });
  if (kind !== 'credits') {
    filtered.sort((a, b) => (b.submission_count ?? 0) - (a.submission_count ?? 0) || b.confidence - a.confidence);
  }
  /** @type {SegmentCandidate[]} */
  const found = [];
  for (const entry of filtered) {
    const parsed = parseTheIntroDbEntry(entry, kind, durationMs, durationSec, deltaMs, exactCut);
    if (parsed) found.push(parsed);
  }
  return found;
}

/**
 * Parse TheIntroDB v4 response into scored candidates.
 * @param {any} data
 * @param {'movie' | 'tv'} type
 * @param {number} durationMs
 * @returns {SegmentCandidate[]}
 */
export function parseTheIntroDbPayload(data, type, durationMs) {
  if (data?.type !== type || !Number.isFinite(data.group_duration_ms)) return [];
  const deltaMs = Math.abs(data.group_duration_ms - durationMs);
  // Reject wildly different cuts (> 60s). Credits need a tight cut match (<= 10s) so end-card differences never misplace them;
  // intros/recaps occur near the start and stay valid as manual skips even when end credits/logos differ by 15–60s.
  if (deltaMs > 60000) return [];
  const exactCut = deltaMs <= 2000;
  const durationSec = durationMs / 1000;
  /** @type {SegmentCandidate[]} */
  const found = [];
  for (const kind of segmentKindList) {
    found.push(...parseTheIntroDbKind(data, kind, durationMs, durationSec, deltaMs, exactCut));
  }
  return found;
}

/**
 * TheIntroDB v4 (theintrodb.org): high-consensus multi-user segments for movies & TV.
 * @param {'movie' | 'tv'} type
 * @param {string} id
 * @param {string} season
 * @param {string} episode
 * @param {number} durationMs
 * @returns {Promise<SegmentCandidate[]>}
 */
async function loadTheIntroDbSegments(type, id, season, episode, durationMs, mappingOptions = undefined) {
  const virtualCoords = type === 'tv'
    ? await animeVirtualEpisodeCoords(id, season, episode, mappingOptions).catch(() => null)
    : null;
  const effectiveSeason = virtualCoords ? String(virtualCoords.season) : season;
  const effectiveEpisode = virtualCoords ? String(virtualCoords.episode) : episode;
  const roundedSec = bucketDurationSec(durationMs / 1000);
  const scope = type === 'tv' ? `${effectiveSeason}:${effectiveEpisode}` : 'movie';
  const cacheKey = `theintrodb:v5:${type}:${id}:${scope}:${roundedSec}`;
  const data = await cacheMetadata(cacheKey, 6 * 3600000, async () => {
    const upstream = new URL('https://api.theintrodb.org/v4/media');
    upstream.search = new URLSearchParams({
      tmdb_id: id,
      type,
      duration_ms: String(roundedSec * 1000),
      details: 'true',
      ...(type === 'tv' ? { season: effectiveSeason, episode: effectiveEpisode } : {}),
    }).toString();
    const response = await fetchWithRetry(upstream, { redirect: 'error' }, { timeoutMs: 5000, retries: 0, hostKey: 'theintrodb' });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw new Error(`TheIntroDB returned ${response.status}`);
    }
    return readJsonWithLimit(response, 512 * 1024);
  }).catch(() => null);
  return parseTheIntroDbPayload(data, type, durationMs);
}

function parseIntroDbEntry(entry, kind, durationSec, postCreditsStartMs) {
  if (!entry || typeof entry !== 'object') return null;
  const startMs = toMilliseconds(entry.start_ms, entry.start_sec);
  let endMs = toMilliseconds(entry.end_ms, entry.end_sec);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs > durationSec * 1000 + 30000) return null;
  if (kind === 'credits' && Number.isFinite(postCreditsStartMs) && postCreditsStartMs > startMs + 5000 && postCreditsStartMs < endMs) {
    endMs = postCreditsStartMs;
  }
  const start = startMs / 1000;
  const end = Math.min(durationSec, endMs / 1000);
  const confidence = entry.confidence === undefined || entry.confidence === null ? 0.7 : Number(entry.confidence);
  if (!Number.isFinite(confidence) || confidence < 0.65 || !isReasonableSegment(kind, start, end, durationSec)) return null;
  const votes = Number(entry.submission_count ?? 1);
  const score = (votes >= 2 ? 78 : 64) + Math.min(6, confidence * 6);
  return {
    kind, start, end, autoSkip: false, source: /** @type {SegmentSource} */ ('introdb'), score,
    hasPostCredits: Number.isFinite(postCreditsStartMs),
  };
}

/**
 * Parse IntroDB (introdb.app) response into scored candidates.
 * @param {any} data
 * @param {number} durationSec
 * @returns {SegmentCandidate[]}
 */
export function parseIntroDbPayload(data, durationSec) {
  if (!data || typeof data !== 'object') return [];
  /** @type {readonly [string, SegmentKind][]} */
  const mapping = [['intro', 'intro'], ['recap', 'recap'], ['outro', 'credits']];
  const postCreditsStartMs = toMilliseconds(data.post_credits?.start_ms, data.post_credits?.start_sec);
  /** @type {SegmentCandidate[]} */
  const found = [];
  for (const [key, kind] of mapping) {
    const parsed = parseIntroDbEntry(data[key], kind, durationSec, postCreditsStartMs);
    if (parsed) found.push(parsed);
  }
  return found;
}

/**
 * IntroDB (introdb.app): broad community TV skip timestamps keyed by IMDb ID.
 * @param {'movie' | 'tv'} type
 * @param {string | null} imdbId
 * @param {string} season
 * @param {string} episode
 * @param {number} durationSec
 * @returns {Promise<SegmentCandidate[]>}
 */
async function loadIntroDbSegments(type, imdbId, season, episode, durationSec) {
  if (type !== 'tv' || !imdbId) return [];
  const cacheKey = `introdb:v1:${imdbId}:${season}:${episode}`;
  const data = await cacheMetadata(cacheKey, 6 * 3600000, async () => {
    const url = new URL('https://api.introdb.app/segments');
    url.searchParams.set('imdb_id', imdbId);
    url.searchParams.set('season', season);
    url.searchParams.set('episode', episode);
    const response = await fetchWithRetry(url, { redirect: 'error' }, { timeoutMs: 4500, retries: 0, hostKey: 'introdb' });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw new Error(`Segment source returned ${response.status}`);
    }
    return readJsonWithLimit(response, 512 * 1024);
  }).catch(() => null);
  return parseIntroDbPayload(data, durationSec);
}

/** @param {URLSearchParams} searchParams */
export async function loadSegments(searchParams) {
  const id = searchParams.get('id') || '';
  const type = searchParams.get('type');
  const duration = Number(searchParams.get('duration'));
  const season = searchParams.get('season') || '';
  const episode = searchParams.get('episode') || '';
  if (!/^\d{1,10}$/.test(id) || (type !== 'movie' && type !== 'tv') || !Number.isInteger(duration) || duration < 60000 || duration > 86400000
    || (type === 'tv' && (!/^\d{1,4}$/.test(season) || !/^[1-9]\d{0,3}$/.test(episode)))) {
    return { status: 400, body: { error: 'Invalid playback coordinates.' } };
  }
  const durationSec = duration / 1000;
  const verified = verifiedCuts[`${searchParams.get('source')}/${type}/${id}/${season}/${episode}`];
  if (verified && Math.abs(verified.durationMs - duration) <= 200) {
    return {
      status: 200,
      body: {
        segments: verified.segments.map(segment => ({
          ...segment,
          end: segment.end ?? durationSec,
          autoSkip: true,
          source: 'verified',
        })),
      },
    };
  }

  // Resolve TMDB metadata (instant cached hit during playback) for IMDb ID, TVDB fallback, and virtual season coordinates.
  const titleContextPromise = resolveTitleContext(type, id);
  const resolveEffective = async ctx => {
    const virtualCoords = type === 'tv'
      ? await animeVirtualEpisodeCoords(id, season, episode, ctx ?? undefined).catch(() => null)
      : null;
    const effectiveSeason = virtualCoords ? String(virtualCoords.season) : season;
    const effectiveEpisode = virtualCoords ? String(virtualCoords.episode) : episode;
    const absCoords = type === 'tv' && !virtualCoords
      ? resolveAbsoluteAnimeSeasonCoords(ctx, season, episode)
      : null;
    return { effectiveSeason, effectiveEpisode, absCoords };
  };
  const [aniSkipRes, theIntroDbRes, skipDbRes, introDbRes] = await Promise.allSettled([
    titleContextPromise.then(ctx => loadAniSkipSegments(type, id, season, episode, durationSec, ctx ?? undefined)),
    titleContextPromise.then(ctx => loadTheIntroDbSegments(type, id, season, episode, duration, ctx ?? undefined)),
    titleContextPromise.then(async ctx => {
      const { effectiveSeason, effectiveEpisode, absCoords } = await resolveEffective(ctx);
      const primary = await loadSkipDbSegments(type, ctx?.imdbId ?? null, effectiveSeason, effectiveEpisode, durationSec);
      if (primary.length || !absCoords) return primary;
      return loadSkipDbSegments(type, ctx?.imdbId ?? null, absCoords.season, absCoords.episode, durationSec);
    }),
    titleContextPromise.then(async ctx => {
      const { effectiveSeason, effectiveEpisode, absCoords } = await resolveEffective(ctx);
      const primary = await loadIntroDbSegments(type, ctx?.imdbId ?? null, effectiveSeason, effectiveEpisode, durationSec);
      if (primary.length || !absCoords) return primary;
      return loadIntroDbSegments(type, ctx?.imdbId ?? null, absCoords.season, absCoords.episode, durationSec);
    }),
  ]);

  /** @type {SegmentCandidate[]} */
  const candidates = [
    ...(aniSkipRes.status === 'fulfilled' ? aniSkipRes.value : []),
    ...(theIntroDbRes.status === 'fulfilled' ? theIntroDbRes.value : []),
    ...(skipDbRes.status === 'fulfilled' ? skipDbRes.value : []),
    ...(introDbRes.status === 'fulfilled' ? introDbRes.value : []),
  ];

  return { status: 200, body: { segments: mergeSkipCandidates(candidates, durationSec) } };
}
