import { createRef } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AniflowEmbed, buildAniflowEmbedUrl } from '../player/AniflowEmbed';
import { SERVER_STARTUP_MS } from '../player/types';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const defaults = { type: 'tv' as const, id: 95479, season: 2, episode: 3, audio: 'sub', startAt: 123.9, skipIntro: false, skipOutro: true };

describe('AniFlow integration', () => {
  it('uses mapped anime coordinates and TMDB movie/TV routes with explicit preferences', () => {
    const anime = new URL(buildAniflowEmbedUrl(defaults, { id: 113415, episode: 27 }));
    expect(anime.pathname).toBe('/embed/ani/113415/27/sub');
    expect(anime.searchParams.get('startAt')).toBe('123');
    expect(anime.searchParams.get('autoskipIntro')).toBe('0');
    expect(anime.searchParams.get('autoskipOutro')).toBe('1');
    expect(new URL(buildAniflowEmbedUrl({ ...defaults, audio: 'dub' }, { id: 40748, episode: 3, idType: 'mal' })).pathname).toBe('/embed/mal/40748/3/dub');
    expect(new URL(buildAniflowEmbedUrl(defaults)).pathname).toBe('/embed/tv/95479/2/3');
    const movie = new URL(buildAniflowEmbedUrl({ ...defaults, type: 'movie', id: 550, audio: 'polish', startAt: NaN }));
    expect(movie.pathname).toBe('/embed/movie/550');
    expect(movie.searchParams.get('audio')).toBe('polish');
    expect(movie.searchParams.has('startAt')).toBe(false);
  });

  it('resolves MAL episode mappings independently of Emnex configuration', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ source: { id: 40748, episode: 15, idType: 'mal' }, emnex: false }));
    const { container } = render(<AniflowEmbed {...defaults} frameRef={createRef()} title="Anime" anime onStatus={vi.fn()} onPlayback={vi.fn()} />);
    await waitFor(() => expect(container.querySelector('iframe')?.src).toContain('/embed/mal/40748/15/sub'));
    expect(fetch).toHaveBeenCalledWith('/api/anime/tv/95479?s=2&e=3', expect.anything());
  });

  it('uses the TMDB route if the anime mapping service fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Mapping unavailable'));
    const { container } = render(<AniflowEmbed {...defaults} frameRef={createRef()} title="Anime" anime onStatus={vi.fn()} onPlayback={vi.fn()} />);
    await waitFor(() => expect(container.querySelector('iframe')?.src).toContain('/embed/tv/95479/2/3'));
  });

  it('accepts playback only from the active trusted frame and keeps its URL stable during progress saves', async () => {
    const frameRef = createRef<HTMLIFrameElement>();
    const onStatus = vi.fn();
    const onPlayback = vi.fn();
    const props = { ...defaults, frameRef, title: 'TV', anime: false, onStatus, onPlayback };
    const { container, rerender, unmount } = render(<AniflowEmbed {...props} />);
    const frame = await waitFor(() => { expect(container.querySelector('iframe')).not.toBeNull(); return container.querySelector('iframe')!; });
    const originalSrc = frame.src;
    const progress = { type: 'watching-log', currentTime: 130, duration: 1400, paused: false };
    const message = (data: unknown, origin = 'https://api.aniflow.cc', source: MessageEventSource | null = frame.contentWindow) => act(() => {
      window.dispatchEvent(new MessageEvent('message', { origin, source, data }));
    });
    message(progress, 'https://api.aniflow.cc.evil.test');
    message(progress, 'https://api.aniflow.cc', window);
    message({ type: 'watching-log', currentTime: '130', duration: 1400 });
    message({ type: 'watching-log', currentTime: 1500, duration: 1400 });
    expect(onPlayback.mock.calls.every(([pos]) => pos === null)).toBe(true);
    message(progress);
    expect(onPlayback).toHaveBeenLastCalledWith({ currentTime: 130, duration: 1400, paused: false }, 'progress');
    expect(onStatus).toHaveBeenLastCalledWith({ message: '', canRetry: false });
    message({ source: 'aniembed', version: 1, name: 'PLAYER_EVENT', data: { type: 'seeked', currentTime: 600, duration: 1400 } });
    expect(onPlayback).toHaveBeenLastCalledWith({ currentTime: 600, duration: 1400, paused: false }, 'seeked');
    message({ type: 'PLAYER_EVENT', data: { type: 'pause', currentTime: 600, duration: 1400 } });
    expect(onPlayback).toHaveBeenLastCalledWith({ currentTime: 600, duration: 1400, paused: true }, 'pause');
    rerender(<AniflowEmbed {...props} title="Hydrated title" startAt={600} />);
    expect(container.querySelector('iframe')).toBe(frame);
    expect(frame.src).toBe(originalSrc);
    const calls = onPlayback.mock.calls.length;
    unmount();
    message(progress);
    expect(onPlayback).toHaveBeenCalledTimes(calls);
  });

  it('exposes a terminal timeout and cleans it up on unmount', async () => {
    vi.useFakeTimers();
    const onStatus = vi.fn();
    const { unmount } = render(<AniflowEmbed {...defaults} frameRef={createRef()} title="TV" anime={false} onStatus={onStatus} onPlayback={vi.fn()} />);
    await act(async () => {});
    for (const server of [null, 'nimbus', 'citadel']) {
      expect(new URL(document.querySelector('iframe')!.src).searchParams.get('server')).toBe(server);
      act(() => vi.advanceTimersByTime(SERVER_STARTUP_MS - 1));
      expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ canRetry: true }));
      act(() => vi.advanceTimersByTime(1));
    }
    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ canRetry: true }));
    const calls = onStatus.mock.calls.length;
    unmount();
    act(() => vi.advanceTimersByTime(60_000));
    expect(onStatus).toHaveBeenCalledTimes(calls);
  });

  it('recovers Yellowjackets on Nimbus, ignores the old frame, and resumes on another server after a stall', () => {
    vi.useFakeTimers();
    const frameRef = createRef<HTMLIFrameElement>();
    const onStatus = vi.fn();
    const onPlayback = vi.fn();
    render(<AniflowEmbed {...defaults} id={117488} season={1} episode={2} audio="english"
      frameRef={frameRef} title="F Sharp" anime={false} onStatus={onStatus} onPlayback={onPlayback} />);
    const send = (source: Window, data: object) => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://api.aniflow.cc', source, data: { type: 'PLAYER_EVENT', data },
    }));
    const first = frameRef.current!.contentWindow!;
    expect(onStatus).toHaveBeenLastCalledWith({
      message: 'AniFlow · Default server (awaiting server name) · attempt 1 of 3', canRetry: false, ready: false,
    });
    act(() => send(first, { type: 'ready', server: 'prism' }));
    expect(onStatus).toHaveBeenLastCalledWith({
      message: 'AniFlow · Prism · attempt 1 of 3', canRetry: false, ready: true,
    });
    act(() => {
      send(first, { type: 'ready', server: 'prism' });
      send(first, { type: 'error' });
      send(first, { type: 'error' });
    });
    const backup = frameRef.current!;
    expect(onStatus).toHaveBeenLastCalledWith({
      message: 'AniFlow · Nimbus · attempt 2 of 3', canRetry: false, ready: false,
    });
    const url = new URL(backup.src);
    expect(url.pathname).toBe('/embed/tv/117488/1/2');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      server: 'nimbus', audio: 'english', startAt: '123', autoskipIntro: '0', autoskipOutro: '1',
    });
    act(() => {
      send(first, { type: 'error' });
      send(first, { type: 'progress', currentTime: 500, duration: 3393 });
    });
    expect(onPlayback).not.toHaveBeenCalled();
    const progress = (currentTime: number) => act(() => {
      send(backup.contentWindow!, { type: 'progress', currentTime, duration: 3393, paused: false });
    });
    progress(124);
    progress(125);
    act(() => vi.advanceTimersByTime(SERVER_STARTUP_MS));
    expect(frameRef.current).toBe(backup);
    act(() => vi.advanceTimersByTime(25_000));
    expect(Object.fromEntries(new URL(frameRef.current!.src).searchParams)).toMatchObject({ server: 'citadel', startAt: '125' });
    expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ canRetry: true }));
  });

  it('skips the default server reported by AniFlow even if it is already Nimbus', () => {
    vi.useFakeTimers();
    const frameRef = createRef<HTMLIFrameElement>();
    render(<AniflowEmbed {...defaults} frameRef={frameRef} title="TV" anime={false} onStatus={vi.fn()} onPlayback={vi.fn()} />);
    act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://api.aniflow.cc', source: frameRef.current!.contentWindow,
      data: { type: 'PLAYER_EVENT', data: { type: 'status', provider: { providerId: 'nimbus-en' }, duration: 0 } },
    })));
    act(() => vi.advanceTimersByTime(SERVER_STARTUP_MS));
    expect(new URL(frameRef.current!.src).searchParams.get('server')).toBe('citadel');
  });

  it('keeps the MAL mapping and audio when rotating anime servers', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ source: { id: 40748, episode: 15, idType: 'mal' } }));
    const frameRef = createRef<HTMLIFrameElement>();
    render(<AniflowEmbed {...defaults} frameRef={frameRef} title="Anime" anime onStatus={vi.fn()} onPlayback={vi.fn()} />);
    await waitFor(() => expect(frameRef.current).toBeTruthy());
    for (const server of ['flow', 'kitty']) {
      act(() => { frameRef.current!.dispatchEvent(new Event('error')); });
      const url = new URL(frameRef.current!.src);
      expect(url.pathname).toBe('/embed/mal/40748/15/sub');
      expect(url.searchParams.get('server')).toBe(server);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('clears the connection timeout for loaded media even when waiting for user play', async () => {
    vi.useFakeTimers();
    const frameRef = createRef<HTMLIFrameElement>();
    const onStatus = vi.fn();
    render(<AniflowEmbed {...defaults} frameRef={frameRef} title="TV" anime={false} onStatus={onStatus} onPlayback={vi.fn()} />);
    await act(async () => {});
    act(() => window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://api.aniflow.cc', source: frameRef.current!.contentWindow,
      data: { type: 'PLAYER_EVENT', data: { type: 'status', currentTime: 0, duration: 2622, paused: true } },
    })));
    expect(onStatus).toHaveBeenLastCalledWith({ message: '', canRetry: false });
    act(() => vi.advanceTimersByTime(60_000));
    expect(onStatus).toHaveBeenLastCalledWith({ message: '', canRetry: false });
  });
});
