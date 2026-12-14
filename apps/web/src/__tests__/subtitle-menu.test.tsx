import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LibraryControls } from '../library';
import { defaultCaptionStyle, SubtitleMenu, type TrackTimingComparison } from '../player/SubtitleMenu';
import type { VideoWithAudioTracks } from '../player/types';
import type { SubtitleTrack } from '@afterframe/shared/subtitles';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function mountMenu({
  mobile = false,
  native = false,
  remember = true,
  tracks = [{ url: 'https://example.com/en.vtt', language: 'English', release: 'English subtitles' }],
  trackTimings,
  comparingTimings,
  onCompareTimings,
}: {
  mobile?: boolean;
  native?: boolean;
  remember?: boolean;
  tracks?: SubtitleTrack[];
  trackTimings?: Record<string, TrackTimingComparison>;
  comparingTimings?: boolean;
  onCompareTimings?: () => void;
} = {}) {
  const setPreference = vi.fn(async () => true);
  const nativeTrack = { mode: 'showing', language: 'en', label: 'English' };
  const videoRef = { current: { textTracks: [nativeTrack] } as unknown as VideoWithAudioTracks };
  function Harness() {
    const [active, setActive] = useState(true);
    const [language, setLanguage] = useState('English');
    const [chosen, setChosen] = useState(tracks[0]?.url || '');
    const [captionStyle, setCaptionStyle] = useState(defaultCaptionStyle);
    return <SubtitleMenu menuRef={createRef()} videoRef={videoRef} isEmbed={!native} useMobileSheets={mobile}
      activeCues={!native && active ? { url: chosen, cues: [] } : null} nativeCaptionsOn={native && active}
      subTracks={tracks} subLang={language} subStatus="" rememberSubtitles={remember} preferredLanguage="en"
      captionStyle={captionStyle} trackTimings={trackTimings} comparingTimings={comparingTimings} onCompareTimings={onCompareTimings}
      controls={{ setPreference } as unknown as LibraryControls}
      onOpen={() => {}} onTurnOff={() => setActive(false)} onEnableNative={() => setActive(true)} onSelectLanguage={setLanguage}
      onChooseTrack={track => { setChosen(track.url); setActive(true); }} onChangeCaptionStyle={setCaptionStyle} />;
  }
  const result = render(<Harness />);
  if (mobile) fireEvent.click(screen.getByRole('button', { name: 'Subtitles on' }));
  else result.container.querySelector('details')!.open = true;
  return { ...result, setPreference, nativeTrack };
}

describe('Subtitle off list option', () => {
  it('offers fine and coarse earlier/later adjustments with the correct sign', () => {
    mountMenu();
    fireEvent.click(screen.getByRole('tab', { name: 'Style & sync' }));
    fireEvent.click(screen.getByRole('button', { name: '5s earlier' }));
    fireEvent.click(screen.getByRole('button', { name: '0.5s earlier' }));
    expect(screen.getByText('-5.5s')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '5s later' }));
    fireEvent.click(screen.getByRole('button', { name: '0.5s later' }));
    expect(screen.getByText('0.0s')).toBeTruthy();
  });
  it.each([false, true])('adjusts and resets progressive subtitle drift (mobile=%s)', mobile => {
    mountMenu({ mobile });
    fireEvent.click(screen.getByRole('tab', { name: 'Style & sync' }));
    fireEvent.click(screen.getByRole('button', { name: 'Speed subtitles up' }));
    expect(screen.getByText('100.1%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Slow subtitles down' }));
    expect(screen.getByText('100.0%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Speed subtitles up' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset subtitle speed' }));
    expect(screen.getByText('100.0%')).toBeTruthy();
  });
  it.each([false, true])('turns subtitles off from the track list and restores selection (mobile=%s)', mobile => {
    const { setPreference, nativeTrack } = mountMenu({ mobile });
    const choices = screen.getByRole('region', { name: 'Subtitle versions' });
    const off = within(screen.getByRole('region', { name: 'Subtitle selection' })).getByRole('button', { name: 'Subtitles off' });
    expect(within(choices).queryByRole('button', { name: 'Subtitles off' })).toBeNull();
    expect(off.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('button', { name: 'Off' })).toBeNull();
    fireEvent.click(off);
    expect(off.getAttribute('aria-pressed')).toBe('true');
    expect(nativeTrack.mode).toBe('disabled');
    expect(setPreference).toHaveBeenCalledWith('subtitleLanguage', '', 'Preferred subtitles');
    fireEvent.click(within(choices).getByRole('button', { name: 'English · Track 1' }));
    expect(off.getAttribute('aria-pressed')).toBe('false');
  });

  it('uses one language selector, accurate track counts and stable numbering when filtering forced tracks', async () => {
    const tracks: SubtitleTrack[] = [
      { url: 'normal', language: 'English', release: 'Show.S01E01.1080p.WEB-DL' },
      { url: 'forced', language: 'English', release: 'Show.S01E01.FORCED', forced: true },
      { url: 'cc', language: 'English', release: 'Show.S01E01.CC' },
      ...['French', 'German', 'Spanish', 'Japanese', 'Polish', 'Arabic'].map(language => ({ url: language, language, release: 'Release filename' })),
    ];
    const { container } = mountMenu({ tracks });
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByRole('button', { name: 'All (3)' })).toBeTruthy();
    expect(container.querySelectorAll('.af-subtitle-tracks .af-subtitle-choice')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Forced (1)' }));
    expect(container.querySelectorAll('.af-subtitle-tracks .af-subtitle-choice')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'English · Track 2 Forced' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Subtitles off' })).toBeTruthy();
    fireEvent.click(screen.getByRole('combobox', { name: 'Subtitle language' }));
    const french = await screen.findByRole('option', { name: 'French' });
    fireEvent.pointerDown(french); fireEvent.mouseUp(french); fireEvent.click(french);
    expect(screen.getByRole('button', { name: 'French · Track 1' })).toBeTruthy();
    fireEvent.click(screen.getByRole('combobox', { name: 'Subtitle language' }));
    const english = await screen.findByRole('option', { name: 'English' });
    fireEvent.pointerDown(english); fireEvent.mouseUp(english); fireEvent.click(english);
    expect(screen.getByRole('button', { name: 'All (3)' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('shows concise TV and anime labels, preserves release details, and uses consistent accessibility tags', () => {
    mountMenu({ tracks: [
      { url: 'normal', language: 'English', release: 'Severance.S01E01.2160p.WEB-DL.DDP5.1.H265-Group' },
      { url: 'forced', language: 'English', release: 'English (Forced)', forced: true },
      { url: 'cc', language: 'English', release: 'Severance.S01E01.CC' },
      { url: 'sdh', language: 'English', release: 'Severance.S01E01.SDH', hearingImpaired: true },
    ] });
    const normal = screen.getByRole('button', { name: 'English · Track 1' });
    expect(normal.getAttribute('title')).toBe('Severance.S01E01.2160p.WEB-DL.DDP5.1.H265-Group');
    expect(screen.getByText('Severance.S01E01.2160p.WEB-DL.DDP5.1.H265-Group')).toBeTruthy();
    expect(normal.getAttribute('aria-describedby')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'English · Track 2 Forced' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'English · Track 3 CC' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'English · Track 4 SDH' })).toBeTruthy();
  });

  it('shows Dub and JP Sub badges for anime dub tracks', () => {
    mountMenu({ tracks: [
      { url: 'dub', language: 'English', release: 'Show.S01E01.English.Dub', dubScript: true },
      { url: 'jpsub', language: 'English', release: 'English (Emnex)', subScript: true },
    ] });
    expect(screen.getByRole('button', { name: 'English · Track 1 Dub' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'English · Track 2 JP Sub' })).toBeTruthy();
  });

  it('keeps the off option available with no tracks and supports keyboard tab navigation', () => {
    mountMenu({ tracks: [] });
    expect(screen.getByRole('button', { name: 'Subtitles off' })).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Tracks' }), { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Style & sync' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Style & sync' }), { key: 'Home' });
    expect(screen.getByRole('tab', { name: 'Tracks' }).getAttribute('aria-selected')).toBe('true');
  });

  it('includes the off option for native video without saving a disabled remember preference', () => {
    const { setPreference, nativeTrack } = mountMenu({ native: true, remember: false });
    fireEvent.click(screen.getByRole('button', { name: 'Subtitles off' }));
    expect(nativeTrack.mode).toBe('disabled');
    expect(setPreference).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'English (auto-generated)' }));
    expect(nativeTrack.mode).toBe('showing');
    expect(screen.getByRole('button', { name: 'Subtitles off' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('renders inline quick sync controls on the Tracks tab', () => {
    mountMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Shift subtitles 5 seconds later' }));
    fireEvent.click(screen.getByRole('button', { name: 'Shift subtitles 0.5 seconds later' }));
    expect(screen.getByText('+5.5s')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset subtitle offset' }));
    expect(screen.getByText('0.0s')).toBeTruthy();
  });

  it('compares subtitle track timings, displays diff badges, and switches on 1-click cut suggestion', () => {
    const onCompareTimings = vi.fn();
    const tracks: SubtitleTrack[] = [
      { url: 'https://example.com/gossip.srt', language: 'English', release: 'From.S01E02.720p.WEB.h264-GOSSIP' },
      { url: 'https://example.com/t3nzin.srt', language: 'English', release: 'From.S01E02.1080p.AMZN.WEB-DL-t3nzin' },
      { url: 'https://example.com/ion10.srt', language: 'English', release: 'From.S01E02.WEBRip.x264-ION10' },
    ];
    mountMenu({
      tracks,
      onCompareTimings,
      trackTimings: {
        'https://example.com/t3nzin.srt': { status: 'same', matches: 12 },
        'https://example.com/ion10.srt': { status: 'diff', offset: 8, matches: 15 },
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Compare timings' }));
    expect(onCompareTimings).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Same timing')).toBeTruthy();
    expect(screen.getByText('+8s later')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try +8s later cut' }));
    expect(screen.getByRole('button', { name: 'English · Track 3' }).getAttribute('aria-pressed')).toBe('true');
  });
});
