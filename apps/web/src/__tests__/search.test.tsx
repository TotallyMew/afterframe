import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Header } from '../components';
import { Catalogue } from '../Catalogue';
import type { Title } from '../catalog';
import type { LibraryControls } from '../library';

const anime: Title = { key: 'movie-810693', id: 810693, type: 'movie', title: 'Jujutsu Kaisen 0', year: '2021', originalLanguage: 'ja', genreIds: [16] };
const movie: Title = { key: 'movie-550', id: 550, type: 'movie', title: 'Nocturne', year: '2020' };
const comics = [{ key: 'comic-kaisen', id: 'kaisen', type: 'comic', title: 'Jujutsu Kaisen', year: 2018, format: 'manga', malId: 113138 }];

function controls(): LibraryControls {
  return {
    account: null,
    library: { saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {}, notifications: {} },
    ready: true,
    state: 'guest',
    isPending: () => false,
    problems: {},
  } as unknown as LibraryControls;
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

function mockSearch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL(String(input), window.location.origin);
    if (url.pathname === '/api/search') {
      const type = url.searchParams.get('type');
      return json({ results: [
        ...(!type || type === 'anime' ? [{ id: anime.id, media_type: 'movie', title: anime.title, release_date: '2021-12-24', original_language: 'ja', genre_ids: [16] }] : []),
        ...(!type || type === 'movie' ? [{ id: movie.id, media_type: 'movie', title: movie.title, release_date: '2020-10-13' }] : []),
      ] });
    }
    if (url.pathname === '/api/comics') return json({ results: comics });
    if (url.pathname === '/api/catalog/facts') return json({ facts: { [anime.key]: { rating: { score: 7.8 }, mal: 8.35 } } });
    if (url.pathname === '/api/mal/manga/batch') return json({ ratings: { '113138': 8.4 } });
    return json({});
  });
}

async function openSearch(libraryControls = controls()) {
  render(<Header controls={libraryControls} route="home" />);
  fireEvent.keyDown(window, { key: '/' });
  return screen.findByRole('combobox', { name: 'Search movies, TV, anime, and manga' });
}

describe('Search palette', () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it.each([['', '/search'], ['&type=movie', '/movies']])('can remove the only search filter %s', async (suffix, destination) => {
    mockSearch();
    render(<Catalogue route={'search?q=matrix' + suffix} controls={controls()} />);
    const remove = await screen.findByRole('link', { name: 'Remove filter Search: matrix' });
    expect(remove.getAttribute('href')).toBe(destination);
    expect(screen.getAllByRole('link', { name: 'Clear filters' })[0].getAttribute('href')).toBe(destination);
  });

  it.each([['anime', 'category', 'Drama'], ['comic', 'genre', '00000000-0000-0000-0000-000000000001']])('sends the active genre for %s results', async (type, key, genre) => {
    const fetch = mockSearch();
    render(<Catalogue route={`search?q=test&type=${type}&${key}=${genre}`} controls={controls()} />);
    await waitFor(() => expect(fetch.mock.calls.some(([input]) => {
      const url = new URL(String(input), window.location.origin);
      return url.pathname === (type === 'comic' ? '/api/comics' : '/api/search') && url.searchParams.get(key) === genre;
    })).toBe(true));
  });

  it('groups continue items and commands, selects the first item, and opens the keyboard selection', async () => {
    const state = controls();
    state.library.progress[movie.key] = { item: movie, time: 60, duration: 5400, updated: 1 };
    const input = await openSearch(state);
    const watching = screen.getByRole('group', { name: 'Continue watching' });
    const commands = screen.getByRole('group', { name: 'Commands' });
    const first = within(watching).getByRole('option');
    expect(first.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(first.id);
    expect(input.getAttribute('spellcheck')).toBe('false');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(within(commands).getByRole('option', { name: /Watch Party/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(window.location.pathname).toBe('/party');
  });

  it('selects arriving results and lets directional navigation reach filters and all results', async () => {
    mockSearch();
    const input = await openSearch();
    fireEvent.change(input, { target: { value: 'kaisen' } });
    expect(screen.getByText('Searching…')).toBeTruthy();
    const first = await screen.findByRole('option', { name: /Jujutsu Kaisen 0/ });
    await waitFor(() => expect(first.textContent).toContain('8.35'));
    expect(first.getAttribute('aria-selected')).toBe('true');
    expect(first.querySelector('.af-search-result-meta')?.textContent).toContain('Anime movie · 2021');
    expect(within(first).getByText('IMDb').closest('.af-score')).toBeTruthy();
    expect(within(first).getByText('MAL').closest('.af-score')).toBeTruthy();

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'All' }));
    expect(first.getAttribute('aria-selected')).toBe('true');
    const options = screen.getAllByRole('option');
    input.focus();
    for (let index = 1; index < options.length; index++) fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options.at(-1)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'See all results' }));
    input.focus();
    for (let index = 1; index < options.length; index++) fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(window.location.pathname).toBe(`/movie/${anime.id}`);
  });

  it('returns selection to the first row when the palette is reopened', async () => {
    const input = await openSearch();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /Library Collection/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Close search' }));
    await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
    fireEvent.keyDown(window, { key: '/' });
    const reopened = await screen.findByRole('combobox');
    const first = screen.getAllByRole('option')[0];
    expect(first.getAttribute('aria-selected')).toBe('true');
    expect(reopened.getAttribute('aria-activedescendant')).toBe(first.id);
  });

  it('filters remote and saved titles, resets selection, and carries the filter into full search', async () => {
    const fetch = mockSearch();
    const state = controls();
    state.library.saved[anime.key] = { ...anime, added: 1 };
    const input = await openSearch(state);
    fireEvent.change(input, { target: { value: 'kaisen' } });
    await screen.findByRole('option', { name: /Nocturne/ });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('button', { name: 'Manga' }));

    const manga = await screen.findByRole('option', { name: /Jujutsu Kaisen.*2018/ });
    expect(manga.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('option', { name: /Jujutsu Kaisen 0/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Nocturne/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Manga' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Movies' }));
    await screen.findByRole('option', { name: /Nocturne/ });
    expect(fetch.mock.calls.some(([url]) => String(url).includes('&type=movie'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'See all results' }));
    expect(window.location.pathname).toBe('/search');
    expect(new URLSearchParams(window.location.search).get('type')).toBe('movie');
  });

  it('does not get stuck loading when only surrounding whitespace changes', async () => {
    const fetch = mockSearch();
    const input = await openSearch();
    fireEvent.change(input, { target: { value: 'kaisen' } });
    await screen.findByRole('option', { name: /Jujutsu Kaisen 0/ });
    await waitFor(() => expect(screen.queryByText('Searching…')).toBeNull());
    const callCount = fetch.mock.calls.length;
    fireEvent.change(input, { target: { value: ' kaisen ' } });
    expect(screen.queryByText('Searching…')).toBeNull();
    expect(screen.getByRole('option', { name: /Jujutsu Kaisen 0/ })).toBeTruthy();
    expect(fetch.mock.calls.length).toBe(callCount);
  });

  it('shows an error and supports retry when the selected catalog fails', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ error: 'Manga search is unavailable.' }, 503));
    const input = await openSearch();
    fireEvent.click(screen.getByRole('button', { name: 'Manga' }));
    fireEvent.change(input, { target: { value: 'kaisen' } });
    await screen.findByText('Manga search is unavailable.');
    fetch.mockResolvedValue(json({ results: comics }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry suggestions' }));
    await screen.findByRole('option', { name: /Jujutsu Kaisen.*2018/ });
    expect(screen.queryByText('Manga search is unavailable.')).toBeNull();
  });
});
