import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlayerPage, parsePlayerRoute, playerTitleKey } from '../PlayerPage';
import { resetActionCooldowns } from '../double-click-guard';
import { CINESRC_STALL_TIMEOUT_MS, startCinePolling } from '../player/cineSrcProtocol';
import { pickPreferredHlsLevel } from '../player/emnexController';
import { preferredCineServerFor, resetCineServerMemory } from '../player/route';
import { CINESRC_BACKUP_SERVERS, eligibleEmbedProviders, MAX_SERVER_ATTEMPTS, nextUntriedProvider, pickInitialProvider, SERVER_STARTUP_MS } from '../player/types';
import type { LibraryControls } from '../library';

it('slows a confirmed CineSrc pause, immediately resumes normal polling and stops on cleanup', () => {
  vi.useFakeTimers();
  try {
    let paused = true;
    const send = vi.fn();
    const polling = startCinePolling(send, () => paused, () => false);
    const times = () => send.mock.calls.filter(([name]) => name === 'getCurrentTime').length;
    vi.advanceTimersByTime(10_000);
    expect(times()).toBe(5);
    paused = false;
    polling.wake();
    vi.advanceTimersByTime(1000);
    expect(times()).toBe(10);
    polling.stop();
    vi.advanceTimersByTime(5000);
    expect(times()).toBe(10);
  } finally { vi.useRealTimers(); }
});

function failAniFlowServers(container: HTMLElement) {
  for (let i = 0; i < MAX_SERVER_ATTEMPTS; i++) {
    const frame = container.querySelector('iframe')!;
    expect(frame.src).toContain('api.aniflow.cc');
    act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://api.aniflow.cc', source: frame.contentWindow,
      data: { type: 'PLAYER_EVENT', data: { type: 'error' } },
    })));
  }
}

function makeControls(overrides: Partial<LibraryControls> = {}): LibraryControls {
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
    ...overrides,
  };
}

describe('Filler episode navigation', () => {
  afterEach(() => { cleanup(); resetCineServerMemory(); vi.restoreAllMocks(); });
  it('skips confirmed filler across seasons while keeping unknown episodes and manual playback', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (/^\/api\/tv\/99101(?:\/playback)?$/.test(url)) return Response.json({ id: 99101, name: 'Filler navigation fixture', original_language: 'ja', genres: [{ id: 16 }], seasons: [{ season_number: 1, episode_count: 3 }, { season_number: 2, episode_count: 2 }, { season_number: 3, episode_count: 2 }] });
      if (url === '/api/anime/tv/99101/filler') return Response.json({ status: 'partial', total: 7, classified: 6, fillerCount: 4, episodes: { s1e1: false, s1e2: true, s1e3: true, s2e1: true, s2e2: true, s3e2: false }, source: { name: 'MyAnimeList via Tenrai', url: 'https://tenrai.org/' } });
      const season = /^\/api\/tv\/99101\/season\/(\d+)$/.exec(url);
      if (season) return Response.json({ episodes: Array.from({ length: season[1] === '1' ? 3 : 2 }, (_, index) => ({ season_number: Number(season[1]), episode_number: index + 1, name: `S${season[1]} episode ${index + 1}`, air_date: '2020-01-01' })) });
      return Response.json({ results: [], segments: [], source: null });
    });
    const controls = makeControls();
    controls.library.preferences.skipFiller = true;
    const route = parsePlayerRoute('tv/99101/s1e1')!;
    const { rerender } = render(<PlayerPage route={route} controls={controls} />);
    await waitFor(() => expect(fetchMock.mock.calls.some(call => call[0] === '/api/tv/99101/season/3')).toBe(true));
    await act(async () => {});
    const frame = document.querySelector('iframe')!;
    act(() => { window.dispatchEvent(new MessageEvent('message', { origin: 'https://cinesrc.st', source: frame.contentWindow, data: { type: 'cinesrc:nextepisode', season: 1, episode: 2 } })); });
    expect(window.location.pathname).toContain('/tv/99101/s3e1');
    fireEvent.click(screen.getAllByRole('button', { name: 'Next episode' })[0]);
    expect(window.location.pathname).toContain('/tv/99101/s3e1');
    controls.library.preferences.skipFiller = false;
    await act(async () => { rerender(<PlayerPage route={route} controls={controls} />); });
    resetActionCooldowns();
    fireEvent.click(screen.getAllByRole('button', { name: 'Next episode' })[0]);
    expect(window.location.pathname).toContain('/tv/99101/s1e2');
    expect(controls.toggleWatched).not.toHaveBeenCalled();
  });
});

describe('PlayerPage regressions', () => {
  afterEach(() => {
    cleanup();
    resetCineServerMemory();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.location.hash = '';
  });

  it('stops automatic switching after the last failure and retries on request', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json(
      String(input).startsWith('/api/movie/550')
        ? { id: 550, title: 'Fight Club', runtime: 139, original_language: 'en', genres: [] }
        : { segments: [] },
    ));
    const controls = makeControls();
    vi.useFakeTimers();
    const { container } = render(<PlayerPage route={parsePlayerRoute('movie/550/watch')!} controls={controls} />);
    await act(async () => {});
    expect(container.querySelector('iframe')?.src).toContain('cinesrc.st');
    act(() => vi.advanceTimersByTime(SERVER_STARTUP_MS / 2));
    expect(container.querySelector('.af-embed-recovery')).toBeNull();
    expect(screen.queryByRole('button', { name: /Reload|Switch to|Try fallback/ })).toBeNull();
    act(() => vi.advanceTimersByTime(SERVER_STARTUP_MS / 2 - 1));
    expect(container.querySelector('iframe')?.src).toContain('cinesrc.st');
    await act(async () => vi.advanceTimersByTime(1));
    expect(container.querySelector('iframe')?.src).toContain('lastserver=light');
    await act(async () => vi.advanceTimersByTime(SERVER_STARTUP_MS));
    expect(container.querySelector('iframe')?.src).toContain('lastserver=erebus');
    expect(screen.getAllByText('CineSrc · Erebus · attempt 3 of 3').length).toBeGreaterThan(0);
    await act(async () => vi.advanceTimersByTime(SERVER_STARTUP_MS - 1));
    expect(container.querySelector('iframe')?.src).toContain('lastserver=erebus');
    await act(async () => vi.advanceTimersByTime(1));
    const frame = container.querySelector('iframe')!;
    expect(frame.src).toContain('api.aniflow.cc/embed/movie/550');
    expect(screen.queryByRole('button', { name: /Reload|Switch to|Try fallback/ })).toBeNull();
    const message = (type: string, currentTime: number) => act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://api.aniflow.cc', source: frame.contentWindow,
      data: { type: 'PLAYER_EVENT', data: { type, currentTime, duration: 8340, paused: type === 'pause' || type === 'ended' } },
    })));
    message('progress', 120);
    act(() => vi.advanceTimersByTime(5000));
    message('progress', 125);
    expect(controls.recordProgress).toHaveBeenLastCalledWith('movie-550/cinesrc', expect.objectContaining({ provider: 'aniflow', time: 125, ranges: [[120, 125]] }));
    // Skipping to the end never earns unwatched coverage.
    message('seeked', 8339);
    message('ended', 8340);
    expect(controls.toggleWatched).not.toHaveBeenCalled();
    failAniFlowServers(container);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByText(/Playback unavailable/)).toBeTruthy();
    expect(screen.getByText(/All playback sources failed/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(container.querySelector('iframe')?.src).toContain('cinesrc.st/embed/movie/550');
  });

  it('hides idle TV controls despite retained focus or hover and restores remote navigation', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => new Response(JSON.stringify(
      String(input).startsWith('/api/movie/550')
        ? { id: 550, title: 'Fight Club', runtime: 139, original_language: 'en', genres: [] }
        : { segments: [] },
    ), { status: 200 }));
    const { container } = render(<PlayerPage route={parsePlayerRoute('movie/550/watch')!} controls={makeControls()} />);
    const frame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      return node!;
    });
    vi.useFakeTimers();
    const message = (type: string, currentTime = 0) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st', source: frame.contentWindow,
        data: { type: `cinesrc:${type}`, duration: 8340, currentTime },
      }));
    });
    message('loadedmetadata');
    act(() => vi.advanceTimersByTime(4500));
    // Some providers only send advancing progress after the initial idle timer expires.
    message('timeupdate', 10);
    message('timeupdate', 11);
    const box = container.querySelector<HTMLDivElement>('.af-video-box')!;
    const bar = box.querySelector<HTMLElement>('.af-player-controls')!;
    const play = bar.querySelector<HTMLButtonElement>('.af-player-play-btn')!;
    act(() => play.focus());
    fireEvent.pointerEnter(bar, { pointerType: 'mouse' });
    act(() => vi.advanceTimersByTime(3999));
    expect(box.classList.contains('controls-active')).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(box.classList.contains('controls-active')).toBe(false);
    expect(document.activeElement).toBe(box);
    expect(box.querySelector(':focus-visible')).toBeNull();
    fireEvent.pointerLeave(bar, { pointerType: 'mouse' });
    expect(box.classList.contains('controls-active')).toBe(false);

    // OK wakes the HUD and returns focus to a usable control.
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.classList.contains('controls-active')).toBe(true);
    expect(document.activeElement).toBe(play);
    act(() => vi.advanceTimersByTime(3000));
    fireEvent.keyDown(play, { key: 'ArrowDown' });
    act(() => vi.advanceTimersByTime(3000));
    expect(box.classList.contains('controls-active')).toBe(true);
    act(() => vi.advanceTimersByTime(1000));
    expect(box.classList.contains('controls-active')).toBe(false);

    // Menus keep their focus; closing one resumes idle hiding without pointer movement.
    const menu = bar.querySelector<HTMLDetailsElement>('.af-player-menu')!;
    act(() => { menu.open = true; menu.querySelector('summary')!.focus(); });
    act(() => vi.advanceTimersByTime(4500));
    expect(box.classList.contains('controls-active')).toBe(true);
    expect(menu.contains(document.activeElement)).toBe(true);
    act(() => { menu.open = false; });
    act(() => vi.advanceTimersByTime(4000));
    expect(box.classList.contains('controls-active')).toBe(false);

    message('pause');
    act(() => vi.advanceTimersByTime(4500));
    expect(box.classList.contains('controls-active')).toBe(true);
    expect(box.classList.contains('is-paused')).toBe(true);
    message('play');
    act(() => vi.advanceTimersByTime(4000));
    expect(box.classList.contains('controls-active')).toBe(false);

    // Fullscreen focus can land on the video/iframe, outside the controls bar.
    fireEvent.click(screen.getAllByRole('button', { name: 'Fullscreen' })[0]);
    expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeTruthy();
    act(() => frame.focus());
    act(() => vi.advanceTimersByTime(4000));
    expect(box.classList.contains('controls-active')).toBe(false);
    expect(document.activeElement).toBe(box);
    expect(box.querySelector(':focus-visible')).toBeNull();

    // Losing the browser window mid-seek must not keep the HUD awake forever.
    const seek = screen.getByRole('slider', { name: 'Seek' });
    act(() => seek.focus());
    fireEvent(seek, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    fireEvent.change(seek, { target: { value: '300' } });
    act(() => vi.advanceTimersByTime(5000));
    expect(box.classList.contains('controls-active')).toBe(true);
    fireEvent.blur(window);
    act(() => vi.advanceTimersByTime(4000));
    expect(box.classList.contains('controls-active')).toBe(false);
    expect((seek as HTMLInputElement).value).toBe('11');
    message('timeupdate', 12);

    // Stationary synthetic pointermove events must not keep waking idle controls/cursor.
    const movePointer = (clientX: number, clientY: number) =>
      fireEvent(box, new MouseEvent('pointermove', { bubbles: true, clientX, clientY }));
    movePointer(120, 120);
    expect(box.classList.contains('controls-active')).toBe(true);
    act(() => vi.advanceTimersByTime(4000));
    expect(box.classList.contains('controls-active')).toBe(false);
    movePointer(120, 120);
    expect(box.classList.contains('controls-active')).toBe(false);
    movePointer(124, 120);
    expect(box.classList.contains('controls-active')).toBe(true);
    act(() => vi.advanceTimersByTime(4000));
    expect(box.classList.contains('controls-active')).toBe(false);
    fireEvent.pointerLeave(box, { pointerType: 'mouse' });
    movePointer(124, 120);
    expect(box.classList.contains('controls-active')).toBe(true);

    // Clicking Forward 10 seconds resets the idle timer, and stopping hides it after 4s.
    const fwd10 = screen.getAllByRole('button', { name: 'Forward 10 seconds' })[0];
    act(() => vi.advanceTimersByTime(2500));
    fireEvent.click(fwd10);
    act(() => vi.advanceTimersByTime(2500));
    expect(box.classList.contains('controls-active')).toBe(true);
    fireEvent.click(fwd10);
    act(() => vi.advanceTimersByTime(2500));
    expect(box.classList.contains('controls-active')).toBe(true);
    act(() => vi.advanceTimersByTime(1500));
    expect(box.classList.contains('controls-active')).toBe(false);
    message('timeupdate', 22);

    // Double-clicking just after controls fade wakes the HUD instead of toggling fullscreen.
    const picture = box.querySelector<HTMLDivElement>('.af-video-picture')!;
    act(() => vi.advanceTimersByTime(100));
    fireEvent.dblClick(picture);
    expect(box.classList.contains('controls-active')).toBe(true);
    expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeTruthy();

    // Double-clicking once idle (>500ms) toggles fullscreen and prevents text selection on mousedown.
    act(() => vi.advanceTimersByTime(4000));
    expect(box.classList.contains('controls-active')).toBe(false);
    act(() => vi.advanceTimersByTime(600));
    const dblMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, detail: 2 });
    fireEvent(picture, dblMouseDown);
    expect(dblMouseDown.defaultPrevented).toBe(true);
    fireEvent.dblClick(picture);
    expect(screen.getAllByRole('button', { name: 'Fullscreen' }).length).toBeGreaterThan(0);
  });

  it('waits for library readiness before mounting playback iframe so resume time applies', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/movie/550/playback' || url === '/api/movie/550') {
        return new Response(JSON.stringify({
          id: 550, title: 'Fight Club', runtime: 139, original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ segments: [] }), { status: 200 });
    });

    const route = parsePlayerRoute('movie/550/watch')!;
    const loadingControls = makeControls({ state: 'loading', ready: false });
    const { rerender, container } = render(<PlayerPage route={route} controls={loadingControls} />);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('/api/movie/550/playback', expect.anything()));
    expect(container.querySelector('iframe')).toBeNull();

    const readyControls = makeControls({
      state: 'account',
      ready: true,
      library: {
        saved: {}, watched: {}, ratings: {}, preferences: { quality: '1080' }, reading: {}, history: {}, notifications: {},
        progress: {
          'movie-550/cinesrc': {
            item: { key: 'movie-550', id: 550, type: 'movie', title: 'Fight Club' },
            time: 325.7,
            duration: 8340,
            updated: Date.now(),
          },
        },
      },
    });
    rerender(<PlayerPage route={route} controls={readyControls} />);

    const iframe = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      return node!;
    });
    const src = new URL(iframe.src);
    expect(src.origin).toBe('https://cinesrc.st');
    expect(src.searchParams.get('t')).toBe('325');
    expect(src.searchParams.get('controls')).toBe('false');
    expect(src.searchParams.get('quality')).toBeNull();
    expect(container.querySelector('.af-player-controls')).not.toBeNull();
  });

  it('omits guessed CineSrc quality buttons and toggles CineSrc controls while preserving timestamp', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return new Response(JSON.stringify({
          id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 7 }],
        }), { status: 200 });
      }
      if (url === '/api/tv/1396/season/1') {
        return new Response(JSON.stringify({
          episodes: [{ season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2008-01-20' }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const controls = makeControls();
    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e1')!} controls={controls} />);
    const initialIframe = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      return node!;
    });
    const initialSrc = new URL(initialIframe.src);
    expect(initialSrc.searchParams.get('controls')).toBe('false');
    expect(initialSrc.searchParams.get('autoskip')).toBe('false');
    expect(initialSrc.searchParams.get('quality')).toBeNull();
    expect(container.querySelector('.af-player-controls')).not.toBeNull();
    expect(screen.queryByRole('button', { name: '480p' })).toBeNull();
    expect(screen.queryByRole('button', { name: '720p' })).toBeNull();
    expect(screen.queryByRole('button', { name: '1080p' })).toBeNull();

    const postMessage = vi.fn();
    Object.defineProperty(initialIframe, 'contentWindow', { value: { postMessage }, configurable: true });
    await act(async () => {});
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: initialIframe.contentWindow,
        data: { type: 'cinesrc:loadedmetadata', duration: 3480 },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: initialIframe.contentWindow,
        data: { type: 'cinesrc:timeupdate', currentTime: 185, duration: 3480 },
      }));
    });

    fireEvent.click(screen.getByRole('button', { name: 'CineSrc controls (quality & servers)' }));

    const providerIframe = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      expect(new URL(node!.src).searchParams.get('controls')).toBe('true');
      return node!;
    });
    const providerSrc = new URL(providerIframe.src);
    expect(providerSrc.searchParams.get('back')).toBe('close');
    expect(providerSrc.searchParams.get('autoskip')).toBe('false');
    expect(providerSrc.searchParams.get('t')).toBe('185');
    expect(providerSrc.searchParams.get('quality')).toBeNull();
    expect(container.querySelector('.af-player-controls')).toBeNull();
    expect(container.querySelector('.af-video-picture')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Return to Afterframe controls' }));

    const restoredIframe = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      expect(new URL(node!.src).searchParams.get('controls')).toBe('false');
      return node!;
    });
    expect(new URL(restoredIframe.src).searchParams.get('quality')).toBeNull();
    expect(container.querySelector('.af-player-controls')).not.toBeNull();
  });

  it('does not re-show Loading player or stick paused overlay when details, segments, and timeupdate arrive', async () => {
    let resolveFullDetails!: (res: Response) => void;
    const fullDetailsPromise = new Promise<Response>(resolve => { resolveFullDetails = resolve; });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/movie/550/playback') {
        return new Response(JSON.stringify({
          id: 550, title: 'Fight Club', runtime: 139, original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
        }), { status: 200 });
      }
      if (url === '/api/movie/550') return fullDetailsPromise;
      if (url.startsWith('/api/segments')) {
        return new Response(JSON.stringify({ segments: [{ kind: 'intro', start: 60, end: 120 }] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const controls = makeControls();
    const route = parsePlayerRoute('movie/550/watch')!;
    const { container } = render(<PlayerPage route={route} controls={controls} />);

    const iframe = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      return node!;
    });
    const postMessage = vi.fn();
    Object.defineProperty(iframe, 'contentWindow', { value: { postMessage }, configurable: true });

    // Before playback starts, picture overlay must NOT block clicks into iframe
    expect(container.querySelector('.af-video-picture')).toBeNull();
    expect(container.querySelector('.af-embed-loading')).not.toBeNull();
    expect(screen.getByRole('progressbar', { name: 'Loading video' }).hasAttribute('value')).toBe(false);

    // CineSrc sends loadedmetadata -> clears loading overlay immediately
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: iframe.contentWindow,
        data: { type: 'cinesrc:loadedmetadata', duration: 8340 },
      }));
    });
    await waitFor(() => expect(container.querySelector('.af-embed-loading')).toBeNull());

    // CineSrc sends advancing timeupdate without explicit play event -> clears paused state & shows picture layer
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: iframe.contentWindow,
        data: { type: 'cinesrc:timeupdate', currentTime: 10, duration: 8340 },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: iframe.contentWindow,
        data: { type: 'cinesrc:timeupdate', currentTime: 11, duration: 8340 },
      }));
    });
    const box = container.querySelector('.af-video-box')!;
    expect(box.classList.contains('is-paused')).toBe(false);
    expect(box.classList.contains('has-played')).toBe(true);
    expect(container.querySelector('.af-video-picture')).not.toBeNull();

    // Full details arrive later -> iframe MUST NOT reload and loading overlay MUST NOT reappear
    const initialIframe = container.querySelector('iframe');
    await act(async () => {
      resolveFullDetails(new Response(JSON.stringify({
        id: 550, title: 'Fight Club', overview: 'An insomniac office worker.', runtime: 139,
        original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
      }), { status: 200 }));
    });
    await waitFor(() => expect(screen.getAllByText('An insomniac office worker.').length).toBeGreaterThan(0));
    expect(container.querySelector('iframe')).toBe(initialIframe);
    await waitFor(() => expect(container.querySelector('.af-embed-loading')).toBeNull());

    // Normal playback keeps Afterframe controls and offers no provider switch.
    expect(screen.queryByRole('button', { name: /Provider video sources|Use CineSrc controls|Use EmnexAnime/ })).toBeNull();
    expect(container.querySelector('.af-embed-notice')).toBeNull();
    expect(new URL(container.querySelector('iframe')!.src).searchParams.get('controls')).toBe('false');
    // A primary stream failure switches to AniFlow at the current playback offset.
    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://cinesrc.st', source: iframe.contentWindow, data: { type: 'cinesrc:error', message: 'Source failed' },
    })));
    await waitFor(() => expect(container.querySelector('iframe')?.src).toContain('https://api.aniflow.cc/embed/movie/550'));
    expect(new URL(container.querySelector('iframe')!.src).searchParams.get('startAt')).toBe('11');
    expect(container.querySelector('.af-embed-notice')?.getAttribute('data-mode')).toBe('external');
  });

  it('plays anime via EmnexAnime HLS video and falls back to CineSrc when EmnexAnime fails', async () => {
    let failStream = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return new Response(JSON.stringify({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        }), { status: 200 });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        return new Response(JSON.stringify({ source: { id: 113415, episode: 1 }, emnex: true }), { status: 200 });
      }
      if (url.startsWith('/api/anime/stream/113415/1')) {
        if (failStream) return new Response(JSON.stringify({ error: 'Unavailable' }), { status: 502 });
        return new Response(JSON.stringify({
          provider: 'HD-2',
          type: 'sub',
          hls: 'https://api.emnexanime.site/hls?u=test',
          subtitles: [{ lang: 'English', url: 'https://api.emnexanime.site/sub?u=en', default: true }],
          intro: { start: 10, end: 90 },
          outro: { start: 1325, end: 1414 },
        }), { status: 200 });
      }
      if (url === 'https://api.emnexanime.site/sub?u=en') {
        return new Response('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello', { status: 200 });
      }
      if (url === '/api/tv/95479/season/1') {
        return new Response(JSON.stringify({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' },
            { season_number: 1, episode_number: 2, name: 'For Myself', air_date: '2020-10-10' },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ segments: [] }), { status: 200 });
    });

    const route = parsePlayerRoute('tv/95479/s1e1')!;
    const { container, unmount } = render(<PlayerPage route={route} controls={makeControls()} />);

    await waitFor(() => {
      expect(container.querySelector('video')).not.toBeNull();
      expect(screen.queryByRole('button', { name: /Use CineSrc|Use EmnexAnime/ })).toBeNull();
    });
    expect(container.querySelector('iframe')).toBeNull();
    const nativeVideo = container.querySelector('video')!;
    Object.defineProperty(nativeVideo, 'duration', { configurable: true, value: 1414 });
    Object.defineProperty(nativeVideo, 'currentTime', { configurable: true, value: 1.5 });
    fireEvent.timeUpdate(nativeVideo);
    await waitFor(() => expect(container.querySelector('.af-player-caption')?.textContent).toBe('Hello'));
    unmount();

    // When EmnexAnime stream resolution fails, automatically falls back to CineSrc iframe
    failStream = true;
    const { container: fallbackContainer } = render(<PlayerPage route={route} controls={makeControls()} />);
    const cineFrame = await waitFor(() => {
      const node = fallbackContainer.querySelector('iframe');
      expect(node?.src).toContain('https://cinesrc.st/embed/tv/95479');
      return node!;
    });
    expect(cineFrame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-presentation');
    act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://cinesrc.st', source: cineFrame.contentWindow, data: { type: 'cinesrc:error' },
    })));
    await waitFor(() => expect(fallbackContainer.querySelector('iframe')?.src).toContain('https://api.aniflow.cc/embed/ani/113415/1/sub'));
  });

  it('preserves the watch stage element across episode switches on the same TV show', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return new Response(JSON.stringify({
          id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        }), { status: 200 });
      }
      if (url === '/api/tv/1396/season/1') {
        return new Response(JSON.stringify({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2008-01-20', still_path: '/ep1.jpg' },
            { season_number: 1, episode_number: 2, name: 'Cat\'s in the Bag', air_date: '2008-01-27', still_path: '/ep2.jpg' },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ segments: [] }), { status: 200 });
    });

    const ep1 = parsePlayerRoute('tv/1396/s1e1')!;
    const ep2 = parsePlayerRoute('tv/1396/s1e2')!;
    expect(playerTitleKey(ep1)).toBe(playerTitleKey(ep2));

    const controls = makeControls();
    const { container, rerender } = render(<PlayerPage route={ep1} controls={controls} />);
    const stage1 = await waitFor(() => {
      const node = container.querySelector('.af-watch-stage');
      expect(node).not.toBeNull();
      return node!;
    });

    rerender(<PlayerPage route={ep2} controls={controls} />);
    await waitFor(() => {
      const iframe = container.querySelector('iframe');
      expect(iframe?.src).toContain('e=2');
    });
    // Same .af-watch-stage DOM node stays mounted so browser fullscreen is never exited
    expect(container.querySelector('.af-watch-stage')).toBe(stage1);
  });

  it('initializes fullscreen as false, supports EmnexAnime video, and supports Theatre mode & Episodes drawer', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return new Response(JSON.stringify({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        }), { status: 200 });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        return new Response(JSON.stringify({ source: { id: 113415, episode: 1 }, emnex: true }), { status: 200 });
      }
      if (url.startsWith('/api/anime/stream/113415/1')) {
        return new Response(JSON.stringify({
          provider: 'HD-1',
          type: 'sub',
          hls: 'https://api.emnexanime.site/hls?u=test',
          subtitles: [],
          intro: null,
          outro: null,
        }), { status: 200 });
      }
      if (url === '/api/tv/95479/season/1') {
        return new Response(JSON.stringify({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' },
            { season_number: 1, episode_number: 2, name: 'For Myself', air_date: '2020-10-10' },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ segments: [] }), { status: 200 });
    });

    const route = parsePlayerRoute('tv/95479/s1e1')!;
    const { container } = render(<PlayerPage route={route} controls={makeControls()} />);

    await waitFor(() => {
      expect(container.querySelector('video')).not.toBeNull();
      expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith('/api/anime/stream/113415/1'))).toBe(true);
    });
    await act(async () => {});

    // Theatre mode toggle in persistent topbar
    const theatreBtn = screen.getAllByRole('button', { name: /Theatre/i })[0];
    fireEvent.click(theatreBtn);
    expect(container.querySelector('.af-player-page')?.classList.contains('is-theatre')).toBe(true);

    // Slide-over Episodes drawer opens inside stage
    const episodesBtn = screen.getAllByRole('button', { name: /Episodes/i })[0];
    fireEvent.click(episodesBtn);
    expect(container.querySelector('.af-player-drawer')).not.toBeNull();
  });

  it('starts fullscreen button as Fullscreen (never Exit fullscreen) on mount', async () => {
    Object.defineProperty(document, 'fullscreenEnabled', { value: true, configurable: true });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/movie/550/playback' || url === '/api/movie/550') {
        return new Response(JSON.stringify({
          id: 550, title: 'Fight Club', runtime: 139, original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ segments: [] }), { status: 200 });
    });

    const route = parsePlayerRoute('movie/550/watch')!;
    render(<PlayerPage route={route} controls={makeControls()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Fullscreen' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Exit fullscreen' })).toBeNull();
  });

  it('portals mobile player settings and episodes as bottom sheets outside .af-video-box on narrow viewports', async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('max-width: 720px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
          return new Response(JSON.stringify({
            id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
            seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
          }), { status: 200 });
        }
        if (url === '/api/tv/1396/season/1') {
          return new Response(JSON.stringify({
            episodes: [
              { season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2008-01-20' },
              { season_number: 1, episode_number: 2, name: 'Cat\'s in the Bag', air_date: '2008-01-27' },
            ],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ segments: [] }), { status: 200 });
      });

      const route = parsePlayerRoute('tv/1396/s1e1')!;
      const { container } = render(<PlayerPage route={route} controls={makeControls()} />);
      await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
      const videoBox = container.querySelector('.af-video-box')!;

      // Episodes drawer opens as a portaled bottom sheet outside .af-video-box
      const topbarEpisodesBtn = container.querySelector<HTMLButtonElement>('.af-player-topbar .af-topbar-btn')!;
      fireEvent.click(topbarEpisodesBtn);
      const episodesSheet = await waitFor(() => {
        const node = document.querySelector('.af-episodes-sheet.af-mobile-sheet');
        expect(node).not.toBeNull();
        return node!;
      });
      expect(videoBox.contains(episodesSheet)).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Close episodes' }));

      // Playback settings opens as a portaled bottom sheet outside .af-video-box
      fireEvent.click(screen.getByRole('button', { name: 'Playback settings' }));
      const settingsSheet = await waitFor(() => {
        const node = document.querySelector('.af-player-sheet.af-mobile-sheet');
        expect(node).not.toBeNull();
        return node!;
      });
      expect(videoBox.contains(settingsSheet)).toBe(false);
      expect(screen.getByText('Speed')).toBeTruthy();
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: originalMatchMedia });
    }
  });

  it('uses EmnexAnime, dub selector and audio-specific skips for English-language Cyberpunk', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const requested: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/105248/playback' || url === '/api/tv/105248') return Response.json({
        id: 105248, name: 'Cyberpunk: Edgerunners', original_language: 'en', origin_country: ['JP', 'PL', 'US'],
        genres: [{ id: 16, name: 'Animation' }], seasons: [{ season_number: 1, episode_count: 10 }],
      });
      if (url.startsWith('/api/anime/tv/105248')) return Response.json({ source: { id: 120377, episode: 2, idType: 'anilist' }, emnex: true });
      if (url.startsWith('/api/anime/stream/120377/2')) {
        const type = new URL(url, 'http://localhost').searchParams.get('type') || 'sub';
        requested.push(type);
        return Response.json({
          provider: 'HD-1', type, hls: `https://api.emnexanime.site/hls?u=cyberpunk-${type}`, subtitles: [],
          intro: type === 'dub' ? { start: 70, end: 160 } : { start: 76, end: 165 },
          outro: type === 'dub' ? null : { start: 1354, end: 1534 },
          servers: [{ provider: 'HD-1', type: 'sub' }, { provider: 'HD-1', type: 'dub' }],
          availableTypes: { sub: true, dub: true },
        });
      }
      if (url === '/api/tv/105248/season/1') return Response.json({ episodes: [{ season_number: 1, episode_number: 2, name: 'Like A Boy', air_date: '2022-09-13' }] });
      return Response.json({ segments: [] });
    });
    const controls = makeControls();
    controls.library.preferences.intro = false;
    controls.library.preferences.audioLanguage = 'Japanese';
    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/105248/s1e2')!} controls={controls} />);
    const video = await waitFor(() => {
      const node = container.querySelector('video');
      expect(node?.src).toContain('cyberpunk-sub');
      return node!;
    });
    expect(container.querySelector('iframe')).toBeNull();
    expect(document.querySelector('link[data-video-preconnect]')).toBeNull();
    let currentTime = 76;
    Object.defineProperty(video, 'duration', { configurable: true, value: 1534 });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => currentTime, set: (value: number) => { currentTime = value; } });
    fireEvent.loadedMetadata(video);
    fireEvent.timeUpdate(video);
    await waitFor(() => expect(screen.getByRole('button', { name: /Skip intro/i })).toBeTruthy());
    expect(screen.getByRole('slider', { name: 'Seek' }).getAttribute('aria-valuetext')).toContain('Intro');
    expect(container.querySelector('.af-player-marker[data-kind="intro"][data-active]')?.textContent).toBe('Intro');
    fireEvent.click(screen.getByRole('button', { name: 'Dub' }));
    await waitFor(() => expect(video.src).toContain('cyberpunk-dub'));
    fireEvent.loadedMetadata(video);
    currentTime = 72;
    fireEvent.timeUpdate(video);
    fireEvent.click(await screen.findByRole('button', { name: /Skip intro/i }));
    expect(currentTime).toBe(160);
    expect(requested).toContain('sub');
    expect(requested).toContain('dub');
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('persists Dub across episodes, disables unavailable Dub, and preserves fullscreen stage on next episode', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const requestedStreams: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return new Response(JSON.stringify({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        }), { status: 200 });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        const ep = new URL(url, 'http://localhost').searchParams.get('e') || '1';
        return new Response(JSON.stringify({ source: { id: 113415, episode: Number(ep), idType: 'anilist' }, emnex: true }), { status: 200 });
      }
      if (url.startsWith('/api/anime/stream/113415/')) {
        requestedStreams.push(url);
        const isEp2 = url.includes('/113415/2');
        const wantDub = url.includes('type=dub');
        if (isEp2) {
          // Simulate E2 having Sub only -> server returns sub + fallbackFrom: 'dub' + availableTypes.dub = false
          return new Response(JSON.stringify({
            provider: 'HD-1',
            type: 'sub',
            hls: 'https://api.emnexanime.site/hls?u=ep2sub',
            subtitles: [],
            intro: null,
            outro: null,
            servers: [{ provider: 'HD-1', type: 'sub' }, { provider: 'HD-2', type: 'sub' }],
            availableTypes: { sub: true, dub: false },
            fallbackFrom: wantDub ? 'dub' : undefined,
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          provider: 'HD-1',
          type: wantDub ? 'dub' : 'sub',
          hls: `https://api.emnexanime.site/hls?u=ep1${wantDub ? 'dub' : 'sub'}`,
          subtitles: [],
          intro: null,
          outro: null,
          servers: [{ provider: 'HD-1', type: 'sub' }, { provider: 'HD-1', type: 'dub' }],
          availableTypes: { sub: true, dub: true },
        }), { status: 200 });
      }
      if (url === '/api/tv/95479/season/1') {
        return new Response(JSON.stringify({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' },
            { season_number: 1, episode_number: 2, name: 'For Myself', air_date: '2020-10-10' },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ segments: [] }), { status: 200 });
    });

    const ep1 = parsePlayerRoute('tv/95479/s1e1')!;
    const ep2 = parsePlayerRoute('tv/95479/s1e2')!;
    const controls = makeControls();
    const { container, rerender } = render(<PlayerPage route={ep1} controls={controls} />);

    await waitFor(() => expect(requestedStreams.some(u => u.includes('/113415/1') && u.includes('type=sub'))).toBe(true));

    // Select Dub in E1
    fireEvent.click(screen.getByRole('button', { name: 'Dub' }));
    await waitFor(() => expect(requestedStreams.some(u => u.includes('/113415/1') && u.includes('type=dub'))).toBe(true));

    // Simulate active fullscreen on .af-watch-stage before advancing to E2
    const stage = container.querySelector('.af-watch-stage')!;
    const origFsEl = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    Object.defineProperty(document, 'fullscreenElement', { value: stage, configurable: true });
    try {
      act(() => { document.dispatchEvent(new Event('fullscreenchange')); });
      rerender(<PlayerPage route={ep2} controls={controls} />);
      // E2 must carry over Dub preference and request type=dub
      await waitFor(() => expect(requestedStreams.some(u => u.includes('/113415/2') && u.includes('type=dub'))).toBe(true));
      // E2 is Sub-only -> displays fallback notice and disables Dub (N/A)
      await waitFor(() => expect(screen.getByText(/Dub unavailable for this episode/i)).toBeTruthy());
      const dubBtn = screen.getByRole('button', { name: /Dub \(N\/A\)/i }) as HTMLButtonElement;
      expect(dubBtn.disabled).toBe(true);
      // Switching to another server after Dub->Sub fallback must request type=sub, not type=dub
      fireEvent.click(screen.getByRole('button', { name: 'HD-2' }));
      await waitFor(() => expect(requestedStreams.some(u => u.includes('/113415/2') && u.includes('provider=HD-2') && u.includes('type=sub'))).toBe(true));
      // Same stage stays mounted and fullscreen state carries over into E2
      expect(container.querySelector('.af-watch-stage')).toBe(stage);
      expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeTruthy();
    } finally {
      if (origFsEl) Object.defineProperty(document, 'fullscreenElement', origFsEl);
      else Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
    }
  });

  it('marks Forced and SDH subtitle tracks in the menu and lets users filter to Forced tracks', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/movie/273481/playback' || url === '/api/movie/273481') {
        return new Response(JSON.stringify({
          id: 273481, title: 'Sicario', runtime: 121, original_language: 'en', imdb_id: 'tt3397884',
          genres: [{ id: 80, name: 'Crime' }],
        }), { status: 200 });
      }
      if (url.startsWith('https://opensubtitles-v3.strem.io/subtitles/movie/tt3397884.json')) {
        return new Response(JSON.stringify({
          subtitles: [
            {
              id: '1',
              url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1001',
              lang: 'eng',
              subtitleFileName: 'Sicario.2015.BluRay.SPARKS.srt',
              movieReleaseName: 'Sicario.2015.BluRay.SPARKS',
            },
            {
              id: '2',
              url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1002',
              lang: 'eng',
              subtitleFileName: 'Sicario.2015.BluRay.SPARKS.HI.srt',
              movieReleaseName: 'Sicario.2015.BluRay.SPARKS.HI',
            },
            {
              id: '3',
              url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1003',
              lang: 'eng',
              subtitleFileName: 'Sicario.2015.Non English Parts Only.srt',
              movieReleaseName: 'Sicario.2015 (Foreign parts only)',
            },
          ],
        }), { status: 200 });
      }
      if (url.startsWith('https://subs.bright67.online/search')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ segments: [] }), { status: 200 });
    });

    const route = parsePlayerRoute('movie/273481/watch')!;
    const { container } = render(<PlayerPage route={route} controls={makeControls()} />);
    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());

    const subDetails = container.querySelector<HTMLDetailsElement>('.af-player-subtitles')!;
    subDetails.open = true;
    fireEvent(subDetails, new Event('toggle'));

    await waitFor(() => expect(screen.getByRole('button', { name: 'English · Track 3 Forced' })).toBeTruthy());
    expect(screen.getByTitle('Sicario.2015 (Foreign parts only)')).toBeTruthy();
    expect(screen.getByText('Forced')).toBeTruthy();
    expect(screen.getByText('SDH')).toBeTruthy();

    // Filter down to Forced tracks only
    fireEvent.click(screen.getByRole('button', { name: 'Forced (1)' }));
    expect(screen.queryByRole('button', { name: 'English · Track 1' })).toBeNull();
    expect(screen.getByRole('button', { name: 'English · Track 3 Forced' })).toBeTruthy();
  });

  it('waits a short buffer after the intro starts before auto-skipping while keeping manual Skip available', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return Response.json({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        return Response.json({ source: { id: 113415, episode: 1 }, emnex: true });
      }
      if (url.startsWith('/api/anime/stream/113415/1')) {
        return Response.json({
          provider: 'HD-1',
          type: 'sub',
          hls: 'https://api.emnexanime.site/hls?u=test',
          subtitles: [],
          intro: { start: 85, end: 175 },
          outro: null,
        });
      }
      if (url === '/api/tv/95479/season/1') {
        return Response.json({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' },
            { season_number: 1, episode_number: 2, name: 'For Myself', air_date: '2020-10-10' },
          ],
        });
      }
      return Response.json({ segments: [] });
    });

    const route = parsePlayerRoute('tv/95479/s1e1')!;
    const { container } = render(<PlayerPage route={route} controls={makeControls()} />);
    const video = await waitFor(() => {
      const node = container.querySelector('video');
      expect(node).not.toBeNull();
      return node!;
    });

    let currentTime = 84;
    Object.defineProperty(video, 'duration', { configurable: true, value: 1440 });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value; },
    });

    fireEvent.loadedMetadata(video);
    await act(async () => {});

    // Entering intro at 85s and 86.9s shows Skip intro without auto-skipping yet
    currentTime = 85;
    fireEvent.timeUpdate(video);
    await waitFor(() => expect(screen.getByRole('button', { name: /Skip intro/i })).toBeTruthy());
    expect(currentTime).toBe(85);

    currentTime = 86.9;
    fireEvent.timeUpdate(video);
    expect(currentTime).toBe(86.9);

    // Reaching the 2-second buffer triggers auto-skip to segment end with Undo
    currentTime = 87;
    fireEvent.timeUpdate(video);
    await waitFor(() => expect(currentTime).toBe(175));
    expect(screen.getByText(/Skipped intro/i)).toBeTruthy();
  });

  it('uses Load more and episode search instead of range pagination in the player episode list', async () => {
    const episodes = Array.from({ length: 60 }, (_, index) => {
      const number = index + 1;
      return {
        season_number: 1,
        episode_number: number,
        name: number === 55 ? 'The Man Named Fanzell' : `Clover Ep ${number}`,
        air_date: '2019-01-01',
      };
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (/^\/api\/tv\/73223(?:\/playback)?$/.test(url)) {
        return Response.json({
          id: 73223,
          name: 'Black Clover',
          original_language: 'ja',
          genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 60 }],
        });
      }
      if (url === '/api/tv/73223/season/1') return Response.json({ episodes });
      return Response.json({ results: [], segments: [], source: null });
    });

    const route = parsePlayerRoute('tv/73223/s1e1')!;
    const { container } = render(<PlayerPage route={route} controls={makeControls()} />);

    await waitFor(() => expect(screen.getByRole('link', { name: 'Clover Ep 1' })).toBeTruthy());
    expect(screen.queryByRole('combobox', { name: 'Episode range' })).toBeNull();
    expect(container.querySelectorAll('.af-episode-grid .af-episode')).toHaveLength(24);

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(container.querySelectorAll('.af-episode-grid .af-episode')).toHaveLength(48);
    expect(screen.getByRole('link', { name: 'Clover Ep 25' })).toBeTruthy();

    const searchInput = screen.getByRole('searchbox', { name: 'Search episodes' });
    fireEvent.change(searchInput, { target: { value: 'fanzell' } });
    expect(screen.getByRole('link', { name: 'The Man Named Fanzell' })).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: '55' } });
    expect(screen.getByRole('link', { name: 'The Man Named Fanzell' })).toBeTruthy();
  });

  it('auto-falls back to CineSrc when Emnex servers fail across playback and stream fetch', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const requestedProviders: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return Response.json({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        return Response.json({ source: { id: 113415, episode: 1 }, emnex: true });
      }
      if (url.startsWith('/api/anime/stream/113415/1')) {
        const provider = new URL(url, 'http://localhost').searchParams.get('provider') || '';
        requestedProviders.push(provider);
        if (provider === 'HD-2') {
          return Response.json({ error: 'Server 2 unavailable' }, { status: 502 });
        }
        return Response.json({
          provider: 'HD-1',
          type: 'sub',
          hls: 'https://api.emnexanime.site/hls?u=broken-hd1',
          subtitles: [],
          intro: null,
          outro: null,
          servers: [{ provider: 'HD-1', type: 'sub' }, { provider: 'HD-2', type: 'sub' }],
          availableTypes: { sub: true, dub: false },
        });
      }
      if (url === '/api/tv/95479/season/1') {
        return Response.json({
          episodes: [{ season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' }],
        });
      }
      return Response.json({ segments: [] });
    });

    const route = parsePlayerRoute('tv/95479/s1e1')!;
    const { container } = render(<PlayerPage route={route} controls={makeControls()} />);

    const video = await waitFor(() => {
      const node = container.querySelector('video');
      expect(node?.src).toContain('broken-hd1');
      return node!;
    });

    // Server 1 fails playback -> tries Server 2 -> Server 2 returns 502 -> falls back to CineSrc
    fireEvent.error(video);
    await waitFor(() => {
      const iframe = container.querySelector('iframe');
      expect(iframe?.src).toContain('https://cinesrc.st/embed/tv/95479');
    });
    expect(requestedProviders).toEqual(['', 'HD-2']);
  });

  it('auto-falls back to CineSrc when Emnex HLS stalls during startup', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return Response.json({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 1 }],
        });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        return Response.json({ source: { id: 113415, episode: 1 }, emnex: true });
      }
      if (url.startsWith('/api/anime/stream/113415/1')) {
        return Response.json({
          provider: 'HD-1',
          type: 'sub',
          hls: 'https://api.emnexanime.site/hls?u=stalled',
          subtitles: [],
          intro: null,
          outro: null,
          servers: [{ provider: 'HD-1', type: 'sub' }],
          availableTypes: { sub: true, dub: false },
        });
      }
      if (url === '/api/tv/95479/season/1') {
        return Response.json({
          episodes: [{ season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' }],
        });
      }
      return Response.json({ segments: [] });
    });

    vi.useFakeTimers();
    const route = parsePlayerRoute('tv/95479/s1e1')!;
    const { container } = render(<PlayerPage route={route} controls={makeControls()} />);

    // Flush initial async fetches + dynamic import('hls.js')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(container.querySelector('video')?.src).toContain('stalled');
    expect(container.querySelector('iframe')).toBeNull();

    // Advance past the 12s startup watchdog without loadeddata/canplay/playing
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(container.querySelector('iframe')?.src).toContain('https://cinesrc.st/embed/tv/95479');
  });

  it('auto-falls back to CineSrc immediately on fatal hls.js manifestLoadError', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const { default: Hls } = await import('hls.js');
    const handlers = new Map<string, (...args: unknown[]) => void>();
    vi.spyOn(Hls, 'isSupported').mockReturnValue(true);
    const startLoadSpy = vi.spyOn(Hls.prototype, 'startLoad').mockImplementation(() => {});
    vi.spyOn(Hls.prototype, 'loadSource').mockImplementation(() => {});
    vi.spyOn(Hls.prototype, 'attachMedia').mockImplementation(() => {});
    vi.spyOn(Hls.prototype, 'destroy').mockImplementation(() => {});
    vi.spyOn(Hls.prototype, 'on').mockImplementation(function (this: InstanceType<typeof Hls>, event: string, cb: (...args: unknown[]) => void) {
      handlers.set(event, cb);
      return this;
    } as never);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return Response.json({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 1 }],
        });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        return Response.json({ source: { id: 113415, episode: 1 }, emnex: true });
      }
      if (url.startsWith('/api/anime/stream/113415/1')) {
        return Response.json({
          provider: 'HD-1',
          type: 'sub',
          hls: 'https://api.emnexanime.site/hls?u=bad-manifest',
          subtitles: [],
          intro: null,
          outro: null,
          servers: [{ provider: 'HD-1', type: 'sub' }],
          availableTypes: { sub: true, dub: false },
        });
      }
      if (url === '/api/tv/95479/season/1') {
        return Response.json({
          episodes: [{ season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' }],
        });
      }
      return Response.json({ segments: [] });
    });

    const route = parsePlayerRoute('tv/95479/s1e1')!;
    const { container } = render(<PlayerPage route={route} controls={makeControls()} />);

    await waitFor(() => expect(handlers.has(Hls.Events.ERROR)).toBe(true));
    act(() => {
      handlers.get(Hls.Events.ERROR)?.(Hls.Events.ERROR, {
        fatal: true,
        type: Hls.ErrorTypes.NETWORK_ERROR,
        details: Hls.ErrorDetails.MANIFEST_LOAD_ERROR,
      });
    });

    await waitFor(() => {
      expect(container.querySelector('iframe')?.src).toContain('https://cinesrc.st/embed/tv/95479');
    });
    // Must not call startLoad() on a fatal manifest load error (which is a no-op in hls.js)
    expect(startLoadSpy).not.toHaveBeenCalled();
  });

  it('auto-switches from BingeAPI back around through CineSrc and AniFlow on subsequent episodes', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/status') return Response.json({ providers: { binge: true } });
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return Response.json({
          id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        });
      }
      if (url === '/api/tv/1396/season/1') {
        return Response.json({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2008-01-20' },
            { season_number: 1, episode_number: 2, name: 'Cat\'s in the Bag', air_date: '2008-01-27' },
          ],
        });
      }
      return Response.json({ segments: [] });
    });

    const controls = makeControls();
    const ep1 = parsePlayerRoute('tv/1396/s1e1')!;
    const ep2 = parsePlayerRoute('tv/1396/s1e2')!;
    const { container, rerender } = render(<PlayerPage route={ep1} controls={controls} />);

    // Ep 1: CineSrc errors -> AniFlow errors -> BingeAPI plays and becomes remembered working provider
    const cine1 = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('cinesrc.st');
      return node!;
    });
    act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://cinesrc.st', source: cine1.contentWindow, data: { type: 'cinesrc:error' },
    })));
    await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('api.aniflow.cc');
      return node!;
    });
    failAniFlowServers(container);
    const binge1 = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('bingeapi.st/embed/tv/1396/1/1');
      return node!;
    });
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://bingeapi.st', source: binge1.contentWindow,
        data: { source: 'bingeapi_player', event: 'duration', info: 2800 },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://bingeapi.st', source: binge1.contentWindow,
        data: { source: 'bingeapi_player', event: 'play', info: null },
      }));
    });

    // Ep 2 starts on BingeAPI -> BingeAPI errors mid-playback -> wraps around to CineSrc at timestamp -> CineSrc errors -> AniFlow
    rerender(<PlayerPage route={ep2} controls={controls} />);
    const binge2 = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('bingeapi.st/embed/tv/1396/1/2');
      return node!;
    });
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://bingeapi.st', source: binge2.contentWindow,
        data: { source: 'bingeapi_player', event: 'duration', info: 2800 },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://bingeapi.st', source: binge2.contentWindow,
        data: { source: 'bingeapi_player', event: 'time', info: 420 },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://bingeapi.st', source: binge2.contentWindow,
        data: { source: 'bingeapi_player', event: 'error', info: 'broken' },
      }));
    });
    const cine2 = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('cinesrc.st/embed/tv/1396');
      expect(node?.src).toContain('e=2');
      expect(node?.src).toContain('t=420');
      return node!;
    });
    act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://cinesrc.st', source: cine2.contentWindow, data: { type: 'cinesrc:error' },
    })));
    await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('api.aniflow.cc/embed/tv/1396/1/2');
      expect(node?.src).toContain('startAt=420');
      return node!;
    });
    // Final failure on AniFlow stops without looping back to BingeAPI
    failAniFlowServers(container);
    await waitFor(() => {
      expect(container.querySelector('iframe')).toBeNull();
      expect(screen.getByText(/Playback unavailable/)).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: /Reload|Switch to|Try fallback/ })).toBeNull();
  });

  it('auto-switches away from EmnexAnime when HLS is unsupported in the browser', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return Response.json({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 1 }],
        });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        return Response.json({ source: { id: 113415, episode: 1 }, emnex: true });
      }
      if (url.startsWith('/api/anime/stream/113415/1')) {
        return Response.json({
          provider: 'HD-1', type: 'sub', hls: 'https://api.emnexanime.site/hls?u=test',
          subtitles: [], intro: null, outro: null,
        });
      }
      if (url === '/api/tv/95479/season/1') {
        return Response.json({
          episodes: [{ season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' }],
        });
      }
      return Response.json({ segments: [] });
    });

    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/95479/s1e1')!} controls={makeControls()} />);
    await waitFor(() => {
      expect(container.querySelector('iframe')?.src).toContain('https://cinesrc.st/embed/tv/95479');
    });
  });

  it('auto-switches Archive editions from direct stream to relay on error without manual buttons', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ segments: [] }));

    const { container } = render(<PlayerPage route={parsePlayerRoute('edition/night/watch')!} controls={makeControls()} />);
    const video = await waitFor(() => {
      const node = container.querySelector('video');
      expect(node?.src).toContain('archive.org');
      return node!;
    });

    // Direct stream fails -> automatically switches to relay /stream/...
    fireEvent.error(video);
    await waitFor(() => {
      expect(container.querySelector('video')?.getAttribute('src')).toBe('/stream/night');
    });
    expect(screen.queryByRole('button', { name: /Try relay stream|Retry/ })).toBeNull();

    // Relay stream also fails -> shows error state without manual retry/relay buttons
    fireEvent.error(container.querySelector('video')!);
    await waitFor(() => expect(screen.getByText('The video could not load.')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Try relay stream|Retry/ })).toBeNull();
  });

  it('computes eligible providers, clamps invalid initial providers, and cycles without repeating', () => {
    const animeRegular = eligibleEmbedProviders({ animeEligible: true, mediaType: 'tv', season: 1 });
    expect(animeRegular).toEqual(['emnex', 'cinesrc', 'aniflow', 'binge']);
    const animeSpecial = eligibleEmbedProviders({ animeEligible: true, mediaType: 'tv', season: 0 });
    expect(animeSpecial).toEqual(['emnex', 'cinesrc', 'aniflow']);
    const movie = eligibleEmbedProviders({ animeEligible: false, mediaType: 'movie' });
    expect(movie).toEqual(['cinesrc', 'aniflow', 'binge']);

    expect(pickInitialProvider('binge', animeSpecial)).toBe('emnex');
    expect(pickInitialProvider('emnex', movie)).toBe('cinesrc');
    expect(pickInitialProvider('aniflow', movie)).toBe('aniflow');

    const failed = new Set<'emnex' | 'cinesrc' | 'aniflow' | 'binge'>(['binge']);
    expect(nextUntriedProvider('binge', failed, animeRegular)).toBe('emnex');
    failed.add('emnex');
    expect(nextUntriedProvider('emnex', failed, animeRegular)).toBe('cinesrc');
    failed.add('cinesrc');
    expect(nextUntriedProvider('cinesrc', failed, animeRegular)).toBe('aniflow');
    failed.add('aniflow');
    expect(nextUntriedProvider('aniflow', failed, animeRegular)).toBeNull();
  });

  it('preserves watched coverage across mid-episode failover and marks episode complete on AniFlow and BingeAPI', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/status') return Response.json({ providers: { binge: true } });
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return Response.json({
          id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        });
      }
      if (url === '/api/tv/1396/season/1') {
        return Response.json({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2008-01-20' },
            { season_number: 1, episode_number: 2, name: 'Cat\'s in the Bag', air_date: '2008-01-27' },
          ],
        });
      }
      return Response.json({ segments: [] });
    });

    vi.useFakeTimers();
    const controls = makeControls();
    const { container, unmount } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e1')!} controls={controls} />);
    await act(async () => {});
    const cineFrame = container.querySelector('iframe')!;
    expect(cineFrame.src).toContain('cinesrc.st');

    // Watch first half (0 -> 500s of 1000s episode) on CineSrc
    const cineMsg = (type: string, currentTime = 0) => act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://cinesrc.st', source: cineFrame.contentWindow,
      data: { type: `cinesrc:${type}`, currentTime, duration: 1000 },
    })));
    cineMsg('loadedmetadata', 0);
    cineMsg('play', 0);
    for (let t = 0; t <= 500; t += 10) {
      cineMsg('timeupdate', t);
      act(() => vi.advanceTimersByTime(10_000));
    }

    // CineSrc fails mid-episode -> auto-switches to AniFlow
    await act(async () => { cineMsg('error', 500); });
    const aniFrame = container.querySelector('iframe')!;
    expect(aniFrame.src).toContain('api.aniflow.cc/embed/tv/1396/1/1');

    // Watch second half (500 -> 960s) on AniFlow and emit ended without timestamps
    const aniMsg = (data: Record<string, unknown>) => act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://api.aniflow.cc', source: aniFrame.contentWindow,
      data: { type: 'PLAYER_EVENT', data },
    })));
    for (let t = 500; t <= 960; t += 10) {
      aniMsg({ type: 'progress', currentTime: t, duration: 1000, paused: false });
      act(() => vi.advanceTimersByTime(10_000));
    }
    expect(controls.toggleWatched).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'tv-1396' }),
      'tv-1396/cinesrc-s1e1',
      { force: true, skipConfirm: true },
    );
    unmount();

    // Now test full episode completion on BingeAPI when it emits advancing time events without an explicit play event
    const bingeControls = makeControls();
    const { container: bingeContainer } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e2')!} controls={bingeControls} />);
    await act(async () => {});
    const cine2 = bingeContainer.querySelector('iframe')!;
    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://cinesrc.st', source: cine2.contentWindow, data: { type: 'cinesrc:error' },
    })));
    failAniFlowServers(bingeContainer);
    await act(async () => {});
    const bingeFrame = bingeContainer.querySelector('iframe')!;
    expect(bingeFrame.src).toContain('bingeapi.st/embed/tv/1396/1/2');
    const bingeMsg = (event: string, info: unknown = null) => act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://bingeapi.st', source: bingeFrame.contentWindow,
      data: { source: 'bingeapi_player', event, info },
    })));
    bingeMsg('duration', 1000);
    for (let t = 0; t <= 950; t += 10) {
      bingeMsg('time', t);
      act(() => vi.advanceTimersByTime(10_000));
    }
    bingeMsg('ended');
    expect(bingeControls.toggleWatched).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'tv-1396' }),
      'tv-1396/cinesrc-s1e2',
      { force: true, skipConfirm: true },
    );
  });

  it('shows the Up next countdown immediately after auto-skipping credits with a short post-credits preview', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return Response.json({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        return Response.json({ source: { id: 113415, episode: 1, idType: 'anilist' }, emnex: true });
      }
      if (url.startsWith('/api/anime/stream/113415/1')) {
        return Response.json({
          provider: 'HD-1', type: 'sub', hls: 'https://api.emnexanime.site/hls?u=ep1', subtitles: [],
          intro: null, outro: { start: 1335, end: 1425 },
          servers: [{ provider: 'HD-1', type: 'sub' }], availableTypes: { sub: true, dub: false },
        });
      }
      if (url === '/api/tv/95479/season/1') {
        return Response.json({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' },
            { season_number: 1, episode_number: 2, name: 'For Myself', air_date: '2020-10-10' },
          ],
        });
      }
      return Response.json({ segments: [] });
    });

    const controls = makeControls();
    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/95479/s1e1')!} controls={controls} />);
    const video = await waitFor(() => {
      const node = container.querySelector('video');
      expect(node?.src).toContain('hls?u=ep1');
      return node!;
    });

    let currentTime = 1336;
    Object.defineProperty(video, 'duration', { configurable: true, value: 1440 });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => currentTime, set: (v: number) => { currentTime = v; } });
    fireEvent.loadedMetadata(video);
    fireEvent.timeUpdate(video);

    await waitFor(() => expect(currentTime).toBe(1425));
    fireEvent.timeUpdate(video);
    await waitFor(() => expect(screen.getByRole('region', { name: 'Next episode' })).toBeTruthy());
    expect(screen.getByText(/Up next · S1 E2/i)).toBeTruthy();
  });

  it('keeps credits active and shows Up next even when HLS duration shrinks slightly below outro end', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/95479/playback' || url === '/api/tv/95479') {
        return Response.json({
          id: 95479, name: 'Jujutsu Kaisen', original_language: 'ja', genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        });
      }
      if (url.startsWith('/api/anime/tv/95479')) {
        return Response.json({ source: { id: 113415, episode: 1, idType: 'anilist' }, emnex: true });
      }
      if (url.startsWith('/api/anime/stream/113415/1')) {
        return Response.json({
          provider: 'HD-1', type: 'sub', hls: 'https://api.emnexanime.site/hls?u=ep1', subtitles: [],
          intro: null, outro: { start: 1350, end: 1440 },
          servers: [{ provider: 'HD-1', type: 'sub' }], availableTypes: { sub: true, dub: false },
        });
      }
      if (url === '/api/tv/95479/season/1') {
        return Response.json({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Ryomen Sukuna', air_date: '2020-10-03' },
            { season_number: 1, episode_number: 2, name: 'For Myself', air_date: '2020-10-10' },
          ],
        });
      }
      return Response.json({ segments: [] });
    });

    const controls = makeControls();
    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/95479/s1e1')!} controls={controls} />);
    const video = await waitFor(() => {
      const node = container.querySelector('video');
      expect(node?.src).toContain('hls?u=ep1');
      return node!;
    });

    let duration = 1440.0;
    let currentTime = 100;
    Object.defineProperty(video, 'duration', { configurable: true, get: () => duration });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => currentTime, set: (v: number) => { currentTime = v; } });
    fireEvent.loadedMetadata(video);
    fireEvent.timeUpdate(video);

    // Simulate HLS duration shrinking slightly to 1439.6s (less than outro end 1440) before entering credits
    duration = 1439.6;
    currentTime = 1355;
    fireEvent.timeUpdate(video);

    await waitFor(() => expect(screen.getByRole('region', { name: 'Next episode' })).toBeTruthy());
    expect(screen.getByText(/Up next · S1 E2/i)).toBeTruthy();
  });

  it('selects preferred HLS quality level on EmnexAnime streams', () => {
    const levels = [
      { index: 2, height: 1080 },
      { index: 1, height: 720 },
      { index: 0, height: 360 },
    ];
    expect(pickPreferredHlsLevel(levels, '')).toBe(-1);
    expect(pickPreferredHlsLevel(levels, undefined)).toBe(-1);
    expect(pickPreferredHlsLevel(levels, '720')).toBe(1);
    expect(pickPreferredHlsLevel(levels, '480')).toBe(0);
    expect(pickPreferredHlsLevel([
      { index: 1, height: 1080 },
      { index: 0, height: 720 },
    ], '480')).toBe(0);
  });

  it('persists CineSrc progress via getCurrentTime polling and flushes on visibilitychange hidden', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return Response.json({
          id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 7 }],
        });
      }
      if (url === '/api/tv/1396/season/1') {
        return Response.json({ episodes: [{ season_number: 1, episode_number: 7, name: 'No Rough Stuff', air_date: '2008-03-09' }] });
      }
      return Response.json({ segments: [] });
    });

    const controls = makeControls();
    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e7')!} controls={controls} />);
    const frame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      return node!;
    });

    vi.useFakeTimers();
    try {
      const sendResponse = (command: string, result: unknown) => act(() => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: 'https://cinesrc.st',
          source: frame.contentWindow,
          data: { type: 'cinesrc:response', command, result },
        }));
      });

      act(() => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: 'https://cinesrc.st',
          source: frame.contentWindow,
          data: { type: 'cinesrc:loadedmetadata', duration: 2800 },
        }));
      });
      // Only getCurrentTime poll responses advance (even while pausedRef started true)
      sendResponse('getCurrentTime', 1800);
      act(() => vi.advanceTimersByTime(1000));
      sendResponse('getCurrentTime', 1801);
      act(() => vi.advanceTimersByTime(3000));
      sendResponse('getCurrentTime', 1804);

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });

      expect(controls.recordProgress).toHaveBeenLastCalledWith(
        'tv-1396/cinesrc-s1e7',
        expect.objectContaining({ time: 1804, duration: 2800 }),
        { immediate: true },
      );
      act(() => vi.advanceTimersByTime(2000));
      sendResponse('getCurrentTime', 1806);
      sendResponse('getPaused', true);
      expect(controls.recordHistory).toHaveBeenCalled();
      const progressCount = vi.mocked(controls.recordProgress).mock.calls.length;
      const historyCount = vi.mocked(controls.recordHistory).mock.calls.length;
      for (let i = 0; i < 4; i++) {
        act(() => vi.advanceTimersByTime(9000));
        sendResponse('getCurrentTime', 1806);
      }
      expect(controls.recordProgress).toHaveBeenCalledTimes(progressCount + 1);
      expect(controls.recordHistory).toHaveBeenCalledTimes(historyCount);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    }
  });

  it('refreshes signed-in progress before mounting CineSrc iframe so latest cross-device timestamp applies', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return Response.json({
          id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 7 }],
        });
      }
      if (url === '/api/tv/1396/season/1') {
        return Response.json({ episodes: [{ season_number: 1, episode_number: 7, name: 'Ep 7', air_date: '2008-03-09' }] });
      }
      return Response.json({ segments: [] });
    });

    const controls = makeControls({
      account: { id: 5, username: 'viewer' },
      state: 'account',
      ready: true,
      library: {
        saved: {}, watched: {}, ratings: {}, preferences: {}, reading: {}, history: {}, notifications: {},
        progress: {
          'tv-1396/cinesrc-s1e7': {
            item: { key: 'tv-1396', id: 1396, type: 'tv', title: 'Breaking Bad' },
            episode: { season: 1, number: 7 },
            time: 600,
            duration: 2800,
            updated: 1000,
          },
        },
      },
      refresh: async () => {
        controls.library.progress['tv-1396/cinesrc-s1e7'] = {
          item: { key: 'tv-1396', id: 1396, type: 'tv', title: 'Breaking Bad' },
          episode: { season: 1, number: 7 },
          time: 1825,
          duration: 2800,
          updated: 2000,
        };
      },
    });

    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e7')!} controls={controls} />);
    const frame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(new URL(frame.src).searchParams.get('t')).toBe('1825');
  });

  it('restores synced subtitle track and timing on mount and carries series release group across episodes', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return Response.json({
          id: 1396, name: 'Breaking Bad', imdb_id: 'tt0903747', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 8 }],
        });
      }
      if (url === '/api/tv/1396/season/1') {
        return Response.json({
          episodes: [
            { season_number: 1, episode_number: 7, name: 'Ep 7', air_date: '2008-03-09' },
            { season_number: 1, episode_number: 8, name: 'Ep 8', air_date: '2008-03-16' },
          ],
        });
      }
      if (url.startsWith('https://opensubtitles-v3.strem.io/')) {
        return Response.json({
          subtitles: [
            { id: '1', url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1001', lang: 'eng', subtitleFileName: 'Breaking.Bad.S01E07.WEB-DL-GROUPA.srt' },
            { id: '2', url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1002', lang: 'eng', subtitleFileName: 'Breaking.Bad.S01E07.WEB-DL-ION10.srt' },
          ],
        });
      }
      if (url.startsWith('https://subs.bright67.online/')) return Response.json([]);
      if (url === 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1001') {
        return new Response('1\n00:00:01,000 --> 00:00:05,000\nWrong Track');
      }
      if (url === 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1002') {
        return new Response('1\n00:00:05,000 --> 00:00:10,000\nSynced ION10 Track');
      }
      return Response.json({ segments: [] });
    });

    const controls = makeControls({
      library: {
        saved: {}, watched: {}, ratings: {},
        preferences: { subtitles: true, subtitleLanguage: 'English' },
        reading: {}, history: {}, notifications: {}, progress: {},
        subtitles: {
          'tv-1396/cinesrc-s1e7': {
            url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1002',
            language: 'English',
            release: 'Breaking.Bad.S01E07.WEB-DL-ION10.srt',
            releaseGroup: 'ion10',
            provider: 'cinesrc',
            source: 'server-from-phone',
            offset: -2,
            updated: 5000,
          },
          'tv-1396': {
            language: 'English',
            releaseGroup: 'ion10',
            provider: 'cinesrc',
            source: 'server-from-phone',
            updated: 5000,
          },
        },
      },
    });

    const { container, rerender } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e7')!} controls={controls} />);
    const frame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      return node!;
    });

    // With synced offset -2s, cue at 5s..10s appears at video time 3.5s (3.5 - (-2) = 5.5)
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: frame.contentWindow,
        data: { type: 'cinesrc:timeupdate', currentTime: 3.5, duration: 2800 },
      }));
    });
    await waitFor(() => expect(container.querySelector('.af-player-caption')?.textContent).toBe('Synced ION10 Track'));

    // Switching to E8 carries over the synced series release group (ion10)
    rerender(<PlayerPage route={parsePlayerRoute('tv/1396/s1e8')!} controls={controls} />);
    await waitFor(() => expect(container.querySelector('iframe')?.src).toContain('e=8'));
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: container.querySelector('iframe')!.contentWindow,
        data: { type: 'cinesrc:timeupdate', currentTime: 6, duration: 2800 },
      }));
    });
    await waitFor(() => expect(container.querySelector('.af-player-caption')?.textContent).toBe('Synced ION10 Track'));
  });

  it('positions CineSrc Skip intro directly over the embed lane while leaving credits and native intro skips in .af-player-lower', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return Response.json({
          id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 1 }],
        });
      }
      if (url === '/api/tv/1396/season/1') {
        return Response.json({
          episodes: [{ season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2008-01-20' }],
        });
      }
      if (url.startsWith('/api/segments')) {
        return Response.json({
          segments: [
            { kind: 'intro', start: 30, end: 90, autoSkip: false },
            { kind: 'credits', start: 2600, end: 2800, autoSkip: false },
          ],
        });
      }
      return Response.json({});
    });

    const controls = makeControls();
    controls.library.preferences.intro = false;
    controls.library.preferences.credits = false;
    const { container, rerender } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e1')!} controls={controls} />);
    const frame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      return node!;
    });

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: frame.contentWindow,
        data: { type: 'cinesrc:loadedmetadata', duration: 2800 },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: frame.contentWindow,
        data: { type: 'cinesrc:timeupdate', currentTime: 40, duration: 2800 },
      }));
    });

    const introSkip = await screen.findByRole('button', { name: /Skip intro/i });
    expect(introSkip.hasAttribute('data-cinesrc-cover')).toBe(true);
    expect(introSkip.parentElement?.classList.contains('af-video-box')).toBe(true);
    expect(introSkip.closest('.af-player-lower')).toBeNull();

    // Credits segment on CineSrc remains inside .af-player-lower without data-cinesrc-cover
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: frame.contentWindow,
        data: { type: 'cinesrc:timeupdate', currentTime: 2610, duration: 2800 },
      }));
    });

    const creditsSkip = await screen.findByRole('button', { name: /Skip credits/i });
    expect(creditsSkip.hasAttribute('data-cinesrc-cover')).toBe(false);
    expect(creditsSkip.closest('.af-player-lower')).not.toBeNull();

    // Non-CineSrc native video intro remains inside .af-player-lower without data-cinesrc-cover
    rerender(<PlayerPage route={parsePlayerRoute('edition/night/watch')!} controls={controls} />);
    const video = await waitFor(() => {
      const node = container.querySelector('video');
      expect(node).not.toBeNull();
      return node!;
    });
    let currentTime = 40;
    Object.defineProperty(video, 'duration', { configurable: true, value: 300 });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => currentTime, set: (v: number) => { currentTime = v; } });
    fireEvent.loadedMetadata(video);
    fireEvent.timeUpdate(video);

    const nativeIntroSkip = await screen.findByRole('button', { name: /Skip intro/i });
    expect(nativeIntroSkip.hasAttribute('data-cinesrc-cover')).toBe(false);
    expect(nativeIntroSkip.closest('.af-player-lower')).not.toBeNull();
  });

  it('does not unpause or trigger stall failover on paused resume jump or pause-time drift polls', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return Response.json({
          id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 7 }],
        });
      }
      if (url === '/api/tv/1396/season/1') {
        return Response.json({
          episodes: [{ season_number: 1, episode_number: 7, name: 'Ep 7', air_date: '2008-03-09' }],
        });
      }
      return Response.json({ segments: [] });
    });

    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e7')!} controls={makeControls()} />);
    const frame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node).not.toBeNull();
      return node!;
    });

    vi.useFakeTimers();
    try {
      const sendMsg = (data: Record<string, unknown>) => act(() => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: 'https://cinesrc.st',
          source: frame.contentWindow,
          data,
        }));
      });

      // 1. Initial resume jump from 0 -> 1200 while paused must keep player paused and not trigger 20s stall failover
      sendMsg({ type: 'cinesrc:loadedmetadata', duration: 2800 });
      sendMsg({ type: 'cinesrc:response', command: 'getCurrentTime', result: 1200 });
      act(() => vi.advanceTimersByTime(25_000));

      const box = container.querySelector('.af-video-box')!;
      expect(box.classList.contains('is-paused')).toBe(true);
      expect(container.querySelector('iframe')?.src).toContain('cinesrc.st');

      // 2. Playing then pausing with small drift on getCurrentTime poll must stay paused and not trigger 20s stall failover
      sendMsg({ type: 'cinesrc:play' });
      sendMsg({ type: 'cinesrc:timeupdate', currentTime: 1200, duration: 2800 });
      sendMsg({ type: 'cinesrc:pause' });
      sendMsg({ type: 'cinesrc:response', command: 'getCurrentTime', result: 1200.12 });
      act(() => vi.advanceTimersByTime(25_000));

      expect(box.classList.contains('is-paused')).toBe(true);
      expect(container.querySelector('iframe')?.src).toContain('cinesrc.st');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not record progress or restore stale progress when playing an already-watched episode (canonical or legacy key)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/1396/playback' || url === '/api/tv/1396') {
        return Response.json({
          id: 1396,
          name: 'Breaking Bad',
          original_language: 'en',
          genres: [{ id: 18, name: 'Drama' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }],
        });
      }
      if (url === '/api/tv/1396/season/1') {
        return Response.json({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2008-01-20' },
            { season_number: 1, episode_number: 2, name: 'Cat in the Bag', air_date: '2008-01-27' },
          ],
        });
      }
      return Response.json({ segments: [] });
    });

    const item = { key: 'tv-1396', id: 1396, type: 'tv' as const, title: 'Breaking Bad' };

    for (const watchedKey of ['tv-1396/cinesrc-s1e1', 'tv-1396/s1e1'] as const) {
      const controls = makeControls();
      controls.library.watched[watchedKey] = { item, updated: 100 };
      controls.library.progress['tv-1396/cinesrc-s1e1'] = {
        item,
        episode: { season: 1, number: 1, title: 'Pilot' },
        time: 900,
        duration: 2800,
        updated: 200,
        ranges: [[0, 900]],
      };

      const { container, unmount } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e1')!} controls={controls} />);
      const frame = await waitFor(() => {
        const node = container.querySelector('iframe');
        expect(node).not.toBeNull();
        return node!;
      });

      // Must NOT restore stale resume timestamp into the CineSrc embed URL when already watched
      expect(frame.src).not.toContain('t=900');

      vi.useFakeTimers();
      try {
        const sendMsg = (data: Record<string, unknown>) => act(() => {
          window.dispatchEvent(new MessageEvent('message', {
            origin: 'https://cinesrc.st',
            source: frame.contentWindow,
            data,
          }));
        });

        sendMsg({ type: 'cinesrc:loadedmetadata', duration: 2800 });
        sendMsg({ type: 'cinesrc:play' });
        sendMsg({ type: 'cinesrc:timeupdate', currentTime: 10, duration: 2800 });
        act(() => vi.advanceTimersByTime(6_000));
        sendMsg({ type: 'cinesrc:timeupdate', currentTime: 16, duration: 2800 });
        sendMsg({ type: 'cinesrc:pause' });

        expect(controls.recordProgress).not.toHaveBeenCalled();
        expect(controls.recordHistory).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
      unmount();
      cleanup();
    }
  });

  it('retries the same episode on Light when CineSrc times out before naming a server', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json(
      String(input).startsWith('/api/tv/53425')
        ? { id: 53425, name: 'Wayward Pines', original_language: 'en', genres: [], episodes: [] }
        : { segments: [] },
    ));
    vi.useFakeTimers();
    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/53425/s2e1')!} controls={makeControls()} />);
    await act(async () => {});
    const first = container.querySelector('iframe')!;
    expect(first.src).not.toContain('lastserver=');
    expect(screen.getAllByText('CineSrc · Default server (awaiting server name) · attempt 1 of 3').length).toBeGreaterThan(0);
    await act(async () => vi.advanceTimersByTime(SERVER_STARTUP_MS));
    const backup = container.querySelector('iframe')!;
    expect(backup).not.toBe(first);
    expect(screen.getAllByText('CineSrc · Light · attempt 2 of 3').length).toBeGreaterThan(0);
    const url = new URL(backup.src);
    expect(url.pathname).toBe('/embed/tv/53425');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ s: '2', e: '1', prioritize: 'true', lastserver: 'light' });
    const send = (data: Record<string, unknown>) => act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: url.origin, source: backup.contentWindow, data,
    })));
    send({ type: 'cinesrc:sourceused', sourceId: 'light' });
    expect(screen.getAllByText('CineSrc · Light · attempt 2 of 3').length).toBeGreaterThan(0);
    send({ type: 'cinesrc:loadedmetadata', duration: 2622 });
    send({ type: 'cinesrc:timeupdate', currentTime: 1, duration: 2622 });
    send({ type: 'cinesrc:timeupdate', currentTime: 2, duration: 2622 });
    expect(preferredCineServerFor('tv-53425')).toBe('light');
    expect(container.querySelector('.af-embed-loading')).toBeNull();
  });

  it('rotates through CineSrc backup servers when the default server deadlocks and remembers the healthy backup server', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (/\/api\/(tv\/1396|movie\/550)/.test(url)) {
        return url.includes('1396')
          ? Response.json({ id: 1396, name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18 }], seasons: [{ season_number: 1, name: 'Season 1', episode_count: 2 }] })
          : Response.json({ id: 550, title: 'Fight Club', runtime: 139, original_language: 'en', genres: [] });
      }
      if (url === '/api/tv/1396/season/1') {
        return Response.json({ episodes: [{ season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2008-01-20' }] });
      }
      return Response.json({ segments: [] });
    });

    vi.useFakeTimers();
    const { container, unmount } = render(<PlayerPage route={parsePlayerRoute('tv/1396/s1e1')!} controls={makeControls()} />);
    await act(async () => {});

    let frame = container.querySelector('iframe')!;
    expect(frame.src).toContain('cinesrc.st/embed/tv/1396');
    const sendCine = (data: Record<string, unknown>) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: frame.contentWindow,
        data,
      }));
    });

    // Default nebula server emits ready with null duration and stalls.
    sendCine({ type: 'cinesrc:sourceused', sourceId: 'nebula' });
    sendCine({ type: 'cinesrc:ready' });
    await act(async () => { vi.advanceTimersByTime(SERVER_STARTUP_MS); });

    frame = container.querySelector('iframe')!;
    expect(frame.src).toContain('prioritize=true');
    expect(frame.src).toContain('lastserver=light');

    // If light falls back internally to deadlocked nebula, rotate immediately to erebus
    sendCine({ type: 'cinesrc:sourceused', sourceId: 'nebula' });
    frame = container.querySelector('iframe')!;
    expect(frame.src).toContain('lastserver=erebus');

    // Erebus succeeds with loadedmetadata -> stays on CineSrc and lifts loading overlay
    sendCine({ type: 'cinesrc:sourceused', sourceId: 'erebus' });
    sendCine({ type: 'cinesrc:loadedmetadata', duration: 2800 });
    expect(container.querySelector('.af-embed-loading')).toBeNull();
    expect(container.querySelector('iframe')?.src).toContain('cinesrc.st');

    // Actual playback advancement confirms erebus is healthy
    sendCine({ type: 'cinesrc:timeupdate', currentTime: 1, duration: 2800 });
    sendCine({ type: 'cinesrc:timeupdate', currentTime: 2, duration: 2800 });

    unmount();
    cleanup();

    // Subsequent title prioritizes healthy fallback server erebus instead of deadlocked nebula
    const { container: movieContainer } = render(<PlayerPage route={parsePlayerRoute('movie/550/watch')!} controls={makeControls()} />);
    await act(async () => {});
    const movieFrame = movieContainer.querySelector('iframe')!;
    expect(movieFrame.src).toContain('prioritize=true');
    expect(movieFrame.src).toContain('lastserver=erebus');
  });

  it.each(['named error', 'unnamed error', 'unnamed stall', 'iframe error'])('preserves playback position when Light fails (%s)', async failure => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (/^\/api\/tv\/124364(?:\/playback)?$/.test(url)) {
        return Response.json({
          id: 124364, name: 'From', original_language: 'en', genres: [{ id: 18 }],
          seasons: [{ season_number: 4, name: 'Season 4', episode_count: 1 }],
        });
      }
      if (url === '/api/tv/124364/season/4') {
        return Response.json({ episodes: [{ season_number: 4, episode_number: 1, name: 'The Arrival', air_date: '2026-04-19' }] });
      }
      return Response.json({ segments: [] });
    });

    vi.useFakeTimers();
    const controls = makeControls();
    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/124364/s4e1')!} controls={controls} />);
    await act(async () => {});

    let frame = container.querySelector('iframe')!;
    const sendCine = (data: Record<string, unknown>) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: frame.contentWindow,
        data,
      }));
    });

    sendCine({ type: 'cinesrc:sourceused', sourceId: 'nebula' });
    sendCine({ type: 'cinesrc:loadedmetadata', duration: 3238 });
    sendCine({ type: 'cinesrc:play' });
    sendCine({ type: 'cinesrc:timeupdate', currentTime: 899, duration: 3238 });
    await act(async () => { vi.advanceTimersByTime(1000); });
    sendCine({ type: 'cinesrc:timeupdate', currentTime: 900, duration: 3238 });

    // Nebula stalls mid-playback -> persists progress and rotates to light at t=900 with autoplay=true
    await act(async () => { vi.advanceTimersByTime(CINESRC_STALL_TIMEOUT_MS); });
    expect(controls.recordProgress).toHaveBeenCalledWith(
      'tv-124364/cinesrc-s4e1',
      expect.objectContaining({ time: 900 }),
    );

    frame = container.querySelector('iframe')!;
    expect(frame.src).toContain('https://cinesrc.st/embed/tv/124364');
    expect(frame.src).toContain('prioritize=true');
    expect(frame.src).toContain('lastserver=light');
    expect(frame.src).toContain('t=900');
    expect(frame.src).toContain('autoplay=true');

    if (failure === 'unnamed stall') {
      sendCine({ type: 'cinesrc:loadedmetadata', duration: 3238 });
      sendCine({ type: 'cinesrc:play' });
      sendCine({ type: 'cinesrc:timeupdate', currentTime: 900, duration: 3238 });
      await act(async () => vi.advanceTimersByTime(CINESRC_STALL_TIMEOUT_MS));
    } else if (failure === 'iframe error') {
      fireEvent.error(frame);
    } else {
      if (failure === 'named error') sendCine({ type: 'cinesrc:sourceused', sourceId: 'light' });
      sendCine({ type: 'cinesrc:error' });
    }
    frame = container.querySelector('iframe')!;
    expect(frame.src).toContain('https://cinesrc.st/embed/tv/124364');
    expect(frame.src).toContain('lastserver=erebus');
    expect(frame.src).toContain('t=900');
    expect(frame.src).toContain('autoplay=true');
  });

  it('does not clear demotion on loadedmetadata alone and persists demoted CineSrc servers in sessionStorage across reloads', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (/^\/api\/tv\/124364(?:\/playback)?$/.test(url)) {
        return Response.json({
          id: 124364, name: 'From', original_language: 'en', genres: [{ id: 18 }],
          seasons: [{ season_number: 4, name: 'Season 4', episode_count: 1 }],
        });
      }
      if (url === '/api/tv/124364/season/4') {
        return Response.json({ episodes: [{ season_number: 4, episode_number: 1, name: 'The Arrival', air_date: '2026-04-19' }] });
      }
      return Response.json({ segments: [] });
    });

    vi.useFakeTimers();
    const { container, unmount } = render(<PlayerPage route={parsePlayerRoute('tv/124364/s4e1')!} controls={makeControls()} />);
    await act(async () => {});

    let frame = container.querySelector('iframe')!;
    const sendCine = (data: Record<string, unknown>) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: frame.contentWindow,
        data,
      }));
    });

    // Simulate cached master.m3u8 sending loadedmetadata, then stalling without advancing playback
    sendCine({ type: 'cinesrc:sourceused', sourceId: 'nebula' });
    sendCine({ type: 'cinesrc:loadedmetadata', duration: 3238 });
    sendCine({ type: 'cinesrc:play' });
    await act(async () => { vi.advanceTimersByTime(CINESRC_STALL_TIMEOUT_MS); });

    const stored = JSON.parse(sessionStorage.getItem('afterframe:cinesrc-health') || '{}') as { demoted?: Record<string, number> };
    expect(stored.demoted?.nebula).toBeGreaterThan(Date.now());
    expect(preferredCineServerFor('tv/124364')).toBe('light');

    // Re-emitting loadedmetadata on nebula without real playback must NOT un-demote nebula
    sendCine({ type: 'cinesrc:sourceused', sourceId: 'nebula' });
    sendCine({ type: 'cinesrc:loadedmetadata', duration: 3238 });
    expect(preferredCineServerFor('tv/124364')).toBe('light');

    unmount();
    cleanup();

    // Simulate a fresh page reload: preserve sessionStorage while resetting in-memory module cache
    const savedRaw = sessionStorage.getItem('afterframe:cinesrc-health')!;
    resetCineServerMemory();
    sessionStorage.setItem('afterframe:cinesrc-health', savedRaw);

    const { container: reloadedContainer } = render(<PlayerPage route={parsePlayerRoute('tv/124364/s4e1')!} controls={makeControls()} />);
    await act(async () => {});
    frame = reloadedContainer.querySelector('iframe')!;
    expect(frame.src).toContain('prioritize=true');
    expect(frame.src).toContain('lastserver=light');

    // If light falls back internally to previously demoted nebula after reload, skip straight to erebus
    sendCine({ type: 'cinesrc:sourceused', sourceId: 'nebula' });
    frame = reloadedContainer.querySelector('iframe')!;
    expect(frame.src).toContain('lastserver=erebus');
  });

  it('exposes AniFlow controls but falls through to BingeAPI if the playlist never loads', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json(
      String(input).startsWith('/api/movie/550')
        ? { id: 550, title: 'Fight Club', runtime: 139, original_language: 'en', genres: [] }
        : { segments: [], providers: { binge: true } },
    ));

    vi.useFakeTimers();
    const { container } = render(<PlayerPage route={parsePlayerRoute('movie/550/watch')!} controls={makeControls()} />);
    await act(async () => {});

    let frame = container.querySelector('iframe')!;
    const sendCine = (data: Record<string, unknown>) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: frame.contentWindow,
        data,
      }));
    });

    sendCine({ type: 'cinesrc:sourceused', sourceId: 'nebula' });
    sendCine({ type: 'cinesrc:ready' });
    await act(async () => { vi.advanceTimersByTime(SERVER_STARTUP_MS); });

    for (const expectedServer of ['light', 'erebus']) {
      frame = container.querySelector('iframe')!;
      expect(frame.src).toContain(`lastserver=${expectedServer}`);
      sendCine({ type: 'cinesrc:sourceused', sourceId: 'nebula' });
    }

    // Move on before trying the entire CineSrc list.
    frame = container.querySelector('iframe')!;
    expect(frame.src).toContain('api.aniflow.cc/embed/movie/550');

    // A ready message and repeated 0:00 / 0:00 responses do not prove media availability.
    const aniMessage = (type: string) => act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://api.aniflow.cc', source: frame.contentWindow,
        data: { type: 'PLAYER_EVENT', data: { type, currentTime: 0, duration: 0, paused: true } },
      }));
    });
    for (const server of [null, 'nimbus', 'citadel']) {
      frame = container.querySelector('iframe')!;
      expect(new URL(frame.src).searchParams.get('server')).toBe(server);
      aniMessage('ready');
      expect(container.querySelector('.af-embed-loading')).toBeNull();
      for (let i = 0; i < SERVER_STARTUP_MS / 2000 - 1; i++) {
        act(() => vi.advanceTimersByTime(2000));
        aniMessage('status');
      }
      expect(container.querySelector('iframe')).toBe(frame);
      await act(async () => { vi.advanceTimersByTime(2000); });
    }
    expect(container.querySelector('iframe')?.src).toContain('bingeapi.st/embed/movie/550');
  });

  it('excludes foreign and last-two CineSrc backup servers and lets users switch manually between CineSrc and AniFlow while preserving timestamp', async () => {
    expect(CINESRC_BACKUP_SERVERS).not.toContain('tempest');
    expect(CINESRC_BACKUP_SERVERS).not.toContain('thunder');
    expect(CINESRC_BACKUP_SERVERS).not.toContain('paris');
    expect(CINESRC_BACKUP_SERVERS).not.toContain('brisa');
    expect(CINESRC_BACKUP_SERVERS.at(-1)).toBe('flux');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json(
      String(input).startsWith('/api/movie/550')
        ? { id: 550, title: 'Fight Club', runtime: 139, original_language: 'en', genres: [] }
        : { segments: [] },
    ));

    const { container } = render(<PlayerPage route={parsePlayerRoute('movie/550/watch')!} controls={makeControls()} />);
    const cineFrame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('cinesrc.st/embed/movie/550');
      return node!;
    });

    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: cineFrame.contentWindow,
        data: { type: 'cinesrc:loadedmetadata', duration: 8340 },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: cineFrame.contentWindow,
        data: { type: 'cinesrc:timeupdate', currentTime: 420, duration: 8340 },
      }));
    });

    // Settings source switcher shows CineSrc (pressed) and AniFlow, without BingeAPI
    const settingsMenu = container.querySelector('.af-player-tune-btn')!.closest('details')!;
    settingsMenu.open = true;
    const cineBtn = screen.getByRole('button', { name: 'CineSrc' });
    const aniBtn = screen.getByRole('button', { name: 'AniFlow' });
    expect(cineBtn.getAttribute('aria-pressed')).toBe('true');
    expect(aniBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('button', { name: 'BingeAPI' })).toBeNull();

    // Switching manually to AniFlow preserves current timestamp (420s)
    fireEvent.click(aniBtn);
    const aniFrame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('api.aniflow.cc/embed/movie/550');
      return node!;
    });
    expect(new URL(aniFrame.src).searchParams.get('startAt')).toBe('420');

    // AniFlow renders EmbedNoticeBar with source switcher -> switching back to CineSrc preserves updated timestamp (450s)
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://api.aniflow.cc',
        source: aniFrame.contentWindow,
        data: { type: 'PLAYER_EVENT', data: { type: 'time', currentTime: 450, duration: 8340, paused: false } },
      }));
    });

    const noticeAniBtn = screen.getByRole('button', { name: 'AniFlow' });
    const noticeCineBtn = screen.getByRole('button', { name: 'CineSrc' });
    expect(noticeAniBtn.getAttribute('aria-pressed')).toBe('true');
    expect(noticeCineBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(noticeCineBtn);
    const restoredCineFrame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('cinesrc.st/embed/movie/550');
      return node!;
    });
    const restoredUrl = new URL(restoredCineFrame.src);
    expect(restoredUrl.searchParams.get('t')).toBe('450');
    expect(restoredUrl.searchParams.get('controls')).toBe('false');
  });

  it('shows failure feedback when manually switching an anime episode back to unavailable EmnexAnime', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/12971/playback' || url === '/api/tv/12971') {
        return Response.json({
          id: 12971,
          name: 'Dragon Ball Z',
          original_language: 'ja',
          origin_country: ['JP'],
          genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 2, name: 'Season 2', episode_count: 35 }],
        });
      }
      if (url.startsWith('/api/anime/tv/12971')) {
        return Response.json({ source: null, emnex: true });
      }
      if (url === '/api/tv/12971/season/2') {
        return Response.json({
          episodes: [{ season_number: 2, episode_number: 1, name: 'Arrival on Namek', air_date: '1990-02-28' }],
        });
      }
      return Response.json({ segments: [] });
    });

    const { container } = render(<PlayerPage route={parsePlayerRoute('tv/12971/s2e1')!} controls={makeControls()} />);
    const cineFrame = await waitFor(() => {
      const node = container.querySelector('iframe');
      expect(node?.src).toContain('cinesrc.st/embed/tv/12971');
      expect(node?.src).toContain('s=2&e=1');
      return node!;
    });

    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://cinesrc.st',
        source: cineFrame.contentWindow,
        data: { type: 'cinesrc:loadedmetadata', duration: 1440 },
      }));
    });

    const settingsMenu = container.querySelector('.af-player-tune-btn')!.closest('details')!;
    settingsMenu.open = true;
    const emnexBtn = screen.getByRole('button', { name: 'EmnexAnime' });
    fireEvent.click(emnexBtn);

    await waitFor(() => {
      expect(container.querySelector('.af-action-feedback')?.textContent).toBe('EmnexAnime mapping unavailable.');
    });
    await waitFor(() => {
      const src = container.querySelector('iframe')?.src ?? '';
      expect(src).toContain('cinesrc.st/embed/tv/12971');
      expect(src).toContain('s=2&e=1');
    });
  });
});
