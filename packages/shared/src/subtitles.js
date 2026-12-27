import { isAnimeTitle } from './discover.js';

const subtitleOrigin = 'https://subs.bright67.online';
const openSubtitlesOrigin = 'https://opensubtitles-v3.strem.io';
const downloadOrigin = 'https://subs5.strem.io';
const cueTiming = /^\s*((?:\d{1,3}:)?\d{2}:\d{2}[.,]\d{1,3})\s+-->\s+((?:\d{1,3}:)?\d{2}:\d{2}[.,]\d{1,3})(.*)$/;
const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
const languageAliases = {
  pob: 'Portuguese (Brazil)',
  pb: 'Portuguese (Brazil)',
  'pt-br': 'Portuguese (Brazil)',
  'pt-pt': 'Portuguese (Portugal)',
  scc: 'Serbian',
  srp: 'Serbian',
  rum: 'Romanian',
  ron: 'Romanian',
  cze: 'Czech',
  ces: 'Czech',
  dut: 'Dutch',
  nld: 'Dutch',
  fre: 'French',
  fra: 'French',
  ger: 'German',
  deu: 'German',
  gre: 'Greek',
  ell: 'Greek',
  chi: 'Chinese',
  zho: 'Chinese',
  ze: 'Chinese (Bilingual)',
  'zh-cn': 'Chinese (Simplified)',
  'zh-hans': 'Chinese (Simplified)',
  'zh-tw': 'Chinese (Traditional)',
  'zh-hant': 'Chinese (Traditional)',
  'es-419': 'Spanish (Latin America)',
  'es-la': 'Spanish (Latin America)',
  baq: 'Basque',
  bur: 'Burmese',
  geo: 'Georgian',
  ice: 'Icelandic',
  mac: 'Macedonian',
  mao: 'Maori',
  may: 'Malay',
  per: 'Persian',
  slo: 'Slovak',
  tib: 'Tibetan',
  wel: 'Welsh',
  alb: 'Albanian',
  arm: 'Armenian',
  mne: 'Montenegrin',
  spl: 'Spanish (Latin America)',
};

const forcedPatterns = [
  /\bforced\b/i,
  /\bforeign[\s._-]*(?:parts?|audio|dialogue|dialog|only|subs?|languages?)\b/i,
  /\bnon[\s._-]*english(?:[\s._-]*parts?)?(?:[\s._-]*only)?\b/i,
  /\bsigns?\s*(?:&|and|\+)\s*songs?\b/i,
];
const forcedLanguageNames = new Set([
  'spanish', 'french', 'german', 'russian', 'japanese', 'korean', 'chinese',
  'mandarin', 'cantonese', 'arabic', 'italian', 'portuguese', 'polish',
  'turkish', 'hindi', 'latin', 'elvish', 'dothraki', 'valyrian', 'klingon',
  'navi', "na'vi", 'alien',
]);
const forcedLanguagePartPattern = /\b([a-z]+(?:'[a-z]+)?)[\s._-]+(?:parts?|only|dialogue|dialog)\b/gi;
const sdhPattern = /\b(?:sdh|hearing[\s._-]*impaired)\b/i;
const hiTagPattern = /(?:^|[.\-_([\s])HI(?=[.\-_)\]\s]|$)/;
const hiExtPattern = /[.\-_]hi\.(?:srt|vtt)$/i;
const ccPattern = /\bcc\b|\bclosed[\s._-]+captions?\b|\[cc\]|\(cc\)/i;
const dubScriptPattern = /\bdub(?:titles?|[\s._-]*(?:cc|captions?|subs?|script))\b|\benglish[\s._-]+dub\b/i;
const japaneseSubPattern = /(?:\bjapanese\b|\bcr\b|\bcrunchyroll\b|\bsub(?:bed|s)?\b)/i;
const openSubFileIdPattern = /\/file\/(\d+)(?:\/|$)/;
const brightGraceMs = 2500;
const supportedFormats = new Set(['srt', 'vtt', 'ass', 'ssa']);
const releaseGroupNoise = new Set([
  'dl', 'rip', 'web', 'webrip', 'webdl', 'hdtv', 'bluray', 'brrip', 'bdrip',
  'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'aac', 'ddp', 'ac3',
  'hi', 'sdh', 'cc', 'forced', 'proper', 'repack',
  'en', 'eng', 'english', 'sub', 'subs', 'srt', 'vtt', 'hd',
  '1080p', '720p', '2160p', '4k',
]);

function cleanReleaseGroupToken(value) {
  if (typeof value !== 'string') return '';
  const token = value.replace(/[)\]_].*$/, '').trim().toLowerCase();
  if (!/^[a-z0-9]{2,20}$/.test(token) || /^\d+$/.test(token)) return '';
  if (releaseGroupNoise.has(token) || /^track\d+$/.test(token)) return '';
  return token;
}

export function extractSubtitleReleaseGroup(release = '', explicitGroup = '') {
  const fromExplicit = cleanReleaseGroupToken(explicitGroup);
  if (fromExplicit) return fromExplicit;
  if (typeof release !== 'string' || !release.trim()) return '';
  const cleaned = release
    .trim()
    .replace(/\.(?:srt|vtt)$/i, '')
    .replace(/(?:[\s._-]+(?:no[\s._-]*hi|hi|sdh|cc|forced|eng|en))+$/i, '')
    .replace(/_track\d+$/i, '')
    .replace(/[)\]]+$/, '');
  const match = /-([A-Za-z0-9]{2,20})$/.exec(cleaned);
  return match ? cleanReleaseGroupToken(match[1]) : '';
}

function matchesForcedLanguagePart(text) {
  for (const match of text.matchAll(forcedLanguagePartPattern)) {
    if (forcedLanguageNames.has(match[1].toLowerCase())) return true;
  }
  return false;
}

function stripTitlePrefix(text, title) {
  if (!title) return text;
  const escaped = title.trim()
    .replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
    .replaceAll(/\s+/g, String.raw`[\s._:-]+`);
  if (!escaped) return text;
  return text.replace(new RegExp(String.raw`^\s*${escaped}(?=[\s._:(\[]|$)`, 'i'), '');
}

function cleanReleaseName(value) {
  if (typeof value !== 'string') return '';
  return value.split(/[/\\]/).at(-1).replace(/\.(?:srt|vtt)$/i, '').trim().slice(0, 100);
}

export function isForcedSubtitle(text, title = '') {
  if (typeof text !== 'string' || !text.trim()) return false;
  const cleaned = stripTitlePrefix(text, title);
  return forcedPatterns.some(pattern => pattern.test(cleaned)) || matchesForcedLanguagePart(cleaned);
}

export function isHearingImpairedSubtitle(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return sdhPattern.test(text) || hiTagPattern.test(text) || hiExtPattern.test(text);
}

export function isClosedCaptionSubtitle(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return ccPattern.test(text);
}

export function isDubScriptSubtitle(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return dubScriptPattern.test(text);
}

function isLikelyJapaneseSubRelease(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (isClosedCaptionSubtitle(text) || isHearingImpairedSubtitle(text) || isDubScriptSubtitle(text)) return false;
  return japaneseSubPattern.test(text);
}

export function playbackLanguage(value) {
  const name = value?.trim() || '';
  if (!name) return '';
  const lower = name.toLowerCase().replaceAll('_', '-');
  if (Object.hasOwn(languageAliases, lower)) return languageAliases[lower];
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(lower)) return name;
  return languageNames.of(lower.split('-')[0]) || name;
}

export function samePlaybackLanguage(first, second) {
  return Boolean(first && second) && playbackLanguage(first).toLowerCase() === playbackLanguage(second).toLowerCase();
}

async function subtitleRequest(url, signal) {
  const response = await fetch(url, {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!response.ok) throw new Error('Subtitles are temporarily unavailable.');
  return response;
}

function sortTracks(tracks) {
  return tracks.sort((a, b) => (
    a.language.localeCompare(b.language)
    || Number(Boolean(a.forced)) - Number(Boolean(b.forced))
    || Number(Boolean(a.hearingImpaired)) - Number(Boolean(b.hearingImpaired))
  ));
}

function optionalTrackFlags(forced, hearingImpaired, closedCaption = false, dubScript = false, subScript = false) {
  return {
    ...(forced ? { forced: true } : {}),
    ...(hearingImpaired ? { hearingImpaired: true } : {}),
    ...(closedCaption ? { closedCaption: true } : {}),
    ...(dubScript ? { dubScript: true } : {}),
    ...(subScript ? { subScript: true } : {}),
  };
}

function dubTrackTier(track) {
  if (track.subScript) return 5;
  if (track.forced) return 4;
  if (track.dubScript) return 0;
  if (track.closedCaption || track.hearingImpaired) return 1;
  if (!isLikelyJapaneseSubRelease(track.release || '')) return 2;
  return 3;
}

export function orderTracksForAudio(tracks, { language, preferDubCaptions = false } = {}) {
  const matching = (Array.isArray(tracks) ? tracks : []).filter(t => samePlaybackLanguage(t.language, language));
  if (!preferDubCaptions) {
    return matching.sort((a, b) => (
      Number(Boolean(a.forced)) - Number(Boolean(b.forced))
      || Number(Boolean(a.hearingImpaired || a.closedCaption)) - Number(Boolean(b.hearingImpaired || b.closedCaption))
      || Number(Boolean(a.dubScript)) - Number(Boolean(b.dubScript))
    ));
  }
  return matching
    .map((track, idx) => ({ track, idx, tier: dubTrackTier(track) }))
    .sort((a, b) => a.tier - b.tier || a.idx - b.idx)
    .map(entry => entry.track);
}

function parseOpenSubtitleEntry(entry, title, seen) {
  const url = typeof entry?.url === 'string' ? URL.parse(entry.url) : null;
  const language = typeof entry?.lang === 'string' ? playbackLanguage(entry.lang) : '';
  if (!language || url?.origin !== downloadOrigin || url.username || url.password || !/^\/[a-z-]+\/download\//i.test(url.pathname) || seen.has(url.href)) {
    return [];
  }
  seen.add(url.href);
  const metaParts = [entry.label, entry.movieReleaseName, entry.subtitleFileName].filter(v => typeof v === 'string' && v.trim());
  const metaText = metaParts.join(' ');
  const release = cleanReleaseName(metaParts[0] || '');
  const forced = isForcedSubtitle(metaText, title);
  const hearingImpaired = isHearingImpairedSubtitle(metaText);
  const closedCaption = isClosedCaptionSubtitle(metaText);
  const dubScript = isDubScriptSubtitle(metaText);
  const fileId = openSubFileIdPattern.exec(url.pathname)?.[1] || '';
  const releaseGroup = extractSubtitleReleaseGroup(metaParts.join(' '), entry.releaseGroup);
  return [{
    url: url.href,
    language,
    release,
    ...(releaseGroup ? { releaseGroup } : {}),
    ...optionalTrackFlags(forced, hearingImpaired, closedCaption, dubScript),
    _fileId: fileId,
  }];
}

async function openSubtitles(item, loadItemDetails, episode, signal) {
  let imdb = item.imdb;
  if (!imdb) {
    const details = await loadItemDetails();
    imdb = details?.external_ids?.imdb_id || details?.imdb_id;
  }
  if (!/^tt\d{5,12}$/.test(imdb)) return [];
  const id = episode ? `${imdb}:${episode.season}:${episode.number}` : imdb;
  const response = await subtitleRequest(`${openSubtitlesOrigin}/subtitles/${episode ? 'series' : 'movie'}/${id}.json`, signal);
  const { subtitles } = await response.json();
  const seen = new Set();
  return (Array.isArray(subtitles) ? subtitles : []).flatMap(entry => parseOpenSubtitleEntry(entry, item.title, seen));
}

function extractBrightUrl(entry) {
  if (!supportedFormats.has(entry?.format) || typeof entry.url !== 'string') return null;
  if (Array.isArray(entry.qualityWarnings) && entry.qualityWarnings.includes('no-timed-cues-detected')) return null;
  const url = URL.parse(entry.url);
  if (url?.origin !== subtitleOrigin || url.username || url.password || !/^\/c(?:\/|$)/.test(url.pathname)) return null;
  return url;
}

function extractNumericId(id) {
  if (typeof id !== 'string' && typeof id !== 'number') return '';
  const text = String(id);
  return /^\d+$/.test(text) ? text : '';
}

function parseBrightEntry(entry, title) {
  const url = extractBrightUrl(entry);
  if (!url) return null;
  const language = [entry.display, entry.languageName, entry.language].find(value => typeof value === 'string' && value.trim());
  if (!language) return null;
  const extraReleases = Array.isArray(entry.releases) ? entry.releases.filter(v => typeof v === 'string') : [];
  const metaText = [entry.release, entry.fileName, ...extraReleases].filter(v => typeof v === 'string' && v.trim()).join(' ');
  const forced = Boolean(entry.isForced) || isForcedSubtitle(metaText, title);
  const hearingImpaired = Boolean(entry.isHearingImpaired) || isHearingImpairedSubtitle(metaText);
  const closedCaption = isClosedCaptionSubtitle(metaText);
  const dubScript = isDubScriptSubtitle(metaText);
  const releaseGroup = extractSubtitleReleaseGroup(entry.release || entry.fileName || '', entry.releaseGroup);
  return {
    url: url.href,
    language: playbackLanguage(language).slice(0, 50),
    release: cleanReleaseName(entry.release || entry.fileName || ''),
    ...(releaseGroup ? { releaseGroup } : {}),
    ...optionalTrackFlags(forced, hearingImpaired, closedCaption, dubScript),
    _fileId: extractNumericId(entry.id),
  };
}

async function brightSubtitles(item, episode, signal) {
  const search = new URL('/search', subtitleOrigin);
  search.searchParams.set('id', item.id);
  if (episode) {
    search.searchParams.set('season', episode.season);
    search.searchParams.set('episode', episode.number);
  }
  const response = await fetch(search, {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (response.status === 404) return [];
  if (response.status === 400) {
    const body = await response.json().catch(() => null);
    if (typeof body?.message === 'string' && /no subtitles found/i.test(body.message)) return [];
    throw new Error('Subtitles are temporarily unavailable.');
  }
  if (!response.ok) throw new Error('Subtitles are temporarily unavailable.');
  const results = await response.json();
  if (!Array.isArray(results)) throw new Error('Subtitles are temporarily unavailable.');
  const tracks = new Map();
  for (const entry of results) {
    const track = parseBrightEntry(entry, item.title);
    if (track && !tracks.has(track.url)) tracks.set(track.url, track);
  }
  return [...tracks.values()];
}

function stripInternal(track) {
  const { url, language, release, releaseGroup, forced, hearingImpaired, closedCaption, dubScript, subScript } = track;
  return {
    url,
    language,
    release,
    ...(releaseGroup ? { releaseGroup } : {}),
    ...optionalTrackFlags(forced, hearingImpaired, closedCaption, dubScript, subScript),
  };
}

async function waitForBrightSubtitles(brightPromise, brightController, openResult) {
  if (!openResult.ok || openResult.tracks.length === 0) return brightPromise;
  let timer;
  const result = await Promise.race([
    brightPromise,
    new Promise(resolve => {
      timer = setTimeout(() => {
        brightController.abort();
        resolve({ ok: false, tracks: [] });
      }, brightGraceMs);
    }),
  ]);
  clearTimeout(timer);
  return result;
}

function appendExtraForcedTracks(merged, brightTracks, coveredFileIds) {
  const forcedPerLang = new Map();
  for (const track of merged) {
    if (track.forced) forcedPerLang.set(track.language, (forcedPerLang.get(track.language) ?? 0) + 1);
  }
  for (const track of brightTracks) {
    if (!track.forced) continue;
    if (track._fileId && coveredFileIds.has(track._fileId)) continue;
    const count = forcedPerLang.get(track.language) ?? 0;
    if (count >= 3) continue;
    forcedPerLang.set(track.language, count + 1);
    merged.push(stripInternal(track));
  }
}

function appendExtraDubCaptionTracks(merged, brightTracks, coveredFileIds) {
  const seenUrls = new Set(merged.map(t => t.url));
  const dubPerLang = new Map();
  for (const track of merged) {
    if (!track.forced && (track.closedCaption || track.hearingImpaired || track.dubScript)) {
      dubPerLang.set(track.language, (dubPerLang.get(track.language) ?? 0) + 1);
    }
  }
  for (const track of brightTracks) {
    if (track.forced || seenUrls.has(track.url)) continue;
    if (!track.closedCaption && !track.hearingImpaired && !track.dubScript) continue;
    if (track._fileId && coveredFileIds.has(track._fileId)) continue;
    const count = dubPerLang.get(track.language) ?? 0;
    if (count >= 3) continue;
    dubPerLang.set(track.language, count + 1);
    seenUrls.add(track.url);
    merged.push(stripInternal(track));
  }
}

function appendExtraNormalTracks(merged, brightTracks, coveredFileIds) {
  const seenUrls = new Set(merged.map(t => t.url));
  const normalPerLang = new Map();
  const addedPerLang = new Map();
  for (const track of merged) {
    if (!track.forced) normalPerLang.set(track.language, (normalPerLang.get(track.language) ?? 0) + 1);
  }
  for (const track of brightTracks) {
    if (track.forced || seenUrls.has(track.url)) continue;
    if (track._fileId && coveredFileIds.has(track._fileId)) continue;
    const hadOpen = normalPerLang.get(track.language) ?? 0;
    const added = addedPerLang.get(track.language) ?? 0;
    const limit = hadOpen === 0 ? 5 : 3;
    if (added >= limit) continue;
    addedPerLang.set(track.language, added + 1);
    seenUrls.add(track.url);
    merged.push(stripInternal(track));
  }
}

function mergeSubtitleTracks(openTracks, brightTracks) {
  const brightByFileId = new Map();
  for (const track of brightTracks) {
    if (track._fileId && !brightByFileId.has(track._fileId)) {
      brightByFileId.set(track._fileId, track);
    }
  }
  const coveredFileIds = new Set();
  const merged = openTracks.map(track => {
    const match = track._fileId ? brightByFileId.get(track._fileId) : undefined;
    if (!match) return stripInternal(track);
    coveredFileIds.add(track._fileId);
    const forced = Boolean(track.forced || match.forced);
    const hearingImpaired = Boolean(track.hearingImpaired || match.hearingImpaired);
    const closedCaption = Boolean(track.closedCaption || match.closedCaption);
    const dubScript = Boolean(track.dubScript || match.dubScript);
    return stripInternal({
      ...track,
      release: track.release || match.release,
      releaseGroup: track.releaseGroup || match.releaseGroup,
      ...optionalTrackFlags(forced, hearingImpaired, closedCaption, dubScript),
    });
  });
  appendExtraForcedTracks(merged, brightTracks, coveredFileIds);
  appendExtraDubCaptionTracks(merged, brightTracks, coveredFileIds);
  appendExtraNormalTracks(merged, brightTracks, coveredFileIds);
  return sortTracks(merged);
}

function collectSeasonCounts(seasons) {
  if (!Array.isArray(seasons) || !seasons.length) return null;
  const byNum = new Map();
  for (const entry of seasons) {
    if (Number.isSafeInteger(entry?.season_number) && Number.isSafeInteger(entry?.episode_count) && entry.episode_count > 0) {
      byNum.set(entry.season_number, entry.episode_count);
    }
  }
  return byNum;
}

function hasPriorSeasonCounts(seasons, season) {
  const byNum = collectSeasonCounts(seasons);
  if (!byNum) return false;
  for (let s = 1; s < season; s++) {
    if (!byNum.has(s)) return false;
  }
  return true;
}

function resolveAbsoluteAnimeEpisode(item, episode, details) {
  if (item?.type !== 'tv') return null;
  const season = episode?.season;
  const number = episode?.number;
  if (!Number.isSafeInteger(season) || season <= 1 || !Number.isSafeInteger(number) || number < 1) return null;
  if (!isAnimeTitle(details ?? item)) return null;
  const byNum = hasPriorSeasonCounts(item.seasons, season)
    ? collectSeasonCounts(item.seasons)
    : hasPriorSeasonCounts(details?.seasons, season)
      ? collectSeasonCounts(details.seasons)
      : null;
  if (!byNum) return null;
  const currentCount = byNum.get(season);
  if (currentCount > 0 && number > currentCount) {
    return { season: 1, number };
  }
  let prior = 0;
  for (let s = 1; s < season; s++) prior += byNum.get(s);
  return { season: 1, number: prior + number };
}

function finalizeProviderResults(openResult, brightResult) {
  if (!openResult.tracks.length && !brightResult.tracks.length) {
    if (!brightResult.ok && brightResult.error) return { tracks: [], error: brightResult.error };
    if (!openResult.ok && openResult.error) return { tracks: [], error: openResult.error };
    return { tracks: [], error: null };
  }
  if (!openResult.tracks.length) {
    return { tracks: sortTracks(brightResult.tracks.map(stripInternal)), error: null };
  }
  return { tracks: mergeSubtitleTracks(openResult.tracks, brightResult.tracks), error: null };
}

async function querySubtitleProviders(item, loadItemDetails, episode, signal) {
  const brightController = new AbortController();
  const brightSignal = AbortSignal.any([signal, brightController.signal]);
  const openPromise = openSubtitles(item, loadItemDetails, episode, signal)
    .then(tracks => ({ ok: true, tracks }))
    .catch(error => ({ ok: false, error, tracks: [] }));
  const brightPromise = brightSubtitles(item, episode, brightSignal)
    .then(tracks => ({ ok: true, tracks }))
    .catch(error => ({ ok: false, error, tracks: [] }));

  const openResult = await openPromise;
  if (signal.aborted) {
    brightController.abort();
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }

  const brightResult = await waitForBrightSubtitles(brightPromise, brightController, openResult);
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

  return { openResult, brightResult, ...finalizeProviderResults(openResult, brightResult) };
}

function mergeDistinctTracks(primaryTracks, fallbackTracks) {
  const seen = new Set(primaryTracks.map(track => track.url));
  const merged = [...primaryTracks];
  for (const track of fallbackTracks) {
    if (!seen.has(track.url)) {
      seen.add(track.url);
      merged.push(track);
    }
  }
  return sortTracks(merged);
}

export async function findSubtitles(item, episode, signal) {
  let detailsPromise = null;
  const loadItemDetails = () => {
    detailsPromise ??= fetch(`/api/${item.type}/${item.id}`, { signal })
      .then(response => (response.ok ? response.json() : null))
      .catch(() => null);
    return detailsPromise;
  };

  const primary = await querySubtitleProviders(item, loadItemDetails, episode, signal);
  const shouldTryAbsoluteAnime = (
    item?.type === 'tv'
    && Number.isSafeInteger(episode?.season)
    && episode.season > 1
    && isAnimeTitle(item)
    && (
      primary.tracks.length === 0
      || (
        primary.brightResult.tracks.length === 0
        && !primary.tracks.some(track => samePlaybackLanguage(track.language, 'English'))
      )
    )
  );

  if (!shouldTryAbsoluteAnime) {
    if (primary.error) throw primary.error;
    return primary.tracks;
  }

  const details = hasPriorSeasonCounts(item.seasons, episode.season) ? null : await loadItemDetails();
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  const absEpisode = resolveAbsoluteAnimeEpisode(item, episode, details);
  if (!absEpisode) {
    if (primary.error) throw primary.error;
    return primary.tracks;
  }

  const fallback = await querySubtitleProviders(item, loadItemDetails, absEpisode, signal);
  if (primary.tracks.length === 0) {
    if (fallback.tracks.length > 0) return fallback.tracks;
    if (fallback.error) throw fallback.error;
    if (primary.error) throw primary.error;
    return [];
  }
  if (fallback.tracks.length === 0) return primary.tracks;
  return mergeDistinctTracks(primary.tracks, fallback.tracks);
}

function cueSeconds(value) {
  return value.replace(',', '.').split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

function clampPercent(value, min = 0, max = 100) {
  return Math.max(min, Math.min(max, Math.round(value * 10) / 10));
}

function parseVttCueSettings(settingsText) {
  if (!settingsText) return {};
  const pos = {};
  const linePct = /\bline:(-?\d+(?:\.\d+)?)%/i.exec(settingsText);
  const lineNum = !linePct ? /\bline:(-?\d+(?:\.\d+)?)(?=,|\s|$)/i.exec(settingsText) : null;
  if (linePct) {
    pos.line = clampPercent(Number(linePct[1]), 4, 96);
  } else if (lineNum) {
    const n = Number(lineNum[1]);
    pos.line = n < 0 ? clampPercent(95 + n * 6, 5, 95) : clampPercent(n * 6 + 6, 5, 92);
  }
  const positionMatch = /\bposition:(\d+(?:\.\d+)?)%/i.exec(settingsText);
  if (positionMatch) pos.position = clampPercent(Number(positionMatch[1]), 4, 96);
  const alignMatch = /\balign:(start|left|center|middle|end|right)\b/i.exec(settingsText);
  if (alignMatch) {
    const rawAlign = alignMatch[1].toLowerCase();
    pos.align = rawAlign === 'left' || rawAlign === 'start' ? 'start' : rawAlign === 'right' || rawAlign === 'end' ? 'end' : 'center';
  }
  if ((pos.line !== undefined && pos.line < 75) || (pos.position !== undefined && Math.abs(pos.position - 50) > 10)) {
    pos.isSign = true;
  }
  return pos;
}

function inferPlayRes(normalized, explicitX, explicitY) {
  if (explicitX && explicitY) return { x: explicitX, y: explicitY };
  let maxX = 0;
  let maxY = 0;
  let found = false;
  for (const match of normalized.matchAll(/\\pos\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/g)) {
    found = true;
    const x = Number(match[1]);
    const y = Number(match[2]);
    if (Number.isFinite(x) && x > maxX) maxX = x;
    if (Number.isFinite(y) && y > maxY) maxY = y;
  }
  if (!found) return { x: explicitX || 1920, y: explicitY || 1080 };
  if (maxX <= 100 && maxY <= 100) return { x: 100, y: 100 };
  if (maxX <= 384 && maxY <= 288) return { x: 384, y: 288 };
  if (maxX <= 1280 && maxY <= 720) return { x: 1280, y: 720 };
  return { x: 1920, y: 1080 };
}

function parseAssTags(rawText, playRes) {
  const pos = {};
  const anMatch = /\\an([1-9])\b/.exec(rawText);
  if (anMatch) {
    const anchor = Number(anMatch[1]);
    pos.anchor = anchor;
    if (anchor >= 4) pos.isSign = true;
  }
  const posMatch = /\\pos\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/.exec(rawText);
  if (posMatch) {
    const rawX = Number(posMatch[1]);
    const rawY = Number(posMatch[2]);
    const resX = playRes.x || 1920;
    const resY = playRes.y || 1080;
    pos.position = clampPercent((rawX / resX) * 100, 4, 96);
    pos.line = clampPercent((rawY / resY) * 100, 4, 96);
    pos.isSign = true;
  }
  return pos;
}

function isBracketedSignText(text) {
  return /^(?:\[[^\]\n]+\]|【[^】\n]+】|『[^』\n]+』)$/.test(text.trim());
}

function isShortAllCapsSignText(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 48 || trimmed.startsWith('-')) return false;
  const upperMatches = trimmed.match(/[A-Z]/g);
  if (!upperMatches || upperMatches.length < 2 || /[a-z]/.test(trimmed)) return false;
  if (/[!?]$/.test(trimmed) && trimmed.length > 16) return false;
  return true;
}

function parseAssTimestamp(raw) {
  const match = /^(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})$/.exec((raw || '').trim());
  if (!match) return Number.NaN;
  const frac = match[4].length === 2 ? Number(match[4]) / 100 : Number(match[4]) / 10 ** match[4].length;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + frac;
}

function decodeSubtitleEntities(raw) {
  const entities = { nbsp: ' ', amp: '&', quot: '"', '#39': "'", apos: "'", lt: '<', gt: '>' };
  return raw.replace(/&(nbsp|amp|quot|#39|apos|lt|gt);/gi, (_, name) => entities[name.toLowerCase()] ?? _);
}

function parseAssSubtitles(normalized, playRes) {
  const cues = [];
  let inEvents = false;
  let startIdx = 1;
  let endIdx = 2;
  let textIdx = 9;
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (/^\[[^\]]+\]$/.test(trimmed)) {
      inEvents = /^\[events\]$/i.test(trimmed);
      continue;
    }
    if (!inEvents && !/^Dialogue:/i.test(trimmed)) continue;
    if (/^Format:/i.test(trimmed)) {
      const cols = trimmed.slice(7).split(',').map(col => col.trim().toLowerCase());
      const s = cols.indexOf('start');
      const e = cols.indexOf('end');
      const t = cols.indexOf('text');
      if (s >= 0 && e >= 0 && t >= 0) {
        startIdx = s;
        endIdx = e;
        textIdx = t;
      }
      continue;
    }
    if (!/^Dialogue:/i.test(trimmed)) continue;
    const body = trimmed.slice(9).trimStart();
    const fields = [];
    let cursor = 0;
    for (let i = 0; i < textIdx; i++) {
      const comma = body.indexOf(',', cursor);
      if (comma < 0) break;
      fields.push(body.slice(cursor, comma));
      cursor = comma + 1;
    }
    if (fields.length < textIdx) continue;
    const rawText = body.slice(cursor);
    if (/\{\\p[1-9][^}]*\}/.test(rawText)) continue;
    const start = parseAssTimestamp(fields[startIdx]);
    const end = parseAssTimestamp(fields[endIdx]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const assPos = parseAssTags(rawText, playRes);
    const text = decodeSubtitleEntities(
      rawText
        .replace(/\{\\[^{}]*\}/g, '')
        .replace(/\{[^{}]*\}/g, '')
        .replace(/\\[Nn]/g, '\n')
        .replace(/\\h/g, ' ')
        .replace(/<[^<>]*>/g, ''),
    ).trim();
    if (!text) continue;
    const cue = { start, end, text };
    if (Object.keys(assPos).length > 0) cue.pos = assPos;
    cues.push(cue);
  }
  return cues;
}

export function isSparseSubtitleTrack(cues, durationSec) {
  if (!Number.isFinite(durationSec) || durationSec < 600 || !Array.isArray(cues) || cues.length === 0) return false;
  if (cues.length >= 25) return false;
  const span = cues.at(-1).end - cues[0].start;
  return span < durationSec * 0.2;
}

export async function loadSubtitle(track, signal) {
  const response = await subtitleRequest(track.url, signal);
  const bytes = await response.text();
  if (bytes.length > 1000000) throw new Error('This subtitle file is too large.');
  const normalized = bytes.replace(/\r\n?/g, '\n');
  const resXMatch = /PlayResX:\s*(\d+)/i.exec(normalized);
  const resYMatch = /PlayResY:\s*(\d+)/i.exec(normalized);
  const playRes = inferPlayRes(
    normalized,
    resXMatch ? Number(resXMatch[1]) : 0,
    resYMatch ? Number(resYMatch[1]) : 0,
  );
  const cues = [];
  let boldOnlyCount = 0;
  for (const block of normalized.split(/\n[ \t]*\n/)) {
    const lines = block.split('\n');
    const timingIndex = lines.findIndex(line => cueTiming.test(line));
    if (timingIndex < 0 || /^(NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) continue;
    const [, startTime, endTime, settings] = cueTiming.exec(lines[timingIndex]);
    const start = cueSeconds(startTime);
    const end = cueSeconds(endTime);
    const rawBody = lines.slice(timingIndex + 1).join('\n');
    const vttPos = parseVttCueSettings(settings);
    const assPos = parseAssTags(rawBody, playRes);
    const rawBoldOnly = /^\s*<b>(?:(?!<\/b>)[\s\S])*<\/b>\s*$/i.test(rawBody.replace(/\{\\[^{}]*\}/g, ''));
    const text = decodeSubtitleEntities(
      rawBody
        .replace(/\{\\[^{}]*\}/g, '')
        .replace(/<[^<>]*>/g, ''),
    ).trim();
    if (end > start && text) {
      if (rawBoldOnly) boldOnlyCount += 1;
      const mergedPos = { ...vttPos, ...assPos };
      const cue = { start, end, text };
      if (Object.keys(mergedPos).length > 0) cue.pos = mergedPos;
      if (rawBoldOnly) cue._boldOnly = true;
      cues.push(cue);
    }
  }
  if (!cues.length && (/^\[Events\]/im.test(normalized) || /^Dialogue:/im.test(normalized))) {
    cues.push(...parseAssSubtitles(normalized, playRes));
  }
  if (!cues.length) throw new Error('This subtitle file has no readable captions.');
  const boldRatio = boldOnlyCount / cues.length;
  for (const cue of cues) {
    const isSelectiveBoldSign = Boolean(cue._boldOnly) && boldRatio < 0.45;
    delete cue._boldOnly;
    if (!cue.pos && (isBracketedSignText(cue.text) || isSelectiveBoldSign || isShortAllCapsSignText(cue.text))) {
      cue.pos = { isSign: true };
    }
  }
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

const subtitleAdPattern = /opensubtitles|subscene|synced|corrected|www\.|https?:/i;

function normalizeDialogueLine(text) {
  if (typeof text !== 'string') return '';
  const normalized = text
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/^[ \t]*[A-Z][A-Z\s]{1,18}:\s*/gm, '')
    .replace(/^[ \t]*[-–—]\s*/gm, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (normalized.length < 12 || subtitleAdPattern.test(normalized)) return '';
  return normalized;
}

function indexUniqueDialogueLines(cues) {
  const map = new Map();
  for (const cue of cues) {
    const key = normalizeDialogueLine(cue?.text);
    if (!key) continue;
    map.set(key, map.has(key) ? null : cue.start);
  }
  return map;
}

export function estimateSubtitleOffset(baseCues, otherCues) {
  if (!Array.isArray(baseCues) || !Array.isArray(otherCues) || !baseCues.length || !otherCues.length) {
    return null;
  }
  const baseLines = indexUniqueDialogueLines(baseCues);
  const otherLines = indexUniqueDialogueLines(otherCues);
  const deltas = [];
  for (const [line, baseStart] of baseLines) {
    if (baseStart === null) continue;
    const otherStart = otherLines.get(line);
    if (typeof otherStart !== 'number') continue;
    const delta = otherStart - baseStart;
    if (Math.abs(delta) <= 120) deltas.push(delta);
  }
  if (deltas.length < 3) return null;
  deltas.sort((a, b) => a - b);
  const median = deltas[Math.floor(deltas.length / 2)];
  const inliers = deltas.filter(d => Math.abs(d - median) <= 1.5).length;
  if (inliers < 3 || inliers / deltas.length < 0.6) return null;
  return { offset: Math.round(median * 10) / 10, matches: inliers };
}
