import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { isMoviePlayable, isUnreleased, movieAvailability, normalizeTitle, today, type CatalogFact } from '../catalog';
import { applyCatalogFact, clearCatalogFactsCache, loadCatalogFacts } from '../catalog-facts';
import { ReleaseStatus, Score } from '../components';

afterEach(() => { cleanup(); clearCatalogFactsCache(); vi.restoreAllMocks(); });

it('explains absent IMDb ratings without inventing scores or confusing provider failures with unrated titles', () => {
  const { rerender } = render(<Score ratingStatus="unrated" mal={8.36} />);
  expect(screen.getByText('IMDb score unavailable')).toBeTruthy();
  expect(screen.getByText('8.36')).toBeTruthy();
  rerender(<Score ratingStatus="unavailable" />);
  expect(screen.getByText('IMDb unavailable')).toBeTruthy();
  expect(screen.queryByText('IMDb score unavailable')).toBeNull();
  rerender(<Score rating={{ score: 7.6 }} ratingStatus="unrated" />);
  expect(screen.queryByText('IMDb score unavailable')).toBeNull();
  expect(screen.getByText(/7\.6/)).toBeTruthy();
});

it('shows a dated unreleased label and handles unknown dates, production status, and release day', () => {
  const future = normalizeTitle({ id: 1, title: 'Future film', release_date: '2099-12-20' }, 'movie');
  render(<ReleaseStatus item={future} />);
  expect(screen.getByText(/Not yet released/).querySelector('time')?.dateTime).toBe('2099-12-20');
  expect(isUnreleased({ type: 'movie', date: today(), status: 'Released' })).toBe(false);
  expect(isUnreleased({ type: 'movie', date: '2001-01-01' })).toBe(false);
  expect(isUnreleased({ type: 'movie' })).toBe(false);
  expect(isUnreleased({ type: 'tv', date: '2099-12-20' })).toBe(false);
  cleanup();
  const planned = normalizeTitle({ id: 2, catalog_facts: { status: 'In Production' } }, 'movie');
  render(<ReleaseStatus item={planned} />);
  expect(screen.getByText('Not yet released')).toBeTruthy();
});

it('paints cached scores first, fetches every uncached batch, and continues after an optional lookup fails', async () => {
  const keys = Array.from({ length: 43 }, (_, index) => `movie:${index + 1}`);
  const updates: Record<string, CatalogFact>[] = [];
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/imdb/cached') return Response.json({ ratings: { 'movie-1': { score: 8.1 } } });
    const batch = url.searchParams.get('titles')!.split(',');
    expect(batch.length).toBeLessThanOrEqual(20);
    if (batch[0] === 'movie:21') return Response.json({ error: 'Provider unavailable' }, { status: 502 });
    return Response.json({ facts: Object.fromEntries(batch.map(key => [key.replace(':', '-'), { rating: { score: 7.5 } }])) });
  });
  await loadCatalogFacts([...keys, keys[0]], new AbortController().signal, facts => updates.push(facts));
  expect(updates[0]['movie-1'].rating?.score).toBe(8.1);
  expect(updates.at(-1)?.['movie-43'].rating?.score).toBe(7.5);
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it('stops enrichment and discards late responses after navigation aborts', async () => {
  const task = new AbortController();
  const onFacts = vi.fn();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    task.abort();
    return Response.json({ ratings: { 'movie-1': { score: 8 } } });
  });
  await loadCatalogFacts(['movie:1'], task.signal, onFacts);
  expect(onFacts).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('merges ratingStatus, status, rating, and mal consistently across title cards', () => {
  const base = normalizeTitle({ id: 7, title: 'Indie film' }, 'movie');
  const merged = applyCatalogFact(base, { rating: null, ratingStatus: 'unrated', status: 'In Production', mal: 8.1 });
  expect(merged.ratingStatus).toBe('unrated');
  expect(merged.status).toBe('In Production');
  expect(merged.mal).toBe(8.1);
  expect(merged.rating).toBeUndefined();
});

it('skips live /api/catalog/facts for already-rated released titles and reuses session cache', async () => {
  const releasedMovie = normalizeTitle({ id: 10, title: 'Old film', release_date: '2010-05-01' }, 'movie');
  const animeShow = normalizeTitle({ id: 11, name: 'Anime show', original_language: 'ja', genre_ids: [16], first_air_date: '2020-01-01' }, 'tv');
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/imdb/cached') {
      return Response.json({
        ratings: { 'movie-10': { score: 8.4 }, 'tv-11': { score: 8.7 } },
        facts: { 'movie-10': { rating: { score: 8.4 }, ratingStatus: 'rated', status: 'Released' } },
      });
    }
    const batch = url.searchParams.get('titles')!.split(',');
    expect(batch).toEqual(['tv:11']);
    return Response.json({ facts: { 'tv-11': { rating: { score: 8.7 }, ratingStatus: 'rated', mal: 8.92 } } });
  });

  const firstUpdates: Record<string, CatalogFact>[] = [];
  await loadCatalogFacts(['movie:10', 'tv:11'], new AbortController().signal, facts => firstUpdates.push(facts), [releasedMovie, animeShow]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(firstUpdates[0]['movie-10'].rating?.score).toBe(8.4);
  expect(firstUpdates.at(-1)?.['tv-11'].mal).toBe(8.92);

  // Second visit paints from session cache with zero network requests
  const secondUpdates: Record<string, CatalogFact>[] = [];
  await loadCatalogFacts(['movie:10', 'tv:11'], new AbortController().signal, facts => secondUpdates.push(facts), [releasedMovie, animeShow]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(secondUpdates[0]['movie-10'].rating?.score).toBe(8.4);
  expect(secondUpdates[0]['tv-11'].mal).toBe(8.92);
});

it('links IMDb and MAL ratings to external pages in a new tab when valid IDs are provided', () => {
  const { rerender } = render(<Score rating={{ score: 9.1, votes: 50000 }} mal={8.95} imdbId="tt0111161" malId={52991} malType="anime" />);
  const imdbLink = screen.getByRole('link', { name: /IMDb 9\.1/i });
  expect(imdbLink.getAttribute('href')).toBe('https://www.imdb.com/title/tt0111161/');
  expect(imdbLink.getAttribute('target')).toBe('_blank');
  expect(imdbLink.getAttribute('rel')).toBe('noopener noreferrer');

  const malLink = screen.getByRole('link', { name: /MyAnimeList 8\.95/i });
  expect(malLink.getAttribute('href')).toBe('https://myanimelist.net/anime/52991');
  expect(malLink.getAttribute('target')).toBe('_blank');
  expect(malLink.getAttribute('rel')).toBe('noopener noreferrer');

  rerender(<Score mal={9.05} malId={126287} malType="manga" />);
  const mangaMalLink = screen.getByRole('link', { name: /MyAnimeList 9\.05/i });
  expect(mangaMalLink.getAttribute('href')).toBe('https://myanimelist.net/manga/126287');

  // Invalid IDs stay plain non-link spans
  rerender(<Score rating={{ score: 7.5 }} mal={7.2} imdbId="javascript:alert(1)" malId={-5} />);
  expect(screen.queryByRole('link')).toBeNull();
});

it('distinguishes theatrical-only movies from digital/home releases and shows In theaters status', () => {
  const isoAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const isoAhead = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

  const recentTheatrical = normalizeTitle({
    id: 1170608,
    title: 'Dune: Part Three',
    release_date: isoAgo(1),
    status: 'Released',
    release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: `${isoAgo(1)}T00:00:00.000Z` }] }] },
  }, 'movie');
  expect(movieAvailability(recentTheatrical)).toBe('theatrical');
  expect(isMoviePlayable(recentTheatrical)).toBe(false);
  render(<ReleaseStatus item={recentTheatrical} />);
  expect(screen.getByText('In theaters')).toBeTruthy();
  cleanup();

  const futureDigital = normalizeTitle({
    id: 1170609,
    title: 'Scheduled Digital',
    release_date: isoAgo(10),
    status: 'Released',
    release_dates: {
      results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: `${isoAgo(10)}T00:00:00.000Z` }, { type: 4, release_date: `${isoAhead(20)}T00:00:00.000Z` }] }],
    },
  }, 'movie');
  expect(movieAvailability(futureDigital)).toBe('theatrical');
  expect(isMoviePlayable(futureDigital)).toBe(false);
  render(<ReleaseStatus item={futureDigital} />);
  expect(screen.getByText(/In theaters · Digital/)).toBeTruthy();
  cleanup();

  const dayOneStreaming = normalizeTitle({
    id: 1170610,
    title: 'Streaming Release',
    release_date: isoAgo(1),
    status: 'Released',
    release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 4, release_date: `${isoAgo(1)}T00:00:00.000Z` }] }] },
  }, 'movie');
  expect(movieAvailability(dayOneStreaming)).toBe('playable');
  expect(isMoviePlayable(dayOneStreaming)).toBe(true);

  const olderMovieWithoutDates = normalizeTitle({
    id: 550,
    title: 'Fight Club',
    release_date: isoAgo(60),
    status: 'Released',
  }, 'movie');
  expect(movieAvailability(olderMovieWithoutDates)).toBe('playable');
  expect(isMoviePlayable(olderMovieWithoutDates)).toBe(true);

  const inProduction = normalizeTitle({ id: 2, status: 'In Production' }, 'movie');
  expect(movieAvailability(inProduction)).toBe('unreleased');
  expect(isMoviePlayable(inProduction)).toBe(false);
});
