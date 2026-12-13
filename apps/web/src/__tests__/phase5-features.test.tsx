import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AmbientScreensaver, describeFocusedElement, findSpatialTarget, pickScreensaverSlides, TvToolsPage } from '../TvControls';
import type { Library, LibraryControls } from '../library';
import { effectivePlaybackTime, WatchPartyButton } from '../player/WatchParty';
import { PlayerControls } from '../player/PlayerControls';
import { readCaptionStyle } from '../player/SubtitleMenu';
import { handleCoreShortcutKey, handleSingleKeyShortcut, type KeyboardShortcutContext } from '../player/stageShortcuts';
import { RemoteCompanionPage } from '../RemoteCompanion';
import { ToastProvider } from '../Toast';
import { WatchPartyPage } from '../WatchPartyPage';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const couchLibrary: Library = {
  saved: {
    'movie-1': { key: 'movie-1', id: 1, type: 'movie', title: 'Blade Runner 2049', year: '2017', backdrop: '/b1.jpg', poster: '/p1.jpg', added: 1000, watchStatus: 'completed' },
    'movie-2': { key: 'movie-2', id: 2, type: 'movie', title: 'Dune', year: '2021', backdrop: '/b2.jpg', poster: '/p2.jpg', added: 2000, watchStatus: 'planned' },
  },
  watched: {},
  ratings: {
    'movie-1': { item: { key: 'movie-1', id: 1, type: 'movie', title: 'Blade Runner 2049' }, score: 10, scale: 10, updated: 1000 },
  },
  progress: {},
  preferences: {},
  reading: {},
  history: {},
  notifications: {},
  folders: {},
};

function makeControls(): LibraryControls {
  return {
    account: null,
    library: couchLibrary,
    ready: true,
    state: 'guest',
    isPending: () => false,
    completing: [],
    problems: {},
    error: '',
    refresh: async () => {},
    toggleSaved: async () => true,
    toggleWatched: async () => {},
    markEpisodesWatched: async () => true,
    rate: async () => true,
    rateEpisode: async () => true,
    setStatus: async () => true,
    setComicStatus: () => undefined,
    setPreference: async () => true,
    recordReading: () => undefined,
    removeReading: async () => true,
    recordProgress: () => {},
    recordHistory: () => {},
    removeHistory: () => undefined,
    clearHistory: async () => true,
    markNotification: async () => true,
    markAllNotificationsRead: async () => true,
    dismissNotification: async () => true,
    clearReadNotifications: async () => true,
    createFolder: async () => undefined,
    renameFolder: async () => true,
    deleteFolder: async () => true,
    toggleFolderItem: async () => true,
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

describe('Phase 5 features (#23, #39, #58, #59)', () => {
  it('opens Watch Party setup dialog with create and join controls (#23)', () => {
    render(
      <ToastProvider>
        <WatchPartyButton title="Dune" mediaPath="/movie/2/watch" defaultName="Alex" />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Watch Party/i }));
    expect(screen.getByText('Start a new Watch Party')).toBeTruthy();
    expect(screen.getByPlaceholderText('ABCDEF')).toBeTruthy();

    // Wall-clock drift compensation when playing vs paused
    expect(effectivePlaybackTime({
      mediaPath: '/movie/2/watch',
      title: 'Dune',
      currentTime: 100,
      paused: false,
      playbackRate: 1.5,
      actorId: 'a',
      updatedAt: 10_000,
    }, 20_000)).toBe(115);
    expect(effectivePlaybackTime({
      mediaPath: '/movie/2/watch',
      title: 'Dune',
      currentTime: 100,
      paused: true,
      playbackRate: 1.5,
      actorId: 'a',
      updatedAt: 10_000,
    }, 20_000)).toBe(100);
  });

  it('locks Left/Right spatial navigation to the same row (#39)', () => {
    const a = document.createElement('button');
    const b = document.createElement('button');
    const c = document.createElement('button');
    const target = findSpatialTarget(
      { left: 0, top: 0, width: 100, height: 50 },
      [
        { element: a, rect: { left: 140, top: 0, width: 100, height: 50 } },
        { element: b, rect: { left: 300, top: 0, width: 100, height: 50 } },
        { element: c, rect: { left: 140, top: 200, width: 100, height: 50 } },
      ],
      'right',
    );
    expect(target).toBe(a);

    // Must NOT jump diagonally down to another row when pressing right at end of a row
    const noDiagonalJump = findSpatialTarget(
      { left: 0, top: 0, width: 100, height: 50 },
      [{ element: c, rect: { left: 140, top: 220, width: 100, height: 50 } }],
      'right',
    );
    expect(noDiagonalJump).toBeNull();

  });

  it('offers remote pairing and screensaver settings without a display-mode toggle', () => {
    render(<ToastProvider><TvToolsPage controls={makeControls()} /></ToastProvider>);
    expect(screen.getByRole('heading', { name: 'TV & Remote' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Generate pairing code' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Couch Mode/ })).toBeNull();
  });

  it('renders Phone Remote screen picker, D-pad, live selected TV item, and tabs when paired (#58)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({
        code: 'ABC234',
        paired: true,
        nowPlaying: {
          path: '/tv',
          title: 'TV Shows',
          mediaKey: '',
          paused: true,
          isPlaying: false,
          focusedLabel: 'Severance',
          focusedKind: 'Title',
          screenItems: [
            { label: 'Severance', kind: 'Title', href: '/tv/95396' },
            { label: 'The Bear', kind: 'Title', href: '/tv/136315' },
          ],
        },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    render(<RemoteCompanionPage initialCode="ABC234" controls={makeControls()} />);
    expect(await screen.findByText('ABC234')).toBeTruthy();
    expect(await screen.findByText('On this TV screen')).toBeTruthy();
    expect(screen.getByRole('button', { name: /The Bear/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'OK' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send to TV' })).toBeTruthy();

    const card = document.createElement('article');
    card.className = 'af-media-card';
    card.innerHTML = '<a href="/tv/2"><strong>Severance</strong></a>';
    const link = card.querySelector('a')!;
    expect(describeFocusedElement(link)).toEqual({ label: 'Severance', kind: 'Title' });
  });

  it('creates a Watch Party lobby so host can browse Afterframe normally while friends wait', async () => {
    const room = {
      code: 'ROOM23',
      hostId: 'h1',
      hostOnly: false,
      playback: { mediaPath: '', title: 'Choosing what to watch', browsing: '', currentTime: 0, paused: true, playbackRate: 1, actorId: 'h1', updatedAt: 1000 },
      members: [{ id: 'h1', name: 'Viewer', isHost: true }],
      messages: [],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ code: 'ROOM23', memberId: 'h1', memberToken: 'tok-h1', room }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    render(
      <ToastProvider>
        <WatchPartyPage controls={makeControls()} />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create Watch Party' }));
    expect(await screen.findByText('Ready when you are')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Browse Afterframe' })).toBeTruthy();
    expect(screen.getByText('Lobby chat')).toBeTruthy();
  });

  it('hard-locks guest transport controls and shortcuts in Watch Party Host-only mode while keeping local audio/view controls active', () => {
    const onSendCommand = vi.fn();
    const onJumpPlayback = vi.fn();
    const onPartyResync = vi.fn();
    const onUpdateAudio = vi.fn();
    const onToggleFullscreen = vi.fn();
    const ref = { current: null };

    render(
      <ToastProvider>
        <PlayerControls
          media={{
            item: { key: 'movie-1', id: 1, type: 'movie', title: 'Dune' },
            embed: false,
            progressKey: 'movie-1',
          }}
          useNativeVideo={true}
          controls={makeControls()}
          position={{ currentTime: 60, duration: 600, paused: true }}
          displayTime={60}
          playedPct="10%"
          bufferedCss=""
          segments={[]}
          seekPreview={null}
          ended={false}
          volume={1}
          muted={false}
          volumePct="100%"
          lastVolume={1}
          speed={1}
          quality=""
          isFullscreen={false}
          adjacent={{ previous: { season: 1, number: 1, title: 'Ep 1' }, next: { season: 1, number: 3, title: 'Ep 3' }, ready: true }}
          nativeAudioTracks={[]}
          activeCues={null}
          nativeCaptionsOn={false}
          subTracks={null}
          subLang=""
          subStatus=""
          rememberSubtitles={true}
          captionStyle={readCaptionStyle()}
          controlsBarRef={ref}
          markersRef={ref}
          audioMenuRef={ref}
          subtitleMenuRef={ref}
          settingsMenuRef={ref}
          videoRef={ref}
          onRevealControls={() => {}}
          onScrubStart={() => {}}
          onSeekChange={() => {}}
          onSeekHover={() => {}}
          onSeekPreviewClear={() => {}}
          onSendCommand={onSendCommand}
          onJumpPlayback={onJumpPlayback}
          onUpdateAudio={onUpdateAudio}
          onCloseOtherMenus={() => {}}
          onOpenSubtitles={() => {}}
          onTurnOffSubtitles={() => {}}
          onEnableNativeSubtitles={() => {}}
          onSelectSubLang={() => {}}
          onChooseSubTrack={() => {}}
          onChangeCaptionStyle={() => {}}
          onSpeedChange={() => {}}
          onQualityChange={() => {}}
          onOpenProviderSources={() => {}}
          onToggleFullscreen={onToggleFullscreen}
          onNavigateEpisode={() => {}}
          partyLocked={true}
          partyHostName="Alice"
          onPartyResync={onPartyResync}
        />
      </ToastProvider>,
    );

    expect((screen.getByRole('button', { name: 'Play' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Back 10 seconds' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Forward 10 seconds' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Previous episode' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Next episode' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('slider', { name: /Seek/i }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText('Host-only · Alice')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Resync' }));
    expect(onPartyResync).toHaveBeenCalledTimes(1);

    // Local-only controls remain enabled
    fireEvent.click(screen.getAllByRole('button', { name: 'Mute' })[0]);
    expect(onUpdateAudio).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);

    // Keyboard shortcuts block playback/seek/episode keys when locked, but allow local M / F
    const showFeedback = vi.fn();
    const shortcutCtx: KeyboardShortcutContext = {
      singleKeyEnabled: true,
      partyLocked: true,
      activeSegment: { kind: 'intro', start: 0, end: 90 },
      activeCues: null,
      nativeCaptionsOn: false,
      mediaEmbed: false,
      hasNativeCaptions: false,
      preferredSubtitleLang: 'English',
      positionRef: { current: { currentTime: 60, duration: 600, paused: false } },
      endedRef: { current: false },
      mutedRef: { current: false },
      volumeRef: { current: 1 },
      lastVolumeRef: { current: 1 },
      adjacentRef: { current: { next: { season: 1, number: 2, title: 'Ep 2' }, ready: true } },
      onNavigateEpisodeRef: { current: vi.fn() },
      subDownloadRef: { current: null },
      videoRef: { current: null },
      sendCommand: onSendCommand,
      jumpPlayback: onJumpPlayback,
      updateAudio: onUpdateAudio,
      showFeedback,
      skipSegment: vi.fn(),
      toggleFullscreen: onToggleFullscreen,
      setActiveCues: vi.fn(),
      setNativeCaptionsOn: vi.fn(),
      loadEmbedSubtitles: vi.fn(async () => {}),
    };

    handleCoreShortcutKey(new KeyboardEvent('keydown', { key: ' ' }), ' ', shortcutCtx);
    handleCoreShortcutKey(new KeyboardEvent('keydown', { key: 'ArrowRight' }), 'arrowright', shortcutCtx);
    handleSingleKeyShortcut(new KeyboardEvent('keydown', { key: 'l' }), 'l', shortcutCtx);
    handleSingleKeyShortcut(new KeyboardEvent('keydown', { key: 's' }), 's', shortcutCtx);
    expect(onSendCommand).not.toHaveBeenCalled();
    expect(onJumpPlayback).not.toHaveBeenCalled();
    expect(showFeedback).toHaveBeenCalledWith('Host-only controls');

    handleSingleKeyShortcut(new KeyboardEvent('keydown', { key: 'm' }), 'm', shortcutCtx);
    handleSingleKeyShortcut(new KeyboardEvent('keydown', { key: 'f' }), 'f', shortcutCtx);
    expect(onUpdateAudio).toHaveBeenCalledTimes(2);
    expect(onToggleFullscreen).toHaveBeenCalledTimes(2);
  });

  it('selects curated favorites and Plan to Watch titles for the Ambient Screensaver (#59)', () => {
    const slides = pickScreensaverSlides(couchLibrary);
    expect(slides.length).toBe(2);
    render(<AmbientScreensaver slides={slides} onDismiss={() => {}} />);
    expect(screen.getByText('Afterframe Cinema Ambient')).toBeTruthy();
    expect(screen.getByText('Blade Runner 2049')).toBeTruthy();
  });
});
