import { createRef } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BingeEmbed, buildBingeEmbedUrl } from '../player/BingeEmbed';
import { bingeOrigin } from '../player/types';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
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
