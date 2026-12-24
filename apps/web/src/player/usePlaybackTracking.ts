import {
  activeSkipSegment, completionReached, mergeRanges, samplePlayback, viewingSession, watchedSeconds,
  type PlaybackPosition, type preferenceDefaults, type SkipSegment, type ViewingSession,
} from '@afterframe/shared/playback';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { request, type EpisodePosition, type Title } from '../catalog';
import { isWatchedKey, type LibraryControls } from '../library';
import { clampEmnexSegments } from './emnexController';
import type { ActiveMedia, AnimeProvider } from './types';

export const INTRO_AUTO_SKIP_BUFFER_SECONDS = 2;

export function introAutoSkipReady(segment: SkipSegment | undefined, currentTime: number): boolean {
  if (!segment || segment.kind !== 'intro') return true;
  const buffer = Math.min(INTRO_AUTO_SKIP_BUFFER_SECONDS, Math.max(0, (segment.end - segment.start) / 2));
  return currentTime >= segment.start + buffer;
}

export function endSegmentReachesEnd(segment: SkipSegment | undefined, allSegments: SkipSegment[], duration: number): boolean {
  if (!segment || !Number.isFinite(duration) || duration <= 0) return false;
  if (segment.kind !== 'credits' && segment.kind !== 'preview') return false;
  if (segment.end >= duration - 12) return true;
  if (segment.kind === 'credits') {
    return allSegments.some(other => other.kind === 'preview' && other.start <= segment.end + 5 && other.end >= duration - 12);
  }
  return false;
}

export function autoplayCredits(segment: SkipSegment | undefined, segments: SkipSegment[], duration: number): boolean {
  return segment?.kind === 'credits' && segment.autoSkip !== false && endSegmentReachesEnd(segment, segments, duration);
}

export interface PlaybackTrackingOptions {
  media: ActiveMedia;
  provider: AnimeProvider;
  externalControls: boolean;
  disableAutoAdvance?: boolean;
  position: PlaybackPosition;
  ended: boolean;
  segments: SkipSegment[];
  adjacent: { previous?: EpisodePosition & { key?: string }; next?: EpisodePosition & { key?: string }; ready: boolean };
  pref: <K extends keyof typeof preferenceDefaults>(name: K) => (typeof preferenceDefaults)[K];
  controlsRef: RefObject<LibraryControls>;
  displayItemRef: RefObject<Title>;
  displayEpisodeRef: RefObject<(EpisodePosition & { key?: string; duration?: number }) | undefined>;
  positionRef: RefObject<PlaybackPosition>;
  segmentsRef: RefObject<SkipSegment[]>;
  providerRef: RefObject<AnimeProvider>;
  trackingRef: RefObject<ViewingSession>;
  historyRef: RefObject<{ id: string; started: number; tracking: ViewingSession; lastSaved: number; lastCoverage: number } | null>;
  completedRef: RefObject<boolean>;
  endedRef: RefObject<boolean>;
  unidentifiedEpisodeRef: RefObject<boolean>;
  sourceRevisionRef: RefObject<number>;
  segmentDurationRef: RefObject<number | null>;
  autoSkippedRef: RefObject<Set<SkipSegment>>;
  skippedToRef: RefObject<number | undefined>;
  adjacentRef: RefObject<{ previous?: EpisodePosition & { key?: string }; next?: EpisodePosition & { key?: string }; ready: boolean }>;
  onNavigateEpisodeRef: RefObject<(target: EpisodePosition & { key?: string }) => void>;
  emnexTimingsRef: RefObject<{ intro: { start: number; end: number } | null; outro: { start: number; end: number } | null }>;
  sendCommand: (command: string, ...args: unknown[]) => void;
  setPosition: (pos: PlaybackPosition) => void;
  setSegments: (updater: SkipSegment[] | ((current: SkipSegment[]) => SkipSegment[])) => void;
}

export function usePlaybackTracking(opts: PlaybackTrackingOptions) {
  const {
    media, provider, externalControls, disableAutoAdvance = false, position, ended, segments, adjacent, pref,
    controlsRef, displayItemRef, displayEpisodeRef, positionRef, segmentsRef, providerRef,
    trackingRef, historyRef, completedRef, endedRef, unidentifiedEpisodeRef,
    sourceRevisionRef, segmentDurationRef, autoSkippedRef, skippedToRef,
    adjacentRef, onNavigateEpisodeRef, emnexTimingsRef, sendCommand, setPosition, setSegments,
  } = opts;

  const hasEpisode = Boolean(media.episode);
  const episodeSeason = media.episode?.season;
  const episodeNumber = media.episode?.number;

  const lastProgressSavedRef = useRef(0);
  const lastProgressTimeRef = useRef<number>(-1);
  const checkpoint = useRef({ sent: 0, progress: false, history: false });
  const undoSkipTimerRef = useRef<number | undefined>(undefined);
  const [undoSkip, setUndoSkip] = useState<{ from: number; kind: SkipSegment['kind'] } | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [countdownCancelled, setCountdownCancelled] = useState(false);
  const [endingZoneStart, setEndingZoneStart] = useState<number | null>(null);
  const endingSeekPendingRef = useRef<number | null>(null);
  const hasObservedPlaybackRef = useRef(false);
  const pendingSeek = useRef(false);

  useEffect(() => () => clearTimeout(undoSkipTimerRef.current), []);

  useEffect(() => {
    endingSeekPendingRef.current = null;
    hasObservedPlaybackRef.current = false;
    pendingSeek.current = false;
    checkpoint.current = { sent: 0, progress: false, history: false };
    lastProgressSavedRef.current = 0;
    lastProgressTimeRef.current = -1;
    setEndingZoneStart(null);
    setCountdownCancelled(false);
  }, [media.progressKey, provider]);

  const persistPlayback = useCallback((pos: PlaybackPosition, force = false, markCompleted = false) => {
    const lib = controlsRef.current;
    if (!lib.ready || unidentifiedEpisodeRef.current || !Number.isFinite(pos.duration) || pos.duration <= 0 || !Number.isFinite(pos.currentTime)) return;
    const now = Date.now();
    const item = displayItemRef.current;
    const episode = displayEpisodeRef.current;

    let savedProgress = false;
    const pending = checkpoint.current;
    // Keep eight-second device recovery points. Send the first sample, then
    // every third normal checkpoint. Explicit saves drain unsent samples.
    const localOnly = Boolean(lib.account) && !force && !markCompleted && pending.sent > 0 && now - pending.sent < 23_000;
    const watchedKey = hasEpisode ? media.progressKey : media.item.key;
    const alreadyWatched = isWatchedKey(lib.library.watched, watchedKey);
    const activeRewatch = Boolean(lib.library.rewatches?.[media.item.key]?.activeRun);
    const hasCoveredRange = trackingRef.current.ranges.some(([start, end]) => pos.currentTime >= start && pos.currentTime <= end + 2);
    if ((!alreadyWatched || activeRewatch) && !completedRef.current && !endedRef.current && pos.currentTime >= 5 && pos.currentTime < pos.duration
      && (hasCoveredRange || hasObservedPlaybackRef.current)) {
      const shouldSaveProgress = (force && pending.progress) || (Math.abs(lastProgressTimeRef.current - pos.currentTime) >= 0.5
        && (force || now - lastProgressSavedRef.current >= 8000));
      if (shouldSaveProgress) {
        savedProgress = true;
        lastProgressSavedRef.current = now;
        lastProgressTimeRef.current = pos.currentTime;
        const payload = {
          item,
          episode,
          time: pos.currentTime,
          duration: pos.duration,
          updated: now,
          ranges: trackingRef.current.ranges.slice(-40),
          skipped: trackingRef.current.skipped.slice(-20),
          ...(media.embed && providerRef.current !== 'cinesrc' ? { provider: providerRef.current } : {}),
        };
        if (force) lib.recordProgress(media.progressKey, payload, { immediate: true });
        else if (localOnly) lib.recordProgress(media.progressKey, payload, { localOnly: true });
        else lib.recordProgress(media.progressKey, payload);
        pending.progress = localOnly;
        if (!localOnly) pending.sent = now;
      }
    }

    if (historyRef.current) {
      const cov = Math.min(pos.duration, watchedSeconds(historyRef.current.tracking.ranges, pos.duration));
      const historyChanged = markCompleted || (force && pending.history) || (cov > historyRef.current.lastCoverage
        && (force || savedProgress || now - historyRef.current.lastSaved >= 8000));
      if (cov >= Math.min(5, pos.duration / 2) && historyChanged) {
        historyRef.current.lastSaved = now;
        historyRef.current.lastCoverage = cov;
        const historyPayload = {
          item,
          mediaKey: media.progressKey,
          episode,
          started: historyRef.current.started,
          updated: now,
          duration: pos.duration,
          time: Math.max(0, Math.min(pos.duration, pos.currentTime)),
          coverage: cov,
          completed: markCompleted || completedRef.current,
        };
        if (force) lib.recordHistory(historyRef.current.id, historyPayload, now, { immediate: true });
        else if (localOnly) lib.recordHistory(historyRef.current.id, historyPayload, now, { localOnly: true });
        else lib.recordHistory(historyRef.current.id, historyPayload, now);
        pending.history = localOnly;
        if (!localOnly) pending.sent = now;
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [media.progressKey, media.embed]);

  const checkForCompletion = useCallback((pos: PlaybackPosition, isEnded = false) => {
    if (completedRef.current || unidentifiedEpisodeRef.current || !Number.isFinite(pos.duration) || pos.duration <= 0) return;
    const credits = segmentsRef.current.filter(s => s.kind === 'credits' || s.kind === 'preview');
    if (!completionReached(trackingRef.current.ranges, pos, credits, isEnded, trackingRef.current.skipped)) return;
    completedRef.current = true;
    persistPlayback(pos, true, true);
    const watchedKey = hasEpisode ? media.progressKey : media.item.key;
    void controlsRef.current.toggleWatched(displayItemRef.current, watchedKey, { force: true, skipConfirm: true });
    controlsRef.current.recordProgress(media.progressKey, null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [persistPlayback, hasEpisode, media.progressKey, media.item.key]);

  const loadSegmentsForDuration = useCallback(async (duration: number) => {
    if (!media.item.id || !Number.isFinite(duration) || duration <= 0) return;
    const rounded = Math.round(duration);
    if (segmentsRef.current.some(s => s.end > duration && s.end <= duration + 2)) {
      setSegments(current => current.flatMap(s => {
        if (s.end <= duration) return [s];
        if (s.end <= duration + 2 && duration > s.start + 3) return [{ ...s, end: duration }];
        return [];
      }));
    }
    if (segmentDurationRef.current !== null && Math.abs(segmentDurationRef.current - rounded) <= 1) return;
    const durationChanged = segmentDurationRef.current !== null && Math.abs(segmentDurationRef.current - rounded) > 1;
    segmentDurationRef.current = rounded;
    if (durationChanged) {
      setSegments(media.nativeMedia?.segments ?? []);
      autoSkippedRef.current.clear();
    }
    if (providerRef.current === 'emnex') {
      const clamped = clampEmnexSegments(emnexTimingsRef.current.intro, emnexTimingsRef.current.outro, duration);
      setSegments(current => {
        const nonEmnex = current.filter(s => Boolean(s.source) && !clamped.some(c => c.kind === s.kind));
        return [...clamped, ...nonEmnex];
      });
    }
    const revision = sourceRevisionRef.current;
    const params = new URLSearchParams({ id: String(media.item.id), type: media.item.type, duration: String(Math.round(duration * 1000)) });
    if (media.embed) params.set('source', providerRef.current);
    if (media.item.type === 'tv' && episodeSeason !== undefined && episodeNumber !== undefined) {
      params.set('season', String(episodeSeason));
      params.set('episode', String(episodeNumber));
    }
    try {
      const { segments: found } = await request<{ segments: SkipSegment[] }>(`/api/segments?${params}`);
      if (sourceRevisionRef.current !== revision || segmentDurationRef.current !== rounded || !found.length) return;
      setSegments(current => {
        const existingKinds = new Set(current.map(s => s.kind));
        const additions = found
          .filter(s => !existingKinds.has(s.kind))
          .map(s => ({ ...s, end: Math.min(s.end, duration) }));
        if (!additions.length) return current;
        const next = [...current, ...additions];
        if (skippedToRef.current !== undefined) {
          const credited = next.find(entry => ['intro', 'recap'].includes(entry.kind) && Math.abs(entry.end - skippedToRef.current!) <= 2);
          if (credited) trackingRef.current.skipped = mergeRanges(trackingRef.current.skipped, credited.start, credited.end);
        }
        return next;
      });
    } catch { /* Bundled timings remain usable. */ }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [media.item.id, media.item.type, episodeSeason, episodeNumber, media.embed, media.nativeMedia]);

  const handleSample = useCallback((pos: PlaybackPosition, seeking = false) => {
    positionRef.current = pos;
    setPosition(pos);
    if (pos.duration > 0) void loadSegmentsForDuration(pos.duration);
    const prevSampleTime = !seeking ? trackingRef.current.sample?.time : undefined;
    if (seeking) trackingRef.current.sample = null;
    const now = performance.now();
    const advanced = samplePlayback(trackingRef.current, pos, now);
    if (advanced) hasObservedPlaybackRef.current = true;
    if (!advanced && !seeking && externalControls && prevSampleTime !== undefined && pos.currentTime > prevSampleTime + 15) {
      const skippedSeg = segmentsRef.current.find(seg =>
        ['intro', 'recap', 'credits'].includes(seg.kind)
        && prevSampleTime >= seg.start - 5
        && prevSampleTime <= seg.start + 20
        && Math.abs(pos.currentTime - seg.end) <= 4,
      );
      if (skippedSeg) {
        trackingRef.current.skipped = mergeRanges(trackingRef.current.skipped, skippedSeg.start, skippedSeg.end);
      }
    }
    if (!endedRef.current && !unidentifiedEpisodeRef.current) {
      historyRef.current ??= { id: crypto.randomUUID(), started: Date.now(), tracking: viewingSession(), lastSaved: 0, lastCoverage: 0 };
      if (seeking) historyRef.current.tracking.sample = null;
      samplePlayback(historyRef.current.tracking, pos, now);
    }
    if ((advanced || externalControls) && !endedRef.current) checkForCompletion(pos);
    if (seeking) pendingSeek.current = hasObservedPlaybackRef.current;
    else {
      persistPlayback(pos, pendingSeek.current);
      pendingSeek.current = false;
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalControls, loadSegmentsForDuration, checkForCompletion, persistPlayback]);

  // Save on unmount / pagehide / visibilitychange
  useEffect(() => {
    const saveNow = () => persistPlayback(positionRef.current, true);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') saveNow();
    };
    window.addEventListener('pagehide', saveNow);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', saveNow);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      saveNow();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [persistPlayback]);

  // Auto-skip segments & auto-next 10s countdown
  const activeSegment = externalControls ? undefined : activeSkipSegment(segments, position);
  const allowAutoplay = pref('autoplay');

  const skipSegment = useCallback((segment: SkipSegment, automatic = false) => {
    const dur = positionRef.current.duration;
    const reachesEnd = endSegmentReachesEnd(segment, segmentsRef.current, dur);
    if (reachesEnd && adjacentRef.current.next && !automatic) {
      checkForCompletion(positionRef.current, endedRef.current);
      onNavigateEpisodeRef.current(adjacentRef.current.next);
      return;
    }
    const previousTime = positionRef.current.currentTime;
    autoSkippedRef.current.add(segment);
    trackingRef.current.skipped = mergeRanges(trackingRef.current.skipped, segment.start, segment.end);
    trackingRef.current.sample = null;
    sendCommand('seek', segment.end);
    if (segment.kind === 'credits' && dur > 0 && dur - segment.end <= 45 && adjacentRef.current.next) {
      endingSeekPendingRef.current = segment.end;
      setEndingZoneStart(prev => (prev === null ? segment.end : Math.min(prev, segment.end)));
    }
    clearTimeout(undoSkipTimerRef.current);
    setUndoSkip({ from: previousTime, kind: segment.kind });
    undoSkipTimerRef.current = window.setTimeout(() => setUndoSkip(null), 6000);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkForCompletion, sendCommand]);

  const revertSkip = useCallback(() => {
    if (!undoSkip) return;
    clearTimeout(undoSkipTimerRef.current);
    const target = Math.max(0, undoSkip.from);
    setUndoSkip(null);
    sendCommand('seek', target);
  }, [undoSkip, sendCommand]);

  const autoSkipReady = introAutoSkipReady(activeSegment, position.currentTime);

  useEffect(() => {
    if (disableAutoAdvance || !activeSegment || !autoSkipReady || position.paused || position.seeking || autoSkippedRef.current.has(activeSegment)) return;
    if (activeSegment.autoSkip === false) return;
    const isEndKind = activeSegment.kind === 'credits' || activeSegment.kind === 'preview';
    if (isEndKind && countdownCancelled && adjacent.next) return;
    const reachesEnd = endSegmentReachesEnd(activeSegment, segments, position.duration);
    const countdownWillHandle = allowAutoplay && !countdownCancelled
      && (Boolean(adjacent.next) || (hasEpisode && !adjacent.ready));
    const endWithNext = isEndKind && reachesEnd && countdownWillHandle;
    const prefKind = activeSegment.kind === 'preview' ? 'credits' : activeSegment.kind;
    if (!endWithNext && pref(prefKind)) {
      skipSegment(activeSegment, true);
      if (isEndKind && reachesEnd) checkForCompletion(positionRef.current);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disableAutoAdvance, activeSegment, autoSkipReady, segments, position.paused, position.seeking, position.duration, adjacent.next, adjacent.ready, hasEpisode, allowAutoplay, countdownCancelled, pref, skipSegment, checkForCompletion]);

  const creditsSegment = activeSkipSegment(segments, position);
  const inTerminalSegment = autoplayCredits(creditsSegment, segments, position.duration);

  useEffect(() => {
    if (endingSeekPendingRef.current !== null && position.currentTime >= endingSeekPendingRef.current - 0.5) {
      endingSeekPendingRef.current = null;
    }
    if (position.duration <= 0) {
      endingSeekPendingRef.current = null;
      setEndingZoneStart(null);
    } else if (inTerminalSegment && creditsSegment) {
      endingSeekPendingRef.current = null;
      setEndingZoneStart(prev => (prev === null || creditsSegment.start < prev ? creditsSegment.start : prev));
    } else if (endingSeekPendingRef.current === null && endingZoneStart !== null && position.currentTime < endingZoneStart - 2) {
      setEndingZoneStart(null);
    }
  }, [inTerminalSegment, creditsSegment, position.currentTime, position.duration, endingZoneStart]);

  const inLatchedEnding = endingZoneStart !== null && position.duration > 0 && position.currentTime >= endingZoneStart
    && segments.some(segment => segment.kind === 'credits' && segment.autoSkip !== false
      && segment.start <= endingZoneStart && segment.end >= endingZoneStart);
  const inEndingForNext = (inTerminalSegment || inLatchedEnding)
    && !position.seeking
    && !position.paused
    && !unidentifiedEpisodeRef.current;

  const countdownActive = !disableAutoAdvance && Boolean(adjacent.next) && allowAutoplay && !countdownCancelled && (ended || inEndingForNext);
  const nextEpisodeId = adjacent.next ? (adjacent.next.key ?? `${adjacent.next.season}:${adjacent.next.number}`) : '';

  useEffect(() => {
    if (!countdownActive) {
      setCountdown(null);
      return;
    }
    setCountdown(10);
    const deadline = performance.now() + 10_000;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
      setCountdown(left);
      if (left === 0) {
        clearInterval(timer);
        if (adjacentRef.current.next) {
          checkForCompletion(positionRef.current, endedRef.current);
          onNavigateEpisodeRef.current(adjacentRef.current.next);
        }
      }
    }, 250);
    return () => clearInterval(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [countdownActive, nextEpisodeId, externalControls, provider, checkForCompletion]);

  return {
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
  };
}
