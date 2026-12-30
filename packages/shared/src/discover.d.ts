export const categories: Record<string, number[]>;
export const archiveCategories: Record<string, string[]>;
export const sortOptions: Record<string, string>;
export const browseGenres: Record<string, number[]>;
export const recommendationBatchSize: number;
export interface ScoredRecommendation<T> {
  item: T;
  hits: number;
  score: number;
  sources?: { key: string; rank: number }[];
}
export function compareRecommendations<T>(a: ScoredRecommendation<T>, b: ScoredRecommendation<T>): number;
export const runtimeRanges: Record<string, { min?: number; max?: number; label: string }>;

export type VideoCategory = 'movie' | 'tv' | 'anime';

export interface ClassifiableMedia {
  type?: string;
  media_type?: string;
  originalLanguage?: string;
  original_language?: string;
  originCountries?: string[];
  origin_country?: string[];
  production_countries?: { iso_3166_1?: string }[];
  genreIds?: number[];
  genre_ids?: number[];
  genres?: { id: number | string }[];
}

export function isAnime(originalLanguage?: string, genreIds?: number[], originCountries?: string[]): boolean;
export function isAnimeTitle(item?: ClassifiableMedia | null): boolean;
export function videoCategory(item?: ClassifiableMedia | null): VideoCategory | 'comic';
export function matchesVideoCategory(item: ClassifiableMedia | null | undefined, filter?: string): boolean;
export function videoKindLabel(item?: ClassifiableMedia | null): string;
export function catalogFilters(params: URLSearchParams): {
  category: string;
  decade: number;
  sort: string;
  from: number;
  to: number;
  imdb: number;
  runtime: string;
};
export function discoverParams(
  type: 'movie' | 'tv',
  filters: { category?: string; extraCategory?: string; decade?: number; sort?: string; from?: number; to?: number; runtime?: string },
  collection?: string,
): Record<string, string | number>;
export function matchesCatalog(
  item: ClassifiableMedia & { year?: string | number; categories?: string[]; genre?: string },
  filters: { category?: string; decade?: number; from?: number; to?: number },
): boolean;
