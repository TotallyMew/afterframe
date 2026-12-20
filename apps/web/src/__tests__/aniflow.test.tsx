import { createRef } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AniflowEmbed, buildAniflowEmbedUrl } from '../player/AniflowEmbed';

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
    act(() => vi.advanceTimersByTime(30_000));
    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ canRetry: true }));
    const calls = onStatus.mock.calls.length;
    unmount();
    act(() => vi.advanceTimersByTime(60_000));
    expect(onStatus).toHaveBeenCalledTimes(calls);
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
