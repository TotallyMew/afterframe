import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findActiveCaptionText, SubtitleOverlay, subtitleClockTime } from '../player/SubtitleOverlay';
import { defaultCaptionStyle, readCaptionStyle, readCaptionTiming, writeCaptionStyle, writeCaptionTiming } from '../player/SubtitleMenu';
import { loadSubtitle } from '@afterframe/shared/subtitles';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); });

describe('Subtitle synchronization', () => {
  it('advances captions between provider messages, then stops predicting during a stall', () => {
    vi.useFakeTimers();
    const position = { currentTime: 60, duration: 7200, paused: false };
    const cues = [{ start: 60.1, end: 60.35, text: 'On time' }, { start: 60.6, end: 62, text: 'Must wait for the video' }];
    const { container } = render(<SubtitleOverlay cues={cues} position={position} playbackRate={1} style={defaultCaptionStyle} />);
    expect(container.textContent).toBe('');
    act(() => vi.advanceTimersByTime(160));
    expect(container.textContent).toBe('On time');
    act(() => vi.advanceTimersByTime(5000));
    expect(container.textContent).toBe('');
  });

  it('reanchors after a backward seek and holds paused captions', () => {
    vi.useFakeTimers();
    const cues = [{ start: 10, end: 11, text: 'Earlier' }, { start: 60, end: 61, text: 'Later' }];
    const { container, rerender } = render(<SubtitleOverlay cues={cues} position={{ currentTime: 60, duration: 7200, paused: false }} playbackRate={1} style={defaultCaptionStyle} />);
    expect(container.textContent).toBe('Later');
    rerender(<SubtitleOverlay cues={cues} position={{ currentTime: 10.1, duration: 7200, paused: true }} playbackRate={1} style={defaultCaptionStyle} />);
    act(() => vi.advanceTimersByTime(5000));
    expect(container.textContent).toBe('Earlier');
  });

  it('uses playback speed without accumulating drift over a long movie', () => {
    for (const time of [60, 1800, 7200]) {
      expect(subtitleClockTime({ currentTime: time, duration: 9000 }, 200, 2)).toBe(time + 0.4);
      expect(subtitleClockTime({ currentTime: time, duration: 9000, seeking: true }, 200, 2)).toBe(time);
      expect(subtitleClockTime({ currentTime: time, duration: 9000 }, 60_000, 1)).toBe(time + 0.5);
    }
  });

  it('corrects progressive track drift independently of playback speed and constant offset', () => {
    const { container } = render(<SubtitleOverlay cues={[{ start: 3602, end: 3605, text: 'Corrected after an hour' }]} position={{ currentTime: 3600, duration: 7200, paused: true }} playbackRate={2} style={{ ...defaultCaptionStyle, timingRate: 1.001, offset: 1 }} />);
    expect(container.textContent).toBe('Corrected after an hour');
  });

  it('does not reanchor the clock when only caption appearance changes', () => {
    vi.useFakeTimers();
    const position = { currentTime: 60, duration: 7200, paused: false };
    const cues = [{ start: 60.1, end: 61, text: 'Still visible' }];
    const { container, rerender } = render(<SubtitleOverlay cues={cues} position={position} playbackRate={1} style={defaultCaptionStyle} />);
    act(() => vi.advanceTimersByTime(160));
    rerender(<SubtitleOverlay cues={cues} position={position} playbackRate={1} style={{ ...defaultCaptionStyle, size: 'large' }} />);
    expect(container.textContent).toBe('Still visible');
  });

  it('isolates saved corrections by title, episode, source, and subtitle track', () => {
    const scope = JSON.stringify(['tv-1/s1e1', 'cinesrc', 'source-a', 'track-a']);
    writeCaptionTiming(scope, { ...defaultCaptionStyle, offset: -2, timingRate: 1.001 });
    expect(readCaptionTiming(scope)).toEqual({ offset: -2, timingRate: 1.001 });
    for (const other of [
      ['tv-2/s1e1', 'cinesrc', 'source-a', 'track-a'],
      ['tv-1/s1e2', 'cinesrc', 'source-a', 'track-a'],
      ['tv-1/s1e1', 'cinesrc', 'source-b', 'track-a'],
      ['tv-1/s1e1', 'cinesrc', 'source-a', 'track-b'],
    ]) expect(readCaptionTiming(JSON.stringify(other))).toEqual({ offset: 0, timingRate: 1 });
    localStorage.setItem('afterframe.captionStyle', JSON.stringify({ size: 'large', bg: 'shadow', offset: 12 }));
    expect(readCaptionStyle()).toEqual({ size: 'large', bg: 'shadow', offset: 0 });
    writeCaptionStyle({ ...defaultCaptionStyle, offset: 10, timingRate: 1.05 });
    expect(JSON.parse(localStorage.getItem('afterframe.captionStyle')!)).toEqual({ size: 'medium', bg: 'box' });
  });

  it('sorts out-of-order subtitle cues before binary search, preserving fractional timestamps', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('1\n01:59:59,500 --> 02:00:00,125\nLast\n\n2\n00:00:01,125 --> 00:00:02,875\nFirst'));
    const cues = await loadSubtitle({ url: 'https://example.test/a.srt', language: 'English', release: '' }, AbortSignal.timeout(1000));
    expect(cues.map(cue => cue.start)).toEqual([1.125, 7199.5]);
    expect(findActiveCaptionText(cues, 1.5)).toBe('First');
    expect(findActiveCaptionText(cues, 7200)).toBe('Last');
  });

  it('keeps long overlapping sign cues visible across more than eight dialogue lines in cue order', () => {
    const cues = [
      { start: 0, end: 60, text: '[Sign: Episode 1]' },
      ...Array.from({ length: 15 }, (_, index) => ({
        start: 2 + index * 3,
        end: 4 + index * 3,
        text: `Line ${index + 1}`,
      })),
    ];
    expect(findActiveCaptionText(cues, 45)).toBe('[Sign: Episode 1]\nLine 15');
    expect(findActiveCaptionText(cues, 55)).toBe('[Sign: Episode 1]');
    expect(findActiveCaptionText(cues, 61)).toBe('');
  });
});
