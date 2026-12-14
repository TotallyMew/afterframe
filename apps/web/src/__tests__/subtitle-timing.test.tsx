import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findActiveCaptionText, MobileTrackCaptions, SubtitleOverlay, subtitleClockTime } from '../player/SubtitleOverlay';
import {
  defaultCaptionStyle, readCaptionStyle, readCaptionTiming, readSeriesReleaseGroup,
  readSubtitleChoice, writeCaptionStyle, writeCaptionTiming, writeSeriesReleaseGroup, writeSubtitleChoice,
} from '../player/SubtitleMenu';
import { handleSingleKeyShortcut, type KeyboardShortcutContext } from '../player/stageShortcuts';
import { estimateSubtitleOffset, extractSubtitleReleaseGroup, loadSubtitle } from '@afterframe/shared/subtitles';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); });

describe('Subtitle synchronization', () => {
  it('remembers explicit subtitle versions only for the same episode and source', () => {
    const scope = JSON.stringify(['from/s1e4', 'cinesrc', 'server-a']);
    writeSubtitleChoice(scope, 'matching-release');
    expect(readSubtitleChoice(scope)).toBe('matching-release');
    expect(readSubtitleChoice(JSON.stringify(['from/s1e5', 'cinesrc', 'server-a']))).toBeNull();
    expect(readSubtitleChoice(JSON.stringify(['from/s1e4', 'cinesrc', 'server-b']))).toBeNull();
  });

  it('applies timing corrections to native phone captions without compounding them and restores original times', () => {
    const cue = { startTime: 100, endTime: 104, text: 'Dialogue' };
    const track = Object.assign(new EventTarget(), { mode: 'hidden', cues: [cue], activeCues: [cue] });
    const tracks = Object.assign(new EventTarget(), { 0: track });
    const video = Object.assign(new EventTarget(), { textTracks: tracks, currentTime: 101 });
    const videoRef = { current: video as unknown as HTMLVideoElement };
    const { rerender, unmount } = render(<MobileTrackCaptions videoRef={videoRef} style={{ ...defaultCaptionStyle, offset: 8 }} />);
    expect(cue.startTime).toBe(108);
    act(() => video.dispatchEvent(new Event('timeupdate')));
    expect(cue.startTime).toBe(108);
    rerender(<MobileTrackCaptions videoRef={videoRef} style={{ ...defaultCaptionStyle, offset: -2, timingRate: 1.01 }} />);
    expect(cue.startTime).toBeCloseTo(98 / 1.01);
    expect(cue.endTime).toBeCloseTo(102 / 1.01);
    unmount(); expect(cue.startTime).toBe(100); expect(cue.endTime).toBe(104);
  });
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

  it('parses WebVTT/ASS positioning and separates on-screen signs/books from dialogue cues', async () => {
    const vtt = [
      'WEBVTT',
      'PlayResX: 1280',
      'PlayResY: 720',
      '',
      '00:00:01.000 --> 00:00:05.000 line:15% position:75% align:center',
      'Chapter 4: Psychic Lab',
      '',
      '00:00:01.000 --> 00:00:05.000',
      '{\\pos(320,180)}Page 12 Notes',
      '',
      '00:00:01.000 --> 00:00:05.000',
      '{\\an8}Book Title',
      '',
      '00:00:01.000 --> 00:00:05.000',
      'What are you reading?',
    ].join('\n');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(vtt));
    const cues = await loadSubtitle({ url: 'https://example.test/positioned.vtt', language: 'English', release: '' }, AbortSignal.timeout(1000));
    expect(cues[0].pos).toEqual({ line: 15, position: 75, align: 'center', isSign: true });
    expect(cues[1].pos).toEqual({ position: 25, line: 25, isSign: true });
    expect(cues[2].pos).toEqual({ anchor: 8, isSign: true });
    expect(cues[3].pos).toBeUndefined();

    const { container } = render(
      <SubtitleOverlay cues={cues} position={{ currentTime: 2, duration: 100, paused: true }} playbackRate={1} style={defaultCaptionStyle} />,
    );
    const positioned = container.querySelectorAll('.af-player-caption-positioned');
    expect(positioned).toHaveLength(2);
    expect(positioned[0].textContent).toBe('Chapter 4: Psychic Lab');
    expect((positioned[0] as HTMLElement).style.top).toBe('15%');
    expect((positioned[0] as HTMLElement).style.left).toBe('75%');
    expect(positioned[1].textContent).toBe('Page 12 Notes');
    expect((positioned[1] as HTMLElement).style.top).toBe('25%');
    expect(container.querySelector('.af-player-caption-top')?.textContent).toBe('Book Title');
    const bottom = container.querySelector('.af-player-caption:not(.af-player-caption-top):not(.af-player-caption-positioned)');
    expect(bottom?.textContent).toBe('What are you reading?');
  });

  it('extracts normalized release groups from filenames while ignoring format and language noise', () => {
    expect(extractSubtitleReleaseGroup('From.S01E02.720p.WEB.h264-GOSSIP')).toBe('gossip');
    expect(extractSubtitleReleaseGroup('From.S01E02.WEBRip.x264-ION10')).toBe('ion10');
    expect(extractSubtitleReleaseGroup('From.S01E02.PROPER.WEBRip.x264-ION10.Hi.srt')).toBe('ion10');
    expect(extractSubtitleReleaseGroup('From S01E02 1080p AMZN WEB-DL x265 t3nzin', 't3nzin)_Track03')).toBe('t3nzin');
    expect(extractSubtitleReleaseGroup('Show.S01E01.WEB-DL.en.srt')).toBe('');
  });

  it('estimates true dialogue timing offset across SDH tags, speaker prefixes, and ad cues', () => {
    const base = [
      { start: 10, end: 13, text: 'We have to leave before dark falls.' },
      { start: 25, end: 28, text: 'Nobody goes into the woods at night.' },
      { start: 40, end: 43, text: 'Did you hear something outside the door?' },
      { start: 60, end: 64, text: 'Keep the talisman hanging by the entrance.' },
    ];
    const shifted = [
      { start: 2, end: 5, text: 'Downloaded from OpenSubtitles.org' },
      { start: 18.1, end: 21, text: '[dramatic music] BOYD: We have to leave before dark falls.' },
      { start: 33.0, end: 36, text: '- Nobody goes into the woods at night.' },
      { start: 48.0, end: 51, text: 'Did you hear something outside the door? (panting)' },
      { start: 68.2, end: 72, text: 'Keep the talisman hanging by the entrance.' },
    ];
    const diff = estimateSubtitleOffset(base, shifted);
    expect(diff).not.toBeNull();
    expect(diff!.offset).toBeCloseTo(8, 0);
    expect(diff!.matches).toBe(4);
    expect(estimateSubtitleOffset(base, base)).toEqual({ offset: 0, matches: 4 });
    expect(estimateSubtitleOffset(base.slice(0, 2), shifted)).toBeNull();
  });

  it('isolates remembered series release groups by series, provider, source, and language', () => {
    const scope = JSON.stringify(['tv-124364', 'cinesrc', 'server-a', 'english']);
    writeSeriesReleaseGroup(scope, 'ion10');
    expect(readSeriesReleaseGroup(scope)).toBe('ion10');
    expect(readSeriesReleaseGroup(JSON.stringify(['tv-999999', 'cinesrc', 'server-a', 'english']))).toBeNull();
    expect(readSeriesReleaseGroup(JSON.stringify(['tv-124364', 'emnex', 'server-a', 'english']))).toBeNull();
    expect(readSeriesReleaseGroup(JSON.stringify(['tv-124364', 'cinesrc', 'server-b', 'english']))).toBeNull();
    expect(readSeriesReleaseGroup(JSON.stringify(['tv-124364', 'cinesrc', 'server-a', 'spanish']))).toBeNull();
  });

  it('nudges subtitle offset with G/H shortcuts and Shift+G/H when subtitles are active', () => {
    const nudgeSubtitleOffset = vi.fn();
    const baseCtx = {
      singleKeyEnabled: true,
      externalControls: false,
      activeSegment: undefined,
      activeCues: { url: 'sub.srt', cues: [] },
      nativeCaptionsOn: false,
      mediaEmbed: true,
      hasNativeCaptions: false,
      preferredSubtitleLang: 'English',
      positionRef: { current: { currentTime: 10, duration: 100, paused: false } },
      endedRef: { current: false },
      mutedRef: { current: false },
      volumeRef: { current: 1 },
      lastVolumeRef: { current: 1 },
      adjacentRef: { current: { ready: true } },
      onNavigateEpisodeRef: { current: vi.fn() },
      subDownloadRef: { current: null },
      videoRef: { current: null },
      sendCommand: vi.fn(),
      jumpPlayback: vi.fn(),
      updateAudio: vi.fn(),
      showFeedback: vi.fn(),
      skipSegment: vi.fn(),
      toggleFullscreen: vi.fn(),
      setActiveCues: vi.fn(),
      setNativeCaptionsOn: vi.fn(),
      loadEmbedSubtitles: vi.fn(async () => {}),
      nudgeSubtitleOffset,
    } as unknown as KeyboardShortcutContext;

    handleSingleKeyShortcut(new KeyboardEvent('keydown', { key: 'g' }), 'g', baseCtx);
    handleSingleKeyShortcut(new KeyboardEvent('keydown', { key: 'h' }), 'h', baseCtx);
    handleSingleKeyShortcut(new KeyboardEvent('keydown', { key: 'G', shiftKey: true }), 'g', baseCtx);
    handleSingleKeyShortcut(new KeyboardEvent('keydown', { key: 'H', shiftKey: true }), 'h', baseCtx);
    expect(nudgeSubtitleOffset.mock.calls).toEqual([[-0.5], [0.5], [-5], [5]]);

    nudgeSubtitleOffset.mockClear();
    handleSingleKeyShortcut(new KeyboardEvent('keydown', { key: 'g' }), 'g', { ...baseCtx, activeCues: null });
    expect(nudgeSubtitleOffset).not.toHaveBeenCalled();
  });
});
