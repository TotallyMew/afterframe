import { createRef } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BingeEmbed, BINGE_STARTUP_MS, buildBingeEmbedUrl, resetBingeStatusCache } from '../player/BingeEmbed';
import { bingeOrigin, SERVER_STARTUP_MS } from '../player/types';

afterEach(() => { cleanup(); resetBingeStatusCache(); vi.useRealTimers(); vi.restoreAllMocks(); });
it('reports failure if the availability check never returns', () => {
  vi.useFakeTimers();
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}));
  const onStatus = vi.fn();
  const { unmount } = render(<BingeEmbed frameRef={createRef()} title="Test" type="movie" id={550} anime={false} audio="english" startAt={0} skipIntro={false} skipOutro={false} onStatus={onStatus} onPlayback={vi.fn()} />);
  act(() => vi.advanceTimersByTime(SERVER_STARTUP_MS));
  expect(onStatus).toHaveBeenLastCalledWith({ message: 'Could not verify whether BingeAPI is enabled.', canRetry: true });
  unmount();
  const calls = onStatus.mock.calls.length;
  act(() => vi.advanceTimersByTime(SERVER_STARTUP_MS));
  expect(onStatus).toHaveBeenCalledTimes(calls);
});
it('uses TMDB episode routes without app credentials and excludes specials', () => {
  expect(new URL(buildBingeEmbedUrl('tv', 1396, 2, 3)!).pathname).toBe('/embed/tv/1396/2/3');
  expect(buildBingeEmbedUrl('tv', 1396, 0, 1)).toBeNull();
  expect(buildBingeEmbedUrl('movie', 550)).not.toMatch(/token|account|cookie/i);
});
it('fails closed when the provider is disabled', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ providers: { binge: false } }));
  const onStatus = vi.fn();
  const { container } = render(<BingeEmbed frameRef={createRef()} title="Test" type="movie" id={550} anime={false} audio="english" startAt={0} skipIntro={false} skipOutro={false} onStatus={onStatus} onPlayback={vi.fn()} />);
  await waitFor(() => expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ canRetry: true })));
  expect(container.querySelector('iframe')).toBeNull();
});
it('accepts progress only from the exact provider origin and iframe window', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ providers: { binge: true } }));
  const ref = createRef<HTMLIFrameElement>(), onPlayback = vi.fn();
  render(<BingeEmbed frameRef={ref} title="Test" type="movie" id={550} anime={false} audio="english" startAt={0} skipIntro={false} skipOutro={false} onStatus={vi.fn()} onPlayback={onPlayback} />);
  await waitFor(() => expect(ref.current).toBeTruthy());
  const send = (origin: string, source: Window | null, event: string, info: unknown) => window.dispatchEvent(new MessageEvent('message', { origin, source, data: { source: 'bingeapi_player', event, info } }));
  send(bingeOrigin+'.attacker.example', ref.current!.contentWindow, 'play', null);
  send(bingeOrigin, window, 'play', null);
  expect(onPlayback).not.toHaveBeenCalled();
  send(bingeOrigin, ref.current!.contentWindow, 'duration', 120);
  send(bingeOrigin, ref.current!.contentWindow, 'time', 30);
  expect(onPlayback).toHaveBeenCalledWith({ currentTime: 30, duration: 120, paused: true }, 'time');
  expect(ref.current!.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-presentation');
  expect(ref.current!.getAttribute('referrerpolicy')).toBe('no-referrer');
});
it('triggers failover when playback stalls while unpaused, but not while paused', async () => {
  vi.useFakeTimers();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ providers: { binge: true } }));
  const ref = createRef<HTMLIFrameElement>(), onStatus = vi.fn();
  render(<BingeEmbed frameRef={ref} title="Test" type="movie" id={550} anime={false} audio="english" startAt={0} skipIntro={false} skipOutro={false} onStatus={onStatus} onPlayback={vi.fn()} />);
  await act(async () => {});
  const send = (event: string, info: unknown = null) => act(() => window.dispatchEvent(new MessageEvent('message', {
    origin: bingeOrigin, source: ref.current!.contentWindow, data: { source: 'bingeapi_player', event, info },
  })));
  send('duration', 120);
  send('play');
  send('pause');
  act(() => vi.advanceTimersByTime(60_000));
  expect(onStatus).toHaveBeenLastCalledWith({ message: '', canRetry: false });
  send('play');
  act(() => vi.advanceTimersByTime(25_000));
  expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ canRetry: true }));
});
it('uses the extended startup timeout and caches confirmed BingeAPI availability', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ providers: { binge: true } }));
  const onStatus = vi.fn();
  const first = render(<BingeEmbed frameRef={createRef()} title="Test" type="movie" id={550} anime={false} audio="english" startAt={0} skipIntro={false} skipOutro={false} onStatus={onStatus} onPlayback={vi.fn()} />);
  await act(async () => {});
  expect(fetchMock).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(BINGE_STARTUP_MS - 1));
  expect(onStatus).not.toHaveBeenCalledWith(expect.objectContaining({ canRetry: true }));
  act(() => vi.advanceTimersByTime(1));
  expect(onStatus).toHaveBeenLastCalledWith({ message: 'BingeAPI timed out.', canRetry: true });
  first.unmount();

  const second = render(<BingeEmbed frameRef={createRef()} title="Test" type="movie" id={550} anime={false} audio="english" startAt={0} skipIntro={false} skipOutro={false} onStatus={vi.fn()} onPlayback={vi.fn()} />);
  await act(async () => {});
  expect(fetchMock).toHaveBeenCalledTimes(1);
  second.unmount();
});
