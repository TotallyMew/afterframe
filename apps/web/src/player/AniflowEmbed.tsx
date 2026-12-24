import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { PlaybackPosition } from '@afterframe/shared/playback';
import { request, type MediaType } from '../catalog';
import { aniflowOrigin, MAX_SERVER_ATTEMPTS, SERVER_STARTUP_MS, serverAttemptMessage } from './types';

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

// AniFlow's server names differ between TMDB and mapped AniList/MAL embeds.
const tmdbServers = ['nimbus', 'citadel', 'flux', 'comet', 'prism'];
const animeServers = ['flow', 'kitty', 'yuri', 'zuri', 'buzz', 'katana'];

interface Attempt {
  source: AnimeSource | null;
  server?: string;
  number: number;
  startAt: number;
}

export function buildAniflowEmbedUrl(opts: EmbedOptions, source: AnimeSource | null = null, server?: string): string {
  const path = source
    ? `/embed/${source.idType === 'mal' ? 'mal' : 'ani'}/${source.id}/${source.episode}/${opts.audio}`
    : opts.type === 'movie' ? `/embed/movie/${opts.id}` : `/embed/tv/${opts.id}/${opts.season ?? 1}/${opts.episode ?? 1}`;
  const url = new URL(path, aniflowOrigin);
  if (server) url.searchParams.set('server', server);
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
  onStatus: (status: { message: string; canRetry: boolean; ready?: boolean }) => void;
  onPlayback: (position: PlaybackPosition | null, event: string) => void;
}>) {
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const tried = useRef(new Set<string>());
  // Progress saves and late catalog hydration must not restart playback.
  const initial = useRef(opts).current;
  const callbacks = useRef({ onStatus, onPlayback });
  callbacks.current = { onStatus, onPlayback };

  useEffect(() => {
    const controller = new AbortController();
    callbacks.current.onStatus({ message: anime ? 'AniFlow · Resolving episode mapping…' : serverAttemptMessage('AniFlow', null, 1), canRetry: false });
    const load = async () => {
      let source: AnimeSource | null = null;
      if (anime) {
        const query = initial.type === 'tv' ? `?s=${initial.season ?? 1}&e=${initial.episode ?? 1}` : '';
        try {
          const result = await request<{ source: AnimeSource | null }>(`/api/anime/${initial.type}/${initial.id}${query}`, {
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(SERVER_STARTUP_MS)]),
          });
          source = result.source;
        } catch { /* TMDB embeds remain available when anime mapping is unavailable. */ }
      }
      if (!controller.signal.aborted) setAttempt({ source, number: 1, startAt: initial.startAt });
    };
    void load();
    return () => controller.abort();
  }, [anime, initial]);

  useLayoutEffect(() => {
    if (!attempt) return;
    const servers = attempt.source ? animeServers : tmdbServers;
    const frame = frameRef.current;
    let finished = false;
    let resumeAt = attempt.startAt;
    let reportedServer: string | undefined;
    let playerReady = false;
    const showAttempt = () => callbacks.current.onStatus({
      message: serverAttemptMessage('AniFlow', reportedServer ?? attempt.server, attempt.number),
      canRetry: false,
      ready: playerReady,
    });
    showAttempt();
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
    const fail = (message: string) => {
      // The bridge can emit both modern and legacy copies of the same error.
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearStallTimer();
      if (attempt.server) tried.current.add(attempt.server);
      if (reportedServer) tried.current.add(reportedServer);
      const server = servers.find(id => !tried.current.has(id));
      if (server && attempt.number < MAX_SERVER_ATTEMPTS) {
        setAttempt({ source: attempt.source, server, number: attempt.number + 1, startAt: resumeAt });
      } else {
        callbacks.current.onStatus({ message, canRetry: true });
      }
    };
    const timeout = window.setTimeout(() => fail('AniFlow timed out.'), SERVER_STARTUP_MS);
    const onError = () => fail('AniFlow could not be reached.');
    const armStallTimer = () => {
      clearStallTimer();
      stallTimer = window.setTimeout(() => {
        stallTimer = undefined;
        fail('AniFlow stalled during playback.');
      }, 25_000);
    };
    const onMessage = (event: MessageEvent) => {
      if (finished || event.origin !== aniflowOrigin || !frame || event.source !== frame.contentWindow) return;
      const parsed = readAniflowEvent(event.data);
      if (!parsed) return;
      const { name, data } = parsed;
      // Status can identify a different route when AniFlow substitutes a server.
      const id = record(data.provider)?.providerId ?? data.sourceId ?? data.server;
      if (typeof id === 'string') {
        const parts = id.toLowerCase().split(/[^a-z0-9]+/);
        const family = servers.find(server => parts.includes(server));
        if (family) tried.current.add(family);
        reportedServer = id.slice(0, 100);
      }
      if (name === 'error') {
        fail('AniFlow could not play this source.');
        return;
      }
      if (!['ready', 'play', 'pause', 'progress', 'time', 'status', 'seeked', 'ended', 'complete'].includes(name)) return;
      const { currentTime, duration } = data;
      const validPosition = typeof currentTime === 'number' && typeof duration === 'number'
        && Number.isFinite(currentTime) && Number.isFinite(duration) && duration > 0
        && currentTime >= 0 && currentTime <= duration + 0.5;
      if (validPosition) {
        if (currentTime > 0 || name === 'seeked') resumeAt = currentTime;
        lastDuration = duration;
        clearTimeout(timeout);
      }
      if (validPosition || name === 'ready' || name === 'play' || name === 'status') {
        if (lastDuration > 0) callbacks.current.onStatus({ message: '', canRetry: false });
        else {
          playerReady = true;
          showAttempt();
        }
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
    frame?.addEventListener('error', onError);
    window.addEventListener('message', onMessage);
    let lastPoll = 0;
    const requestStatus = () => {
      lastPoll = Date.now();
      frame?.contentWindow?.postMessage({ source: 'aniembed', version: 1, type: 'command', name: 'getStatus' }, aniflowOrigin);
    };
    const onVisibility = () => { if (!document.hidden) requestStatus(); };
    document.addEventListener('visibilitychange', onVisibility);
    const poll = window.setInterval(() => {
      // Never slow down startup, playing video or stall detection.
      if (lastDuration && lastPaused && Date.now() - lastPoll < (document.hidden ? 30000 : 10000)) return;
      requestStatus();
    }, 2000);
    return () => {
      finished = true;
      document.removeEventListener('visibilitychange', onVisibility);
      frame?.removeEventListener('error', onError);
      clearTimeout(timeout);
      clearStallTimer();
      clearInterval(poll);
      window.removeEventListener('message', onMessage);
    };
  }, [attempt, frameRef]);

  return attempt ? <iframe
    key={attempt.number}
    ref={frameRef}
    src={buildAniflowEmbedUrl({ ...initial, startAt: attempt.startAt }, attempt.source, attempt.server)}
    title={`${title} video player`}
    allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
    allowFullScreen
    sandbox="allow-scripts allow-same-origin allow-presentation"
    referrerPolicy="no-referrer"
  /> : null;
}
