import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { PlaybackPosition } from '@afterframe/shared/playback';
import { request, type MediaType } from '../catalog';
import { bingeOrigin, SERVER_STARTUP_MS } from './types';

export const BINGE_STARTUP_MS = 15_000;

let cachedBingeEnabled: boolean | null = null;

export function resetBingeStatusCache() {
  cachedBingeEnabled = null;
}

export interface BingeEmbedProps {
  frameRef: RefObject<HTMLIFrameElement | null>;
  title: string;
  type: MediaType;
  id: number;
  season?: number;
  episode?: number;
  startAt: number;
  anime?: boolean;
  audio?: string;
  skipIntro?: boolean;
  skipOutro?: boolean;
  onStatus: (status: { message: string; canRetry: boolean; ready?: boolean }) => void;
  onPlayback: (position: PlaybackPosition | null, event: string) => void;
}

export function buildBingeEmbedUrl(type: 'movie' | 'tv', id: number, season = 1, episode = 1) {
  if (!Number.isSafeInteger(id) || id < 1 || (type === 'tv' && (!Number.isSafeInteger(season) || season < 1 || !Number.isSafeInteger(episode) || episode < 1))) return null;
  const url = new URL(type === 'movie' ? `/embed/movie/${id}` : `/embed/tv/${id}/${season}/${episode}`, bingeOrigin);
  for (const [key, value] of Object.entries({ theme: 'dark', color: 'a74736', resume: '0', autonext: '0', next: '0', episodes: '0' })) url.searchParams.set(key, value);
  return url.href;
}

export function BingeEmbed(props: Readonly<BingeEmbedProps>) {
  const initial = useRef(props).current;
  const callbacks = useRef(props);
  callbacks.current = props;
  const src = buildBingeEmbedUrl(initial.type, initial.id, initial.season, initial.episode);
  const [enabled, setEnabled] = useState(() => cachedBingeEnabled === true);
  useEffect(() => {
    if (cachedBingeEnabled === true) {
      setEnabled(true);
      return;
    }
    if (cachedBingeEnabled === false) {
      callbacks.current.onStatus({ message: 'BingeAPI is disabled on this server.', canRetry: true });
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      callbacks.current.onStatus({ message: 'Could not verify whether BingeAPI is enabled.', canRetry: true });
      controller.abort(new DOMException('Timed out', 'TimeoutError'));
    }, SERVER_STARTUP_MS);
    void request<{ providers?: { binge?: boolean } }>('/api/status', { signal: controller.signal }).then(config => {
      if (controller.signal.aborted) return;
      if (config.providers?.binge === true) {
        cachedBingeEnabled = true;
        setEnabled(true);
      } else {
        cachedBingeEnabled = false;
        callbacks.current.onStatus({ message: 'BingeAPI is disabled on this server.', canRetry: true });
      }
    }).catch(() => {
      if (!controller.signal.aborted) callbacks.current.onStatus({ message: 'Could not verify whether BingeAPI is enabled.', canRetry: true });
    }).finally(() => clearTimeout(timer));
    return () => { clearTimeout(timer); controller.abort(); };
  }, []);
  // Listen in the iframe's mount commit so its first duration/time messages cannot be lost.
  useLayoutEffect(() => {
    if (!enabled) return;
    if (!src) { callbacks.current.onStatus({ message: 'BingeAPI does not support this episode.', canRetry: true }); return; }
    callbacks.current.onStatus({ message: 'Connecting to BingeAPI…', canRetry: false });
    let duration = 0, time = 0, lastMediaTime = -1, paused = true, restored = false;
    let stallTimer: number | undefined;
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
        callbacks.current.onStatus({ message: 'BingeAPI stalled during playback.', canRetry: true });
      }, 25_000);
    };
    const timer = window.setTimeout(() => {
      clearStallTimer();
      callbacks.current.onStatus({ message: 'BingeAPI timed out.', canRetry: true });
    }, BINGE_STARTUP_MS);
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== bingeOrigin || !initial.frameRef.current || event.source !== initial.frameRef.current.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.source !== 'bingeapi_player' || typeof data.event !== 'string') return;
      const name = data.event;
      if (['duration', 'time', 'seek'].includes(name) && (typeof data.info !== 'number' || !Number.isFinite(data.info) || data.info < 0)) return;
      if (name === 'error') {
        clearTimeout(timer);
        clearStallTimer();
        callbacks.current.onStatus({ message: 'BingeAPI reported a source error.', canRetry: true });
        return;
      }
      if (!['play', 'pause', 'time', 'duration', 'seek', 'ended', 'serverchange', 'buffering'].includes(name)) return;
      if (name === 'duration' && typeof data.info === 'number' && Number.isFinite(data.info) && data.info > 0) duration = data.info;
      if ((name === 'time' || name === 'seek') && typeof data.info === 'number' && Number.isFinite(data.info) && data.info >= 0) time = data.info;
      if (name === 'play') paused = false;
      if (name === 'time' && lastMediaTime >= 0 && time > lastMediaTime + 0.05) paused = false;
      if (name === 'pause' || name === 'ended') paused = true;
      if (name === 'ended' && duration > 0) time = duration;
      if (name === 'play' || name === 'time' || name === 'duration' || name === 'pause' || name === 'seek' || name === 'buffering') {
        clearTimeout(timer);
        callbacks.current.onStatus({ message: '', canRetry: false });
      }
      if (name === 'pause' || name === 'ended') {
        clearStallTimer();
        lastMediaTime = time;
      } else if (name === 'serverchange') {
        clearStallTimer();
        if (!paused) armStallTimer();
      } else if (name === 'play' || (name === 'buffering' && !paused)) {
        armStallTimer();
      } else if (name === 'time' || name === 'seek') {
        if (!paused && (time > lastMediaTime + 0.05 || name === 'seek')) armStallTimer();
        lastMediaTime = time;
      }
      if (!restored && duration > 0) {
        restored = true;
        if (initial.startAt > 0 && initial.startAt < duration) initial.frameRef.current.contentWindow?.postMessage({ source: 'bingeapi_player_command', command: 'seek', value: initial.startAt }, bingeOrigin);
      }
      // Do not count provider buffering or server changes as watched coverage.
      if (['play', 'pause', 'time', 'seek', 'ended'].includes(name)) callbacks.current.onPlayback(duration > 0 && time <= duration + 0.5 ? { currentTime: Math.min(time, duration), duration, paused } : null, name === 'seek' ? 'seeked' : name);
    };
    window.addEventListener('message', onMessage);
    return () => { clearTimeout(timer); clearStallTimer(); window.removeEventListener('message', onMessage); };
  }, [initial, src, enabled]);
  return src && enabled ? <iframe ref={props.frameRef} src={src} title={`${props.title} video player`} allow="autoplay; fullscreen; picture-in-picture; encrypted-media" sandbox="allow-scripts allow-same-origin allow-presentation" allowFullScreen referrerPolicy="no-referrer" onError={() => callbacks.current.onStatus({ message: 'BingeAPI could not be reached.', canRetry: true })} /> : null;
}
