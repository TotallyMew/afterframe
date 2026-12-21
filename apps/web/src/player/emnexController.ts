import {
  preferenceDefaults, viewingSession,
  type PlaybackPosition, type SkipSegment, type ViewingSession,
} from '@afterframe/shared/playback';
import {
  extractSubtitleReleaseGroup, findSubtitles, isClosedCaptionSubtitle, isDubScriptSubtitle, isForcedSubtitle,
  isHearingImpairedSubtitle, loadSubtitle, orderTracksForAudio, playbackLanguage, samePlaybackLanguage,
  type SubtitleCue, type SubtitleTrack,
} from '@afterframe/shared/subtitles';
import type Hls from 'hls.js';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { request, type Title } from '../catalog';
import type { LibraryControls } from '../library';
import {
  prioritizeRememberedTracks, readSeriesReleaseGroup, readSubtitleChoice,
  resolveSubtitleTiming, type CaptionStyle,
} from './SubtitleMenu';
import {
  readAnimeAudioPreference, writeAnimeAudioPreference,
  type ActiveMedia, type AnimeProvider, type EmnexAvailableTypes,
  type EmnexServerOption, type EmnexStreamData, type VideoWithAudioTracks,
} from './types';

export function clampEmnexSegments(
  intro: { start: number; end: number } | null,
  outro: { start: number; end: number } | null,
  duration: number,
): SkipSegment[] {
  const out: SkipSegment[] = [];
  const push = (kind: 'intro' | 'credits', range: { start: number; end: number } | null) => {
    if (!range) return;
    if (duration > 0) {
      if (range.start >= duration - 2 || range.end > duration + 20) return;
      const clampedEnd = Math.min(range.end, duration);
      if (clampedEnd <= range.start + 3) return;
      out.push({ kind, start: range.start, end: clampedEnd, autoSkip: true });
    } else if (range.end > range.start + 3) {
      out.push({ kind, start: range.start, end: range.end, autoSkip: true });
    }
  };
  push('intro', intro);
  push('credits', outro);
  return out;
}

function collapseDashParen(raw: string): string {
  const parts = raw.split('(');
  let out = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    const stripped = part.trimStart();
    if (stripped.startsWith('-')) {
      out = `${out.trimEnd()} (${stripped.slice(1).trimStart()}`;
    } else {
      out += `(${part}`;
    }
  }
  return out;
}

function cleanEmnexSubtitleLang(raw: string): string {
  let cleaned = collapseDashParen(raw);
  while (cleaned.endsWith('))')) cleaned = cleaned.slice(0, -1);
  return cleaned.trim();
}

function formatEmnexSubtitleTrack(
  entry: { lang: string; url: string },
  { isDub = false, isMultiLangBundle = false }: { isDub?: boolean; isMultiLangBundle?: boolean } = {},
): SubtitleTrack {
  const cleaned = cleanEmnexSubtitleLang(entry.lang);
  const parenIdx = cleaned.indexOf('(');
  const base = (parenIdx > 0 ? cleaned.slice(0, parenIdx) : cleaned).trim();
  const language = playbackLanguage(base) || cleaned;
  const forced = isForcedSubtitle(cleaned);
  const hearingImpaired = isHearingImpairedSubtitle(cleaned);
  const closedCaption = isClosedCaptionSubtitle(cleaned);
  const dubScript = isDubScriptSubtitle(cleaned);
  const subScript = isDub && isMultiLangBundle && !forced && !hearingImpaired && !closedCaption && !dubScript;
  return {
    url: entry.url,
    language,
    release: cleaned !== language ? cleaned : '',
    ...(forced ? { forced: true } : {}),
    ...(hearingImpaired ? { hearingImpaired: true } : {}),
    ...(closedCaption ? { closedCaption: true } : {}),
    ...(dubScript ? { dubScript: true } : {}),
    ...(subScript ? { subScript: true } : {}),
  };
}

function resolveEmnexFallbackNotice(fallbackFrom?: string): string {
  if (fallbackFrom === 'dub') return 'Dub unavailable for this episode · Playing Sub.';
  if (fallbackFrom === 'sub') return 'Sub unavailable for this episode · Playing Dub.';
  return '';
}

function resolveWantedEmnexSubtitleLang(
  dataType: 'sub' | 'dub',
  defaultLang: string,
  curPrefs: LibraryControls['library']['preferences'],
): string {
  const allowSubs = curPrefs.subtitles ?? preferenceDefaults.subtitles;
  if (!allowSubs) return '';
  if (curPrefs.subtitleLanguage !== undefined) return curPrefs.subtitleLanguage;
  if (dataType === 'sub') return defaultLang || 'English';
  return curPrefs.captions ? 'English' : '';
}

export function pickInitialSubLang(tracks: SubtitleTrack[], wantedLang: string): string {
  const langs = [...new Set(tracks.map(t => t.language))];
  const matched = langs.find(l => samePlaybackLanguage(l, wantedLang));
  if (matched) return matched;
  if (langs.includes('English')) return 'English';
  return langs[0] || '';
}

export function pickPreferredHlsLevel(
  levels: readonly { index: number; height: number }[],
  preferredQuality?: string,
): number {
  const target = preferredQuality ? Number.parseInt(preferredQuality, 10) : NaN;
  if (!Number.isFinite(target) || target <= 0 || !levels.length) return -1;
  const exact = levels.find(lvl => lvl.height === target);
  if (exact) return exact.index;
  const lower = levels.find(lvl => lvl.height <= target);
  if (lower) return lower.index;
  return levels[levels.length - 1].index;
}

function mergeEmnexAndExternalTracks(externalTracks: SubtitleTrack[], emnexTracks: SubtitleTrack[]): SubtitleTrack[] {
  const byUrl = new Map<string, SubtitleTrack>();
  for (const track of [...externalTracks, ...emnexTracks]) {
    if (!byUrl.has(track.url)) byUrl.set(track.url, track);
  }
  const all = [...byUrl.values()];
  const languages = [...new Set(all.map(t => t.language))];
  const ordered: SubtitleTrack[] = [];
  for (const language of languages) {
    ordered.push(...orderTracksForAudio(all, { language, preferDubCaptions: true }));
  }
  return ordered;
}

function pickAutoDubSubtitleTrack(tracks: SubtitleTrack[], wantedLang: string): SubtitleTrack | undefined {
  if (!wantedLang || !tracks.length) return undefined;
  const ranked = orderTracksForAudio(tracks, { language: wantedLang, preferDubCaptions: true });
  const explicitDubOrCc = ranked.find(t => !t.forced && !t.subScript && (t.dubScript || t.closedCaption || t.hearingImpaired));
  if (explicitDubOrCc) return explicitDubOrCc;
  return ranked.find(t => !t.forced && !t.subScript && !/\bjapanese\b/i.test(t.release || ''));
}

export interface EmnexControllerOptions {
  isEmnex: boolean;
  animeEligible: boolean;
  media: ActiveMedia;
  epSeason?: number;
  epNumber?: number;
  initialAnimeAudio?: 'sub' | 'dub' | null;
  onAnimeAudioChange?: (audio: 'sub' | 'dub') => void;
  initialPrefsRef: RefObject<LibraryControls['library']['preferences']>;
  initialProgressRef: RefObject<LibraryControls['library']['progress'][string] | undefined>;
  controlsRef: RefObject<LibraryControls>;
  displayItemRef: RefObject<Title>;
  providerRef: RefObject<AnimeProvider>;
  positionRef: RefObject<PlaybackPosition>;
  videoRef: RefObject<VideoWithAudioTracks | null>;
  trackingRef: RefObject<ViewingSession>;
  sourceRevisionRef: RefObject<number>;
  segmentDurationRef: RefObject<number | null>;
  autoSkippedRef: RefObject<Set<SkipSegment>>;
  subDownloadRef: RefObject<AbortController | null>;
  subLoadingRef?: RefObject<boolean>;
  subTracksRef: RefObject<SubtitleTrack[] | null>;
  emnexResumeTimeRef: RefObject<number | null>;
  suppressAutoplayRef?: RefObject<boolean>;
  emnexTimingsRef: RefObject<{ intro: { start: number; end: number } | null; outro: { start: number; end: number } | null }>;
  externalSubsMergedRef?: RefObject<boolean>;
  onProviderFail: (provider: AnimeProvider, reason?: string) => void;
  onProviderReady?: (provider: AnimeProvider) => void;
  setSegments: (segments: SkipSegment[]) => void;
  setActiveCues: (cues: { url: string; cues: SubtitleCue[] } | null) => void;
  setSubTracks: (tracks: SubtitleTrack[] | null) => void;
  setSubLang: (lang: string) => void;
  setSubStatus: (status: string) => void;
  setCaptionStyle: (updater: (prev: CaptionStyle) => CaptionStyle) => void;
  setBufferedCss: (css: string) => void;
  setAutoplayBlocked: (blocked: boolean) => void;
  setPictureVisible: (visible: boolean) => void;
  setEmbedStatus: (status: { message: string; canRetry: boolean }) => void;
}

const EMNEX_REQUEST_TIMEOUT_MS = 15_000;
const EMNEX_STARTUP_TIMEOUT_MS = 12_000;
const EMNEX_STALL_TIMEOUT_MS = 15_000;

function createTimeoutController(parent: AbortSignal, ms: number): { signal: AbortSignal; cleanup: () => void } {
  const child = new AbortController();
  if (parent.aborted) {
    child.abort();
    return { signal: child.signal, cleanup: () => {} };
  }
  const onParentAbort = () => child.abort();
  parent.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => child.abort(new DOMException('Request timed out', 'TimeoutError')), ms);
  return {
    signal: child.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    },
  };
}

export function useEmnexController(opts: EmnexControllerOptions) {
  const {
    isEmnex, animeEligible, media, epSeason, epNumber,
    initialAnimeAudio, onAnimeAudioChange,
    initialPrefsRef, initialProgressRef, controlsRef, displayItemRef, providerRef, positionRef, videoRef,
    trackingRef, sourceRevisionRef, segmentDurationRef, autoSkippedRef, subDownloadRef, subLoadingRef, subTracksRef,
    emnexResumeTimeRef, suppressAutoplayRef, emnexTimingsRef, externalSubsMergedRef, onProviderFail, onProviderReady,
    setSegments, setActiveCues, setSubTracks, setSubLang, setSubStatus, setCaptionStyle,
    setBufferedCss, setAutoplayBlocked, setPictureVisible, setEmbedStatus,
  } = opts;

  const hlsRef = useRef<Hls | null>(null);
  const emnexServersLoadingRef = useRef(false);
  const emnexServersRef = useRef<EmnexServerOption[] | null>(null);
  const serversAbortRef = useRef<AbortController | null>(null);
  const failedEmnexServersRef = useRef(new Set<string>());
  const failoverInFlightRef = useRef(false);

  const [dubFallback, setDubFallback] = useState(false);
  const [animeSourceData, setAnimeSourceData] = useState<{ id: number; episode: number; idType?: 'anilist' | 'mal' } | null>(null);
  const [emnexAudio, setEmnexAudio] = useState<'sub' | 'dub'>(() => (
    initialAnimeAudio
    ?? readAnimeAudioPreference(media.item.key)
    ?? (samePlaybackLanguage(initialPrefsRef.current.audioLanguage, 'English') ? 'dub' : 'sub')
  ));
  const activeEmnexAudioRef = useRef<'sub' | 'dub'>(emnexAudio);
  const [emnexServer, setEmnexServer] = useState('');
  const [emnexStream, setEmnexStream] = useState<EmnexStreamData | null>(null);
  const [emnexServers, setEmnexServers] = useState<EmnexServerOption[] | null>(null);
  const [emnexAvailableTypes, setEmnexAvailableTypes] = useState<EmnexAvailableTypes | null>(null);
  const [emnexFallbackNotice, setEmnexFallbackNotice] = useState('');
  const [hlsLevels, setHlsLevels] = useState<{ index: number; label: string }[]>([]);
  const [hlsLevel, setHlsLevel] = useState(-1);

  useEffect(() => () => {
    serversAbortRef.current?.abort();
  }, []);

  // Reset per-episode Emnex server failover state when switching episodes
  useEffect(() => {
    serversAbortRef.current?.abort();
    serversAbortRef.current = null;
    emnexServersLoadingRef.current = false;
    failedEmnexServersRef.current.clear();
    failoverInFlightRef.current = false;
    emnexServersRef.current = null;
    setEmnexServer('');
    setDubFallback(false);
  }, [media.progressKey]);

  // Resolve anime AniList source once per episode (does NOT re-run when title/details hydrate)
  useEffect(() => {
    if (!isEmnex || !animeEligible) {
      setAnimeSourceData(null);
      setEmnexStream(null);
      setEmnexServers(null);
      emnexServersLoadingRef.current = false;
      return;
    }
    const controller = new AbortController();
    const { signal, cleanup } = createTimeoutController(controller.signal, EMNEX_REQUEST_TIMEOUT_MS);
    const query = epSeason !== undefined && epNumber !== undefined ? `?s=${epSeason}&e=${epNumber}` : '';
    setEmbedStatus({ message: 'Loading stream…', canRetry: false });
    setPictureVisible(false);
    request<{ source: { id: number; episode: number; idType?: 'anilist' | 'mal' } | null; emnex?: boolean }>(
      `/api/anime/${media.item.type}/${media.item.id}${query}`,
      { signal },
    )
      .then(({ source, emnex }) => {
        if (controller.signal.aborted) return;
        if (source && emnex !== false) setAnimeSourceData(source);
        else onProviderFail('emnex', 'EmnexAnime mapping unavailable.');
      }).catch(() => {
        if (!controller.signal.aborted) onProviderFail('emnex', 'EmnexAnime mapping unavailable.');
      }).finally(cleanup);
    return () => {
      cleanup();
      controller.abort();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEmnex, animeEligible, media.item.type, media.item.id, epSeason, epNumber, onProviderFail]);

  const tryNextEmnexServerOrFail = useCallback(async (failedProvider: string) => {
    if (providerRef.current !== 'emnex' || failoverInFlightRef.current) return;
    failoverInFlightRef.current = true;
    const ctrl = new AbortController();
    serversAbortRef.current?.abort();
    serversAbortRef.current = ctrl;
    try {
      if (failedProvider) failedEmnexServersRef.current.add(failedProvider);
      if (animeSourceData) {
        let list = emnexServersRef.current;
        if (!list) {
          try {
            const srvQuery = animeSourceData.idType === 'mal' ? '?idType=mal' : '';
            const srvTimeout = createTimeoutController(ctrl.signal, 8_000);
            try {
              const fetched = await request<{ servers: EmnexServerOption[] }>(
                `/api/anime/servers/${animeSourceData.id}/${animeSourceData.episode}${srvQuery}`,
                { signal: srvTimeout.signal },
              );
              if (ctrl.signal.aborted || providerRef.current !== 'emnex') return;
              list = Array.isArray(fetched?.servers) ? fetched.servers : [];
              emnexServersRef.current = list;
              setEmnexServers(list);
            } finally {
              srvTimeout.cleanup();
            }
          } catch {
            list = [];
          }
        }
        if (ctrl.signal.aborted || providerRef.current !== 'emnex') return;
        const next = list.find(entry => entry.type === activeEmnexAudioRef.current && !failedEmnexServersRef.current.has(entry.provider));
        if (next) {
          const pos = positionRef.current;
          if (pos.duration > 0 && pos.currentTime > 2) emnexResumeTimeRef.current = pos.currentTime;
          setEmnexServer(next.provider);
          return;
        }
      }
      if (!ctrl.signal.aborted && providerRef.current === 'emnex') onProviderFail('emnex', 'EmnexAnime servers failed.');
    } finally {
      if (serversAbortRef.current === ctrl) failoverInFlightRef.current = false;
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animeSourceData, onProviderFail]);

  // Resolve EmnexAnime HLS stream when AniList coordinates, audio type, or server change
  useEffect(() => {
    if (!isEmnex || !animeSourceData) {
      setEmnexStream(null);
      return;
    }
    const controller = new AbortController();
    sourceRevisionRef.current += 1;
    segmentDurationRef.current = null;
    autoSkippedRef.current.clear();
    subDownloadRef.current?.abort();
    emnexTimingsRef.current = { intro: null, outro: null };
    setSegments([]);
    setActiveCues(null);
    setSubTracks(null);
    subTracksRef.current = null;
    if (subLoadingRef) subLoadingRef.current = false;
    if (externalSubsMergedRef) externalSubsMergedRef.current = false;
    setEmnexStream(null);
    setEmnexFallbackNotice(dubFallback ? 'Dub unavailable for this episode · Playing Sub.' : '');
    setHlsLevels([]);
    setHlsLevel(-1);
    setBufferedCss('');
    setAutoplayBlocked(false);
    setPictureVisible(false);
    setEmbedStatus({ message: 'Loading stream…', canRetry: false });
    if (trackingRef.current.ranges.length > 0 || trackingRef.current.skipped.length > 0) {
      trackingRef.current.sample = null;
    } else {
      trackingRef.current = viewingSession(initialProgressRef.current ?? null);
    }

    const requestType = emnexServer ? activeEmnexAudioRef.current : emnexAudio;
    const params = new URLSearchParams({ type: requestType });
    if (animeSourceData.idType === 'mal') params.set('idType', 'mal');
    if (emnexServer) params.set('provider', emnexServer);

    const loadInitialEmnexSubtitle = async (match: SubtitleTrack, source: string) => {
      subDownloadRef.current?.abort();
      const subCtrl = new AbortController();
      subDownloadRef.current = subCtrl;
      const subTimeout = createTimeoutController(subCtrl.signal, 10_000);
      try {
        const cues = await loadSubtitle(match, subTimeout.signal);
        if (!subCtrl.signal.aborted && subDownloadRef.current === subCtrl) {
          setActiveCues({ url: match.url, cues });
          const timing = resolveSubtitleTiming(
            JSON.stringify([media.progressKey, 'emnex', source, match.url]),
            controlsRef.current.library.subtitles?.[media.progressKey],
            match,
          );
          setCaptionStyle(prev => ({ ...prev, ...timing }));
          setSubStatus('');
        }
      } catch {
        // Subtitle download failed; stream remains playable without subtitles.
      } finally {
        subTimeout.cleanup();
      }
    };

    const handleEmnexStreamError = () => {
      if (emnexServer) {
        void tryNextEmnexServerOrFail(emnexServer);
      } else if (requestType === 'dub' && !dubFallback) {
        setDubFallback(true);
        setEmnexAvailableTypes(prev => ({ sub: prev?.sub ?? true, dub: false }));
        setEmnexFallbackNotice('Dub unavailable for this episode · Playing Sub.');
        failedEmnexServersRef.current.clear();
        activeEmnexAudioRef.current = 'sub';
        setEmnexServer('');
        setEmnexAudio('sub');
      } else {
        void tryNextEmnexServerOrFail('');
      }
    };

    const applyEmnexStream = (data: EmnexStreamData) => {
      if (!data?.hls || typeof data.hls !== 'string') {
        handleEmnexStreamError();
        return;
      }
      activeEmnexAudioRef.current = data.type;
      setEmnexStream(data);
      if (Array.isArray(data.servers)) {
        emnexServersRef.current = data.servers;
        setEmnexServers(data.servers);
      }
      if (data.availableTypes) setEmnexAvailableTypes(data.availableTypes);
      setEmnexFallbackNotice(resolveEmnexFallbackNotice(data.fallbackFrom ?? (dubFallback ? 'dub' : undefined)));
      emnexTimingsRef.current = { intro: data.intro, outro: data.outro };
      const initialSegments = clampEmnexSegments(data.intro, data.outro, positionRef.current.duration);
      if (initialSegments.length) setSegments(initialSegments);

      const rawSubs = Array.isArray(data.subtitles) ? data.subtitles : [];
      const distinctLangs = new Set(rawSubs.map(entry => formatEmnexSubtitleTrack(entry).language));
      const isMultiLangBundle = distinctLangs.size >= 2;
      const isDub = data.type === 'dub';
      const tracks = rawSubs.map(entry => formatEmnexSubtitleTrack(entry, { isDub, isMultiLangBundle }));
      if (tracks.length) {
        setSubTracks(tracks);
        subTracksRef.current = tracks;
      }
      const defaultEntry = rawSubs.find(entry => entry.default);
      const defaultLang = defaultEntry ? formatEmnexSubtitleTrack(defaultEntry).language : '';
      const wantedLang = resolveWantedEmnexSubtitleLang(data.type, defaultLang, controlsRef.current.library.preferences);
      setSubLang(pickInitialSubLang(tracks, wantedLang));
      setSubStatus('');

      const pickRememberedEmnexTrack = (pool: SubtitleTrack[], lang: string): SubtitleTrack | undefined => {
        if (!lang || !pool.length) return undefined;
        const localUrl = readSubtitleChoice(JSON.stringify([media.progressKey, 'emnex', data.provider]));
        const syncedEpisode = controlsRef.current.library.subtitles?.[media.progressKey];
        const normalizedLang = playbackLanguage(lang).toLowerCase();
        const localGroup = media.item.type === 'tv'
          ? readSeriesReleaseGroup(JSON.stringify([media.item.key, 'emnex', data.provider, normalizedLang]))
          : null;
        const syncedSeries = media.item.type === 'tv'
          ? controlsRef.current.library.subtitles?.[media.item.key]
          : undefined;
        const prioritized = prioritizeRememberedTracks(pool, {
          localUrl,
          syncedEpisode,
          localGroup,
          syncedSeries,
          provider: 'emnex',
          lang,
          extractGroup: extractSubtitleReleaseGroup,
        });
        const first = prioritized[0];
        if (!first) return undefined;
        const matchesUrl = first.url === localUrl || (syncedEpisode && (!syncedEpisode.provider || syncedEpisode.provider === 'emnex') && first.url === syncedEpisode.url);
        const matchesRelease = Boolean(syncedEpisode && (!syncedEpisode.provider || syncedEpisode.provider === 'emnex') && syncedEpisode.release && first.release === syncedEpisode.release);
        const group = first.releaseGroup || extractSubtitleReleaseGroup(first.release);
        const matchesGroup = Boolean(group && (group === localGroup || (syncedSeries && (!syncedSeries.provider || syncedSeries.provider === 'emnex') && group === syncedSeries.releaseGroup)));
        return (matchesUrl || matchesRelease || matchesGroup) ? first : undefined;
      };

      if (!isDub) {
        if (wantedLang && tracks.length) {
          const langTracks = tracks.filter(t => samePlaybackLanguage(t.language, wantedLang));
          const remembered = pickRememberedEmnexTrack(langTracks, wantedLang);
          const match = remembered ?? langTracks.find(t => !t.forced) ?? langTracks[0] ?? (defaultEntry?.url ? tracks.find(t => t.url === defaultEntry.url) : undefined);
          if (match) void loadInitialEmnexSubtitle(match, data.provider);
        }
        return;
      }

      const rememberedBuiltin = wantedLang ? pickRememberedEmnexTrack(tracks.filter(t => samePlaybackLanguage(t.language, wantedLang)), wantedLang) : undefined;
      if (rememberedBuiltin) {
        void loadInitialEmnexSubtitle(rememberedBuiltin, data.provider);
        return;
      }

      const syncedEpisode = controlsRef.current.library.subtitles?.[media.progressKey];
      const localUrl = readSubtitleChoice(JSON.stringify([media.progressKey, 'emnex', data.provider]));
      const needsExternalLookupForRemembered = Boolean(
        wantedLang && (
          localUrl
          || (syncedEpisode && (!syncedEpisode.provider || syncedEpisode.provider === 'emnex') && (!syncedEpisode.language || samePlaybackLanguage(syncedEpisode.language, wantedLang)))
        ),
      );
      const directDubTrack = !needsExternalLookupForRemembered && wantedLang ? pickAutoDubSubtitleTrack(tracks, wantedLang) : undefined;
      if (directDubTrack) {
        void loadInitialEmnexSubtitle(directDubTrack, data.provider);
        return;
      }

      const resolveDubExternalSubtitles = async () => {
        if (subLoadingRef) subLoadingRef.current = true;
        const extTimeout = createTimeoutController(controller.signal, 8_000);
        try {
          const externalTracks = await findSubtitles(displayItemRef.current, media.episode, extTimeout.signal).catch(() => [] as SubtitleTrack[]);
          if (controller.signal.aborted) return;
          if (externalSubsMergedRef) externalSubsMergedRef.current = true;
          const merged = externalTracks.length ? mergeEmnexAndExternalTracks(externalTracks, tracks) : tracks;
          if (merged.length) {
            setSubTracks(merged);
            subTracksRef.current = merged;
            setSubLang(pickInitialSubLang(merged, wantedLang || 'English'));
          }
          if (!wantedLang) return;
          const remembered = pickRememberedEmnexTrack(merged.filter(t => samePlaybackLanguage(t.language, wantedLang)), wantedLang);
          const match = remembered ?? pickAutoDubSubtitleTrack(merged, wantedLang);
          if (match) {
            void loadInitialEmnexSubtitle(match, data.provider);
          } else if (merged.some(t => samePlaybackLanguage(t.language, wantedLang) && t.subScript)) {
            setSubStatus('No English dub captions found. Tracks below follow the Japanese audio.');
          }
        } finally {
          if (subLoadingRef) subLoadingRef.current = false;
          extTimeout.cleanup();
        }
      };

      void resolveDubExternalSubtitles();
    };

    const fetchStream = async () => {
      const streamTimeout = createTimeoutController(controller.signal, EMNEX_REQUEST_TIMEOUT_MS);
      try {
        const data = await request<EmnexStreamData>(
          `/api/anime/stream/${animeSourceData.id}/${animeSourceData.episode}?${params}`,
          { signal: streamTimeout.signal },
        );
        if (!controller.signal.aborted) applyEmnexStream(data);
      } catch {
        if (!controller.signal.aborted) handleEmnexStreamError();
      } finally {
        streamTimeout.cleanup();
      }
    };

    void fetchStream();
    return () => controller.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEmnex, animeSourceData, emnexAudio, emnexServer, dubFallback, onProviderFail, tryNextEmnexServerOrFail, media.progressKey]);

  // Attach EmnexAnime HLS stream to the native <video> element via hls.js (or native HLS on Safari)
  useEffect(() => {
    if (!isEmnex || !emnexStream?.hls) return;
    const video = videoRef.current;
    if (!video) return;
    let cancelled = false;
    let networkRecovered = false;
    let mediaRecovered = false;
    let playbackStarted = false;
    let lastObservedTime = -1;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;

    const clearStartupTimer = () => {
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
    };

    const clearStallTimer = () => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };

    const triggerEmnexFailover = () => {
      clearStartupTimer();
      clearStallTimer();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      video.pause();
      video.removeAttribute('src');
      video.load();
      void tryNextEmnexServerOrFail(emnexStream.provider);
    };

    const armStallWatchdog = () => {
      if (!playbackStarted || video.paused || video.ended || stallTimer !== undefined) return;
      stallTimer = setTimeout(() => {
        stallTimer = undefined;
        if (cancelled || video.paused || video.ended) return;
        triggerEmnexFailover();
      }, EMNEX_STALL_TIMEOUT_MS);
    };

    const markPlaybackReady = () => {
      if (!playbackStarted) {
        playbackStarted = true;
        onProviderReady?.('emnex');
      }
      clearStartupTimer();
      clearStallTimer();
    };

    const onVideoReady = () => markPlaybackReady();
    const onVideoTimeUpdate = () => {
      if (video.currentTime > 0) markPlaybackReady();
      if (Math.abs(video.currentTime - lastObservedTime) > 0.05) {
        lastObservedTime = video.currentTime;
        clearStallTimer();
      }
    };
    const onVideoStall = () => armStallWatchdog();
    const onVideoPauseOrEnd = () => clearStallTimer();

    const armStartupWatchdog = () => {
      clearStartupTimer();
      startupTimer = setTimeout(() => {
        if (cancelled || playbackStarted) return;
        triggerEmnexFailover();
      }, EMNEX_STARTUP_TIMEOUT_MS);
    };

    video.addEventListener('loadeddata', onVideoReady);
    video.addEventListener('canplay', onVideoReady);
    video.addEventListener('playing', onVideoReady);
    video.addEventListener('timeupdate', onVideoTimeUpdate);
    video.addEventListener('waiting', onVideoStall);
    video.addEventListener('stalled', onVideoStall);
    video.addEventListener('pause', onVideoPauseOrEnd);
    video.addEventListener('ended', onVideoPauseOrEnd);
    video.addEventListener('seeking', onVideoPauseOrEnd);

    const startPlayback = () => {
      if (suppressAutoplayRef?.current) {
        clearStartupTimer();
        return;
      }
      void video.play().catch(err => {
        if (!cancelled && err?.name === 'NotAllowedError') {
          // Autoplay was blocked by browser policy, not a broken stream
          clearStartupTimer();
          setAutoplayBlocked(true);
        }
      });
    };

    const attach = async () => {
      try {
        const { default: Hls } = await import('hls.js');
        if (cancelled || videoRef.current !== video) return;
        if (Hls.isSupported()) {
          const hls = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            manifestLoadingTimeOut: 8_000,
            manifestLoadingMaxRetry: 1,
            levelLoadingTimeOut: 8_000,
            levelLoadingMaxRetry: 1,
            fragLoadingTimeOut: 10_000,
            fragLoadingMaxRetry: 1,
          });
          hlsRef.current = hls;
          armStartupWatchdog();
          hls.loadSource(emnexStream.hls);
          hls.attachMedia(video);
          let manifestParsed = false;
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (cancelled) return;
            manifestParsed = true;
            const seenHeights = new Set<number>();
            const sortedLevels = hls.levels
              .map((lvl, index) => ({ index, height: lvl.height || 0 }))
              .filter(lvl => lvl.height > 0)
              .sort((a, b) => b.height - a.height)
              .filter(lvl => {
                if (seenHeights.has(lvl.height)) return false;
                seenHeights.add(lvl.height);
                return true;
              });
            const levels = sortedLevels.map(lvl => ({ index: lvl.index, label: `${lvl.height}p` }));
            const initialLevel = pickPreferredHlsLevel(sortedLevels, controlsRef.current.library.preferences.quality);
            if (initialLevel !== -1) hls.currentLevel = initialLevel;
            setHlsLevels(levels);
            setHlsLevel(initialLevel);
            startPlayback();
          });
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (cancelled || !data.fatal) return;
            const isManifestError = !manifestParsed || (
              data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR
              || data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT
              || data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR
              || data.details === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR
              || data.details === Hls.ErrorDetails.LEVEL_EMPTY_ERROR
            );
            if (!isManifestError && playbackStarted && data.type === Hls.ErrorTypes.NETWORK_ERROR && !networkRecovered) {
              networkRecovered = true;
              hls.startLoad();
              return;
            }
            if (playbackStarted && data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
              mediaRecovered = true;
              hls.recoverMediaError();
              return;
            }
            clearStartupTimer();
            clearStallTimer();
            hls.destroy();
            if (hlsRef.current === hls) hlsRef.current = null;
            void tryNextEmnexServerOrFail(emnexStream.provider);
          });
          return;
        }
      } catch {
        // Fall through to native HLS if supported
      }
      if (cancelled || videoRef.current !== video) return;
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        armStartupWatchdog();
        video.src = emnexStream.hls;
        startPlayback();
      } else {
        setPictureVisible(false);
        onProviderFail('emnex', 'HLS playback is unsupported in this browser.');
      }
    };

    void attach();
    return () => {
      cancelled = true;
      clearStartupTimer();
      clearStallTimer();
      video.removeEventListener('loadeddata', onVideoReady);
      video.removeEventListener('canplay', onVideoReady);
      video.removeEventListener('playing', onVideoReady);
      video.removeEventListener('timeupdate', onVideoTimeUpdate);
      video.removeEventListener('waiting', onVideoStall);
      video.removeEventListener('stalled', onVideoStall);
      video.removeEventListener('pause', onVideoPauseOrEnd);
      video.removeEventListener('ended', onVideoPauseOrEnd);
      video.removeEventListener('seeking', onVideoPauseOrEnd);
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      setHlsLevels([]);
      setHlsLevel(-1);
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEmnex, emnexStream?.hls, emnexStream?.provider, tryNextEmnexServerOrFail]);

  const loadEmnexServers = useCallback(() => {
    if (!isEmnex || !animeSourceData || emnexServersRef.current !== null || emnexServersLoadingRef.current) return;
    emnexServersLoadingRef.current = true;
    const ctrl = new AbortController();
    serversAbortRef.current?.abort();
    serversAbortRef.current = ctrl;
    const timeout = createTimeoutController(ctrl.signal, 8_000);
    const srvQuery = animeSourceData.idType === 'mal' ? '?idType=mal' : '';
    request<{ servers: EmnexServerOption[] }>(`/api/anime/servers/${animeSourceData.id}/${animeSourceData.episode}${srvQuery}`, { signal: timeout.signal })
      .then(({ servers }) => {
        if (ctrl.signal.aborted || providerRef.current !== 'emnex') return;
        emnexServersRef.current = servers;
        setEmnexServers(servers);
      })
      .catch(() => {})
      .finally(() => {
        timeout.cleanup();
        if (serversAbortRef.current === ctrl) emnexServersLoadingRef.current = false;
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEmnex, animeSourceData]);

  const handleEmnexAudioChange = useCallback((nextAudio: 'sub' | 'dub') => {
    const activeAudio = emnexStream?.type ?? emnexAudio;
    if (nextAudio === activeAudio && nextAudio === emnexAudio) return;
    if (emnexAvailableTypes && !emnexAvailableTypes[nextAudio]) return;
    const pos = positionRef.current;
    if (pos.duration > 0 && pos.currentTime > 2) emnexResumeTimeRef.current = pos.currentTime;
    failedEmnexServersRef.current.clear();
    setDubFallback(false);
    setEmnexFallbackNotice('');
    setEmnexServer('');
    activeEmnexAudioRef.current = nextAudio;
    setEmnexAudio(nextAudio);
    onAnimeAudioChange?.(nextAudio);
    writeAnimeAudioPreference(media.item.key, nextAudio);
    void controlsRef.current.setPreference('audioLanguage', nextAudio === 'dub' ? 'English' : 'Japanese', 'Preferred audio');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emnexAudio, emnexStream?.type, emnexAvailableTypes, onAnimeAudioChange, media.item.key]);

  const handleEmnexServerChange = useCallback((nextServer: string) => {
    if (nextServer === (emnexServer || emnexStream?.provider)) return;
    const pos = positionRef.current;
    if (pos.duration > 0 && pos.currentTime > 2) emnexResumeTimeRef.current = pos.currentTime;
    failedEmnexServersRef.current.delete(nextServer);
    setEmnexServer(nextServer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [emnexServer, emnexStream?.provider]);

  const handleHlsLevelChange = useCallback((level: number) => {
    setHlsLevel(level);
    if (hlsRef.current) hlsRef.current.currentLevel = level;
  }, []);

  const resetEmnexForSwitch = useCallback(() => {
    serversAbortRef.current?.abort();
    serversAbortRef.current = null;
    emnexServersLoadingRef.current = false;
    failedEmnexServersRef.current.clear();
    failoverInFlightRef.current = false;
    emnexServersRef.current = null;
    setEmnexServer('');
    setDubFallback(false);
    setEmnexFallbackNotice('');
  }, []);

  return {
    hlsRef,
    dubFallback,
    emnexAudio,
    emnexServer,
    emnexStream,
    emnexServers,
    emnexAvailableTypes,
    emnexFallbackNotice,
    hlsLevels,
    hlsLevel,
    tryNextEmnexServerOrFail,
    loadEmnexServers,
    handleEmnexAudioChange,
    handleEmnexServerChange,
    handleHlsLevelChange,
    resetEmnexForSwitch,
  };
}
