import { isAnimeTitle } from '@afterframe/shared/discover';
import {
  mergeRanges, movieDurationMismatch, preferenceDefaults, viewingSession,
  type PlaybackPosition, type SkipSegment, type ViewingSession,
} from '@afterframe/shared/playback';
import type { SubtitleCue } from '@afterframe/shared/subtitles';
import { useLayoutEffect, type RefObject } from 'react';
import { navigate, type EpisodePosition, type Title } from '../catalog';
import type { LibraryControls } from '../library';
import { preferredCineServerFor, rememberHealthyCineServer } from './route';
import { readCaptionTiming, type CaptionStyle } from './SubtitleMenu';
import {
  cineSrcOrigin, cineSrcServers, SERVER_STARTUP_MS, serverAttemptMessage,
  type ActiveMedia, type AnimeProvider, type CineRestoreState,
} from './types';

export const CINESRC_STALL_TIMEOUT_MS = 20_000;

function resolveCineResumeTime(
  restore: CineRestoreState | null,
  saved: LibraryControls['library']['progress'][string] | undefined,
  initPrefs: LibraryControls['library']['preferences'],
  item: Title,
): number {
  if (restore?.time !== undefined) return restore.time;
  const allowResume = initPrefs.resume ?? preferenceDefaults.resume;
  const savedMatchesProvider = (saved?.provider || 'cinesrc') === 'cinesrc';
  if (!allowResume || !savedMatchesProvider || !saved) return 0;
  if (saved.time <= 5 || saved.time >= saved.duration - 2) return 0;
  if (item.type === 'movie' && movieDurationMismatch(item.duration, saved.duration)) return 0;
  return saved.time;
}

export function buildCineSrcEmbedUrl(opts: {
  item: Title;
  epSeason?: number;
  epNumber?: number;
  providerControls: boolean;
  autoPlayEpisode?: boolean;
  suppressAutoplay?: boolean;
  disableResume?: boolean;
  serverOverride?: string | null;
  restore: CineRestoreState | null;
  saved: LibraryControls['library']['progress'][string] | undefined;
  initPrefs: LibraryControls['library']['preferences'];
}): string {
  const { item, epSeason, epNumber, providerControls, autoPlayEpisode, suppressAutoplay, disableResume, serverOverride, restore, saved, initPrefs } = opts;
  const allowVolume = initPrefs.volume ?? preferenceDefaults.volume;
  const resumeTime = disableResume ? (restore?.time ?? 0) : resolveCineResumeTime(restore, saved, initPrefs, item);

  const url = new URL(`/embed/${item.type}/${item.id}`, cineSrcOrigin);
  url.searchParams.set('color', getComputedStyle(document.documentElement).getPropertyValue('--af-selection').trim());
  url.searchParams.set('controls', String(providerControls));
  url.searchParams.set(providerControls ? 'back' : 'subtitles', providerControls ? 'close' : 'off');
  if (epSeason !== undefined && epNumber !== undefined) {
    url.searchParams.set('s', String(epSeason));
    url.searchParams.set('e', String(epNumber));
    // The host owns credits-aware advancement and duration-verified auto-skip; provider timers must not cut off dialogue.
    url.searchParams.set('autonext', 'false');
    url.searchParams.set('autoskip', 'false');
  }
  const serverId = serverOverride || preferredCineServerFor(item.key);
  if (serverId) {
    url.searchParams.set('prioritize', 'true');
    url.searchParams.set('lastserver', serverId);
  }
  url.searchParams.set('continueprompt', 'false');
  if (resumeTime > 0) url.searchParams.set('t', String(Math.floor(resumeTime)));
  if (restore?.muted ?? (allowVolume && Boolean(initPrefs.muted))) url.searchParams.set('muted', 'true');
  if (suppressAutoplay) url.searchParams.set('autoplay', 'false');
  else if (typeof restore?.paused === 'boolean') url.searchParams.set('autoplay', String(!restore.paused));
  else if (autoPlayEpisode) url.searchParams.set('autoplay', 'true');
  return url.href;
}

interface CineMessageContext {
  mediaItemKey: string;
  mediaItemType: 'movie' | 'tv';
  hasEpisode: boolean;
  epSeason?: number;
  epNumber?: number;
  controlsRef: RefObject<LibraryControls>;
  adjacentRef: RefObject<{ next?: EpisodePosition & { key?: string }; ready: boolean }>;
  displayItemRef: RefObject<Title>;
  positionRef: RefObject<PlaybackPosition>;
  segmentsRef: RefObject<SkipSegment[]>;
  trackingRef: RefObject<ViewingSession>;
  historyRef: RefObject<{ id: string; started: number; tracking: ViewingSession; lastSaved: number; lastCoverage: number } | null>;
  completedRef: RefObject<boolean>;
  endedRef: RefObject<boolean>;
  pausedRef: RefObject<boolean>;
  durationMismatchRef: RefObject<boolean>;
  unidentifiedEpisodeRef: RefObject<boolean>;
  restoreVolumeRef: RefObject<boolean>;
  cineDurationRef: RefObject<number | null>;
  lastUpdateRef: RefObject<number>;
  seekTargetRef: RefObject<number | null>;
  seekStartedRef: RefObject<number>;
  relativeJumpRef: RefObject<number | undefined>;
  resumeTimeRef: RefObject<number | null>;
  skippedToRef: RefObject<number | undefined>;
  sourceIdRef: RefObject<string | null>;
  sourceRevisionRef: RefObject<number>;
  segmentDurationRef: RefObject<number | null>;
  autoSkippedRef: RefObject<Set<SkipSegment>>;
  pendingAudioRef: RefObject<{ volume: number; muted: boolean } | null>;
  pendingAudioTimerRef: RefObject<number | undefined>;
  volumeRef: RefObject<number>;
  mutedRef: RefObject<boolean>;
  providerControlsRef: RefObject<boolean>;
  onNavigateEpisodeRef: RefObject<(target: EpisodePosition & { key?: string }) => void>;
  backHrefRef: RefObject<string>;
  lastPauseAtRef: { current: number };
  failedCineServersRef: RefObject<Set<string>>;
  clearTimers: () => void;
  onSourceFailure: (reason?: string) => void;
  onSourceReady?: () => void;
  onRotateCineServer: (failedServerId: string | null) => boolean;
  startStallTimeout: () => void;
  waitForCineStream: (restart?: boolean) => void;
  restoreAudioAndRate: () => void;
  checkMovieDuration: (duration: number) => boolean;
  resumeAfterSourceChange: (duration: number) => void;
  readCinePosition: (currentTime: number, duration: number, seeking?: boolean) => void;
  sendCommand: (command: string, ...args: unknown[]) => void;
  persistPlayback: (pos: PlaybackPosition, force?: boolean, markCompleted?: boolean) => void;
  checkForCompletion: (pos: PlaybackPosition, isEnded?: boolean) => void;
  revealControls: () => void;
  rememberAudioPref: (nextVol: number, nextMuted: boolean) => void;
  setPictureVisible: (v: boolean) => void;
  setHasPlayed: (v: boolean) => void;
  setEnded: (v: boolean) => void;
  setCountdownCancelled: (v: boolean) => void;
  setPosition: (updater: PlaybackPosition | ((prev: PlaybackPosition) => PlaybackPosition)) => void;
  setEmbedStatus: (status: { message: string; canRetry: boolean }) => void;
  setVolume: (v: number) => void;
  setMuted: (v: boolean) => void;
  setSpeed: (v: number) => void;
  setSegments: (segments: SkipSegment[]) => void;
  restoreSubtitleTiming: () => void;
}

function handleCineLoadedMetadata(data: Record<string, unknown>, ctx: CineMessageContext) {
  const dur = Number(data.duration);
  if (!Number.isFinite(dur) || dur <= 0 || !ctx.checkMovieDuration(dur)) return;
  ctx.cineDurationRef.current = dur;
  ctx.trackingRef.current.sample = null;
  ctx.seekStartedRef.current = -Infinity;
  ctx.restoreAudioAndRate();
  ctx.resumeAfterSourceChange(dur);
  ctx.readCinePosition(0, dur, true);
  ctx.sendCommand('getVolume');
  ctx.sendCommand('getMuted');
  ctx.sendCommand('getPlaybackRate');
}

function handleCinePlay(_data: Record<string, unknown>, ctx: CineMessageContext) {
  if (ctx.durationMismatchRef.current) {
    ctx.sendCommand('pause');
    return;
  }
  if (ctx.endedRef.current) {
    ctx.endedRef.current = false;
    ctx.setEnded(false);
    ctx.setCountdownCancelled(false);
    ctx.trackingRef.current.sample = null;
    if (ctx.completedRef.current) {
      ctx.completedRef.current = false;
      ctx.trackingRef.current = viewingSession();
    }
    ctx.historyRef.current = null;
  }
  ctx.pausedRef.current = false;
  ctx.lastPauseAtRef.current = -Infinity;
  ctx.setPictureVisible(true);
  ctx.setHasPlayed(true);
  ctx.setPosition(prev => {
    const next = { ...prev, paused: false };
    ctx.positionRef.current = next;
    return next;
  });
  if (!ctx.unidentifiedEpisodeRef.current && ctx.positionRef.current.duration > 0) {
    ctx.clearTimers();
    ctx.setEmbedStatus({ message: '', canRetry: false });
    ctx.onSourceReady?.();
    ctx.startStallTimeout();
  }
  ctx.revealControls();
}

function handleCineTimeUpdate(data: Record<string, unknown>, ctx: CineMessageContext) {
  const ct = Number(data.currentTime);
  const dur = Number(data.duration);
  const inRange = Number.isFinite(ct) && Number.isFinite(dur) && dur > 0 && ct >= 0 && ct <= dur;
  if (!inRange || !ctx.checkMovieDuration(dur)) return;
  ctx.lastUpdateRef.current = performance.now();
  ctx.cineDurationRef.current = dur;
  if (ct > 0) {
    ctx.setPictureVisible(true);
    ctx.setHasPlayed(true);
  }
  const isSeeked = data.type === 'cinesrc:seeked';
  if (!isSeeked && ctx.resumeTimeRef.current !== null) ctx.resumeAfterSourceChange(dur);
  const seeking = isSeeked || performance.now() - ctx.seekStartedRef.current < 1800;
  const prevTime = ctx.positionRef.current.currentTime;
  const delta = ct - prevTime;
  const recentlyPaused = performance.now() - ctx.lastPauseAtRef.current < 2000;
  if (!seeking && !recentlyPaused && ctx.positionRef.current.duration > 0 && prevTime > 0 && delta > 0.05 && delta <= 10) {
    ctx.pausedRef.current = false;
    ctx.setHasPlayed(true);
    if (ctx.sourceIdRef.current) rememberHealthyCineServer(ctx.mediaItemKey, ctx.sourceIdRef.current);
  }
  const targetSettled = ctx.seekTargetRef.current === null || Math.abs(ct - ctx.seekTargetRef.current) < 1;
  if (isSeeked && targetSettled) {
    ctx.seekStartedRef.current = -Infinity;
    ctx.seekTargetRef.current = null;
  }
  ctx.readCinePosition(ct, dur, seeking);
}

function handleCinePause(_data: Record<string, unknown>, ctx: CineMessageContext) {
  ctx.pausedRef.current = true;
  ctx.lastPauseAtRef.current = performance.now();
  if (ctx.positionRef.current.duration > 0) ctx.clearTimers();
  ctx.trackingRef.current.sample = null;
  ctx.setPosition(prev => {
    const next = { ...prev, paused: true };
    ctx.positionRef.current = next;
    if (next.duration > 0) ctx.persistPlayback(next, true);
    return next;
  });
  ctx.revealControls();
  ctx.sendCommand('getCurrentTime');
}

function handleCineSkipIntro(data: Record<string, unknown>, ctx: CineMessageContext) {
  const time = Number(data.time);
  if (!Number.isFinite(time) || time < 0) return;
  ctx.skippedToRef.current = time;
  const seg = ctx.segmentsRef.current.find(entry => ['intro', 'recap'].includes(entry.kind) && Math.abs(entry.end - time) <= 2);
  if (seg) ctx.trackingRef.current.skipped = mergeRanges(ctx.trackingRef.current.skipped, seg.start, seg.end);
  ctx.trackingRef.current.sample = null;
}

function handleCineVolumeChange(data: Record<string, unknown>, ctx: CineMessageContext) {
  const pending = ctx.pendingAudioRef.current;
  const vol = Number(data.volume);
  const validLevel = Number.isFinite(vol) && vol >= 0 && vol <= 1;
  const isMuted = typeof data.muted === 'boolean' ? data.muted : ctx.mutedRef.current;
  if (pending && (!validLevel || Math.abs(vol - pending.volume) > 0.001 || isMuted !== pending.muted)) return;
  ctx.pendingAudioRef.current = null;
  clearTimeout(ctx.pendingAudioTimerRef.current);
  const nextVol = validLevel ? vol : ctx.volumeRef.current;
  ctx.setVolume(nextVol);
  ctx.setMuted(isMuted);
  ctx.rememberAudioPref(nextVol, isMuted);
}

function handleCineEnded(_data: Record<string, unknown>, ctx: CineMessageContext) {
  if (ctx.durationMismatchRef.current) return;
  ctx.clearTimers();
  ctx.endedRef.current = true;
  ctx.pausedRef.current = true;
  ctx.setEnded(true);
  ctx.setPosition(prev => {
    const next = { ...prev, paused: true, currentTime: prev.duration };
    ctx.positionRef.current = next;
    return next;
  });
  if (ctx.positionRef.current.duration > 0) {
    ctx.checkForCompletion({ currentTime: ctx.positionRef.current.duration, duration: ctx.positionRef.current.duration }, true);
  }
}

function handleCineNextEpisode(data: Record<string, unknown>, ctx: CineMessageContext) {
  const nextS = Number(data.season);
  const nextE = Number(data.episode);
  const valid = Number.isSafeInteger(nextS) && nextS >= 0 && Number.isSafeInteger(nextE) && nextE > 0;
  if (valid && (nextS !== ctx.epSeason || nextE !== ctx.epNumber)) {
    const item = ctx.displayItemRef.current;
    if (ctx.controlsRef.current.library.preferences.skipFiller === true && isAnimeTitle(item) && ctx.adjacentRef.current.ready) {
      if (ctx.adjacentRef.current.next) ctx.onNavigateEpisodeRef.current(ctx.adjacentRef.current.next);
      return;
    }
    ctx.onNavigateEpisodeRef.current({ season: nextS, number: nextE, title: `Episode ${nextE}` });
  }
}

function handleCineSourceUsed(data: Record<string, unknown>, ctx: CineMessageContext) {
  const nextSourceId = typeof data.sourceId === 'string' && data.sourceId.length <= 100 ? data.sourceId : null;
  if (nextSourceId && ctx.failedCineServersRef.current.has(nextSourceId)) {
    ctx.clearTimers();
    if (!ctx.onRotateCineServer(nextSourceId)) {
      cineSrcServers.delete(ctx.mediaItemKey);
      ctx.onSourceFailure('CineSrc servers could not play this source.');
    }
    return;
  }
  ctx.pendingAudioRef.current = null;
  clearTimeout(ctx.pendingAudioTimerRef.current);
  const hadSource = Boolean(ctx.positionRef.current.duration > 0 || ctx.durationMismatchRef.current);
  ctx.sourceIdRef.current = nextSourceId;
  ctx.restoreSubtitleTiming();
  ctx.durationMismatchRef.current = false;
  const cur = ctx.positionRef.current;
  if (cur.duration > 0) {
    ctx.persistPlayback(cur, true);
    const validMovieDur = ctx.mediaItemType !== 'movie' || !movieDurationMismatch(ctx.displayItemRef.current.duration, cur.duration);
    if (cur.currentTime > 5 && cur.currentTime < cur.duration - 2 && validMovieDur) {
      ctx.resumeTimeRef.current = cur.currentTime;
    }
  }
  const allowAutoplay = ctx.controlsRef.current.library.preferences.autoplay ?? preferenceDefaults.autoplay;
  if (ctx.endedRef.current && ctx.hasEpisode && allowAutoplay) {
    ctx.unidentifiedEpisodeRef.current = true;
    ctx.setEmbedStatus({ message: 'Playback changed without an episode update. Select the episode below to reconnect your progress.', canRetry: false });
  } else {
    ctx.waitForCineStream(hadSource);
  }
  ctx.trackingRef.current.sample = null;
  ctx.sourceRevisionRef.current += 1;
  ctx.segmentDurationRef.current = null;
  ctx.setSegments([]);
  ctx.autoSkippedRef.current.clear();
  ctx.skippedToRef.current = undefined;
  ctx.cineDurationRef.current = null;
  ctx.lastUpdateRef.current = 0;
  ctx.seekStartedRef.current = -Infinity;
  ctx.seekTargetRef.current = null;
  ctx.relativeJumpRef.current = undefined;
  ctx.restoreVolumeRef.current = true;
  const resetPos = { currentTime: 0, duration: 0, paused: ctx.pausedRef.current };
  ctx.positionRef.current = resetPos;
  ctx.setPosition(resetPos);
}

const cineResponseHandlers: Record<string, (result: unknown, ctx: CineMessageContext) => void> = {
  getPaused(result, ctx) {
    if (typeof result !== 'boolean') return;
    if (result && !ctx.pausedRef.current && ctx.positionRef.current.duration > 0) ctx.clearTimers();
    else if (!result && ctx.pausedRef.current && ctx.positionRef.current.duration > 0 && !ctx.endedRef.current && !ctx.unidentifiedEpisodeRef.current) {
      ctx.startStallTimeout();
    }
    ctx.pausedRef.current = result;
    ctx.lastPauseAtRef.current = result ? performance.now() : -Infinity;
    ctx.setPosition(prev => {
      if (prev.paused === result) return prev;
      const next = { ...prev, paused: result };
      ctx.positionRef.current = next;
      return next;
    });
  },
  getDuration(result, ctx) {
    const dur = Number(result);
    if (Number.isFinite(dur) && dur > 0 && ctx.checkMovieDuration(dur)) ctx.cineDurationRef.current = dur;
  },
  getCurrentTime(result, ctx) {
    const cur = Number(result);
    const jump = ctx.relativeJumpRef.current;
    if (jump !== undefined && Number.isFinite(cur) && ctx.positionRef.current.duration > 0) {
      ctx.relativeJumpRef.current = undefined;
      if (jump) ctx.sendCommand('seek', Math.max(0, Math.min(ctx.positionRef.current.duration, cur + jump)));
    } else if ((ctx.pausedRef.current || performance.now() - ctx.lastUpdateRef.current >= 200) && ctx.cineDurationRef.current && Number.isFinite(cur) && cur >= 0) {
      const seeking = performance.now() - ctx.seekStartedRef.current < 1800;
      if (!seeking && !ctx.pausedRef.current && ctx.positionRef.current.duration > 0 && cur < ctx.positionRef.current.currentTime - 0.05) {
        return;
      }
      const prevTime = ctx.positionRef.current.currentTime;
      const delta = cur - prevTime;
      const recentlyPaused = performance.now() - ctx.lastPauseAtRef.current < 2000;
      if (!seeking && !recentlyPaused && ctx.positionRef.current.duration > 0 && prevTime > 0 && delta >= 0.25 && delta <= 10) {
        ctx.pausedRef.current = false;
        ctx.setPictureVisible(true);
        ctx.setHasPlayed(true);
        ctx.lastUpdateRef.current = performance.now();
        if (ctx.sourceIdRef.current) rememberHealthyCineServer(ctx.mediaItemKey, ctx.sourceIdRef.current);
      }
      ctx.readCinePosition(cur, ctx.cineDurationRef.current, seeking);
    }
  },
  getVolume(result, ctx) {
    if (ctx.pendingAudioRef.current) return;
    const vol = Number(result);
    if (Number.isFinite(vol) && vol >= 0 && vol <= 1) {
      ctx.setVolume(vol);
      ctx.rememberAudioPref(vol, ctx.mutedRef.current);
    }
  },
  getMuted(result, ctx) {
    if (ctx.pendingAudioRef.current || typeof result !== 'boolean') return;
    ctx.setMuted(result);
    ctx.rememberAudioPref(ctx.volumeRef.current, result);
  },
  getPlaybackRate(result, ctx) {
    const rate = Number(result);
    if (Number.isFinite(rate) && rate >= 0.25 && rate <= 2) ctx.setSpeed(rate);
  },
};

function handleCineError(_data: Record<string, unknown>, ctx: CineMessageContext) {
  if (ctx.durationMismatchRef.current) return;
  ctx.clearTimers();
  ctx.setPictureVisible(false);
  if (ctx.positionRef.current.duration > 0) ctx.persistPlayback(ctx.positionRef.current, true);
  ctx.trackingRef.current.sample = null;
  if (ctx.onRotateCineServer(ctx.sourceIdRef.current)) return;
  cineSrcServers.delete(ctx.mediaItemKey);
  ctx.pausedRef.current = true;
  ctx.lastPauseAtRef.current = performance.now();
  ctx.setPosition(prev => ({ ...prev, paused: true }));
  ctx.onSourceFailure('CineSrc could not play this source.');
}

const cineMessageHandlers: Record<string, (data: Record<string, unknown>, ctx: CineMessageContext) => void> = {
  'cinesrc:ready': (_data, ctx) => {
    ctx.restoreAudioAndRate();
    if (ctx.providerControlsRef.current) {
      if (ctx.positionRef.current.duration > 0) {
        ctx.setEmbedStatus({ message: '', canRetry: false });
        ctx.onSourceReady?.();
        if (ctx.pausedRef.current) ctx.clearTimers();
      } else {
        ctx.waitForCineStream(false);
      }
    }
    ctx.sendCommand('getDuration');
    ctx.sendCommand('getCurrentTime');
  },
  'cinesrc:loadedmetadata': handleCineLoadedMetadata,
  'cinesrc:play': handleCinePlay,
  'cinesrc:timeupdate': handleCineTimeUpdate,
  'cinesrc:seeked': handleCineTimeUpdate,
  'cinesrc:pause': handleCinePause,
  'cinesrc:seeking': (_data, ctx) => {
    ctx.seekStartedRef.current = performance.now();
    ctx.trackingRef.current.sample = null;
    ctx.setPosition(prev => ({ ...prev, seeking: true }));
    if (!ctx.pausedRef.current && ctx.positionRef.current.duration > 0 && !ctx.endedRef.current && !ctx.unidentifiedEpisodeRef.current) {
      ctx.startStallTimeout();
    }
  },
  'cinesrc:skipintro': handleCineSkipIntro,
  'cinesrc:volumechange': handleCineVolumeChange,
  'cinesrc:ratechange': (data, ctx) => {
    const rate = Number(data.playbackRate);
    if (Number.isFinite(rate) && rate >= 0.25 && rate <= 2) ctx.setSpeed(rate);
  },
  'cinesrc:ended': handleCineEnded,
  'cinesrc:nextepisode': handleCineNextEpisode,
  'cinesrc:sourceused': handleCineSourceUsed,
  'cinesrc:response': (data, ctx) => {
    if (typeof data.command === 'string' && Object.hasOwn(cineResponseHandlers, data.command)) {
      cineResponseHandlers[data.command](data.result, ctx);
    }
  },
  'cinesrc:error': handleCineError,
  'cinesrc:close': (_data, ctx) => {
    if (ctx.providerControlsRef.current) navigate(ctx.backHrefRef.current);
  },
};

export interface CineSrcControllerOptions {
  isCineSrc: boolean;
  serverAttempt: number;
  media: ActiveMedia;
  epSeason?: number;
  epNumber?: number;
  embedSrc: string;
  frameRef: RefObject<HTMLIFrameElement | null>;
  providerRef: RefObject<AnimeProvider>;
  initialProgressRef: RefObject<LibraryControls['library']['progress'][string] | undefined>;
  restoreStateRef: RefObject<CineRestoreState | null>;
  controlsRef: RefObject<LibraryControls>;
  adjacentRef: RefObject<{ next?: EpisodePosition & { key?: string }; ready: boolean }>;
  displayItemRef: RefObject<Title>;
  positionRef: RefObject<PlaybackPosition>;
  segmentsRef: RefObject<SkipSegment[]>;
  trackingRef: RefObject<ViewingSession>;
  historyRef: RefObject<{ id: string; started: number; tracking: ViewingSession; lastSaved: number; lastCoverage: number } | null>;
  completedRef: RefObject<boolean>;
  endedRef: RefObject<boolean>;
  pausedRef: RefObject<boolean>;
  durationMismatchRef: RefObject<boolean>;
  unidentifiedEpisodeRef: RefObject<boolean>;
  restoreVolumeRef: RefObject<boolean>;
  cineDurationRef: RefObject<number | null>;
  lastUpdateRef: RefObject<number>;
  seekTargetRef: RefObject<number | null>;
  seekStartedRef: RefObject<number>;
  relativeJumpRef: RefObject<number | undefined>;
  resumeTimeRef: RefObject<number | null>;
  skippedToRef: RefObject<number | undefined>;
  sourceIdRef: RefObject<string | null>;
  sourceRevisionRef: RefObject<number>;
  segmentDurationRef: RefObject<number | null>;
  autoSkippedRef: RefObject<Set<SkipSegment>>;
  pendingAudioRef: RefObject<{ volume: number; muted: boolean } | null>;
  pendingAudioTimerRef: RefObject<number | undefined>;
  volumeRef: RefObject<number>;
  mutedRef: RefObject<boolean>;
  speedRef: RefObject<number>;
  providerControlsRef: RefObject<boolean>;
  onNavigateEpisodeRef: RefObject<(target: EpisodePosition & { key?: string }) => void>;
  backHrefRef: RefObject<string>;
  activeCuesRef: RefObject<{ url: string; cues: SubtitleCue[] } | null>;
  failedCineServersRef: RefObject<Set<string>>;
  sendCommand: (command: string, ...args: unknown[]) => void;
  persistPlayback: (pos: PlaybackPosition, force?: boolean, markCompleted?: boolean) => void;
  handleSample: (pos: PlaybackPosition, seeking?: boolean) => void;
  checkForCompletion: (pos: PlaybackPosition, isEnded?: boolean) => void;
  revealControls: () => void;
  rememberAudioPref: (nextVol: number, nextMuted: boolean) => void;
  onRotateCineServer: (failedServerId: string | null, requestedServer: string | null) => boolean;
  onProviderFail: (provider: AnimeProvider, reason?: string) => void;
  onProviderReady?: (provider: AnimeProvider) => void;
  setPictureVisible: (v: boolean) => void;
  setHasPlayed: (v: boolean) => void;
  setEnded: (v: boolean) => void;
  setCountdownCancelled: (v: boolean) => void;
  setPosition: (updater: PlaybackPosition | ((prev: PlaybackPosition) => PlaybackPosition)) => void;
  setEmbedStatus: (status: { message: string; canRetry: boolean }) => void;
  setVolume: (v: number) => void;
  setMuted: (v: boolean) => void;
  setSpeed: (v: number) => void;
  setSegments: (segments: SkipSegment[]) => void;
  setCaptionStyle: (updater: (prev: CaptionStyle) => CaptionStyle) => void;
}

export function startCinePolling(send: (command: string) => void, isPaused: () => boolean, shouldSkip: () => boolean) {
  let lastStatePoll = -Infinity;
  let slow = false;
  let timer: number;
  const schedule = () => {
    slow = isPaused();
    timer = window.setTimeout(poll, slow ? 2000 : 200);
  };
  function poll() {
    if (!shouldSkip()) {
      const now = performance.now();
      if (now - lastStatePoll >= 2000) {
        send('getDuration');
        send('getPaused');
        lastStatePoll = now;
      }
      send('getCurrentTime');
    }
    schedule();
  }
  schedule();
  return {
    wake() {
      if (!slow || isPaused()) return;
      window.clearTimeout(timer);
      schedule();
    },
    stop() { window.clearTimeout(timer); },
  };
}

export function useCineSrcController(opts: CineSrcControllerOptions) {
  const {
    isCineSrc, serverAttempt, media, epSeason, epNumber, embedSrc,
    frameRef, providerRef, initialProgressRef, restoreStateRef, controlsRef, adjacentRef, displayItemRef,
    positionRef, segmentsRef, trackingRef, historyRef, completedRef, endedRef, pausedRef,
    durationMismatchRef, unidentifiedEpisodeRef, restoreVolumeRef, cineDurationRef, lastUpdateRef,
    seekTargetRef, seekStartedRef, relativeJumpRef, resumeTimeRef, skippedToRef, sourceIdRef,
    sourceRevisionRef, segmentDurationRef, autoSkippedRef, pendingAudioRef, pendingAudioTimerRef,
    volumeRef, mutedRef, speedRef, providerControlsRef, onNavigateEpisodeRef, backHrefRef, activeCuesRef, failedCineServersRef,
    sendCommand, persistPlayback, handleSample, checkForCompletion, revealControls, rememberAudioPref, onRotateCineServer, onProviderFail, onProviderReady,
    setPictureVisible, setHasPlayed, setEnded, setCountdownCancelled, setPosition, setEmbedStatus,
    setVolume, setMuted, setSpeed, setSegments, setCaptionStyle,
  } = opts;

  const hasEpisode = Boolean(media.episode);

  // Attach before the browser can deliver metadata from the newly mounted iframe.
  useLayoutEffect(() => {
    if (!isCineSrc || !embedSrc) return;
    const saved = initialProgressRef.current;
    if (!trackingRef.current.ranges.length && !completedRef.current && saved && (saved.provider || 'cinesrc') === 'cinesrc') {
      trackingRef.current = viewingSession(saved);
    }
    sourceRevisionRef.current += 1;
    segmentDurationRef.current = null;
    durationMismatchRef.current = false;
    unidentifiedEpisodeRef.current = false;
    sourceIdRef.current = null;
    resumeTimeRef.current = null;
    endedRef.current = false;
    setEnded(false);
    restoreVolumeRef.current = true;
    lastUpdateRef.current = 0;
    const lastPauseAtRef = { current: -Infinity };
    cineDurationRef.current = null;
    relativeJumpRef.current = undefined;
    seekTargetRef.current = null;
    seekStartedRef.current = -Infinity;
    skippedToRef.current = undefined;
    const resetPos = { currentTime: 0, duration: 0, paused: pausedRef.current };
    positionRef.current = resetPos;
    setPosition(resetPos);
    setPictureVisible(false);
    let failTimer: number | undefined;
    const requestedServer = new URL(embedSrc, window.location.href).searchParams.get('lastserver');
    const rotateKnownServer = (reportedServer: string | null) =>
      Boolean(reportedServer || requestedServer) && onRotateCineServer(reportedServer, requestedServer);

    const clearTimers = () => {
      clearTimeout(failTimer);
      failTimer = undefined;
    };

    const startStallTimeout = () => {
      clearTimeout(failTimer);
      failTimer = window.setTimeout(() => {
        if (positionRef.current.duration > 0) persistPlayback(positionRef.current, true);
        if (onRotateCineServer(sourceIdRef.current, requestedServer)) return;
        cineSrcServers.delete(media.item.key);
        onProviderFail('cinesrc', 'CineSrc stalled during playback.');
      }, CINESRC_STALL_TIMEOUT_MS);
    };

    const waitForCineStream = (restart = true) => {
      const server = sourceIdRef.current ?? requestedServer;
      setEmbedStatus({ message: serverAttemptMessage('CineSrc', server, serverAttempt), canRetry: false });
      if (!restart && failTimer !== undefined) {
        return;
      }
      clearTimeout(failTimer);
      failTimer = window.setTimeout(() => {
        // The default server can hang before CineSrc sends its first sourceused event.
        if (onRotateCineServer(sourceIdRef.current, requestedServer)) return;
        cineSrcServers.delete(media.item.key);
        onProviderFail('cinesrc', 'CineSrc timed out.');
      }, SERVER_STARTUP_MS);
    };

    waitForCineStream();

    const restoreAudioAndRate = () => {
      if (!restoreVolumeRef.current) return;
      restoreVolumeRef.current = false;
      const shouldRestore = Boolean(restoreStateRef.current) || (controlsRef.current.library.preferences.volume ?? preferenceDefaults.volume);
      if (shouldRestore) {
        sendCommand('setVolume', volumeRef.current);
        sendCommand('setMuted', mutedRef.current);
      }
      if (speedRef.current !== 1) sendCommand('setPlaybackRate', speedRef.current);
    };

    const checkMovieDuration = (duration: number) => {
      if (durationMismatchRef.current) return false;
      const expected = displayItemRef.current.duration;
      if (media.item.type !== 'movie' || !movieDurationMismatch(expected, duration)) return true;
      durationMismatchRef.current = true;
      pausedRef.current = true;
      cineSrcServers.delete(media.item.key);
      trackingRef.current.sample = null;
      clearTimers();
      sendCommand('pause');
      setPosition({ currentTime: 0, duration: 0, paused: true });
      // A mismatched cut is not a safe timestamp to transfer to another source.
      restoreStateRef.current = null;
      positionRef.current = { currentTime: 0, duration: 0, paused: true };
      onProviderFail('cinesrc', `CineSrc reported ${Math.round(duration / 60)} min instead of ${expected} min.`);
      return false;
    };

    const resumeAfterSourceChange = (duration: number) => {
      const target = resumeTimeRef.current;
      resumeTimeRef.current = null;
      if (target !== null && target > 5 && target < duration - 2) {
        seekStartedRef.current = performance.now();
        sendCommand('seek', target);
      }
    };

    const readCinePosition = (currentTime: number, duration: number, seeking = false) => {
      if (!Number.isFinite(currentTime) || !Number.isFinite(duration) || duration <= 0 || currentTime < 0 || currentTime > duration + 0.5) return;
      if (!checkMovieDuration(duration)) return;
      const prev = positionRef.current.duration > 0 ? positionRef.current : null;
      const prevDur = prev?.duration || initialProgressRef.current?.duration;
      if (prevDur && Math.abs(prevDur - duration) > Math.max(60, prevDur * 0.15) && !prev) {
        trackingRef.current = viewingSession();
        historyRef.current = null;
        setSegments([]);
        segmentDurationRef.current = null;
        autoSkippedRef.current.clear();
        sourceRevisionRef.current += 1;
      }
      const nextPos: PlaybackPosition = {
        currentTime: Math.min(currentTime, duration),
        duration,
        paused: pausedRef.current,
        seeking,
      };
      if (!unidentifiedEpisodeRef.current && !endedRef.current) {
        if (!prev || (!seeking && currentTime > prev.currentTime + 0.05)) {
          clearTimers();
          setEmbedStatus({ message: '', canRetry: false });
          onProviderReady?.('cinesrc');
          if (!pausedRef.current) startStallTimeout();
        }
        handleSample(nextPos, seeking);
      } else {
        positionRef.current = nextPos;
        setPosition(nextPos);
      }
    };

    const cineCtx: CineMessageContext = {
      restoreSubtitleTiming: () => {
        const url = activeCuesRef.current?.url;
        const localTiming = url ? readCaptionTiming(JSON.stringify([media.progressKey, 'cinesrc', sourceIdRef.current, url])) : { offset: 0, timingRate: 1 };
        let timing = localTiming;
        if (url && localTiming.offset === 0 && (localTiming.timingRate ?? 1) === 1) {
          const synced = controlsRef.current.library.subtitles?.[media.progressKey];
          if (synced && synced.url === url) {
            timing = {
              offset: typeof synced.offset === 'number' ? synced.offset : 0,
              timingRate: typeof synced.timingRate === 'number' ? synced.timingRate : 1,
            };
          }
        }
        setCaptionStyle(prev => ({ ...prev, ...timing }));
      },
      onSourceFailure: reason => onProviderFail('cinesrc', reason),
      onSourceReady: () => onProviderReady?.('cinesrc'),
      adjacentRef,
      mediaItemKey: media.item.key,
      mediaItemType: media.item.type,
      hasEpisode,
      epSeason,
      epNumber,
      controlsRef,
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
      lastPauseAtRef,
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
      providerControlsRef,
      onNavigateEpisodeRef,
      backHrefRef,
      failedCineServersRef,
      clearTimers,
      startStallTimeout,
      onRotateCineServer: rotateKnownServer,
      waitForCineStream,
      restoreAudioAndRate,
      checkMovieDuration,
      resumeAfterSourceChange,
      readCinePosition,
      sendCommand,
      persistPlayback,
      checkForCompletion,
      revealControls,
      rememberAudioPref,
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
    };

    // The initial paused flag is speculative. Keep fast startup and seeking
    // until the iframe confirms a pause on a loaded episode.
    const polling = startCinePolling(sendCommand,
      () => pausedRef.current && Number.isFinite(lastPauseAtRef.current) && positionRef.current.duration > 0
        && relativeJumpRef.current === undefined && performance.now() - seekStartedRef.current >= 1800,
      () => endedRef.current || performance.now() - lastUpdateRef.current < 200);
    const onMessage = (event: MessageEvent) => {
      if (providerRef.current !== 'cinesrc' || event.source !== frameRef.current?.contentWindow || event.origin !== cineSrcOrigin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data.type !== 'string') return;
      if (Object.hasOwn(cineMessageHandlers, data.type)) {
        cineMessageHandlers[data.type](data, cineCtx);
        polling.wake();
      }
    };

    const frame = frameRef.current;
    const onFrameError = () => handleCineError({}, cineCtx);
    frame?.addEventListener('error', onFrameError);
    window.addEventListener('message', onMessage);
    return () => {
      clearTimers();
      polling.stop();
      frame?.removeEventListener('error', onFrameError);
      window.removeEventListener('message', onMessage);
    };
  // Refs and state setters are stable across renders; only source/callback identity restarts CineSrc.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCineSrc, serverAttempt, media.item.key, media.item.type, hasEpisode, media.progressKey, epSeason, epNumber, embedSrc, sendCommand, persistPlayback, handleSample, checkForCompletion, revealControls, rememberAudioPref, onRotateCineServer, onProviderFail, onProviderReady]);
}
