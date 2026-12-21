import { useEffect, useRef, useState, type RefObject } from 'react';
import type { PlaybackPosition } from '@afterframe/shared/playback';
import { request, type MediaType } from '../catalog';
import { aniflowOrigin } from './types';

interface AnimeSource {
  id: number;
  episode: number;
  idType?: 'anilist' | 'mal';
}

interface EmbedOptions {
  type: MediaType;
  id: number;
  season?: number;
  episode?: number;
  audio: string;
  startAt: number;
  skipIntro: boolean;
  skipOutro: boolean;
}

export function buildAniflowEmbedUrl(opts: EmbedOptions, source: AnimeSource | null = null): string {
  const path = source
    ? `/embed/${source.idType === 'mal' ? 'mal' : 'ani'}/${source.id}/${source.episode}/${opts.audio}`
    : opts.type === 'movie' ? `/embed/movie/${opts.id}` : `/embed/tv/${opts.id}/${opts.season ?? 1}/${opts.episode ?? 1}`;
  const url = new URL(path, aniflowOrigin);
  if (!source) {
    const fallbackAudio = opts.audio === 'sub' ? 'japanese' : opts.audio === 'dub' ? 'english' : opts.audio;
    url.searchParams.set('audio', fallbackAudio);
  }
  if (Number.isFinite(opts.startAt) && opts.startAt > 0) url.searchParams.set('startAt', String(Math.floor(opts.startAt)));
  url.searchParams.set('autoskipIntro', opts.skipIntro ? '1' : '0');
  url.searchParams.set('autoskipOutro', opts.skipOutro ? '1' : '0');
  url.searchParams.set('parentHost', window.location.hostname);
  return url.href;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// AniFlow emits both the aniembed envelope and legacy PLAYER_EVENT / watching-log messages.
export function readAniflowEvent(value: unknown): { name: string; data: Record<string, unknown> } | null {
  const envelope = record(value);
  if (!envelope) return null;
  const data = record(envelope.data);
  if (envelope.type === 'watching-log') return { name: 'progress', data: envelope };
  if (envelope.type === 'PLAYER_EVENT' && data && typeof data.type === 'string') return { name: data.type, data };
  if (envelope.source !== 'aniembed' || envelope.version !== 1 || !data || typeof envelope.name !== 'string') return null;
  const name = envelope.name === 'PLAYER_EVENT' ? data.type : envelope.name;
  return typeof name === 'string' ? { name, data } : null;
}

export function AniflowEmbed({
  frameRef, title, anime, onStatus, onPlayback, ...opts
}: Readonly<EmbedOptions & {
  frameRef: RefObject<HTMLIFrameElement | null>;
  title: string;
  anime: boolean;
  onStatus: (status: { message: string; canRetry: boolean }) => void;
  onPlayback: (position: PlaybackPosition | null, event: string) => void;
}>) {
  const [src, setSrc] = useState('');
  // Only a new episode or an explicit reload remounts this component. Progress saves and
  // late catalog hydration must not rebuild the iframe URL or restart playback.
  const initial = useRef(opts).current;
  const callbacks = useRef({ onStatus, onPlayback });
  callbacks.current = { onStatus, onPlayback };

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      let source: AnimeSource | null = null;
      if (anime) {
        const query = initial.type === 'tv' ? `?s=${initial.season ?? 1}&e=${initial.episode ?? 1}` : '';
        try {
          const result = await request<{ source: AnimeSource | null }>(`/api/anime/${initial.type}/${initial.id}${query}`, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
          });
          source = result.source;
        } catch { /* TMDB embeds remain available when anime mapping is unavailable. */ }
      }
      if (!controller.signal.aborted) setSrc(buildAniflowEmbedUrl(initial, source));
    };
    void load();
    return () => controller.abort();
  }, [anime, initial]);

  useEffect(() => {
    const { onStatus: status } = callbacks.current;
    status({ message: 'Connecting to AniFlow…', canRetry: false });
    const timeout = window.setTimeout(() => {
      callbacks.current.onStatus({ message: 'AniFlow timed out.', canRetry: true });
    }, 30_000);
    let stallTimer: number | undefined;
    let hasStartedPlaying = false;
    let lastMediaTime = -1;
    let lastDuration = 0;
    let lastPaused = true;
    const clearStallTimer = () => {
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };
    const armStallTimer = () => {
      clearStallTimer();
      stallTimer = window.setTimeout(() => {
        stallTimer = undefined;
        callbacks.current.onStatus({ message: 'AniFlow stalled during playback.', canRetry: true });
      }, 25_000);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== aniflowOrigin || !frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const parsed = readAniflowEvent(event.data);
      if (!parsed) return;
      const { name, data } = parsed;
      if (name === 'error') {
        clearTimeout(timeout);
        clearStallTimer();
        callbacks.current.onStatus({ message: 'AniFlow could not play this source.', canRetry: true });
        return;
      }
      if (!['ready', 'play', 'pause', 'progress', 'time', 'status', 'seeked', 'ended', 'complete'].includes(name)) return;
      const { currentTime, duration } = data;
      const validPosition = typeof currentTime === 'number' && typeof duration === 'number'
        && Number.isFinite(currentTime) && Number.isFinite(duration) && duration > 0
        && currentTime >= 0 && currentTime <= duration + 0.5;
      if (validPosition) {
        lastDuration = duration;
        clearTimeout(timeout);
      }
      if (validPosition || name === 'ready' || name === 'play' || name === 'status') {
        callbacks.current.onStatus({ message: '', canRetry: false });
      }
      // Expose the iframe controls while it loads, but a ready player can still
      // have a failed playlist. Keep the startup deadline until media is loaded.
      if (!lastDuration) return;
      const isTerminal = name === 'ended' || name === 'complete';
      const advancing = validPosition && name !== 'seeked' && name !== 'pause' && !isTerminal && lastMediaTime >= 0 && currentTime > lastMediaTime + 0.05;
      let paused: boolean;
      if (typeof data.paused === 'boolean') paused = data.paused;
      else if (name === 'pause' || isTerminal) paused = true;
      else if (name === 'play' || advancing) paused = false;
      else paused = lastPaused;
      lastPaused = paused;
      if (name === 'pause' || isTerminal || paused) {
        clearStallTimer();
        if (validPosition) lastMediaTime = currentTime;
      } else if (name === 'play') {
        hasStartedPlaying = true;
        if (validPosition) lastMediaTime = currentTime;
        armStallTimer();
      } else if (validPosition) {
        const rewound = lastMediaTime >= 0 && currentTime < lastMediaTime - 0.5;
        if (!paused && (advancing || name === 'seeked' || rewound)) {
          hasStartedPlaying = true;
          lastMediaTime = currentTime;
          armStallTimer();
        } else if (!hasStartedPlaying) {
          lastMediaTime = currentTime;
        }
      }
      const reportedPosition = validPosition
        ? { currentTime: Math.min(currentTime, duration), duration, paused }
        : isTerminal && lastDuration > 0
          ? { currentTime: lastDuration, duration: lastDuration, paused: true }
          : null;
      callbacks.current.onPlayback(reportedPosition, name);
    };
    window.addEventListener('message', onMessage);
    const poll = window.setInterval(() => {
      frameRef.current?.contentWindow?.postMessage({ source: 'aniembed', version: 1, type: 'command', name: 'getStatus' }, aniflowOrigin);
    }, 2000);
    return () => {
      clearTimeout(timeout);
      clearStallTimer();
      clearInterval(poll);
      window.removeEventListener('message', onMessage);
    };
  }, [frameRef]);

  return src ? <iframe
    ref={frameRef}
    src={src}
    title={`${title} video player`}
    allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
    allowFullScreen
    sandbox="allow-scripts allow-same-origin allow-presentation"
    referrerPolicy="no-referrer"
    onError={() => callbacks.current.onStatus({ message: 'AniFlow could not be reached.', canRetry: true })}
  /> : null;
}
