import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { completionReached, preferenceDefaults, viewingSession, type SkipSegment } from '@afterframe/shared/playback';
import { usePlaybackTracking, type PlaybackTrackingOptions } from '../player/usePlaybackTracking';

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ segments: [] })); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

function options(segments: SkipSegment[], time: number, overrides: Partial<PlaybackTrackingOptions> = {}) {
  const ref = <T,>(current: T) => ({ current });
  const position = { currentTime: time, duration: 1440, paused: false };
  const adjacent = { next: { season: 1, number: 2 }, ready: true };
  const item = { id: 1, key: 'tv-1', type: 'tv', title: 'Show' };
  const navigate = vi.fn();
  const opts = {
    media: { item, episode: { season: 1, number: 1 }, progressKey: 'tv-1/s1e1', embed: true },
    provider: 'cinesrc', externalControls: false, position, ended: false, segments, adjacent,
    pref: (name: keyof typeof preferenceDefaults) => preferenceDefaults[name],
    controlsRef: ref({ ready: false, toggleWatched: vi.fn(), recordProgress: vi.fn() }),
    displayItemRef: ref(item), displayEpisodeRef: ref({ season: 1, number: 1 }), positionRef: ref(position),
    segmentsRef: ref(segments), providerRef: ref('cinesrc'), trackingRef: ref(viewingSession()), historyRef: ref(null),
    completedRef: ref(false), endedRef: ref(false), unidentifiedEpisodeRef: ref(false), sourceRevisionRef: ref(0),
    segmentDurationRef: ref(null), autoSkippedRef: ref(new Set()), skippedToRef: ref(undefined), adjacentRef: ref(adjacent),
    onNavigateEpisodeRef: ref(navigate), emnexTimingsRef: ref({ intro: null, outro: null }),
    sendCommand: vi.fn(), setPosition: vi.fn(), setSegments: vi.fn(), ...overrides,
  } as unknown as PlaybackTrackingOptions;
  return { opts, navigate };
}

it('keeps eight-second device checkpoints, batches network saves and flushes on pause', () => {
  const { opts } = options([], 10);
  opts.trackingRef.current.ranges = [[0, 60]];
  const recordProgress = vi.fn();
  Object.assign(opts.controlsRef.current, { ready: true, account: { id: 1 }, library: { watched: {} }, recordProgress });
  const { result } = renderHook(() => usePlaybackTracking(opts));
  for (const time of [10, 18, 26, 34, 42]) {
    act(() => {
      vi.advanceTimersByTime(8000);
      result.current.persistPlayback({ ...opts.position, currentTime: time });
    });
  }
  expect(recordProgress.mock.calls.map(call => Boolean(call[2]?.localOnly))).toEqual([false, true, true, false, true]);
  act(() => result.current.persistPlayback({ ...opts.position, currentTime: 42, paused: true }, true));
  expect(recordProgress.mock.calls.at(-1)?.[2]).toEqual({ immediate: true });
});

describe('credits-aware next episode', () => {
  it('counts completed coverage through credits followed by a preview', () => {
    const { opts } = options([
      { kind: 'credits', start: 1200, end: 1400, autoSkip: true },
      { kind: 'preview', start: 1400, end: 1440, autoSkip: true },
    ], 1200);
    opts.trackingRef.current.ranges = [[0, 1200]];
    const { result } = renderHook(() => usePlaybackTracking(opts));
    act(() => result.current.checkForCompletion(opts.position));
    expect(opts.controlsRef.current.toggleWatched).toHaveBeenCalledWith(opts.media.item, opts.media.progressKey, expect.objectContaining({ force: true }));
  });

  it('starts at trusted credits, never before, and advances after the countdown', () => {
    const { opts, navigate } = options([{ kind: 'credits', start: 1350, end: 1440, autoSkip: true }], 1349);
    const { result, rerender } = renderHook(props => usePlaybackTracking(props), { initialProps: opts });
    expect(result.current.countdown).toBeNull();
    const position = { ...opts.position, currentTime: 1350 }; opts.positionRef.current = position;
    rerender({ ...opts, position });
    expect(result.current.countdown).toBe(10);
    act(() => vi.advanceTimersByTime(10_000));
    expect(navigate).toHaveBeenCalledWith({ season: 1, number: 2 });
  });

  it.each(([
    [{ kind: 'credits', start: 1350, end: 1440, autoSkip: false }],
    [{ kind: 'preview', start: 1350, end: 1440, autoSkip: true }],
    [],
  ] as SkipSegment[][]).map(segments => ({ segments })))('does not infer credits from untrusted timings, a preview, or the end of the video (%j)', ({ segments }) => {
    const { opts, navigate } = options(segments, 1439, { externalControls: true, provider: 'binge' });
    const { result } = renderHook(() => usePlaybackTracking(opts));
    act(() => vi.advanceTimersByTime(15_000));
    expect(result.current.countdown).toBeNull(); expect(navigate).not.toHaveBeenCalled();
  });

  it('waits for ended when credits timing is missing', () => {
    const { opts } = options([], 1440, { ended: true });
    const { result } = renderHook(() => usePlaybackTracking(opts));
    expect(result.current.countdown).toBe(10);
  });

  it('keeps Stay here effective even when automatic credits skipping is enabled', () => {
    const { opts, navigate } = options([{ kind: 'credits', start: 1350, end: 1440, autoSkip: true }], 1351);
    const { result } = renderHook(() => usePlaybackTracking(opts));
    act(() => result.current.setCountdownCancelled(true));
    act(() => vi.advanceTimersByTime(15_000));
    expect(navigate).not.toHaveBeenCalled(); expect(opts.sendCommand).not.toHaveBeenCalled();
  });

  it('does not navigate through automatic credits skipping when autoplay is disabled', () => {
    const { opts, navigate } = options([{ kind: 'credits', start: 1350, end: 1440, autoSkip: true }], 1351);
    opts.pref = name => name === 'autoplay' ? false : preferenceDefaults[name];
    const { result } = renderHook(() => usePlaybackTracking(opts));
    act(() => vi.advanceTimersByTime(15_000));
    expect(result.current.countdown).toBeNull(); expect(navigate).not.toHaveBeenCalled();
  });

  it('cancels the countdown when seeking back before credits and when timings are withdrawn', () => {
    const { opts, navigate } = options([{ kind: 'credits', start: 1350, end: 1440, autoSkip: true }], 1351);
    const { result, rerender } = renderHook(props => usePlaybackTracking(props), { initialProps: opts });
    expect(result.current.countdown).toBe(10);
    rerender({ ...opts, position: { ...opts.position, currentTime: 1349.9 } });
    expect(result.current.countdown).toBeNull();
    rerender(opts); expect(result.current.countdown).toBe(10);
    rerender({ ...opts, segments: [] });
    expect(result.current.countdown).toBeNull();
    act(() => vi.advanceTimersByTime(15_000)); expect(navigate).not.toHaveBeenCalled();
  });

  it.each([{ paused: true }, { seeking: true }])('does not start while paused or seeking (%j)', state => {
    const { opts } = options([{ kind: 'credits', start: 1350, end: 1440, autoSkip: true }], 1351);
    opts.position = { ...opts.position, ...state };
    const { result } = renderHook(() => usePlaybackTracking(opts));
    expect(result.current.countdown).toBeNull();
  });

  it('does not cut off a post-credits scene after skipping mid-ending credits', () => {
    const credits: SkipSegment = { kind: 'credits', start: 1320, end: 1380, autoSkip: true };
    const { opts, navigate } = options([credits], 1321);
    const { result, rerender } = renderHook(props => usePlaybackTracking(props), { initialProps: opts });
    expect(opts.sendCommand).toHaveBeenCalledWith('seek', 1380);
    const afterSkip = { ...opts.position, currentTime: 1380 };
    opts.positionRef.current = afterSkip;
    rerender({ ...opts, position: afterSkip });
    act(() => vi.advanceTimersByTime(15_000));
    expect(result.current.countdown).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not reset the 10-second countdown back to 10 when ended fires mid-countdown', () => {
    const { opts, navigate } = options([{ kind: 'credits', start: 1433, end: 1440, autoSkip: true }], 1434);
    const { result, rerender } = renderHook(props => usePlaybackTracking(props), { initialProps: opts });
    expect(result.current.countdown).toBe(10);
    act(() => vi.advanceTimersByTime(6_000));
    expect(result.current.countdown).toBe(4);
    opts.endedRef.current = true;
    const endedPos = { ...opts.position, currentTime: 1440, paused: true };
    opts.positionRef.current = endedPos;
    rerender({ ...opts, position: endedPos, ended: true });
    expect(result.current.countdown).toBe(4);
    act(() => vi.advanceTimersByTime(4_000));
    expect(navigate).toHaveBeenCalledOnce();
  });

  it('marks an episode watched when terminal credits end within 12s of duration', () => {
    const credits: SkipSegment[] = [{ kind: 'credits', start: 1200, end: 1430, autoSkip: true }];
    expect(completionReached([[0, 1200]], { currentTime: 1210, duration: 1440 }, credits)).toBe(true);
  });
});
