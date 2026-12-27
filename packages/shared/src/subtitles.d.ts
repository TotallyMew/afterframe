export interface SubtitleTrack {
  url: string;
  language: string;
  release: string;
  releaseGroup?: string;
  forced?: boolean;
  hearingImpaired?: boolean;
  closedCaption?: boolean;
  dubScript?: boolean;
  subScript?: boolean;
}

export interface SubtitleTimingDiff {
  offset: number;
  matches: number;
}

export interface SubtitleCuePosition {
  line?: number;
  position?: number;
  align?: 'start' | 'center' | 'end';
  anchor?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  isSign?: boolean;
}

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
  pos?: SubtitleCuePosition;
}

export function playbackLanguage(value?: string): string;
export function samePlaybackLanguage(first?: string, second?: string): boolean;
export function isForcedSubtitle(text?: string, title?: string): boolean;
export function isHearingImpairedSubtitle(text?: string): boolean;
export function isClosedCaptionSubtitle(text?: string): boolean;
export function isDubScriptSubtitle(text?: string): boolean;
export function extractSubtitleReleaseGroup(release?: string, explicitGroup?: string): string;
export function estimateSubtitleOffset(baseCues: SubtitleCue[], otherCues: SubtitleCue[]): SubtitleTimingDiff | null;
export function isSparseSubtitleTrack(cues: SubtitleCue[], durationSec: number): boolean;
export function orderTracksForAudio(
  tracks: SubtitleTrack[],
  options: { language: string; preferDubCaptions?: boolean },
): SubtitleTrack[];
export function findSubtitles(
  item: {
    id: number;
    type: 'movie' | 'tv';
    imdb?: string;
    title?: string;
    genreIds?: number[];
    originalLanguage?: string;
    originCountries?: string[];
    seasons?: { season_number: number; episode_count: number; virtual?: boolean }[];
  },
  episode: { season: number; number: number } | null | undefined,
  signal: AbortSignal,
): Promise<SubtitleTrack[]>;
export function loadSubtitle(track: SubtitleTrack, signal: AbortSignal): Promise<SubtitleCue[]>;
