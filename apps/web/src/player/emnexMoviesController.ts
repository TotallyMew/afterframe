import { viewingSession, type PlaybackPosition, type SkipSegment, type ViewingSession } from '@afterframe/shared/playback';
import { playbackLanguage, samePlaybackLanguage, type SubtitleCue, type SubtitleTrack } from '@afterframe/shared/subtitles';
import type Hls from 'hls.js';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { request } from '../catalog';
import type { LibraryControls } from '../library';
import { pickPreferredHlsLevel } from './emnexController';
import type { ActiveMedia, AnimeProvider, EmnexMovieSource, EmnexMoviesStreamData, HlsAudioTrackOption, VideoWithAudioTracks } from './types';

export interface HlsAudioTrackLike {
  id: number;
  name: string;
  lang?: string;
  default?: boolean;
}

function matchesAudioLang(track: HlsAudioTrackLike, targetLang: string | undefined): boolean {
  if (!targetLang) return false;
  if (track.lang && samePlaybackLanguage(track.lang, targetLang)) return true;
  if (track.name && samePlaybackLanguage(track.name, targetLang)) return true;
  return false;
}

export function pickPreferredHlsAudioTrack(
  tracks: readonly HlsAudioTrackLike[],
  preferredLang: string | undefined,
  originalLang: string | undefined,
): number {
  if (!tracks.length) return -1;
  const byPreferred = tracks.find(t => matchesAudioLang(t, preferredLang));
  if (byPreferred) return byPreferred.id;
  const byOriginal = tracks.find(t => matchesAudioLang(t, originalLang));
  if (byOriginal) return byOriginal.id;
  const byEnglish = tracks.find(t => matchesAudioLang(t, 'English'));
  if (byEnglish) return byEnglish.id;
  const byDefault = tracks.find(t => t.default);
  if (byDefault) return byDefault.id;
  return tracks[0].id;
}

export function formatHlsAudioTrackOptions(
  tracks: readonly HlsAudioTrackLike[],
  activeTrackId: number,
): HlsAudioTrackOption[] {
  return tracks.map(t => {
    const normalized = playbackLanguage(t.lang || t.name);
    const label = t.name?.trim() || normalized || `Track ${t.id + 1}`;
    return {
      index: t.id,
      label,
      language: normalized || label,
      enabled: t.id === activeTrackId,
    };
  });
}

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

const MOVIES_REQUEST_TIMEOUT_MS = 15_000;
const MOVIES_STARTUP_TIMEOUT_MS = 12_000;
const MOVIES_STALL_TIMEOUT_MS = 15_000;

export interface EmnexMoviesControllerOptions {
  isEmnexMovies: boolean;
  media: ActiveMedia;
  tmdbSeason?: number;
  tmdbEpisode?: number;
  originalLanguage?: string;
  initialProgressRef: RefObject<LibraryControls['library']['progress'][string] | undefined>;
  controlsRef: RefObject<LibraryControls>;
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
  movieResumeTimeRef: RefObject<number | null>;
  suppressAutoplayRef?: RefObject<boolean>;
  externalSubsMergedRef?: RefObject<boolean>;
  onProviderFail: (provider: AnimeProvider, reason?: string) => void;
  onProviderReady?: (provider: AnimeProvider) => void;
  onFeedback?: (label: string) => void;
  setActiveCues: (cues: { url: string; cues: SubtitleCue[] } | null) => void;
  setSubTracks: (tracks: SubtitleTrack[] | null) => void;
  setSubStatus: (status: string) => void;
  setBufferedCss: (css: string) => void;
  setAutoplayBlocked: (blocked: boolean) => void;
  setPictureVisible: (visible: boolean) => void;
  setEmbedStatus: (status: { message: string; canRetry: boolean }) => void;
}

export function useEmnexMoviesController(opts: EmnexMoviesControllerOptions) {
  const {
    isEmnexMovies, media, tmdbSeason, tmdbEpisode, originalLanguage,
    initialProgressRef, controlsRef, providerRef, positionRef, videoRef,
    trackingRef, sourceRevisionRef, segmentDurationRef, autoSkippedRef, subDownloadRef, subLoadingRef, subTracksRef,
    movieResumeTimeRef, suppressAutoplayRef, externalSubsMergedRef, onProviderFail, onProviderReady, onFeedback,
    setActiveCues, setSubTracks, setSubStatus, setBufferedCss, setAutoplayBlocked, setPictureVisible, setEmbedStatus,
  } = opts;

  const hlsRef = useRef<Hls | null>(null);
  const failedServersRef = useRef(new Set<string>());
  const manualServerSwitchRef = useRef<string | null>(null);
  const userPickedAudioRef = useRef(false);
  const audioAutoAppliedRef = useRef(false);
  const originalLanguageRef = useRef(originalLanguage);
  originalLanguageRef.current = originalLanguage;

  const [movieStream, setMovieStream] = useState<EmnexMoviesStreamData | null>(null);
  const [selectedServerId, setSelectedServerId] = useState('');
  const [hlsLevels, setHlsLevels] = useState<{ index: number; label: string }[]>([]);
  const [hlsLevel, setHlsLevel] = useState(-1);
  const [hlsAudioTracks, setHlsAudioTracks] = useState<HlsAudioTrackOption[]>([]);

  const movieServers: EmnexMovieSource[] = useMemo(() => movieStream?.sources ?? [], [movieStream]);
  const activeMovieSource: EmnexMovieSource | null = useMemo(() => {
    if (!movieServers.length) return null;
    if (selectedServerId) {
      const matched = movieServers.find(s => s.id === selectedServerId);
      if (matched) return matched;
    }
    return movieServers[0];
  }, [movieServers, selectedServerId]);

  const activeSourceRef = useRef<EmnexMovieSource | null>(activeMovieSource);
  activeSourceRef.current = activeMovieSource;
  const movieServersRef = useRef<EmnexMovieSource[]>(movieServers);
  movieServersRef.current = movieServers;

  // Reset per-title/episode server state when switching media
  useEffect(() => {
    failedServersRef.current.clear();
    manualServerSwitchRef.current = null;
    userPickedAudioRef.current = false;
    audioAutoAppliedRef.current = false;
    setSelectedServerId('');
    setMovieStream(null);
    setHlsLevels([]);
    setHlsLevel(-1);
    setHlsAudioTracks([]);
  }, [media.progressKey]);

  // Fetch EmnexMovies v2 sources once per title/episode
  useEffect(() => {
    if (!isEmnexMovies) {
      setMovieStream(null);
      return;
    }
    const controller = new AbortController();
    const { signal, cleanup } = createTimeoutController(controller.signal, MOVIES_REQUEST_TIMEOUT_MS);
    sourceRevisionRef.current += 1;
    segmentDurationRef.current = null;
    autoSkippedRef.current.clear();
    setBufferedCss('');
    setAutoplayBlocked(false);
    setPictureVisible(false);
    setEmbedStatus({ message: 'Loading stream…', canRetry: false });
    if (trackingRef.current.ranges.length > 0 || trackingRef.current.skipped.length > 0) {
      trackingRef.current.sample = null;
    } else {
      trackingRef.current = viewingSession(initialProgressRef.current ?? null);
    }

    const query = media.item.type === 'tv' && tmdbSeason !== undefined && tmdbEpisode !== undefined
      ? `?s=${tmdbSeason}&e=${tmdbEpisode}`
      : '';
    request<EmnexMoviesStreamData>(`/api/movies/stream/${media.item.type}/${media.item.id}${query}`, { signal })
      .then(data => {
        if (controller.signal.aborted) return;
        if (!data?.sources?.length) {
          onProviderFail('emnexmovies', 'EmnexMovies stream unavailable.');
          return;
        }
        failedServersRef.current.clear();
        userPickedAudioRef.current = false;
        audioAutoAppliedRef.current = false;
        setMovieStream(data);
        setSelectedServerId(data.sources[0].id);
      })
      .catch(() => {
        if (!controller.signal.aborted) onProviderFail('emnexmovies', 'EmnexMovies stream unavailable.');
      })
      .finally(cleanup);

    return () => {
      cleanup();
      controller.abort();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEmnexMovies, media.item.type, media.item.id, tmdbSeason, tmdbEpisode, onProviderFail]);

  const tryNextMovieServerOrFail = useCallback((failedId: string) => {
    if (providerRef.current !== 'emnexmovies') return;
    if (failedId) failedServersRef.current.add(failedId);
    const list = movieServersRef.current;
    const failedEntry = list.find(entry => entry.id === failedId);
    const wasManual = manualServerSwitchRef.current === failedId;
    if (wasManual) manualServerSwitchRef.current = null;
    const next = list.find(entry => !failedServersRef.current.has(entry.id));
    if (next) {
      const pos = positionRef.current;
      if (pos.duration > 0 && pos.currentTime > 2) movieResumeTimeRef.current = pos.currentTime;
      userPickedAudioRef.current = false;
      audioAutoAppliedRef.current = false;
      if (wasManual) onFeedback?.(`${failedEntry?.label || 'Server'} unavailable · Switched to ${next.label}`);
      setEmbedStatus({ message: `Trying ${next.label}…`, canRetry: false });
      setSelectedServerId(next.id);
      return;
    }
    onProviderFail('emnexmovies', 'EmnexMovies servers failed.');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onProviderFail, onFeedback]);

  // Attach active EmnexMovies HLS source to <video> via hls.js (or native HLS on Safari)
  useEffect(() => {
    if (!isEmnexMovies || !activeMovieSource?.hls) return;
    const video = videoRef.current;
    if (!video) return;
    let cancelled = false;
    let networkRecovered = false;
    let mediaRecovered = false;
    let playbackStarted = false;
    let lastObservedTime = -1;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;

    userPickedAudioRef.current = false;
    audioAutoAppliedRef.current = false;
    setHlsLevels([]);
    setHlsLevel(-1);
    setHlsAudioTracks([]);
    setBufferedCss('');
    setAutoplayBlocked(false);
    setPictureVisible(false);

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

    const triggerFailover = () => {
      clearStartupTimer();
      clearStallTimer();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      video.pause();
      video.removeAttribute('src');
      video.load();
      tryNextMovieServerOrFail(activeMovieSource.id);
    };

    const armStallWatchdog = () => {
      if (!playbackStarted || video.paused || video.ended || stallTimer !== undefined) return;
      stallTimer = setTimeout(() => {
        stallTimer = undefined;
        if (cancelled || video.paused || video.ended) return;
        triggerFailover();
      }, MOVIES_STALL_TIMEOUT_MS);
    };

    const markPlaybackReady = () => {
      if (!playbackStarted) {
        playbackStarted = true;
        if (manualServerSwitchRef.current === activeMovieSource.id) {
          manualServerSwitchRef.current = null;
          onFeedback?.(activeMovieSource.label);
        }
        onProviderReady?.('emnexmovies');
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
        triggerFailover();
      }, MOVIES_STARTUP_TIMEOUT_MS);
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
          clearStartupTimer();
          setAutoplayBlocked(true);
        }
      });
    };

    const syncAudioTracks = (hls: Hls, allowAutoSelect: boolean) => {
      const rawTracks: HlsAudioTrackLike[] = (hls.audioTracks || []).map((track, idx) => ({
        id: typeof track.id === 'number' ? track.id : idx,
        name: track.name || '',
        lang: track.lang,
        default: track.default,
      }));
      if (!rawTracks.length) {
        setHlsAudioTracks([]);
        return;
      }
      let activeId = hls.audioTrack;
      if (allowAutoSelect && !userPickedAudioRef.current && !audioAutoAppliedRef.current) {
        const wanted = pickPreferredHlsAudioTrack(
          rawTracks,
          controlsRef.current.library.preferences.audioLanguage,
          originalLanguageRef.current,
        );
        if (wanted >= 0) {
          audioAutoAppliedRef.current = true;
          if (hls.audioTrack !== wanted) hls.audioTrack = wanted;
          activeId = wanted;
        }
      }
      setHlsAudioTracks(formatHlsAudioTrackOptions(rawTracks, activeId));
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
          hls.subtitleDisplay = false;
          hls.subtitleTrack = -1;
          armStartupWatchdog();
          hls.loadSource(activeMovieSource.hls);
          hls.attachMedia(video);
          let manifestParsed = false;
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (cancelled) return;
            manifestParsed = true;
            hls.subtitleDisplay = false;
            hls.subtitleTrack = -1;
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
            syncAudioTracks(hls, true);
            startPlayback();
          });
          hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
            if (!cancelled) syncAudioTracks(hls, true);
          });
          hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, () => {
            if (!cancelled) syncAudioTracks(hls, false);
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
            tryNextMovieServerOrFail(activeMovieSource.id);
          });
          return;
        }
      } catch {
        // Fall through to native HLS if supported
      }
      if (cancelled || videoRef.current !== video) return;
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        armStartupWatchdog();
        video.src = activeMovieSource.hls;
        startPlayback();
      } else {
        setPictureVisible(false);
        onProviderFail('emnexmovies', 'HLS playback is unsupported in this browser.');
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
      setHlsAudioTracks([]);
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEmnexMovies, activeMovieSource?.hls, activeMovieSource?.id, tryNextMovieServerOrFail]);

  const handleMovieServerChange = useCallback((nextId: string) => {
    const target = movieServersRef.current.find(entry => entry.id === nextId);
    if (!target || target.id === activeSourceRef.current?.id) return;
    failedServersRef.current.delete(nextId);
    manualServerSwitchRef.current = nextId;
    const pos = positionRef.current;
    if (pos.duration > 0 && pos.currentTime > 2) movieResumeTimeRef.current = pos.currentTime;
    userPickedAudioRef.current = false;
    audioAutoAppliedRef.current = false;
    setEmbedStatus({ message: `Switching to ${target.label}…`, canRetry: false });
    setSelectedServerId(nextId);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleHlsLevelChange = useCallback((nextLevel: number) => {
    setHlsLevel(nextLevel);
    if (hlsRef.current) hlsRef.current.currentLevel = nextLevel;
  }, []);

  const handleHlsAudioTrackChange = useCallback((trackId: number) => {
    const hls = hlsRef.current;
    if (!hls) return;
    userPickedAudioRef.current = true;
    hls.audioTrack = trackId;
    const rawTracks: HlsAudioTrackLike[] = (hls.audioTracks || []).map((track, idx) => ({
      id: typeof track.id === 'number' ? track.id : idx,
      name: track.name || '',
      lang: track.lang,
      default: track.default,
    }));
    const options = formatHlsAudioTrackOptions(rawTracks, trackId);
    setHlsAudioTracks(options);
    const chosen = options.find(opt => opt.index === trackId);
    if (chosen?.language && chosen.language.length <= 60) {
      void controlsRef.current.setPreference('audioLanguage', chosen.language, 'Preferred audio');
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resetMoviesForSwitch = useCallback(() => {
    failedServersRef.current.clear();
    manualServerSwitchRef.current = null;
    userPickedAudioRef.current = false;
    audioAutoAppliedRef.current = false;
    setSelectedServerId('');
    setMovieStream(null);
    setHlsLevels([]);
    setHlsLevel(-1);
    setHlsAudioTracks([]);
    subDownloadRef.current?.abort();
    if (subLoadingRef) subLoadingRef.current = false;
    if (externalSubsMergedRef) externalSubsMergedRef.current = false;
    setActiveCues(null);
    setSubTracks(null);
    subTracksRef.current = null;
    setSubStatus('');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    hlsRef,
    movieStream,
    activeMovieSource,
    movieServers,
    hlsLevels,
    hlsLevel,
    hlsAudioTracks,
    tryNextMovieServerOrFail,
    handleMovieServerChange,
    handleHlsLevelChange,
    handleHlsAudioTrackChange,
    resetMoviesForSwitch,
  };
}
