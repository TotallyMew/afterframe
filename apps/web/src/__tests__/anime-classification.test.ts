import { expect, it } from 'vitest';
import { isAnimeTitle } from '@afterframe/shared/discover';
import { normalizeTitle } from '../catalog';

it('preserves production countries and the original catalog language for anime playback', () => {
  const raw = {
    id: 105248, name: 'Cyberpunk: Edgerunners', original_language: 'en', origin_country: ['JP', 'PL', 'US'],
    genres: [{ id: 16, name: 'Animation' }],
  };
  const title = normalizeTitle(raw, 'tv');
  expect(title.originalLanguage).toBe('en');
  expect(title.originCountries).toEqual(['JP', 'PL', 'US']);
  expect(isAnimeTitle(title)).toBe(true);
  title.originCountries!.push('GB');
  expect(raw.origin_country).toEqual(['JP', 'PL', 'US']);
  expect(isAnimeTitle(normalizeTitle({ id: 199, original_language: 'en', genres: [{ id: 16, name: 'Animation' }], production_countries: [{ iso_3166_1: 'JP' }] }, 'movie'))).toBe(true);
});
