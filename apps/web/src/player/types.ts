import type { ArchiveMedia, ArchiveTitle } from '@afterframe/shared/catalog';
import type { EpisodePosition, MediaType, Title } from '../catalog';

export const cineSrcOrigin = 'https://cinesrc.st';
export const bingeOrigin = 'https://bingeapi.st';

// Bound startup separately from rebuffering. The provider's default counts as an attempt.
export const SERVER_STARTUP_MS = 8_000;
export const MAX_SERVER_ATTEMPTS = 3;

export function serverAttemptMessage(provider: 'CineSrc', server: string | null | undefined, attempt: number): string {
  const label = server
    ? server.slice(0, 100).replace(/[-_]/g, ' ').replace(/\b[a-z]/g, letter => letter.toUpperCase())
    : 'Default server (awaiting server name)';
  return `${provider} · ${label} · attempt ${attempt} of ${MAX_SERVER_ATTEMPTS}`;
}

export const animePlayers = {
  binge: { label: 'BingeAPI', origin: bingeOrigin },
  emnex: { label: 'EmnexAnime', origin: 'https://api.emnexanime.site' },
  emnexmovies: { label: 'EmnexMovies', origin: 'https://api.emnexmovies.cc' },
  cinesrc: { label: 'CineSrc', origin: cineSrcOrigin },
};

export type AnimeProvider = keyof typeof animePlayers;

export function eligibleEmbedProviders(opts: {
  animeEligible: boolean;
  mediaType: MediaType;
  season?: number;
}): AnimeProvider[] {
  const canUseBinge = opts.mediaType === 'movie' || (opts.season ?? 1) > 0;
  const canUseEmnexMovies = opts.mediaType === 'movie' || (opts.season ?? 1) > 0;
  const base: AnimeProvider[] = opts.animeEligible
    ? ['emnex', 'cinesrc', 'binge']
    : canUseEmnexMovies
      ? ['cinesrc', 'emnexmovies', 'binge']
      : ['cinesrc', 'binge'];
  return canUseBinge ? base : base.filter(provider => provider !== 'binge');
}

export function pickInitialProvider(
  initialProvider: AnimeProvider | null,
  eligible: readonly AnimeProvider[],
): AnimeProvider {
  if (initialProvider && eligible.includes(initialProvider)) return initialProvider;
  return eligible[0] ?? 'cinesrc';
}

export function nextUntriedProvider(
  current: AnimeProvider,
  failed: ReadonlySet<AnimeProvider>,
  eligible: readonly AnimeProvider[],
): AnimeProvider | null {
  if (!eligible.length) return null;
  const startIdx = eligible.indexOf(current);
  for (let offset = 1; offset <= eligible.length; offset++) {
    const candidate = eligible[(startIdx + offset) % eligible.length];
    if (candidate !== current && !failed.has(candidate)) return candidate;
  }
  return null;
}

export interface EmnexSubtitle {
  lang: string;
  url: string;
  default?: boolean;
}

export interface EmnexTimingRange {
  start: number;
  end: number;
}

export interface EmnexServerOption {
  provider: string;
  type: 'sub' | 'dub';
}

export interface EmnexAvailableTypes {
  sub: boolean;
  dub: boolean;
}

export interface EmnexStreamData {
  provider: string;
  type: 'sub' | 'dub';
  hls: string;
  subtitles: EmnexSubtitle[];
  intro: EmnexTimingRange | null;
  outro: EmnexTimingRange | null;
  servers?: EmnexServerOption[];
  availableTypes?: EmnexAvailableTypes;
  fallbackFrom?: 'sub' | 'dub';
}

export interface EmnexMovieSource {
  id: string;
  label: string;
  quality: string;
  resolution: number;
  lang: string;
  hls: string;
}

export interface EmnexMoviesStreamData {
  adFree: boolean;
  sources: EmnexMovieSource[];
  subtitles: EmnexSubtitle[];
}

export interface HlsAudioTrackOption {
  index: number;
  label: string;
  language: string;
  enabled: boolean;
}

const animeShowAudioKey = 'afterframe.animeShowAudio';

export function readAnimeAudioPreference(showKey: string): 'sub' | 'dub' | null {
  try {
    const map = JSON.parse(localStorage.getItem(animeShowAudioKey) || 'null');
    if (map && typeof map === 'object') {
      const value = (map as Record<string, unknown>)[showKey];
      if (value === 'sub' || value === 'dub') return value;
    }
  } catch { /* Storage unavailable */ }
  return null;
}

export function writeAnimeAudioPreference(showKey: string, audio: 'sub' | 'dub') {
  try {
    const raw = JSON.parse(localStorage.getItem(animeShowAudioKey) || 'null');
    const map: Record<string, 'sub' | 'dub'> = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
    map[showKey] = audio;
    const keys = Object.keys(map);
    if (keys.length > 100) delete map[keys[0]];
    localStorage.setItem(animeShowAudioKey, JSON.stringify(map));
  } catch { /* Storage unavailable */ }
}

export const cineSrcServers = new Map<string, string>();
export const CINESRC_BACKUP_SERVERS = [
  'light', 'erebus', 'ember', 'comet', 'frost', 'wave',
  'orbit', 'storm', 'aurora', 'river', 'surge', 'mist', 'flux',
] as const;
export const segmentNames = { intro: 'Intro', recap: 'Recap', credits: 'Credits', preview: 'Preview' } as const;
export const speedOptions = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
export const episodeRangeSize = 15;

export interface NativeAudioTrack {
  enabled: boolean;
  label: string;
  language: string;
}

export interface NativeAudioTrackList extends EventTarget {
  readonly length: number;
  [index: number]: NativeAudioTrack;
}

export type VideoWithAudioTracks = HTMLVideoElement & {
  audioTracks?: NativeAudioTrackList;
  webkitDisplayingFullscreen?: boolean;
  webkitSupportsFullscreen?: boolean;
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
};

export interface CineRestoreState {
  time?: number;
  paused?: boolean;
  volume?: number;
  muted?: boolean;
  playbackRate?: number;
}

export type PlayerRoute =
  | { kind: 'catalog'; type: MediaType; id: number; season?: number; episode?: number }
  | { kind: 'edition'; key: string; watch: boolean; episodeKey?: string };

export interface ActiveMedia {
  item: Title;
  archive?: ArchiveTitle;
  episode?: EpisodePosition & { key?: string; duration?: number };
  nativeMedia?: ArchiveMedia;
  embed: boolean;
  progressKey: string;
}
