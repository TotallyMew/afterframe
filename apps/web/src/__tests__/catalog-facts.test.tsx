import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { isUnreleased, normalizeTitle, today, type CatalogFact } from '../catalog';
import { applyCatalogFact, loadCatalogFacts } from '../catalog-facts';
import { ReleaseStatus, Score } from '../components';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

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
