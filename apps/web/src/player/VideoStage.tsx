import { archiveFileUrl } from '@afterframe/shared/catalog';
import { isAnimeTitle } from '@afterframe/shared/discover';
import {
  bufferedIntervals, preferenceDefaults, viewingSession,
  type PlaybackPosition, type SkipSegment, type ViewingSession,
} from '@afterframe/shared/playback';
import {
  estimateSubtitleOffset, extractSubtitleReleaseGroup, findSubtitles, isSparseSubtitleTrack, loadSubtitle,
  orderTracksForAudio, playbackLanguage, samePlaybackLanguage,
  type SubtitleCue, type SubtitleTrack,
} from '@afterframe/shared/subtitles';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { EpisodePosition, Title } from '../catalog';
import { isWatchedKey, type LibraryControls } from '../library';
import { useMediaQuery } from '../UiControls';
import { BingeEmbed } from './BingeEmbed';
import { buildCineSrcEmbedUrl, useCineSrcController } from './cineSrcProtocol';
import { EmbedNoticeBar } from './EmbedNoticeBar';
import { pickInitialSubLang, useEmnexController } from './emnexController';
import { useEmnexMoviesController } from './emnexMoviesController';
import { PlayerControls } from './PlayerControls';
import { MOBILE_PLAYER_QUERY } from './PlayerViewport';
import {
  deriveStageFlags, StageNativeVideo, StagePlayerOverlay, StageStatusOverlays,
  useLiveAnnouncements, useOutsideMenuClose,
} from './StageOverlays';
import {
  handleCoreShortcutKey, handleSingleKeyShortcut, isShortcutBlocked,
  type KeyboardShortcutContext,
} from './stageShortcuts';
import {
  prioritizeRememberedTracks, readCaptionStyle, readSeriesReleaseGroup, readSubtitleChoice,
  resolveSubtitleTiming, SUBTITLE_OFFSET_LIMIT, writeCaptionStyle, writeCaptionTiming,
  writeSeriesReleaseGroup, writeSubtitleChoice,
  type CaptionStyle, type TrackTimingComparison,
} from './SubtitleMenu';
import { MobileTrackCaptions, SubtitleOverlay } from './SubtitleOverlay';
import { getDemotedCineServers, markCineServerDeadlocked, preferredCineServerFor, resolveTmdbEpisodeCoords } from './route';
import {
  animePlayers, bingeOrigin, CINESRC_BACKUP_SERVERS, cineSrcOrigin, cineSrcServers,
  eligibleEmbedProviders, MAX_SERVER_ATTEMPTS, nextUntriedProvider, pickInitialProvider, segmentNames, serverAttemptMessage,
  type ActiveMedia, type AnimeProvider, type CineRestoreState, type VideoWithAudioTracks,
} from './types';
import { usePlaybackTracking } from './usePlaybackTracking';
import type { VideoStagePartyControl } from './WatchParty';

function resolvePreferredSubtitleLang(prefs: LibraryControls['library']['preferences']): string {
  if (!(prefs.subtitles ?? preferenceDefaults.subtitles)) return '';
  if (prefs.subtitleLanguage !== undefined) return prefs.subtitleLanguage;
  return prefs.captions ? 'English' : '';
}

function resolveReloadTime(ended: boolean, pending: number | undefined, pos: PlaybackPosition): number | undefined {
  if (ended) return 0;
  if (pending !== undefined) return pending;
  return pos.duration > 0 ? pos.currentTime : undefined;
}

function resolveNativeSrc(media: ActiveMedia, direct: boolean): string {
  if (!media.nativeMedia) return '';
  if (direct) return archiveFileUrl(media.nativeMedia);
  const itemPart = encodeURIComponent(media.item.key);
  const epSuffix = media.episode?.key ? `/${encodeURIComponent(media.episode.key)}` : '';
  return `/stream/${itemPart}${epSuffix}`;
}

function formatBufferedGradient(ranges: [number, number][]): string {
  if (!ranges.length) return '';
  const stops = ranges.map(([s, e]) => `transparent ${s}%, var(--af-buffered-fill) ${s}% ${e}%, transparent ${e}%`).join(', ');
  return `linear-gradient(to right, ${stops})`;
}

function tapRegionSide(ratio: number): 'left' | 'center' | 'right' {
  if (ratio < 0.35) return 'left';
  if (ratio > 0.65) return 'right';
  return 'center';
}

function applyNativeVideoCommand(
  video: VideoWithAudioTracks | null,
  command: string,
  args: unknown[],
  tracking: ViewingSession,
  onAutoplayBlocked?: () => void,
) {
  if (!video) return;
  switch (command) {
    case 'play':
      void video.play().catch(err => {
        if (err?.name === 'NotAllowedError') onAutoplayBlocked?.();
      });
      break;
    case 'pause':
      video.pause();
      break;
    case 'seek':
      if (Number.isFinite(Number(args[0])) && Number.isFinite(video.duration)) {
        tracking.sample = null;
        video.currentTime = Math.max(0, Math.min(video.duration, Number(args[0])));
      }
      break;
    case 'setVolume':
      video.volume = Number(args[0]);
      break;
    case 'setMuted':
      video.muted = Boolean(args[0]);
      break;
    case 'setPlaybackRate':
      video.playbackRate = Number(args[0]);
      break;
  }
}

function orderAutoSubtitleCandidates(list: SubtitleTrack[], lang: string, preferDubCaptions = false): SubtitleTrack[] {
  return orderTracksForAudio(list, { language: lang, preferDubCaptions });
}

function mergeDistinctSubTracks(first: SubtitleTrack[], second: SubtitleTrack[]): SubtitleTrack[] {
  const byUrl = new Map<string, SubtitleTrack>();
  for (const track of [...first, ...second]) {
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

async function trySubtitleCandidates(
  candidates: SubtitleTrack[],
  index: number,
  chooseSubtitleTrack: (track: SubtitleTrack, remember: boolean, opts?: { rejectSparse?: boolean }) => Promise<'ok' | 'sparse' | 'error'>,
  sparseFallback: SubtitleTrack | null = null,
): Promise<boolean> {
  if (index >= candidates.length) {
    if (sparseFallback) {
      return (await chooseSubtitleTrack(sparseFallback, false, { rejectSparse: false })) === 'ok';
    }
    return false;
  }
  const result = await chooseSubtitleTrack(candidates[index], false, { rejectSparse: true });
  if (result === 'ok') return true;
  const nextSparse = result === 'sparse' && !sparseFallback ? candidates[index] : sparseFallback;
  return trySubtitleCandidates(candidates, index + 1, chooseSubtitleTrack, nextSparse);
}

interface VideoStageProps {
  isFullscreen: boolean;
  toggleFullscreen: () => void;
  media: ActiveMedia;
  displayItem: Title;
  displayEpisode?: EpisodePosition & { key?: string; duration?: number };
  backHref: string;
  adjacent: { previous?: EpisodePosition & { key?: string }; next?: EpisodePosition & { key?: string }; ready: boolean };
  nextStillPath?: string | null;
  controls: LibraryControls;
  initialProvider: AnimeProvider | null;
  onProviderChange: (provider: AnimeProvider | null) => void;
  initialAnimeAudio?: 'sub' | 'dub' | null;
  onAnimeAudioChange?: (audio: 'sub' | 'dub') => void;
  autoPlayEpisode?: boolean;
  providerControls: boolean;
  onProviderControlsChange: (next: boolean) => void;
  onNavigateEpisode: (target: EpisodePosition & { key?: string }) => void;
  theatreMode?: boolean;
  onToggleTheatre?: () => void;
  hasEpisodesDrawer?: boolean;
  episodesOpen?: boolean;
  onToggleEpisodes?: () => void;
  episodesDrawer?: ReactNode;
  watchParty?: VideoStagePartyControl;
}

function deriveStageMode(media: ActiveMedia, provider: AnimeProvider, providerControls: boolean) {
  const isEmnex = Boolean(media.embed && provider === 'emnex');
  const isEmnexMovies = Boolean(media.embed && provider === 'emnexmovies');
  const isCustomHls = isEmnex || isEmnexMovies;
  const isCineSrc = Boolean(media.embed && provider === 'cinesrc');
  const isNativeVideo = !media.embed || isCustomHls;
  const externalControls = provider === 'binge' || (isCineSrc && providerControls);
  const showOverlay = isNativeVideo || (isCineSrc && !providerControls);
  return { isEmnex, isEmnexMovies, isCustomHls, isCineSrc, isNativeVideo, externalControls, showOverlay };
}

function initialTrackingProgress(
  saved: LibraryControls['library']['progress'][string] | undefined,
) {
  return saved ?? null;
}

const PLAYER_IDLE_HIDE_MS = 4000;
const DOUBLE_CLICK_GUARD_MS = 500;

export function VideoStage({
  isFullscreen, toggleFullscreen, media, displayItem, displayEpisode, backHref, adjacent, nextStillPath, controls,
  initialProvider, onProviderChange, initialAnimeAudio, onAnimeAudioChange, autoPlayEpisode,
  providerControls, onProviderControlsChange, onNavigateEpisode,
  theatreMode, onToggleTheatre, hasEpisodesDrawer, episodesOpen, onToggleEpisodes, episodesDrawer,
  watchParty,
}: Readonly<VideoStageProps>) {
  const epSeason = media.episode?.season;
  const epNumber = media.episode?.number;
  const animeEligible = Boolean(media.embed && isAnimeTitle(media.item));
  const eligibleProviders = useMemo(
    () => eligibleEmbedProviders({ animeEligible, mediaType: media.item.type, season: epSeason }),
    [animeEligible, media.item.type, epSeason],
  );
  const eligibleProvidersRef = useRef(eligibleProviders);
  eligibleProvidersRef.current = eligibleProviders;
  const manualSourceOptions = useMemo<AnimeProvider[]>(
    () => (media.embed ? eligibleProviders.filter(entry => entry !== 'binge') : []),
    [media.embed, eligibleProviders],
  );
  const initialSelectedProvider = pickInitialProvider(initialProvider, eligibleProviders);

  const prefs = controls.library.preferences;
  const pref = useCallback(<K extends keyof typeof preferenceDefaults>(name: K) => prefs[name] ?? preferenceDefaults[name], [prefs]);
  const preferredSubtitleLang = resolvePreferredSubtitleLang(prefs);

  const [provider, setProvider] = useState<AnimeProvider>(initialSelectedProvider);
  const [allSourcesFailed, setAllSourcesFailed] = useState(false);
  const [cineServerOverride, setCineServerOverride] = useState<string | null>(null);
  const { isEmnex, isEmnexMovies, isCustomHls, isCineSrc, isNativeVideo, externalControls, showOverlay } = deriveStageMode(media, provider, providerControls);

  const videoBoxRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<VideoWithAudioTracks>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const controlsBarRef = useRef<HTMLElement>(null);
  const markersRef = useRef<HTMLDivElement>(null);
  const audioMenuRef = useRef<HTMLDetailsElement>(null);
  const subtitleMenuRef = useRef<HTMLDetailsElement>(null);
  const settingsMenuRef = useRef<HTMLDetailsElement>(null);

  // Snapshot initial saved progress once for this session so live saves never recompute embedSrc
  const initialWatchedKey = media.episode ? media.progressKey : media.item.key;
  const initialActiveRewatch = Boolean(controls.library.rewatches?.[media.item.key]?.activeRun);
  const initialProgressRef = useRef(
    isWatchedKey(controls.library.watched, initialWatchedKey) && !initialActiveRewatch
      ? undefined
      : controls.library.progress[media.progressKey],
  );
  const initialPrefsRef = useRef(prefs);
  const restoreStateRef = useRef<CineRestoreState | null>(null);

  const trackingRef = useRef<ViewingSession>(viewingSession(
    initialTrackingProgress(initialProgressRef.current),
  ));
  const historyRef = useRef<{ id: string; started: number; tracking: ViewingSession; lastSaved: number; lastCoverage: number } | null>(null);
  const completedRef = useRef(false);
  const endedRef = useRef(false);
  const autoSkippedRef = useRef(new Set<SkipSegment>());
  const segmentDurationRef = useRef<number | null>(null);
  const sourceRevisionRef = useRef(0);
  const idleTimerRef = useRef<number | undefined>(undefined);
  const lastControlsHiddenAtRef = useRef(-Infinity);
  const lastControlInteractionAtRef = useRef(-Infinity);
  const bufferingTimerRef = useRef<number | undefined>(undefined);
  const volumeTimerRef = useRef<number | undefined>(undefined);
  const clickTimerRef = useRef<number | undefined>(undefined);
  const pointerScrubbingRef = useRef(false);
  const scrubTimeRef = useRef<number | null>(null);

  // CineSrc protocol refs (kept in refs so postMessage listener never restarts mid-playback)
  const seekTargetRef = useRef<number | null>(null);
  const seekStartedRef = useRef<number>(-Infinity);
  const relativeJumpRef = useRef<number | undefined>(undefined);
  const lastUpdateRef = useRef<number>(0);
  const cineDurationRef = useRef<number | null>(null);
  const pausedRef = useRef<boolean>(true);
  const durationMismatchRef = useRef<boolean>(false);
  const sourceIdRef = useRef<string | null>(null);
  const resumeTimeRef = useRef<number | null>(null);
  const restoreVolumeRef = useRef<boolean>(true);
  const pendingAudioRef = useRef<{ volume: number; muted: boolean } | null>(null);
  const pendingAudioTimerRef = useRef<number | undefined>(undefined);
  const skippedToRef = useRef<number | undefined>(undefined);
  const unidentifiedEpisodeRef = useRef<boolean>(false);
  const emnexResumeTimeRef = useRef<number | null>(null);
  const movieResumeTimeRef = useRef<number | null>(null);
  const emnexTimingsRef = useRef<{ intro: { start: number; end: number } | null; outro: { start: number; end: number } | null }>({ intro: null, outro: null });

  const [direct, setDirect] = useState(true);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [embedStatus, setEmbedStatus] = useState<{ message: string; canRetry: boolean }>({ message: media.embed ? 'Loading player…' : '', canRetry: false });
  const [pictureVisible, setPictureVisible] = useState(!media.embed);
  const [position, setPosition] = useState<PlaybackPosition>({ currentTime: 0, duration: 0, paused: true });
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [seekPreview, setSeekPreview] = useState<{ time: number; offset: number; segment?: string } | null>(null);
  const [ended, setEnded] = useState(false);
  const [hasPlayed, setHasPlayed] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [videoError, setVideoError] = useState(false);
  const [controlsActive, setControlsActive] = useState(true);
  const [volume, setVolume] = useState(() => pref('volume') ? (prefs.level ?? 1) : 1);
  const [muted, setMuted] = useState(() => pref('volume') ? Boolean(prefs.muted) : false);
  const [speed, setSpeed] = useState(1);
  const useMobileSheets = useMediaQuery(MOBILE_PLAYER_QUERY);
  const [segments, setSegments] = useState<SkipSegment[]>(() => media.nativeMedia?.segments ?? []);
  const [bufferedCss, setBufferedCss] = useState('');
  const [nativeAudioTracks, setNativeAudioTracks] = useState<{ index: number; label: string; language: string; enabled: boolean }[]>([]);
  const [subTracks, setSubTracks] = useState<SubtitleTrack[] | null>(null);
  const [subLang, setSubLang] = useState('');
  const [subStatus, setSubStatus] = useState('');
  const [trackTimings, setTrackTimings] = useState<Record<string, TrackTimingComparison>>({});
  const [comparingTimings, setComparingTimings] = useState(false);
  const [activeCues, setActiveCues] = useState<{ url: string; cues: SubtitleCue[] } | null>(null);
  const activeCuesRef = useRef(activeCues);
  activeCuesRef.current = activeCues;
  const [nativeCaptionsOn, setNativeCaptionsOn] = useState(false);
  const syncedCaptionSize = controls.library.preferences.captionSize;
  const syncedCaptionBg = controls.library.preferences.captionBg;
  const [captionStyle, setCaptionStyle] = useState<CaptionStyle>(() => {
    const local = readCaptionStyle();
    return {
      ...local,
      ...(syncedCaptionSize ? { size: syncedCaptionSize } : {}),
      ...(syncedCaptionBg ? { bg: syncedCaptionBg } : {}),
    };
  });
  const captionStyleRef = useRef(captionStyle);
  captionStyleRef.current = captionStyle;
  useEffect(() => {
    if (!syncedCaptionSize && !syncedCaptionBg) return;
    setCaptionStyle(current => ({
      ...current,
      ...(syncedCaptionSize ? { size: syncedCaptionSize } : {}),
      ...(syncedCaptionBg ? { bg: syncedCaptionBg } : {}),
    }));
  }, [syncedCaptionSize, syncedCaptionBg]);
  const [actionFeedback, setActionFeedback] = useState<{ label: string; nonce: number } | null>(null);
  const actionFeedbackTimerRef = useRef<number | undefined>(undefined);
  const [tapSeek, setTapSeek] = useState<{ side: 'left' | 'right'; seconds: number; nonce: number } | null>(null);
  const lastTapRef = useRef<{ time: number; side: 'left' | 'center' | 'right'; count: number } | null>(null);
  const tapSeekTimerRef = useRef<number | undefined>(undefined);

  const lastVolumeRef = useRef(volume > 0 ? volume : 0.5);
  if (volume > 0) lastVolumeRef.current = volume;

  // Keep fresh refs to latest props/state for stable callbacks and event listeners
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const displayItemRef = useRef(displayItem);
  displayItemRef.current = displayItem;
  const displayEpisodeRef = useRef(displayEpisode);
  displayEpisodeRef.current = displayEpisode;
  const positionRef = useRef(position);
  positionRef.current = position;
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const providerControlsRef = useRef(false);
  providerControlsRef.current = isCineSrc && providerControls;
  const failedProvidersRef = useRef(new Set<AnimeProvider>());
  const cineAttemptsRef = useRef(1);
  const [initialCineState] = useState(() => {
    const preferred = preferredCineServerFor(media.item.key);
    const demoted = getDemotedCineServers();
    const hasHealthyBackup = CINESRC_BACKUP_SERVERS.some(server => !demoted.includes(server));
    return {
      tried: new Set<string>(preferred ? [preferred] : []),
      failed: new Set<string>(hasHealthyBackup ? demoted : []),
    };
  });
  const triedCineServersRef = useRef(initialCineState.tried);
  const failedCineServersRef = useRef(initialCineState.failed);
  const allSourcesFailedRef = useRef(false);
  const manualSwitchProviderRef = useRef<AnimeProvider | null>(null);
  const resetEmnexForSwitchRef = useRef<() => void>(() => {});
  const resetMoviesForSwitchRef = useRef<() => void>(() => {});
  const adjacentRef = useRef(adjacent);
  adjacentRef.current = adjacent;
  const onNavigateEpisodeRef = useRef(onNavigateEpisode);
  onNavigateEpisodeRef.current = onNavigateEpisode;
  const backHrefRef = useRef(backHref);
  backHrefRef.current = backHref;
  const subTracksRef = useRef(subTracks);
  subTracksRef.current = subTracks;
  const subLoadingRef = useRef(false);
  const externalSubsMergedRef = useRef(false);
  const subDownloadRef = useRef<AbortController | null>(null);
  const watchPartyRef = useRef(watchParty);
  watchPartyRef.current = watchParty;
  const bufferingRef = useRef(buffering);
  bufferingRef.current = buffering;
  const partyActive = Boolean(watchParty?.active);
  const partyLocked = Boolean(watchParty?.active && !watchParty.canControl);
  const joinedViaPartyRef = useRef(
    typeof window !== 'undefined' && Boolean(new URLSearchParams(window.location.search).get('party')),
  );
  const initialPartyRef = useRef(partyActive || joinedViaPartyRef.current);
  const inPartyMode = partyActive || joinedViaPartyRef.current;
  const inPartyModeRef = useRef(inPartyMode);
  inPartyModeRef.current = inPartyMode;
  const suppressAutoplayRef = useRef(false);
  suppressAutoplayRef.current = Boolean(watchParty?.active && watchParty.roomPaused);
  const remoteSyncGuardRef = useRef<{ until: number; expectedPaused?: boolean } | null>(null);
  const lastUserCommandAtRef = useRef(0);

  const rotateCineServer = useCallback((failedServerId: string | null, requestedServer: string | null): boolean => {
    const pos = positionRef.current;
    if (pos.duration > 0 && !endedRef.current) {
      const pending = seekTargetRef.current !== null && performance.now() - seekStartedRef.current < 1800
        ? seekTargetRef.current : undefined;
      restoreStateRef.current = {
        time: pending ?? pos.currentTime,
        paused: false,
        volume: volumeRef.current,
        muted: mutedRef.current,
        playbackRate: speedRef.current,
      };
    }
    if (failedServerId) {
      failedCineServersRef.current.add(failedServerId);
      triedCineServersRef.current.add(failedServerId);
      if (cineSrcServers.get(media.item.key) === failedServerId) {
        cineSrcServers.delete(media.item.key);
      }
      markCineServerDeadlocked(failedServerId);
    }
    // Count silent requests for this playback, but only demote confirmed servers across titles.
    if (requestedServer) triedCineServersRef.current.add(requestedServer);
    if (cineAttemptsRef.current >= MAX_SERVER_ATTEMPTS) return false;
    const candidate = CINESRC_BACKUP_SERVERS.find(
      server => !triedCineServersRef.current.has(server) && !failedCineServersRef.current.has(server),
    );
    if (!candidate) return false;
    cineAttemptsRef.current++;
    triedCineServersRef.current.add(candidate);
    sourceIdRef.current = null;
    setCineServerOverride(candidate);
    setEmbedStatus({ message: serverAttemptMessage('CineSrc', candidate, cineAttemptsRef.current), canRetry: false });
    return true;
  }, [media.item.key]);

  const confirmProviderWorking = useCallback((working: AnimeProvider) => {
    if (providerRef.current === working && !allSourcesFailedRef.current) {
      if (manualSwitchProviderRef.current === working) manualSwitchProviderRef.current = null;
      onProviderChange(working);
    }
  }, [onProviderChange]);

  const showFeedback = useCallback((label: string) => {
    clearTimeout(actionFeedbackTimerRef.current);
    setActionFeedback(prev => ({ label, nonce: (prev?.nonce ?? 0) + 1 }));
    actionFeedbackTimerRef.current = window.setTimeout(() => setActionFeedback(null), 900);
  }, []);

  const selectProvider = useCallback((next: AnimeProvider) => {
    if (providerRef.current === next) return;
    const pos = positionRef.current;
    const resumeAt = pos.duration > 0 && !endedRef.current ? pos.currentTime : restoreStateRef.current?.time;
    if (pos.duration > 0 && !endedRef.current) {
      restoreStateRef.current = { time: pos.currentTime, volume: volumeRef.current, muted: mutedRef.current, playbackRate: speedRef.current };
    }
    if (next === 'emnex' && resumeAt !== undefined && resumeAt > 2) {
      emnexResumeTimeRef.current = resumeAt;
    }
    if (next === 'emnexmovies' && resumeAt !== undefined && resumeAt > 2) {
      movieResumeTimeRef.current = resumeAt;
    }
    if (endedRef.current) {
      endedRef.current = false;
      setEnded(false);
    }
    if (durationMismatchRef.current) {
      trackingRef.current = viewingSession(null);
      historyRef.current = null;
    } else {
      trackingRef.current.sample = null;
      if (historyRef.current) historyRef.current.tracking.sample = null;
    }
    sourceRevisionRef.current += 1;
    segmentDurationRef.current = null;
    durationMismatchRef.current = false;
    unidentifiedEpisodeRef.current = false;
    sourceIdRef.current = null;
    resumeTimeRef.current = null;
    setAutoplayBlocked(false);
    subDownloadRef.current?.abort();
    setActiveCues(null);
    setCaptionStyle(prev => ({ ...prev, offset: 0, timingRate: 1 }));
    setSubTracks(null);
    subTracksRef.current = null;
    externalSubsMergedRef.current = false;
    setSegments([]);
    autoSkippedRef.current.clear();
    setPictureVisible(false);
    setBuffering(false);
    clearTimeout(bufferingTimerRef.current);
    positionRef.current = { currentTime: 0, duration: 0, paused: true };
    setPosition(positionRef.current);
    providerRef.current = next;
    setProvider(next);
    if (watchPartyRef.current?.active) {
      watchPartyRef.current.onResyncRequest();
    }
  }, []);

  const failCurrentProvider = useCallback((failedProvider: AnimeProvider, reason?: string) => {
    if (providerRef.current !== failedProvider || allSourcesFailedRef.current) return;
    const wasManualSwitch = manualSwitchProviderRef.current === failedProvider;
    if (wasManualSwitch) {
      manualSwitchProviderRef.current = null;
      showFeedback(reason || `${animePlayers[failedProvider].label} is unavailable for this episode.`);
    }
    failedProvidersRef.current.add(failedProvider);
    const next = nextUntriedProvider(failedProvider, failedProvidersRef.current, eligibleProvidersRef.current);
    if (next) {
      if (failedProvider === 'emnex') resetEmnexForSwitchRef.current();
      if (failedProvider === 'emnexmovies') resetMoviesForSwitchRef.current();
      setEmbedStatus({ message: `Switching to ${animePlayers[next].label}…`, canRetry: false });
      selectProvider(next);
      return;
    }
    allSourcesFailedRef.current = true;
    setAllSourcesFailed(true);
    setPictureVisible(false);
    setBuffering(false);
    clearTimeout(bufferingTimerRef.current);
    setEmbedStatus({
      message: reason ? `All playback sources failed. ${reason}` : 'All playback sources failed for this title.',
      canRetry: true,
    });
    onProviderChange(null);
  }, [selectProvider, onProviderChange, showFeedback]);

  const handleSelectProvider = useCallback((next: AnimeProvider) => {
    if (providerRef.current === next) return;
    if (settingsMenuRef.current) settingsMenuRef.current.open = false;
    if (providerRef.current === 'emnex') resetEmnexForSwitchRef.current();
    if (providerRef.current === 'emnexmovies') resetMoviesForSwitchRef.current();
    failedProvidersRef.current.delete(next);
    allSourcesFailedRef.current = false;
    setAllSourcesFailed(false);
    setAutoplayBlocked(false);
    if (next === 'cinesrc') {
      onProviderControlsChange(false);
      cineAttemptsRef.current = 1;
      if (CINESRC_BACKUP_SERVERS.every(server => triedCineServersRef.current.has(server) || failedCineServersRef.current.has(server))) {
        triedCineServersRef.current.clear();
        failedCineServersRef.current.clear();
        setCineServerOverride(null);
      }
    }
    manualSwitchProviderRef.current = next;
    setEmbedStatus({ message: `Switching to ${animePlayers[next].label}…`, canRetry: false });
    selectProvider(next);
  }, [onProviderControlsChange, selectProvider]);

  const positionNativeCaptions = useCallback(() => {
    if (useMobileSheets) return;
    const video = videoRef.current;
    const box = videoBoxRef.current;
    const bar = controlsBarRef.current;
    const track = video?.textTracks?.[0];
    if (!video || !box || !bar || !track?.activeCues?.length || !video.videoHeight || !video.clientHeight) return;
    const raised = box.matches('.controls-active, .is-paused, :has(.af-player-menu[open])');
    const height = Math.min(video.clientHeight, (video.clientWidth * video.videoHeight) / video.videoWidth);
    const letterbox = (video.clientHeight - height) / 2;
    const controlsTop = bar.getBoundingClientRect().top - video.getBoundingClientRect().top;
    const captionBottom = ((controlsTop - letterbox - Math.max(12, height * 0.04)) / height) * 100;
    for (const activeCue of Array.from(track.activeCues)) {
      const cue = activeCue as VTTCue;
      if ('line' in cue) {
        cue.snapToLines = false;
        cue.lineAlign = 'end';
        cue.line = raised ? Math.max(5, Math.min(94, captionBottom)) : 94;
      }
    }
  }, [useMobileSheets]);

  const revealControls = useCallback(() => {
    setControlsActive(true);
    clearTimeout(idleTimerRef.current);
    const hideWhenIdle = () => {
      if (pausedRef.current) return;
      const box = videoBoxRef.current;
      if (pointerScrubbingRef.current || box?.querySelector('.af-player-menu[open], .af-player-drawer, [role="dialog"], [role="listbox"]')
        || document.querySelector('[role="dialog"][aria-modal="true"]')) {
        idleTimerRef.current = window.setTimeout(hideWhenIdle, PLAYER_IDLE_HIDE_MS);
        return;
      }
      // Fullscreen and remote navigation can leave focus on the video, a skip
      // prompt, or a control. Park it on the player before hiding the HUD.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused !== box && box?.contains(focused)) {
        box.focus({ preventScroll: true });
      }
      lastControlsHiddenAtRef.current = performance.now();
      setControlsActive(false);
    };
    idleTimerRef.current = window.setTimeout(hideWhenIdle, PLAYER_IDLE_HIDE_MS);
  }, []);

  useEffect(() => {
    positionNativeCaptions();
  }, [controlsActive, position.paused, positionNativeCaptions]);

  useEffect(() => () => {
    clearTimeout(idleTimerRef.current);
    clearTimeout(bufferingTimerRef.current);
    clearTimeout(volumeTimerRef.current);
    clearTimeout(clickTimerRef.current);
    clearTimeout(pendingAudioTimerRef.current);
    clearTimeout(actionFeedbackTimerRef.current);
    clearTimeout(tapSeekTimerRef.current);
    subDownloadRef.current?.abort();
  }, []);

  const sendRawCommand = useCallback((command: string, ...args: unknown[]) => {
    if (!media.embed || providerRef.current === 'emnex' || providerRef.current === 'emnexmovies') {
      applyNativeVideoCommand(videoRef.current, command, args, trackingRef.current, () => setAutoplayBlocked(true));
      return;
    }
    const targetWindow = frameRef.current?.contentWindow;
    if (!targetWindow) return;
    if (providerRef.current === 'binge') {
      const mapped = command === 'setVolume' ? 'volume' : command === 'setMuted' ? (args[0] ? 'mute' : 'unmute') : command;
      if (['play', 'pause', 'seek', 'volume', 'mute', 'unmute'].includes(mapped)) {
        if (mapped === 'seek') trackingRef.current.sample = null;
        targetWindow.postMessage({ source: 'bingeapi_player_command', command: mapped, value: args[0] }, bingeOrigin);
      }
      return;
    }
    if (durationMismatchRef.current && ['play', 'seek'].includes(command)) return;
    if (command === 'seek') {
      const target = Number(args[0]);
      if (!Number.isFinite(target)) return;
      relativeJumpRef.current = undefined;
      seekTargetRef.current = target;
      seekStartedRef.current = performance.now();
      trackingRef.current.sample = null;
      setPosition(prev => ({ ...prev, seeking: true }));
    }
    targetWindow.postMessage({ type: 'cinesrc:command', command, args }, cineSrcOrigin);
  }, [media.embed]);

  const sendCommand = useCallback((command: string, ...args: unknown[]) => {
    const party = watchPartyRef.current;
    const isPlaybackCommand = command === 'play' || command === 'pause' || command === 'seek' || command === 'setPlaybackRate';
    if (party?.active && !party.canControl && isPlaybackCommand) {
      showFeedback('Host-only controls');
      return;
    }
    if (isPlaybackCommand) {
      remoteSyncGuardRef.current = null;
      lastUserCommandAtRef.current = Date.now();
    }
    sendRawCommand(command, ...args);

    if (party?.active && party.canControl && isPlaybackCommand) {
      const pos = positionRef.current;
      const liveTime = Number.isFinite(pos.currentTime) ? pos.currentTime : 0;
      const rate = speedRef.current || 1;
      if (command === 'play') {
        party.onUserControl({ action: 'play', currentTime: liveTime, paused: false, playbackRate: rate });
      } else if (command === 'pause') {
        party.onUserControl({ action: 'pause', currentTime: liveTime, paused: true, playbackRate: rate });
      } else if (command === 'seek') {
        const rawTarget = Number(args[0]);
        if (Number.isFinite(rawTarget)) {
          const target = pos.duration > 0 ? Math.max(0, Math.min(pos.duration, rawTarget)) : Math.max(0, rawTarget);
          party.onUserControl({ action: 'seek', currentTime: target, paused: Boolean(pos.paused), playbackRate: rate });
        }
      } else if (command === 'setPlaybackRate') {
        const nextRate = Number(args[0]);
        if (Number.isFinite(nextRate) && nextRate > 0) {
          party.onUserControl({ action: 'rate', currentTime: liveTime, paused: Boolean(pos.paused), playbackRate: nextRate });
        }
      }
    }
  }, [sendRawCommand, showFeedback]);

  const jumpPlayback = useCallback((delta: number) => {
    revealControls();
    const party = watchPartyRef.current;
    if (party?.active && !party.canControl) {
      showFeedback('Host-only controls');
      return;
    }
    const pos = positionRef.current;
    if (!Number.isFinite(pos.duration) || pos.duration <= 0) return;
    if (media.embed && providerRef.current === 'cinesrc') {
      const pending = seekTargetRef.current !== null && performance.now() - seekStartedRef.current < 1800
        ? seekTargetRef.current : undefined;
      if (pending === undefined) {
        const waiting = relativeJumpRef.current !== undefined;
        relativeJumpRef.current = (relativeJumpRef.current ?? 0) + delta;
        if (!waiting) sendRawCommand('getCurrentTime');
        if (party?.active && party.canControl) {
          const estimated = Math.max(0, Math.min(pos.duration, pos.currentTime + (relativeJumpRef.current ?? delta)));
          party.onUserControl({ action: 'seek', currentTime: estimated, paused: Boolean(pos.paused), playbackRate: speedRef.current || 1 });
        }
        return;
      }
      sendCommand('seek', Math.max(0, Math.min(pos.duration, pending + delta)));
      return;
    }
    sendCommand('seek', Math.max(0, Math.min(pos.duration, pos.currentTime + delta)));
  }, [media.embed, revealControls, sendCommand, sendRawCommand, showFeedback]);

  const {
    persistPlayback,
    checkForCompletion,
    handleSample,
    activeSegment,
    skipSegment,
    revertSkip,
    undoSkip,
    countdown,
    setCountdown,
    setCountdownCancelled,
  } = usePlaybackTracking({
    media,
    provider,
    externalControls,
    disableAutoAdvance: Boolean(watchParty?.active && !watchParty.isHost),
    position,
    ended,
    segments,
    adjacent,
    pref,
    controlsRef,
    displayItemRef,
    displayEpisodeRef,
    positionRef,
    segmentsRef,
    providerRef,
    trackingRef,
    historyRef,
    completedRef,
    endedRef,
    unidentifiedEpisodeRef,
    sourceRevisionRef,
    segmentDurationRef,
    autoSkippedRef,
    skippedToRef,
    adjacentRef,
    onNavigateEpisodeRef,
    emnexTimingsRef,
    sendCommand,
    setPosition,
    setSegments,
  });

  const {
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
  } = useEmnexController({
    isEmnex: isEmnex && !allSourcesFailed,
    animeEligible,
    media,
    epSeason,
    epNumber,
    initialAnimeAudio,
    onAnimeAudioChange,
    initialPrefsRef,
    initialProgressRef,
    controlsRef,
    displayItemRef,
    providerRef,
    positionRef,
    videoRef,
    trackingRef,
    sourceRevisionRef,
    segmentDurationRef,
    autoSkippedRef,
    subDownloadRef,
    subLoadingRef,
    subTracksRef,
    emnexResumeTimeRef,
    suppressAutoplayRef,
    emnexTimingsRef,
    externalSubsMergedRef,
    onProviderFail: failCurrentProvider,
    onProviderReady: confirmProviderWorking,
    setSegments,
    setActiveCues,
    setSubTracks,
    setSubLang,
    setSubStatus,
    setCaptionStyle,
    setBufferedCss,
    setAutoplayBlocked,
    setPictureVisible,
    setEmbedStatus,
  });
  resetEmnexForSwitchRef.current = resetEmnexForSwitch;

  const tmdbCoords = useMemo(() => {
    const sourceItem = displayItem.virtualSeasons?.length || displayItem.seasons?.some(s => s.virtual)
      ? displayItem
      : media.item;
    return resolveTmdbEpisodeCoords(sourceItem, epSeason, epNumber);
  }, [displayItem, media.item, epSeason, epNumber]);

  const {
    hlsRef: movieHlsRef,
    movieStream,
    activeMovieSource,
    movieServers,
    hlsLevels: movieHlsLevels,
    hlsLevel: movieHlsLevel,
    hlsAudioTracks: movieHlsAudioTracks,
    tryNextMovieServerOrFail,
    handleMovieServerChange,
    handleHlsLevelChange: handleMovieHlsLevelChange,
    handleHlsAudioTrackChange: handleMovieHlsAudioTrackChange,
    resetMoviesForSwitch,
  } = useEmnexMoviesController({
    isEmnexMovies: isEmnexMovies && !allSourcesFailed,
    media,
    tmdbSeason: tmdbCoords.season,
    tmdbEpisode: tmdbCoords.episode,
    originalLanguage: displayItem.originalLanguage ?? media.item.originalLanguage,
    initialProgressRef,
    controlsRef,
    providerRef,
    positionRef,
    videoRef,
    trackingRef,
    sourceRevisionRef,
    segmentDurationRef,
    autoSkippedRef,
    subDownloadRef,
    subLoadingRef,
    subTracksRef,
    movieResumeTimeRef,
    suppressAutoplayRef,
    externalSubsMergedRef,
    onProviderFail: failCurrentProvider,
    onProviderReady: confirmProviderWorking,
    onFeedback: showFeedback,
    setActiveCues,
    setSubTracks,
    setSubStatus,
    setBufferedCss,
    setAutoplayBlocked,
    setPictureVisible,
    setEmbedStatus,
  });
  resetMoviesForSwitchRef.current = resetMoviesForSwitch;

  const handleCaptionStyleChange = useCallback((next: CaptionStyle) => {
    setCaptionStyle(next);
    writeCaptionStyle(next);
    if (controls.account && controls.ready && typeof controls.setPreference === 'function') {
      if (next.size !== controls.library.preferences.captionSize) {
        void controls.setPreference('captionSize', next.size, 'Caption size');
      }
      if (next.bg !== controls.library.preferences.captionBg) {
        void controls.setPreference('captionBg', next.bg, 'Caption background');
      }
    }
    const track = activeCues?.url;
    const source = provider === 'emnex'
      ? emnexStream?.provider ?? null
      : provider === 'emnexmovies'
        ? activeMovieSource?.id ?? null
        : sourceIdRef.current;
    if (track) {
      writeCaptionTiming(JSON.stringify([media.progressKey, provider, source, track]), next);
      const timingChanged = next.offset !== captionStyleRef.current.offset
        || (next.timingRate ?? 1) !== (captionStyleRef.current.timingRate ?? 1);
      if (timingChanged) {
        const activeTrack = subTracksRef.current?.find(entry => entry.url === track);
        const existingSynced = controlsRef.current.library.subtitles?.[media.progressKey];
        const group = activeTrack?.releaseGroup
          || (activeTrack?.release ? extractSubtitleReleaseGroup(activeTrack.release) : '')
          || existingSynced?.releaseGroup;
        const language = activeTrack?.language || existingSynced?.language;
        const release = activeTrack?.release || existingSynced?.release;
        controlsRef.current.recordSubtitle?.(media.progressKey, {
          url: track,
          ...(language ? { language } : {}),
          ...(release ? { release } : {}),
          ...(group ? { releaseGroup: group } : {}),
          provider,
          ...(source ? { source } : {}),
          offset: next.offset,
          timingRate: next.timingRate ?? 1,
          updated: Date.now(),
        });
      }
    }
  }, [activeCues?.url, media.progressKey, provider, emnexStream?.provider, activeMovieSource?.id, controls]);

  const nudgeSubtitleOffset = useCallback((delta: number) => {
    const current = captionStyleRef.current;
    const nextOffset = Math.max(
      -SUBTITLE_OFFSET_LIMIT,
      Math.min(SUBTITLE_OFFSET_LIMIT, Math.round((current.offset + delta) * 10) / 10),
    );
    handleCaptionStyleChange({ ...current, offset: nextOffset });
    if (nextOffset === 0) showFeedback('Subtitles 0.0s');
    else if (nextOffset > 0) showFeedback(`Subtitles +${nextOffset.toFixed(1)}s later`);
    else showFeedback(`Subtitles ${nextOffset.toFixed(1)}s earlier`);
  }, [handleCaptionStyleChange, showFeedback]);

  // Compute iframe src ONLY when CineSrc config/source intentionally changes
  const embedSrc = useMemo(() => {
    if (!isCineSrc || allSourcesFailed) return '';
    return buildCineSrcEmbedUrl({
      item: media.item,
      epSeason: tmdbCoords.season,
      epNumber: tmdbCoords.episode,
      providerControls,
      autoPlayEpisode,
      suppressAutoplay: suppressAutoplayRef.current,
      disableResume: initialPartyRef.current,
      serverOverride: cineServerOverride,
      restore: restoreStateRef.current,
      saved: initialProgressRef.current,
      initPrefs: initialPrefsRef.current,
    });
  }, [isCineSrc, allSourcesFailed, media.item, tmdbCoords.season, tmdbCoords.episode, providerControls, autoPlayEpisode, cineServerOverride]);

  const handleRetryAllSources = (requested?: AnimeProvider) => {
    resetEmnexForSwitchRef.current();
    resetMoviesForSwitchRef.current();
    failedProvidersRef.current.clear();
    cineAttemptsRef.current = 1;
    triedCineServersRef.current.clear();
    failedCineServersRef.current.clear();
    setCineServerOverride(null);
    endedRef.current = false;
    setEnded(false);
    setCountdownCancelled(false);
    unidentifiedEpisodeRef.current = false;
    sourceIdRef.current = null;
    resumeTimeRef.current = null;
    setAutoplayBlocked(false);
    allSourcesFailedRef.current = false;
    setAllSourcesFailed(false);
    const retryProvider = pickInitialProvider(requested ?? initialProvider, eligibleProvidersRef.current);
    providerRef.current = retryProvider;
    setProvider(retryProvider);
    setEmbedStatus({ message: `Connecting to ${animePlayers[retryProvider].label}…`, canRetry: false });
  };

  const reloadCineWithControls = useCallback((nextProviderControls: boolean) => {
    const pos = positionRef.current;
    const pending = seekTargetRef.current !== null && performance.now() - seekStartedRef.current < 1800
      ? seekTargetRef.current : undefined;
    const currentTime = resolveReloadTime(endedRef.current, pending, pos);
    restoreStateRef.current = {
      time: currentTime,
      paused: pos.duration > 0 ? Boolean(pos.paused) : undefined,
      volume: volumeRef.current,
      muted: mutedRef.current,
      playbackRate: speedRef.current,
    };
    endedRef.current = false;
    setEnded(false);
    setCountdownCancelled(false);
    unidentifiedEpisodeRef.current = false;
    sourceIdRef.current = null;
    resumeTimeRef.current = null;
    setAutoplayBlocked(false);
    if (nextProviderControls !== providerControls) onProviderControlsChange(nextProviderControls);
  }, [onProviderControlsChange, providerControls, setCountdownCancelled]);

  const rememberAudioPref = useCallback((nextVol: number, nextMuted: boolean) => {
    const curPrefs = controlsRef.current.library.preferences;
    if ((curPrefs.volume ?? preferenceDefaults.volume) === false) return;
    if (!Number.isFinite(nextVol) || nextVol < 0 || nextVol > 1) return;
    clearTimeout(volumeTimerRef.current);
    volumeTimerRef.current = window.setTimeout(() => {
      const latest = controlsRef.current.library.preferences;
      if ((latest.volume ?? preferenceDefaults.volume) === false) return;
      if (latest.level !== nextVol) void controlsRef.current.setPreference('level', nextVol, 'Remember volume');
      if (latest.muted !== nextMuted) void controlsRef.current.setPreference('muted', nextMuted, 'Remember mute');
    }, 350);
  }, []);

  useCineSrcController({
    isCineSrc: isCineSrc && !allSourcesFailed,
    serverAttempt: cineAttemptsRef.current,
    media,
    epSeason,
    epNumber,
    embedSrc,
    frameRef,
    providerRef,
    initialProgressRef,
    restoreStateRef,
    controlsRef,
    adjacentRef,
    displayItemRef,
    positionRef,
    segmentsRef,
    trackingRef,
    historyRef,
    completedRef,
    endedRef,
    pausedRef,
    durationMismatchRef,
    unidentifiedEpisodeRef,
    restoreVolumeRef,
    cineDurationRef,
    lastUpdateRef,
    seekTargetRef,
    seekStartedRef,
    relativeJumpRef,
    resumeTimeRef,
    skippedToRef,
    sourceIdRef,
    sourceRevisionRef,
    segmentDurationRef,
    autoSkippedRef,
    pendingAudioRef,
    pendingAudioTimerRef,
    volumeRef,
    mutedRef,
    speedRef,
    providerControlsRef,
    onNavigateEpisodeRef,
    backHrefRef,
    activeCuesRef,
    failedCineServersRef,
    sendCommand: sendRawCommand,
    persistPlayback,
    handleSample,
    checkForCompletion,
    revealControls,
    rememberAudioPref,
    onRotateCineServer: rotateCineServer,
    onProviderFail: failCurrentProvider,
    onProviderReady: confirmProviderWorking,
    setPictureVisible,
    setHasPlayed,
    setEnded,
    setCountdownCancelled,
    setPosition,
    setEmbedStatus,
    setVolume,
    setMuted,
    setSpeed,
    setSegments,
    setCaptionStyle,
  });

  // Auto-play native video when source loads or switches to direct stream
  const nativeSrc = resolveNativeSrc(media, direct);

  useEffect(() => {
    if (media.embed || !nativeSrc || suppressAutoplayRef.current) return;
    const video = videoRef.current;
    if (!video) return;
    void video.play().catch(err => {
      if (err?.name === 'NotAllowedError') setAutoplayBlocked(true);
    });
  }, [media.embed, nativeSrc]);

  // Sync native video textTracks cuechange / change / ResizeObserver & audioTracks
  useEffect(() => {
    if (media.embed) return;
    const video = videoRef.current;
    if (!video) return;
    const track = video.textTracks?.[0];
    const syncTextTrack = () => {
      if (track) setNativeCaptionsOn(track.mode !== 'disabled');
    };
    const resize = track ? new ResizeObserver(positionNativeCaptions) : null;
    if (resize) resize.observe(video);
    track?.addEventListener?.('cuechange', positionNativeCaptions);
    video.textTracks?.addEventListener?.('change', syncTextTrack);

    const audioList = video.audioTracks;
    const syncAudioTracks = () => {
      if (!audioList || audioList.length < 2) {
        setNativeAudioTracks([]);
        return;
      }
      const list = Array.from({ length: audioList.length }, (_, i) => {
        const t = audioList[i];
        return { index: i, label: t.label || playbackLanguage(t.language) || `Track ${i + 1}`, language: playbackLanguage(t.language) || t.label, enabled: t.enabled };
      });
      const preferred = list.findIndex(t => samePlaybackLanguage(t.language, controlsRef.current.library.preferences.audioLanguage));
      if (preferred >= 0 && !list[preferred].enabled) {
        for (let i = 0; i < audioList.length; i++) audioList[i].enabled = i === preferred;
        list.forEach((t, i) => { t.enabled = i === preferred; });
      }
      setNativeAudioTracks(list);
    };
    if (audioList) {
      audioList.addEventListener?.('addtrack', syncAudioTracks);
      audioList.addEventListener?.('removetrack', syncAudioTracks);
      audioList.addEventListener?.('change', syncAudioTracks);
      syncAudioTracks();
    }

    return () => {
      resize?.disconnect();
      track?.removeEventListener?.('cuechange', positionNativeCaptions);
      video.textTracks?.removeEventListener?.('change', syncTextTrack);
      if (audioList) {
        audioList.removeEventListener?.('addtrack', syncAudioTracks);
        audioList.removeEventListener?.('removetrack', syncAudioTracks);
        audioList.removeEventListener?.('change', syncAudioTracks);
      }
    };
  }, [media.embed, nativeSrc, positionNativeCaptions]);

  // Apply subtitle preference changes to native video track dynamically
  useEffect(() => {
    if (media.embed) return;
    const track = videoRef.current?.textTracks?.[0];
    if (!track) return;
    const lang = playbackLanguage(track.language) || track.label;
    const want = samePlaybackLanguage(lang, preferredSubtitleLang);
    track.mode = want ? 'showing' : 'disabled';
    setNativeCaptionsOn(want);
  }, [media.embed, preferredSubtitleLang]);

  // Also rearm idle hiding when progress reveals playback without a play event.
  useEffect(() => {
    revealControls();
  }, [isFullscreen, position.paused, revealControls]);

  const togglePip = useCallback(() => {
    const video = videoRef.current;
    if (!video || !isNativeVideo || !document.pictureInPictureEnabled) return;
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
    else void video.requestPictureInPicture?.().catch(() => {});
  }, [isNativeVideo]);

  useOutsideMenuClose(audioMenuRef, subtitleMenuRef, settingsMenuRef);

  const closeOtherMenus = (opened: HTMLDetailsElement) => {
    for (const ref of [audioMenuRef, subtitleMenuRef, settingsMenuRef]) {
      if (ref.current && ref.current !== opened && ref.current.open) ref.current.open = false;
    }
    revealControls();
  };

  const updateAudio = useCallback((nextVol: number, nextMuted: boolean) => {
    if (nextVol > 0) lastVolumeRef.current = nextVol;
    setVolume(nextVol);
    setMuted(nextMuted);
    if (media.embed && providerRef.current === 'cinesrc') {
      pendingAudioRef.current = { volume: nextVol, muted: nextMuted };
      clearTimeout(pendingAudioTimerRef.current);
      pendingAudioTimerRef.current = window.setTimeout(() => { pendingAudioRef.current = null; }, 600);
    }
    sendCommand('setVolume', nextVol);
    sendCommand('setMuted', nextMuted);
    rememberAudioPref(nextVol, nextMuted);
  }, [media.embed, sendCommand, rememberAudioPref]);

  const preferDubCaptions = animeEligible && (
    (isEmnex && (emnexStream?.type ?? emnexAudio) === 'dub')
    || (!isEmnex && samePlaybackLanguage(prefs.audioLanguage, 'English'))
  );

  const subtitleCueCacheRef = useRef<Map<string, SubtitleCue[]>>(new Map());
  const subCompareAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { subCompareAbortRef.current?.abort(); }, []);
  useEffect(() => {
    subtitleCueCacheRef.current.clear();
  }, [media.progressKey]);
  useEffect(() => {
    subCompareAbortRef.current?.abort();
    subCompareAbortRef.current = null;
    setTrackTimings({});
    setComparingTimings(false);
  }, [media.progressKey, provider, activeCues?.url, subLang]);

  const loadCachedSubtitleCues = useCallback(async (track: SubtitleTrack, signal: AbortSignal) => {
    const cached = subtitleCueCacheRef.current.get(track.url);
    if (cached) return cached;
    const cues = await loadSubtitle(track, signal);
    if (!signal.aborted) {
      const cache = subtitleCueCacheRef.current;
      cache.delete(track.url);
      if (cache.size >= 20) {
        const oldest = cache.keys().next().value;
        if (oldest) cache.delete(oldest);
      }
      cache.set(track.url, cues);
    }
    return cues;
  }, []);

  const chooseSubtitleTrack = useCallback(async (
    track: SubtitleTrack,
    remember = true,
    opts?: { rejectSparse?: boolean },
  ): Promise<'ok' | 'sparse' | 'error'> => {
    subDownloadRef.current?.abort();
    const controller = new AbortController();
    subDownloadRef.current = controller;
    setSubStatus('Loading subtitles…');
    try {
      const cues = await loadCachedSubtitleCues(track, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]));
      if (subDownloadRef.current !== controller || controller.signal.aborted) return 'error';
      if (opts?.rejectSparse && !track.forced) {
        const estimatedDur = positionRef.current.duration
          || (displayItemRef.current.duration ? displayItemRef.current.duration * 60 : 0)
          || (media.item.type === 'tv' ? 1200 : 0);
        if (isSparseSubtitleTrack(cues, estimatedDur)) {
          return 'sparse';
        }
      }
      setActiveCues({ url: track.url, cues });
      const source = providerRef.current === 'emnex'
        ? emnexStream?.provider ?? null
        : providerRef.current === 'emnexmovies'
          ? activeMovieSource?.id ?? null
          : sourceIdRef.current;
      const timing = resolveSubtitleTiming(
        JSON.stringify([media.progressKey, providerRef.current, source, track.url]),
        controlsRef.current.library.subtitles?.[media.progressKey],
        track,
      );
      setCaptionStyle(prev => ({ ...prev, ...timing }));
      if (remember) {
        writeSubtitleChoice(JSON.stringify([media.progressKey, providerRef.current, source]), track.url);
        const group = track.releaseGroup || extractSubtitleReleaseGroup(track.release);
        if (media.item.type === 'tv' && group) {
          writeSeriesReleaseGroup(
            JSON.stringify([media.item.key, providerRef.current, source, track.language.toLowerCase()]),
            group,
          );
        }
        controlsRef.current.recordSubtitle?.(media.progressKey, {
          url: track.url,
          language: track.language,
          ...(track.release ? { release: track.release } : {}),
          ...(group ? { releaseGroup: group } : {}),
          provider: providerRef.current,
          ...(source ? { source } : {}),
          ...(timing.offset ? { offset: timing.offset } : {}),
          ...(timing.timingRate && timing.timingRate !== 1 ? { timingRate: timing.timingRate } : {}),
          updated: Date.now(),
        });
        if (media.item.type === 'tv' && group) {
          controlsRef.current.recordSubtitle?.(media.item.key, {
            language: track.language,
            releaseGroup: group,
            provider: providerRef.current,
            ...(source ? { source } : {}),
            updated: Date.now(),
          });
        }
      }
      if (remember && (controlsRef.current.library.preferences.subtitles ?? preferenceDefaults.subtitles)) {
        void controlsRef.current.setPreference('subtitleLanguage', track.language, 'Preferred subtitles');
      }
      setSubStatus(track.subScript ? 'Subtitles follow the Japanese audio (no English dub captions available).' : '');
      return 'ok';
    } catch {
      if (controller.signal.aborted) return 'error';
      setSubStatus('This track could not load. Try another version.');
      return 'error';
    }
  }, [loadCachedSubtitleCues, media.progressKey, media.item.key, media.item.type, emnexStream?.provider, activeMovieSource?.id]);

  const compareSubtitleTimings = useCallback(async () => {
    const base = activeCuesRef.current;
    const allTracks = subTracksRef.current;
    if (!base || !allTracks?.length) return;
    subCompareAbortRef.current?.abort();
    const ctrl = new AbortController();
    subCompareAbortRef.current = ctrl;
    setComparingTimings(true);
    try {
      const langTracks = allTracks.filter(track => track.language === subLang && track.url !== base.url);
      const nonForced = langTracks.filter(track => !track.forced);
      const candidates = (nonForced.length ? nonForced : langTracks).slice(0, 8);
      const results: Record<string, TrackTimingComparison> = {};
      let cursor = 0;
      const worker = async () => {
        while (cursor < candidates.length && !ctrl.signal.aborted) {
          const track = candidates[cursor++];
          try {
            const otherCues = await loadCachedSubtitleCues(track, AbortSignal.any([ctrl.signal, AbortSignal.timeout(8_000)]));
            const diff = estimateSubtitleOffset(base.cues, otherCues);
            if (!diff) {
              results[track.url] = { status: 'unknown' };
            } else if (Math.abs(diff.offset) < 0.5) {
              results[track.url] = { status: 'same', matches: diff.matches };
            } else {
              results[track.url] = { status: 'diff', offset: diff.offset, matches: diff.matches };
            }
          } catch {
            if (!ctrl.signal.aborted) results[track.url] = { status: 'unknown' };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker));
      if (!ctrl.signal.aborted && subCompareAbortRef.current === ctrl) {
        setTrackTimings(results);
      }
    } finally {
      if (subCompareAbortRef.current === ctrl) setComparingTimings(false);
    }
  }, [loadCachedSubtitleCues, subLang]);

  const autoSelectSubtitlesFromTracks = useCallback(async (tracks: SubtitleTrack[], lang: string) => {
    const candidates = orderAutoSubtitleCandidates(tracks, lang, preferDubCaptions);
    const source = providerRef.current === 'emnex'
      ? emnexStream?.provider ?? null
      : providerRef.current === 'emnexmovies'
        ? activeMovieSource?.id ?? null
        : sourceIdRef.current;
    const localUrl = readSubtitleChoice(JSON.stringify([media.progressKey, providerRef.current, source]));
    const normalizedLang = playbackLanguage(lang).toLowerCase();
    const localGroup = media.item.type === 'tv'
      ? readSeriesReleaseGroup(JSON.stringify([media.item.key, providerRef.current, source, normalizedLang]))
      : null;
    const ordered = prioritizeRememberedTracks(candidates, {
      localUrl,
      syncedEpisode: controlsRef.current.library.subtitles?.[media.progressKey],
      localGroup,
      syncedSeries: media.item.type === 'tv' ? controlsRef.current.library.subtitles?.[media.item.key] : undefined,
      provider: providerRef.current,
      lang,
      extractGroup: extractSubtitleReleaseGroup,
    });
    const loaded = await trySubtitleCandidates(ordered, 0, (track, remember, opts) => chooseSubtitleTrack(track, remember, opts));
    if (!loaded && tracks.length && !candidates.length) {
      setSubStatus(`${lang} subtitles are unavailable for this video.`);
    }
  }, [chooseSubtitleTrack, preferDubCaptions, media.progressKey, media.item.key, media.item.type, emnexStream?.provider, activeMovieSource?.id]);

  const subLookupAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { subLookupAbortRef.current?.abort(); }, []);
  useEffect(() => {
    subLookupAbortRef.current?.abort();
    subLookupAbortRef.current = null;
    subLoadingRef.current = false;
  }, [media.progressKey, provider]);

  const loadEmbedSubtitles = useCallback(async (autoSelectLang?: string) => {
    const startRev = sourceRevisionRef.current;
    const startProvider = providerRef.current;
    const isStale = () => sourceRevisionRef.current !== startRev || providerRef.current !== startProvider;
    if (subTracksRef.current !== null) {
      if (isEmnex && preferDubCaptions && !externalSubsMergedRef.current && !subLoadingRef.current) {
        subLoadingRef.current = true;
        subLookupAbortRef.current?.abort();
        const ctrl = new AbortController();
        subLookupAbortRef.current = ctrl;
        try {
          const externalTracks = await findSubtitles(displayItemRef.current, media.episode, AbortSignal.any([ctrl.signal, AbortSignal.timeout(8_000)])).catch(() => [] as SubtitleTrack[]);
          if (ctrl.signal.aborted || isStale()) return;
          externalSubsMergedRef.current = true;
          if (externalTracks.length) {
            const currentTracks = subTracksRef.current ?? [];
            const merged = mergeDistinctSubTracks(externalTracks, currentTracks);
            setSubTracks(merged);
            subTracksRef.current = merged;
            setSubLang(pickInitialSubLang(merged, autoSelectLang || preferredSubtitleLang || 'English'));
          }
        } finally {
          if (subLookupAbortRef.current === ctrl) subLoadingRef.current = false;
        }
      }
      if (!isStale() && autoSelectLang && subTracksRef.current) {
        await autoSelectSubtitlesFromTracks(subTracksRef.current, autoSelectLang);
      }
      return;
    }
    if (subLoadingRef.current) return;
    subLoadingRef.current = true;
    subLookupAbortRef.current?.abort();
    const ctrl = new AbortController();
    subLookupAbortRef.current = ctrl;
    setSubStatus('Loading subtitle tracks…');
    try {
      const tracks = await findSubtitles(displayItemRef.current, media.episode, AbortSignal.any([ctrl.signal, AbortSignal.timeout(10_000)]));
      if (ctrl.signal.aborted || isStale()) return;
      const movieBuiltins: SubtitleTrack[] = isEmnexMovies && movieStream?.subtitles?.length
        ? movieStream.subtitles.map(entry => ({
            url: entry.url,
            language: playbackLanguage(entry.lang) || entry.lang,
            release: entry.lang,
          }))
        : [];
      const merged = movieBuiltins.length ? mergeDistinctSubTracks(tracks, movieBuiltins) : tracks;
      externalSubsMergedRef.current = true;
      setSubTracks(merged);
      subTracksRef.current = merged;
      setSubLang(pickInitialSubLang(merged, autoSelectLang || preferredSubtitleLang));
      setSubStatus(merged.length ? '' : 'No subtitle tracks available.');
      if (autoSelectLang) await autoSelectSubtitlesFromTracks(merged, autoSelectLang);
    } catch {
      if (!ctrl.signal.aborted && !isStale()) {
        setSubStatus('Subtitle tracks could not load. Reopen the menu to retry.');
      }
    } finally {
      if (subLookupAbortRef.current === ctrl) subLoadingRef.current = false;
    }
  }, [isEmnex, isEmnexMovies, movieStream?.subtitles, preferDubCaptions, media.episode, preferredSubtitleLang, autoSelectSubtitlesFromTracks]);

  // Keyboard shortcuts (Space, Left/Right, J/L, Up/Down, M, C, S, T, E, F, Shift+N/P, 0-9)
  const singleKeyEnabled = controls.library.preferences.singleKeyShortcuts !== false;
  useEffect(() => {
    const ctx: KeyboardShortcutContext = {
      singleKeyEnabled,
      externalControls,
      partyLocked,
      activeSegment,
      activeCues,
      nativeCaptionsOn,
      mediaEmbed: media.embed,
      hasNativeCaptions: Boolean(media.nativeMedia?.captions),
      preferredSubtitleLang,
      hasEpisodesDrawer,
      positionRef,
      endedRef,
      mutedRef,
      volumeRef,
      lastVolumeRef,
      adjacentRef,
      onNavigateEpisodeRef,
      subDownloadRef,
      videoRef,
      sendCommand,
      jumpPlayback,
      updateAudio,
      showFeedback,
      skipSegment,
      toggleFullscreen,
      onToggleTheatre,
      onToggleEpisodes,
      setActiveCues,
      setNativeCaptionsOn,
      loadEmbedSubtitles,
      nudgeSubtitleOffset,
    };
    const onKey = (event: KeyboardEvent) => {
      if (isShortcutBlocked(event)) return;
      revealControls();
      const key = event.key.toLowerCase();
      if (handleCoreShortcutKey(event, key, ctx) || !singleKeyEnabled) return;
      handleSingleKeyShortcut(event, key, ctx);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [singleKeyEnabled, externalControls, partyLocked, activeSegment, skipSegment, toggleFullscreen, onToggleTheatre, hasEpisodesDrawer, onToggleEpisodes, updateAudio, sendCommand, jumpPlayback, showFeedback, activeCues, nativeCaptionsOn, media.embed, media.nativeMedia, loadEmbedSubtitles, nudgeSubtitleOffset, preferredSubtitleLang, revealControls]);

  // Commit a released seek; abandon interrupted gestures so they cannot pin the HUD.
  useEffect(() => {
    const endScrub = (commit: boolean) => {
      if (!pointerScrubbingRef.current) return;
      pointerScrubbingRef.current = false;
      const target = scrubTimeRef.current;
      scrubTimeRef.current = null;
      setScrubTime(null);
      setSeekPreview(null);
      if (commit && target !== null) sendCommand('seek', target);
      revealControls();
    };
    const finishScrub = () => endScrub(true);
    const cancelScrub = () => endScrub(false);
    window.addEventListener('pointerup', finishScrub);
    window.addEventListener('pointercancel', cancelScrub);
    window.addEventListener('lostpointercapture', cancelScrub);
    window.addEventListener('blur', cancelScrub);
    return () => {
      window.removeEventListener('pointerup', finishScrub);
      window.removeEventListener('pointercancel', cancelScrub);
      window.removeEventListener('lostpointercapture', cancelScrub);
      window.removeEventListener('blur', cancelScrub);
    };
  }, [sendCommand, revealControls]);

  // Auto-load preferred subtitles on CineSrc / EmnexMovies and when subtitle preference changes
  useEffect(() => {
    if ((!isCineSrc && !isEmnexMovies) || !showOverlay) return;
    if (!preferredSubtitleLang) {
      subDownloadRef.current?.abort();
      setActiveCues(null);
      setSubStatus('');
      return;
    }
    void loadEmbedSubtitles(preferredSubtitleLang);
  }, [isCineSrc, isEmnexMovies, showOverlay, preferredSubtitleLang, loadEmbedSubtitles]);

  const computeSeekPreview = (time: number) => {
    if (position.duration <= 0 || !markersRef.current) return;
    const rect = markersRef.current.getBoundingClientRect();
    const offset = markersRef.current.offsetLeft + (rect.width * time) / position.duration;
    const seg = segments.find(entry => time >= entry.start && time < entry.end);
    setSeekPreview({ time, offset, segment: seg ? segmentNames[seg.kind] : undefined });
  };

  const triggerTapSeek = (side: 'left' | 'right', delta: number) => {
    jumpPlayback(delta);
    clearTimeout(tapSeekTimerRef.current);
    setTapSeek(prev => ({
      side,
      seconds: prev && prev.side === side ? prev.seconds + 10 : 10,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    tapSeekTimerRef.current = window.setTimeout(() => setTapSeek(null), 650);
  };

  const togglePlayOrPause = () => {
    if (watchPartyRef.current?.active && !watchPartyRef.current.canControl) {
      revealControls();
      showFeedback('Host-only controls');
      return;
    }
    const playing = !(positionRef.current.paused || endedRef.current);
    sendCommand(playing ? 'pause' : 'play');
    revealControls();
  };

  const handleOverlayPlay = useCallback(() => {
    if (autoplayBlocked && watchPartyRef.current?.active && !watchPartyRef.current.canControl) {
      setAutoplayBlocked(false);
      sendRawCommand('play');
      watchPartyRef.current.onResyncRequest();
      return;
    }
    sendCommand('play');
  }, [autoplayBlocked, sendCommand, sendRawCommand]);

  useEffect(() => {
    const titleLabel = displayEpisode
      ? `${displayItem.title} · S${displayEpisode.season} E${displayEpisode.number}`
      : displayItem.title;
    window.dispatchEvent(new CustomEvent('afterframe-now-playing', {
      detail: {
        path: window.location.pathname,
        title: titleLabel,
        mediaKey: displayItem.key,
        paused: position.paused,
        isPlaying: true,
      },
    }));
  }, [displayItem.key, displayItem.title, displayEpisode, position.paused]);

  const pendingPartySyncRef = useRef<{
    currentTime?: number;
    paused?: boolean;
    playbackRate?: number;
    forceSync?: boolean;
    heartbeat?: boolean;
    receivedAt: number;
  } | null>(null);
  const isPlayerReadyRef = useRef(false);
  isPlayerReadyRef.current = position.duration > 0;
  const lastPositionUpdatedAtRef = useRef(Date.now());
  const lastObservedExternalRef = useRef<{ paused: boolean; time: number; rate: number; wallAt: number; initialized: boolean }>({
    paused: true,
    time: 0,
    rate: 1,
    wallAt: Date.now(),
    initialized: false,
  });

  useEffect(() => {
    lastPositionUpdatedAtRef.current = Date.now();
  }, [position.currentTime, position.paused]);

  const applyPartySyncNow = useCallback((detail: {
    currentTime?: number;
    paused?: boolean;
    playbackRate?: number;
    forceSync?: boolean;
    heartbeat?: boolean;
    receivedAt?: number;
  }) => {
    const rate = typeof detail.playbackRate === 'number' && Number.isFinite(detail.playbackRate) && detail.playbackRate > 0
      ? detail.playbackRate
      : speedRef.current || 1;
    const elapsedSec = detail.receivedAt && !detail.paused
      ? Math.max(0, (Date.now() - detail.receivedAt) / 1000)
      : 0;
    const targetTime = typeof detail.currentTime === 'number' && Number.isFinite(detail.currentTime)
      ? Math.max(0, detail.currentTime + elapsedSec * rate)
      : undefined;
    const driftThreshold = detail.forceSync ? 0.6 : (detail.heartbeat ? 2.2 : 1.2);

    let didCommand = false;
    let expectedPaused: boolean | undefined;

    if (targetTime !== undefined && !(detail.heartbeat && pointerScrubbingRef.current)) {
      const clampedTarget = positionRef.current.duration > 0
        ? Math.max(0, Math.min(positionRef.current.duration - 0.5, targetTime))
        : Math.max(0, targetTime);
      if (Math.abs(positionRef.current.currentTime - clampedTarget) > driftThreshold) {
        didCommand = true;
        sendRawCommand('seek', clampedTarget);
      }
    }
    if (typeof detail.playbackRate === 'number' && Number.isFinite(detail.playbackRate) && detail.playbackRate > 0) {
      if (Math.abs(speedRef.current - detail.playbackRate) > 0.01) {
        didCommand = true;
        setSpeed(detail.playbackRate);
        sendRawCommand('setPlaybackRate', detail.playbackRate);
      }
    }
    if (typeof detail.paused === 'boolean') {
      const currentlyPaused = Boolean(positionRef.current.paused);
      if (!detail.heartbeat || currentlyPaused !== detail.paused) {
        if (currentlyPaused !== detail.paused || detail.forceSync) {
          didCommand = true;
          expectedPaused = detail.paused;
          sendRawCommand(detail.paused ? 'pause' : 'play');
        }
      }
    }

    // Only suppress external echo events when an inbound command was actually executed (never on no-op heartbeats)
    if (didCommand) {
      remoteSyncGuardRef.current = { until: Date.now() + 1800, expectedPaused };
    }
  }, [sendRawCommand]);

  // Flush any queued initial Watch Party sync the moment the player finishes loading (including after fallback)
  useEffect(() => {
    if (position.duration <= 0) return;
    const pending = pendingPartySyncRef.current;
    if (!pending) return;
    pendingPartySyncRef.current = null;
    applyPartySyncNow(pending);
  }, [position.duration, provider, applyPartySyncNow]);

  // Fallback detector ONLY for external iframe controls (BingeAPI or CineSrc fallback controls) where clicks stay inside the iframe
  useEffect(() => {
    if (!externalControls) {
      lastObservedExternalRef.current.initialized = false;
      return;
    }
    const prev = lastObservedExternalRef.current;
    const nowTime = Number.isFinite(position.currentTime) ? position.currentTime : 0;
    const nowPaused = Boolean(position.paused);
    const nowRate = Number.isFinite(speed) && speed > 0 ? speed : 1;
    const ready = position.duration > 0;
    const now = Date.now();

    if (!ready) return;

    if (!prev.initialized) {
      lastObservedExternalRef.current = { paused: nowPaused, time: nowTime, rate: nowRate, wallAt: now, initialized: true };
      return;
    }

    const dtSec = Math.max(0, (now - prev.wallAt) / 1000);
    const expectedTime = prev.time + (nowPaused || prev.paused ? 0 : dtSec * prev.rate);
    const pausedChanged = nowPaused !== prev.paused;
    const rateChanged = Math.abs(nowRate - prev.rate) > 0.01;
    const jumped = Math.abs(nowTime - expectedTime) >= 2.0;
    lastObservedExternalRef.current = { paused: nowPaused, time: nowTime, rate: nowRate, wallAt: now, initialized: true };

    const party = watchPartyRef.current;
    if (!party?.active || !party.canControl) return;
    if (pendingPartySyncRef.current) return;
    const guard = remoteSyncGuardRef.current;
    if (guard && now < guard.until) return;
    if (now - lastUserCommandAtRef.current < 350) return;
    if (!pausedChanged && !rateChanged && !jumped) return;

    const action = pausedChanged ? (nowPaused ? 'pause' : 'play') : (rateChanged ? 'rate' : 'seek');
    party.onUserControl({
      action,
      currentTime: nowTime,
      paused: nowPaused,
      playbackRate: nowRate,
    });
  }, [externalControls, position.paused, position.currentTime, position.duration, speed]);

  useEffect(() => {
    const onPartySync = (event: Event) => {
      const detail = (event as CustomEvent<{
        currentTime?: number;
        paused?: boolean;
        playbackRate?: number;
        forceSync?: boolean;
        heartbeat?: boolean;
      }>).detail;
      if (!detail) return;
      const stamped = { ...detail, receivedAt: Date.now() };
      if (!isPlayerReadyRef.current) {
        pendingPartySyncRef.current = stamped;
        return;
      }
      applyPartySyncNow(stamped);
    };

    const onRemotePlayback = (event: Event) => {
      const action = (event as CustomEvent<string>).detail;
      if (action === 'toggle-play') {
        const playing = !(positionRef.current.paused || endedRef.current);
        sendCommand(playing ? 'pause' : 'play');
        revealControls();
      } else if (action === 'seek-back') {
        jumpPlayback(-10);
        revealControls();
      } else if (action === 'seek-forward') {
        jumpPlayback(10);
        revealControls();
      } else if (action === 'mute') {
        const nextMuted = !mutedRef.current;
        const nextVol = nextMuted ? volumeRef.current : (volumeRef.current > 0 ? volumeRef.current : lastVolumeRef.current);
        updateAudio(nextVol, nextMuted);
        revealControls();
      } else if (action === 'fullscreen') {
        toggleFullscreen();
      } else if (action === 'subtitles') {
        const menu = subtitleMenuRef.current;
        if (menu) {
          const next = !menu.open;
          if (next) {
            for (const ref of [audioMenuRef, settingsMenuRef]) {
              if (ref.current?.open) ref.current.open = false;
            }
          }
          menu.open = next;
          revealControls();
        }
      }
    };

    const onQueryPlayback = (event: Event) => {
      const detail = (event as CustomEvent<{
        currentTime: number;
        paused: boolean;
        playbackRate: number;
        ready?: boolean;
        buffering?: boolean;
        settlingRemote?: boolean;
      }>).detail;
      if (!detail) return;
      const pos = positionRef.current;
      const rate = speedRef.current || 1;
      const ready = pos.duration > 0;
      const elapsedSinceSample = ready && !pos.paused && !bufferingRef.current
        ? Math.min(4, Math.max(0, (Date.now() - lastPositionUpdatedAtRef.current) / 1000))
        : 0;
      const projected = ready
        ? Math.min(pos.duration, pos.currentTime + elapsedSinceSample * rate)
        : pos.currentTime;
      detail.currentTime = projected;
      detail.paused = Boolean(pos.paused);
      detail.playbackRate = rate;
      detail.ready = ready;
      detail.buffering = bufferingRef.current;
      detail.settlingRemote = Boolean(remoteSyncGuardRef.current && Date.now() < remoteSyncGuardRef.current.until);
    };

    window.addEventListener('afterframe-party-sync', onPartySync);
    window.addEventListener('afterframe-remote-playback', onRemotePlayback);
    window.addEventListener('afterframe-query-playback', onQueryPlayback);
    return () => {
      window.removeEventListener('afterframe-party-sync', onPartySync);
      window.removeEventListener('afterframe-remote-playback', onRemotePlayback);
      window.removeEventListener('afterframe-query-playback', onQueryPlayback);
    };
  }, [applyPartySyncNow, sendCommand, jumpPlayback, updateAudio, revealControls, toggleFullscreen]);

  const handleCoarsePictureTap = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
    const side = tapRegionSide(ratio);
    const now = Date.now();
    const previous = lastTapRef.current;
    if (side !== 'center' && previous && previous.side === side && now - previous.time < 320) {
      if (watchPartyRef.current?.active && !watchPartyRef.current.canControl) {
        showFeedback('Host-only controls');
        return;
      }
      lastTapRef.current = { time: now, side, count: previous.count + 1 };
      triggerTapSeek(side, side === 'left' ? -10 : 10);
      return;
    }
    lastTapRef.current = { time: now, side, count: 1 };
    clickTimerRef.current = window.setTimeout(() => {
      if (controlsActive) { clearTimeout(idleTimerRef.current); setControlsActive(false); }
      else revealControls();
    }, 280);
  };

  const handlePictureClick = (event: React.MouseEvent<HTMLDivElement>) => {
    clearTimeout(clickTimerRef.current);
    if (window.matchMedia?.('(pointer: coarse)').matches && showOverlay) {
      handleCoarsePictureTap(event);
      return;
    }
    if (event.detail !== 1) return;
    clickTimerRef.current = window.setTimeout(togglePlayOrPause, 260);
  };

  const handlePictureDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    clearTimeout(clickTimerRef.current);
    event.preventDefault();
    const now = performance.now();
    if (now - lastControlsHiddenAtRef.current < DOUBLE_CLICK_GUARD_MS
      || now - lastControlInteractionAtRef.current < DOUBLE_CLICK_GUARD_MS) {
      revealControls();
      return;
    }
    if (window.matchMedia?.('(pointer: coarse)').matches && showOverlay) {
      const rect = event.currentTarget.getBoundingClientRect();
      const ratio = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
      if (ratio < 0.35 || ratio > 0.65) return;
    }
    toggleFullscreen();
  };

  const markControlInteraction = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return;
    if (!target.closest('.af-player-controls, .af-player-header, .af-mobile-transport, .af-pause-center-play, .af-player-skip, .af-player-undo-skip, .af-next-countdown')) return;
    lastControlInteractionAtRef.current = performance.now();
    revealControls();
  };

  const displayTime = scrubTime ?? position.currentTime;
  const lastRevealMoveRef = useRef(0);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const liveAnnouncement = useLiveAnnouncements(activeSegment, singleKeyEnabled, countdown, adjacent.next, actionFeedback, undoSkip);
  const movieStreamMeta = isEmnexMovies && activeMovieSource
    ? activeMovieSource.label
    : undefined;
  const {
    showNativeVideo,
    playedPct,
    volumePct,
    titleText,
    subTitleText,
    sourcePage,
    nextStillUrl,
    blurNextStill,
    videoBoxClassName,
    activeEmnexServer,
    captionsSrc,
    showCineLoading,
    showAllSourcesFailed,
    showPictureLayer,
    showEmbedNotice,
    emnexStreamMeta,
  } = deriveStageFlags({
    media,
    provider,
    isEmnex,
    isEmnexMovies,
    isCineSrc,
    providerControls,
    isNativeVideo,
    allSourcesFailed,
    displayItem,
    displayEpisode,
    position,
    displayTime,
    volume,
    controlsActive,
    ended,
    hasPlayed,
    autoplayBlocked,
    embedStatus,
    pictureVisible,
    emnexStream,
    emnexServer,
    emnexFallbackNotice,
    movieStreamMeta,
    nextStillPath,
    blurPref: controls.library.preferences.blur,
  });

  const activeHlsLevels = isEmnex ? hlsLevels : isEmnexMovies ? movieHlsLevels : [];
  const activeHlsLevel = isEmnex ? hlsLevel : isEmnexMovies ? movieHlsLevel : -1;
  const activeHlsLevelChange = isEmnex ? handleHlsLevelChange : isEmnexMovies ? handleMovieHlsLevelChange : undefined;

  const playerControlsNode = (
    <PlayerControls
      media={media}
      useNativeVideo={isNativeVideo}
      isEmnex={isEmnex}
      isEmnexMovies={isEmnexMovies}
      emnexAudio={emnexStream?.type ?? emnexAudio}
      emnexAvailableTypes={emnexAvailableTypes}
      emnexServer={activeEmnexServer}
      emnexServers={emnexServers}
      movieServer={activeMovieSource?.id}
      movieServers={movieServers}
      hlsAudioTracks={isEmnexMovies ? movieHlsAudioTracks : []}
      hlsLevels={activeHlsLevels}
      hlsLevel={activeHlsLevel}
      controls={controls}
      position={position}
      displayTime={displayTime}
      playedPct={playedPct}
      bufferedCss={bufferedCss}
      segments={segments}
      seekPreview={seekPreview}
      ended={ended}
      volume={volume}
      muted={muted}
      volumePct={volumePct}
      lastVolume={lastVolumeRef.current}
      speed={speed}
      isFullscreen={isFullscreen}
      useMobileSheets={useMobileSheets}
      theatreMode={theatreMode}
      hasEpisodesDrawer={hasEpisodesDrawer}
      episodesOpen={episodesOpen}
      adjacent={adjacent}
      nativeAudioTracks={nativeAudioTracks}
      activeCues={activeCues}
      nativeCaptionsOn={nativeCaptionsOn}
      subTracks={subTracks}
      subLang={subLang}
      subStatus={subStatus}
      rememberSubtitles={pref('subtitles')}
      preferredSubtitleLang={preferredSubtitleLang}
      captionStyle={captionStyle}
      trackTimings={trackTimings}
      comparingTimings={comparingTimings}
      onCompareTimings={() => void compareSubtitleTimings()}
      controlsBarRef={controlsBarRef}
      markersRef={markersRef}
      audioMenuRef={audioMenuRef}
      subtitleMenuRef={subtitleMenuRef}
      settingsMenuRef={settingsMenuRef}
      videoRef={videoRef}
      onRevealControls={revealControls}
      onScrubStart={() => { pointerScrubbingRef.current = true; }}
      onSeekChange={nextVal => {
        if (pointerScrubbingRef.current) {
          scrubTimeRef.current = nextVal;
          setScrubTime(nextVal);
          computeSeekPreview(nextVal);
        } else {
          sendCommand('seek', nextVal);
        }
      }}
      onSeekHover={clientX => {
        if (position.duration <= 0 || pointerScrubbingRef.current || !markersRef.current) return;
        const { left, width } = markersRef.current.getBoundingClientRect();
        if (width <= 0) return;
        const pct = Math.max(0, Math.min(1, (clientX - left) / width));
        computeSeekPreview(pct * position.duration);
      }}
      onSeekPreviewClear={() => { if (!pointerScrubbingRef.current) setSeekPreview(null); }}
      onSendCommand={sendCommand}
      onJumpPlayback={jumpPlayback}
      onUpdateAudio={updateAudio}
      onCloseOtherMenus={closeOtherMenus}
      onOpenSubtitles={target => {
        if (target) closeOtherMenus(target);
        if (media.embed) void loadEmbedSubtitles();
      }}
      onTurnOffSubtitles={() => {
        subDownloadRef.current?.abort();
        setActiveCues(null);
        setNativeCaptionsOn(false);
        setSubStatus('');
      }}
      onEnableNativeSubtitles={() => setNativeCaptionsOn(true)}
      onSelectSubLang={setSubLang}
      onChooseSubTrack={track => void chooseSubtitleTrack(track, true)}
      onChangeCaptionStyle={handleCaptionStyleChange}
      onSpeedChange={val => { setSpeed(val); sendCommand('setPlaybackRate', val); showFeedback(`${val}×`); }}
      onEmnexAudioChange={handleEmnexAudioChange}
      onEmnexServerChange={handleEmnexServerChange}
      onMovieServerChange={handleMovieServerChange}
      onHlsAudioTrackChange={isEmnexMovies ? handleMovieHlsAudioTrackChange : undefined}
      onHlsLevelChange={activeHlsLevelChange}
      provider={provider}
      sourceOptions={manualSourceOptions}
      onSelectProvider={handleSelectProvider}
      onOpenSettings={loadEmnexServers}
      onOpenProviderSources={isCineSrc ? () => { if (settingsMenuRef.current) settingsMenuRef.current.open = false; reloadCineWithControls(true); } : undefined}
      onTogglePip={togglePip}
      onToggleTheatre={onToggleTheatre}
      onToggleEpisodes={onToggleEpisodes}
      onToggleFullscreen={toggleFullscreen}
      onNavigateEpisode={onNavigateEpisode}
      partyLocked={partyLocked}
      partyHostName={watchParty?.hostName}
      onPartyResync={watchParty?.onResyncRequest}
    />
  );

  return <>
    <div
      ref={videoBoxRef}
      className={videoBoxClassName}
      tabIndex={-1}
      data-mobile-controls={useMobileSheets || undefined}
      onPointerDownCapture={event => markControlInteraction(event.target)}
      onClickCapture={event => markControlInteraction(event.target)}
      onKeyDownCapture={event => {
        revealControls();
        if (event.target === event.currentTarget && event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.querySelector<HTMLButtonElement>(useMobileSheets ? '.af-mobile-touch-play' : '.af-player-play-btn')?.focus();
        }
      }}
      onPointerMove={event => {
        if (event.pointerType === 'touch') return;
        const prev = lastPointerPosRef.current;
        if (prev && prev.x === event.clientX && prev.y === event.clientY) return;
        lastPointerPosRef.current = { x: event.clientX, y: event.clientY };
        const now = performance.now();
        if (now - lastRevealMoveRef.current < 150) return;
        lastRevealMoveRef.current = now;
        revealControls();
      }}
      onPointerLeave={event => {
        if (event.pointerType === 'touch') return;
        lastPointerPosRef.current = null;
      }}
      onFocus={event => { if (event.target !== event.currentTarget) revealControls(); }}
    >
      <output className="sr-only" aria-live="polite" aria-atomic="true">{liveAnnouncement}</output>
      <StageNativeVideo
        show={showNativeVideo}
        videoRef={videoRef}
        src={media.embed ? undefined : nativeSrc}
        crossOrigin={isCustomHls ? 'anonymous' : undefined}
        poster={displayItem.backdrop}
        titleText={titleText}
        captionsSrc={captionsSrc}
        onLoadedMetadata={event => {
          const video = event.currentTarget;
          const saved = initialProgressRef.current;
          const savedMatches = isEmnex
            ? saved?.provider === 'emnex'
            : isEmnexMovies
              ? (!saved?.provider || saved.provider === 'emnexmovies' || saved.provider === 'cinesrc')
              : true;
          const resumeOverride = isEmnex
            ? emnexResumeTimeRef.current
            : isEmnexMovies
              ? movieResumeTimeRef.current
              : null;
          if (isEmnex) emnexResumeTimeRef.current = null;
          if (isEmnexMovies) movieResumeTimeRef.current = null;
          const movieMismatch = isEmnexMovies && media.item.type === 'movie' && saved?.duration && video.duration > 0
            && Math.abs(video.duration - saved.duration) > Math.max(1200, video.duration * 0.25);
          if (resumeOverride !== null && resumeOverride > 2 && resumeOverride < video.duration - 2) {
            video.currentTime = resumeOverride;
          } else if (!inPartyModeRef.current && pref('resume') && savedMatches && !movieMismatch && saved && saved.time > 5 && saved.time < video.duration - 2) {
            video.currentTime = saved.time;
          }
          if (pref('volume')) {
            video.volume = volumeRef.current;
            video.muted = mutedRef.current;
          }
          if (speedRef.current !== 1) video.playbackRate = speedRef.current;
          if (!isCustomHls) {
            const track = video.textTracks[0];
            if (track) {
              const want = samePlaybackLanguage(playbackLanguage(track.language) || track.label, preferredSubtitleLang);
              track.mode = want ? 'showing' : 'disabled';
              setNativeCaptionsOn(want);
            }
          } else {
            setPictureVisible(true);
            setEmbedStatus({ message: '', canRetry: false });
            confirmProviderWorking(isEmnex ? 'emnex' : 'emnexmovies');
          }
          pausedRef.current = video.paused;
          handleSample({ currentTime: video.currentTime, duration: video.duration, paused: video.paused }, true);
        }}
        onDurationChange={event => {
          const video = event.currentTarget;
          if (Number.isFinite(video.duration) && video.duration > 0) {
            setPosition(prev => ({ ...prev, duration: video.duration }));
          }
        }}
        onTimeUpdate={event => {
          const video = event.currentTarget;
          pausedRef.current = video.paused;
          handleSample({ currentTime: video.currentTime, duration: video.duration, paused: video.paused, seeking: video.seeking }, video.seeking);
        }}
        onSeeking={() => { trackingRef.current.sample = null; }}
        onProgress={event => {
          const video = event.currentTarget;
          setBufferedCss(formatBufferedGradient(bufferedIntervals(video.buffered, video.duration)));
        }}
        onPlay={() => {
          clearTimeout(bufferingTimerRef.current);
          setBuffering(false);
          setAutoplayBlocked(false);
          if (isCustomHls) {
            setPictureVisible(true);
            setEmbedStatus({ message: '', canRetry: false });
          }
          if (endedRef.current) {
            endedRef.current = false;
            setEnded(false);
            setCountdownCancelled(false);
            trackingRef.current.sample = null;
            if (completedRef.current) {
              completedRef.current = false;
              trackingRef.current = viewingSession();
            }
            historyRef.current = null;
          }
          pausedRef.current = false;
          setHasPlayed(true);
          setPosition(p => {
            const next = { ...p, paused: false };
            positionRef.current = next;
            return next;
          });
          revealControls();
          {
            const party = watchPartyRef.current;
            const now = Date.now();
            const guard = remoteSyncGuardRef.current;
            if (party?.active && (!guard || now >= guard.until) && now - lastUserCommandAtRef.current > 350) {
              if (!party.canControl && party.roomPaused) {
                sendRawCommand('pause');
              } else if (party.canControl && videoRef.current && videoRef.current.duration > 0) {
                party.onUserControl({
                  action: 'play',
                  currentTime: videoRef.current.currentTime,
                  paused: false,
                  playbackRate: videoRef.current.playbackRate || speedRef.current || 1,
                });
              }
            }
          }
        }}
        onPause={event => {
          const video = event.currentTarget;
          clearTimeout(bufferingTimerRef.current);
          setBuffering(false);
          pausedRef.current = true;
          trackingRef.current.sample = null;
          const pos = { currentTime: video.currentTime, duration: video.duration, paused: true };
          positionRef.current = pos;
          setPosition(pos);
          persistPlayback(pos, true);
          revealControls();
          {
            const party = watchPartyRef.current;
            const now = Date.now();
            const guard = remoteSyncGuardRef.current;
            if (party?.active && (!guard || now >= guard.until) && now - lastUserCommandAtRef.current > 350 && !video.ended) {
              if (!party.canControl && !party.roomPaused) {
                sendRawCommand('play');
              } else if (party.canControl && video.duration > 0) {
                party.onUserControl({
                  action: 'pause',
                  currentTime: video.currentTime,
                  paused: true,
                  playbackRate: video.playbackRate || speedRef.current || 1,
                });
              }
            }
          }
        }}
        onWaiting={event => {
          const video = event.currentTarget;
          clearTimeout(bufferingTimerRef.current);
          bufferingTimerRef.current = window.setTimeout(() => {
            if (!video.paused && !video.ended) setBuffering(true);
          }, 450);
        }}
        onPlaying={() => {
          clearTimeout(bufferingTimerRef.current);
          setBuffering(false);
          setAutoplayBlocked(false);
          setHasPlayed(true);
          if (isCustomHls) {
            setPictureVisible(true);
            setEmbedStatus({ message: '', canRetry: false });
          }
        }}
        onVolumeChange={event => {
          const video = event.currentTarget;
          setVolume(video.volume);
          setMuted(video.muted);
          rememberAudioPref(video.volume, video.muted);
        }}
        onRateChange={event => setSpeed(event.currentTarget.playbackRate)}
        onEnded={event => {
          const video = event.currentTarget;
          clearTimeout(bufferingTimerRef.current);
          setBuffering(false);
          endedRef.current = true;
          pausedRef.current = true;
          setEnded(true);
          const pos = { currentTime: video.duration, duration: video.duration, paused: true };
          positionRef.current = pos;
          setPosition(pos);
          checkForCompletion(pos, true);
        }}
        onError={() => {
          clearTimeout(bufferingTimerRef.current);
          setBuffering(false);
          if (isEmnex) {
            if (!hlsRef.current && emnexStream?.hls && videoRef.current?.src) {
              void tryNextEmnexServerOrFail(emnexStream.provider);
            }
          } else if (isEmnexMovies) {
            if (!movieHlsRef.current && activeMovieSource?.hls && videoRef.current?.src) {
              tryNextMovieServerOrFail(activeMovieSource.id);
            }
          } else if (direct) {
            setDirect(false);
          } else {
            setVideoError(true);
          }
        }}
      />

      {isCineSrc && !allSourcesFailed && embedSrc && <iframe
        key={`${provider}:${providerControls}:${dubFallback}:${cineServerOverride ?? ''}`}
        ref={frameRef}
        src={embedSrc}
        title={`${titleText} video player`}
        allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
        allowFullScreen
        sandbox="allow-scripts allow-same-origin allow-presentation"
        referrerPolicy="no-referrer"
      />}

      {provider === 'binge' && media.embed && !allSourcesFailed && <BingeEmbed
        key={`${provider}:${animeEligible ? emnexAudio : ''}`}
        frameRef={frameRef}
        type={media.item.type}
        id={media.item.id}
        season={tmdbCoords.season}
        episode={tmdbCoords.episode}
        anime={animeEligible}
        audio={animeEligible ? emnexAudio : (initialPrefsRef.current.audioLanguage || 'english').toLowerCase()}
        startAt={(() => {
          if (pendingPartySyncRef.current?.currentTime !== undefined) return pendingPartySyncRef.current.currentTime;
          if (restoreStateRef.current?.time !== undefined) return restoreStateRef.current.time;
          if (inPartyMode || !pref('resume')) return 0;
          const saved = initialProgressRef.current;
          if (!saved || saved.time <= 5 || saved.time >= saved.duration - 2) return 0;
          if (media.item.type === 'movie' && saved.duration > 0 && displayItem.duration && Math.abs(displayItem.duration * 60 - saved.duration) > Math.max(1200, displayItem.duration * 60 * 0.25)) return 0;
          return saved.time;
        })()}
        skipIntro={pref('intro')}
        skipOutro={false}
        title={titleText}
        onStatus={status => {
          if (status.canRetry) {
            failCurrentProvider(providerRef.current, status.message);
            return;
          }
          if (!status.message && provider === 'binge') confirmProviderWorking(provider);
          setEmbedStatus(status);
          setPictureVisible(status.ready ?? !status.message);
        }}
        onPlayback={(pos, event) => {
          if (event === 'play' || (pos && !pos.paused)) {
            confirmProviderWorking(providerRef.current);
            if (endedRef.current) {
              endedRef.current = false;
              completedRef.current = false;
              setEnded(false);
              setCountdownCancelled(false);
            }
            setHasPlayed(true);
          }
          const isTerminal = event === 'ended' || event === 'complete';
          if (isTerminal) {
            const fallbackDur = pos?.duration ?? positionRef.current.duration;
            const endPos = fallbackDur > 0
              ? { currentTime: pos && pos.currentTime < fallbackDur - 2 ? pos.currentTime : fallbackDur, duration: fallbackDur, paused: true }
              : null;
            if (endPos) {
              if (trackingRef.current.sample && endPos.currentTime > trackingRef.current.sample.time) {
                handleSample({ ...endPos, paused: false }, false);
              }
              pausedRef.current = true;
              positionRef.current = endPos;
              setPosition(endPos);
              endedRef.current = true;
              setEnded(true);
              persistPlayback(endPos, true);
              checkForCompletion(endPos, true);
            }
            return;
          }
          if (pos) {
            pausedRef.current = Boolean(pos.paused);
            handleSample(pos, event === 'seeked');
            if (pos.paused) persistPlayback(pos, true);
          } else if (event === 'pause') {
            trackingRef.current.sample = null;
            pausedRef.current = true;
            setPosition(previous => {
              const next = { ...previous, paused: true };
              positionRef.current = next;
              return next;
            });
            persistPlayback(positionRef.current, true);
          } else if (event === 'play') {
            pausedRef.current = false;
            setPosition(previous => {
              const next = { ...previous, paused: false };
              positionRef.current = next;
              return next;
            });
          }
        }}
      />}

      <StageStatusOverlays
        showCineLoading={showCineLoading}
        showAllSourcesFailed={showAllSourcesFailed}
        showPictureLayer={showPictureLayer}
        backdrop={displayItem.backdrop}
        embedStatusMessage={embedStatus.message}
        sourceOptions={manualSourceOptions}
        onRetrySources={() => handleRetryAllSources()}
        onSelectProvider={handleRetryAllSources}
        tapSeek={tapSeek}
        buffering={buffering}
        showVideoError={videoError && Boolean(media.nativeMedia)}
        sourcePage={sourcePage}
        actionFeedback={actionFeedback}
        onPictureClick={handlePictureClick}
        onPictureDoubleClick={handlePictureDoubleClick}
      />

      <StagePlayerOverlay
        showOverlay={showOverlay && !allSourcesFailed}
        titleText={titleText}
        subTitleText={subTitleText}
        hasDisplayEpisode={Boolean(displayEpisode)}
        backHref={backHref}
        position={position}
        displayTime={displayTime}
        ended={ended}
        autoplayBlocked={autoplayBlocked}
        partyLocked={partyLocked}
        partyHostName={watchParty?.hostName}
        mediaEmbed={media.embed}
        adjacent={adjacent}
        captions={useMobileSheets && nativeCaptionsOn && captionsSrc
          ? <MobileTrackCaptions videoRef={videoRef} style={captionStyle} />
          : activeCues && (isCineSrc || isCustomHls) && <SubtitleOverlay cues={activeCues.cues} position={position} playbackRate={speed} style={captionStyle} videoRef={isCustomHls ? videoRef : undefined} />}
        countdown={countdown}
        nextStillUrl={nextStillUrl}
        blurNextStill={blurNextStill}
        activeSegment={activeSegment}
        undoSkip={undoSkip}
        coverCineSrcIntro={isCineSrc && !providerControls}
        onPlay={handleOverlayPlay}
        onTogglePlay={() => sendCommand(ended || position.paused ? 'play' : 'pause')}
        onJumpPlayback={jumpPlayback}
        onNavigateEpisode={onNavigateEpisode}
        onPlayNextNow={() => { checkForCompletion(positionRef.current, endedRef.current); onNavigateEpisode(adjacent.next!); }}
        onCancelCountdown={() => { setCountdownCancelled(true); setCountdown(null); }}
        onSkipSegment={skipSegment}
        onRevertSkip={revertSkip}
        controlsNode={playerControlsNode}
      />

      {episodesDrawer}
    </div>

    {showEmbedNotice && <EmbedNoticeBar
      provider={provider}
      providerControls={providerControls}
      embedStatus={embedStatus}
      streamMeta={emnexStreamMeta}
      fallbackNotice={isEmnex ? emnexFallbackNotice : undefined}
      sourceOptions={manualSourceOptions}
      onSelectProvider={handleSelectProvider}
      onReturnToAfterframeControls={isCineSrc && providerControls ? () => reloadCineWithControls(false) : undefined}
    />}
  </>;
}
