import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlayerPage, parsePlayerRoute } from '../PlayerPage';
import { pickPreferredHlsAudioTrack } from '../player/emnexMoviesController';
import type { LibraryControls } from '../library';

type HlsHandler = (event: string, data?: unknown) => void;

const hlsInstances: FakeHls[] = [];

class FakeHls {
  static isSupported() { return true; }
  static Events = {
    MANIFEST_PARSED: 'hlsManifestParsed',
    AUDIO_TRACKS_UPDATED: 'hlsAudioTracksUpdated',
    AUDIO_TRACK_SWITCHED: 'hlsAudioTrackSwitched',
    ERROR: 'hlsError',
  };
  static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
  static ErrorDetails = {
    MANIFEST_LOAD_ERROR: 'manifestLoadError',
    MANIFEST_LOAD_TIMEOUT: 'manifestLoadTimeout',
    MANIFEST_PARSING_ERROR: 'manifestParsingError',
    MANIFEST_INCOMPATIBLE_CODECS_ERROR: 'manifestIncompatibleCodecsError',
    LEVEL_EMPTY_ERROR: 'levelEmptyError',
  };

  source = '';
  levels = [{ height: 480 }, { height: 720 }];
  currentLevel = -1;
  audioTracks = [
    { id: 0, name: 'Italian', lang: 'ita', default: true },
    { id: 1, name: 'English', lang: 'eng', default: false },
  ];
  audioTrack = 0;
  subtitleDisplay = true;
  subtitleTrack = 0;
  destroyed = false;
  handlers = new Map<string, HlsHandler[]>();

  constructor() {
    hlsInstances.push(this);
  }
  on(event: string, handler: HlsHandler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }
  emit(event: string, data?: unknown) {
    for (const handler of this.handlers.get(event) ?? []) handler(event, data);
  }
  loadSource(url: string) { this.source = url; }
  attachMedia() {}
  startLoad() {}
  recoverMediaError() {}
  destroy() { this.destroyed = true; }
}

vi.mock('hls.js', () => ({ default: FakeHls }));

function makeControls(): LibraryControls {
  return {
    account: null,
    library: { saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {}, notifications: {} },
    ready: true,
    state: 'guest',
    isPending: () => false,
    completing: [],
    problems: {},
    error: '',
    refresh: async () => {},
    toggleSaved: async () => true,
    toggleWatched: vi.fn(async () => {}),
    markEpisodesWatched: vi.fn(async () => true),
    rate: async () => true,
    rateEpisode: async () => true,
    setStatus: async () => true,
    setComicStatus: () => undefined,
    setPreference: vi.fn(async () => true),
    recordReading: () => undefined,
    removeReading: async () => true,
    recordProgress: vi.fn(),
    recordHistory: vi.fn(),
    removeHistory: () => undefined,
    clearHistory: async () => true,
    markNotification: async () => true,
    markAllNotificationsRead: async () => true,
    dismissNotification: async () => true,
    clearReadNotifications: async () => true,
    createFolder: async () => undefined,
    renameFolder: () => undefined,
    deleteFolder: async () => true,
    toggleFolderItem: () => undefined,
    toggleFolderRanked: async () => true,
    reorderFolderItems: async () => true,
    saveNote: async () => true,
    startRewatch: async () => true,
    toggleRewatchEpisode: async () => true,
    finishRewatch: async () => true,
    saveSmartFolder: async () => true,
    importLibrary: async () => ({ totalImported: 0, skipped: 0 }),
    updateAccount: () => {},
    libraryBusy: false,
    recoverable: [],
    hasDeferredForOtherAccount: false,
    recover: async () => {},
    removeDeferred: () => {},
    replaying: false,
    recoveryStatus: '',
    recoveryError: '',
    undoable: undefined,
    undo: async () => {},
    mutationMessage: '',
  };
}

describe('EmnexMovies custom HLS player', () => {
  beforeEach(() => {
    hlsInstances.length = 0;
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('picks preferred, original, or English audio over Italian DEFAULT=YES', () => {
    const tracks = [
      { id: 0, name: 'Italian', lang: 'ita', default: true },
      { id: 1, name: 'English', lang: 'eng', default: false },
      { id: 2, name: 'French', lang: 'fra', default: false },
    ];
    expect(pickPreferredHlsAudioTrack(tracks, undefined, 'en')).toBe(1);
    expect(pickPreferredHlsAudioTrack(tracks, 'French', 'en')).toBe(2);
    expect(pickPreferredHlsAudioTrack(tracks, undefined, 'fr')).toBe(2);
    expect(pickPreferredHlsAudioTrack(tracks, undefined, 'de')).toBe(1);
    expect(pickPreferredHlsAudioTrack([
      { id: 0, name: 'Spanish', lang: 'spa', default: false },
      { id: 1, name: 'German', lang: 'ger', default: true },
    ], undefined, 'ja')).toBe(1);
  });

  it('switches from CineSrc to EmnexMovies, wraps server buttons, switches servers, auto-selects English, and rotates on error', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (/^\/api\/movie\/550(?:\/playback)?$/.test(url)) {
        return Response.json({ id: 550, title: 'Fight Club', original_language: 'en', runtime: 139, genres: [{ id: 18, name: 'Drama' }] });
      }
      if (url === '/api/movies/stream/movie/550') {
        return Response.json({
          adFree: true,
          sources: [
            { id: 'server-1', label: 'Server 1 · 720p Multi', quality: '720p', resolution: 720, lang: '', hls: 'https://api.emnexmovies.cc/mhls?u=s1' },
            { id: 'server-2', label: 'Server 2 · 720p English', quality: '720p', resolution: 720, lang: 'English', hls: 'https://api.emnexmovies.cc/mhls?u=s2' },
          ],
          subtitles: [],
        });
      }
      if (url === '/api/status') return Response.json({ providers: { binge: false, emnexMovies: true } });
      return Response.json({ segments: [] });
    });

    const controls = makeControls();
    const { container } = render(<PlayerPage route={parsePlayerRoute('movie/550/watch')!} controls={controls} />);

    // CineSrc loads first for movies
    await waitFor(() => expect(container.querySelector('iframe')?.src).toContain('cinesrc.st/embed/movie/550'));

    // Switch manually to EmnexMovies via Playback settings
    const settingsBtn = screen.getByLabelText('Playback settings');
    fireEvent.click(settingsBtn);
    fireEvent.click(screen.getByRole('button', { name: 'EmnexMovies' }));

    await waitFor(() => expect(hlsInstances.length).toBe(1));
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('video')).toBeTruthy();

    const firstHls = hlsInstances[0];
    expect(firstHls.source).toBe('https://api.emnexmovies.cc/mhls?u=s1');
    expect(firstHls.subtitleDisplay).toBe(false);
    expect(firstHls.subtitleTrack).toBe(-1);

    await act(async () => {
      firstHls.emit(FakeHls.Events.MANIFEST_PARSED);
    });

    // Auto-selects English (id 1) over Italian DEFAULT=YES (id 0)
    expect(firstHls.audioTrack).toBe(1);

    // Re-open playback settings and verify Audio, Server (wrapped 2-col grid), and Quality controls
    const settingsDetails = screen.getByLabelText('Playback settings').closest('details')!;
    settingsDetails.open = true;
    expect(screen.queryByText(/CineSrc controls/i)).toBeNull();
    expect(screen.getByRole('button', { name: '720p' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '480p' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Italian' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'English' })).toBeTruthy();
    const server1Btn = screen.getByRole('button', { name: 'Server 1 · 720p Multi' });
    const server2Btn = screen.getByRole('button', { name: 'Server 2 · 720p English' });
    expect(server1Btn.parentElement?.className).toContain('af-player-choice-group-wrap');

    // Switch quality to 480p (level index 0) and audio to Italian (track id 0)
    fireEvent.click(screen.getByRole('button', { name: '480p' }));
    expect(firstHls.currentLevel).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Italian' }));
    expect(firstHls.audioTrack).toBe(0);

    // Manually switch to Server 2 -> loads s2 and closes the settings menu
    fireEvent.click(server2Btn);
    await waitFor(() => expect(hlsInstances.length).toBe(2));
    expect(hlsInstances[1].source).toBe('https://api.emnexmovies.cc/mhls?u=s2');
    expect(settingsDetails.open).toBe(false);

    // Fatal manifest error on Server 2 rotates back to Server 1 (untried since manual switch cleared nothing else, wait: server-1 wasn't failed)
    await act(async () => {
      hlsInstances[1].emit(FakeHls.Events.ERROR, { fatal: true, type: FakeHls.ErrorTypes.NETWORK_ERROR, details: FakeHls.ErrorDetails.MANIFEST_LOAD_ERROR });
    });
    await waitFor(() => expect(hlsInstances.length).toBe(3));
    expect(hlsInstances[2].source).toBe('https://api.emnexmovies.cc/mhls?u=s1');
    expect(screen.getAllByText(/Server 2 · 720p English unavailable · Switched to Server 1 · 720p Multi/).length).toBeGreaterThan(0);

    // Fatal manifest error on Server 1 exhausts all servers and falls back to CineSrc
    await act(async () => {
      hlsInstances[2].emit(FakeHls.Events.ERROR, { fatal: true, type: FakeHls.ErrorTypes.NETWORK_ERROR, details: FakeHls.ErrorDetails.MANIFEST_LOAD_ERROR });
    });
    await waitFor(() => expect(container.querySelector('iframe')?.src).toContain('cinesrc.st/embed/movie/550'));
  });
});
