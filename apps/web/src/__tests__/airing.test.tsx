import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiringSchedulePage } from '../AiringSchedule';
import { airingCountdown, airingWeek, localDayKey } from '../airing';
import { CollectionTabs } from '../Catalogue';
import type { LibraryControls } from '../library';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Weekly airing schedule', () => {
  it('skips hidden refreshes and catches up only once when shown again', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ results: [] }));
    try {
      await act(async () => { render(<AiringSchedulePage type="tv" />); });
      hidden.mockReturnValue(true);
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => { await vi.advanceTimersByTimeAsync(15 * 60_000); });
      expect(fetch).toHaveBeenCalledTimes(1);
      hidden.mockReturnValue(false);
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { cleanup(); vi.useRealTimers(); }
  });

  it('keeps seven real day headers and matching entry placeholders in the selected loading layout', async () => {
    let finish!: (response: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { container } = render(<AiringSchedulePage type="tv" />);
    const board = screen.getByRole('region', { name: 'Seven-day airing schedule' });
    expect(board.getAttribute('aria-busy')).toBe('true');
    expect(board.querySelectorAll('.af-airing-day')).toHaveLength(7);
    expect(board.querySelectorAll('.af-airing-entry')).toHaveLength(21);
    expect(board.querySelectorAll('.af-airing-placeholders[aria-hidden="true"]')).toHaveLength(7);
    expect(container.querySelector('.af-placeholder-rows')).toBeNull();
    const headers = [...board.querySelectorAll('h3')].map(node => node.textContent);
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    expect(board.classList.contains('is-list')).toBe(true);
    finish(Response.json({ results: [{ id: 'one', title: 'Loaded show', episode: 1, airingAt: Date.now() / 1000, timeKnown: true, catalog: 'tv/123' }] }));
    await screen.findByText('Loaded show');
    expect(screen.getByRole('region', { name: 'Seven-day airing schedule' })).toBe(board);
    expect(board.getAttribute('aria-busy')).toBe('false');
    expect([...board.querySelectorAll('h3')].map(node => node.textContent)).toEqual(headers);
    expect(board.querySelector('.af-airing-placeholders')).toBeNull();
  });

  it('exposes schedule navigation beside Seasonal and All anime and on TV', () => {
    const { rerender } = render(<CollectionTabs type="anime" active="anime?view=schedule" />);
    expect(screen.getAllByRole('link').map(link => link.textContent)).toEqual(['Seasonal', 'All anime', 'Weekly airing schedule']);
    expect(screen.getByRole('link', { name: 'Weekly airing schedule' }).getAttribute('aria-current')).toBe('page');
    rerender(<CollectionTabs type="tv" active="tv" />);
    expect(screen.getByRole('link', { name: 'Weekly airing schedule' }).getAttribute('href')).toBe('/tv?view=schedule');
  });

  it('uses Sunday to Saturday calendar days and local midnight across DST', () => {
    const week = airingWeek(new Date(2026, 2, 10, 12), 0);
    expect(week.start.getDay()).toBe(0);
    expect(week.days.map(day => day.getDate())).toEqual([8, 9, 10, 11, 12, 13, 14]);
    expect(week.days.every(day => day.getHours() === 0)).toBe(true);
    expect(localDayKey(week.end)).toBe('2026-03-15');
    expect(localDayKey(airingWeek(new Date(2026, 11, 31), 1).end)).toBe('2027-01-10');
  });

  it('renders real episode metadata in the right day, highlights today and changes weeks', async () => {
    const week = airingWeek(new Date(), 0);
    const date = new Date(week.days[2]);
    date.setHours(18);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ results: [{
      id: 'episode-1', title: 'Example anime', episode: 8, airingAt: date.getTime() / 1000, timeKnown: true, catalog: 'tv/123', catalogSeason: 2,
    }] })));
    const { container } = render(<AiringSchedulePage type="anime" />);
    const link = await screen.findByRole('link', { name: /Example anime/ });
    expect(link.getAttribute('href')).toContain('/tv/123?');
    expect(link.getAttribute('href')).toContain('season=2');
    const tuesday = screen.getByRole('region', { name: /Tuesday,/ });
    expect(within(tuesday).getByText('Example anime')).toBeTruthy();
    expect(container.querySelector('[data-today="true"] h3')?.textContent).toContain('Today');
    fireEvent.click(screen.getByRole('button', { name: 'Next week' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'This week' })).toBeTruthy();
    const request = String(fetchMock.mock.calls[1][0]);
    expect(new URL(request, 'http://localhost').searchParams.get('from')).toBe(String(week.end.getTime() / 1000));
  });

  it('offers retry after provider failure and renders an empty schedule on recovery', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Schedule unavailable' }), { status: 502 }))
      .mockImplementation(async () => new Response(JSON.stringify({ results: [] })));
    render(<AiringSchedulePage type="tv" />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Live')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No catalog-matched weekly scripted episodes are scheduled for this week. Try another week.')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Weekly scripted series from US broadcasts & global streaming services/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('hides unavailable titles by default and labels them only after opting in', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => new Response(JSON.stringify({ unavailableCount: 1, results: String(input).includes('includeUnavailable=1') ? [{
      id: 'unmatched', title: 'Unknown Anime Season 3', episode: 2, airingAt: Date.now() / 1000, timeKnown: true,
    }] : [] })));
    render(<AiringSchedulePage type="anime" />);
    fireEvent.click(screen.getByRole('button', { name: /More filters/ }));
    const checkbox = await screen.findByRole('switch', { name: /Show unavailable titles/ });
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    expect(await screen.findByText(/No catalog titles are scheduled/)).toBeTruthy();
    expect(screen.queryByText('Not in catalog')).toBeNull();
    fireEvent.click(checkbox);
    expect(await screen.findByText('Not in catalog')).toBeTruthy();
    expect(String(fetchMock.mock.calls[1][0])).toContain('includeUnavailable=1');
    expect(screen.queryByRole('link', { name: /Unknown Anime/ })).toBeNull();
  });

  it('links TV entries directly to their verified catalog season and never falls back to title searches', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ results: [
      { id: 'tv-1', title: 'Weekly drama', season: 3, episode: 4, airingAt: Date.now() / 1000, timeKnown: true, catalog: 'tv/123', catalogSeason: 3, poster: 'https://image.tmdb.org/t/p/w185/example.jpg' },
      { id: 'tv-2', title: 'Unverified drama', season: 1, episode: 1, airingAt: Date.now() / 1000, timeKnown: true },
    ] })));
    render(<AiringSchedulePage type="tv" />);
    const link = await screen.findByRole('link', { name: /Weekly drama/ });
    expect(link.getAttribute('href')).toContain('/tv/123?');
    expect(link.getAttribute('href')).toContain('season=3');
    expect(screen.queryByRole('link', { name: /Unverified drama/ })).toBeNull();
    expect(screen.getByText('Not in catalog')).toBeTruthy();
    expect(link.querySelector('img')?.getAttribute('src')).toContain('image.tmdb.org');
  });

  it('counts down to an episode without displaying negative times', () => {
    const now = 1000000000;
    expect(airingCountdown(now / 1000 - 1, now)).toBe('Aired');
    expect(airingCountdown(now / 1000 + 1, now)).toBe('In 1m');
    expect(airingCountdown(now / 1000 + 3660, now)).toBe('In 1h 1m');
    expect(airingCountdown(now / 1000 + 2 * 86400 + 3600, now)).toBe('In 2d 1h');
  });

  it('sorts unsorted episodes, identifies next up, filters the library, and marks only verified aired episodes', async () => {
    // Keep the earlier episode in the same week, including when run after midnight on Sunday.
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 11, 9, 12).getTime());
    const mark = vi.fn(async () => true);
    const controls = { ready: true, isPending: () => false, problems: {}, library: { saved: { 'tv-1': {} }, watched: {}, progress: {} }, toggleSaved: vi.fn(), markEpisodesWatched: mark } as unknown as LibraryControls;
    const entries = [
      { id: 'later', title: 'Later episode with a very long complete title', airingAt: Date.now() / 1000 + 2040, catalog: 'tv/3' },
      { id: 'aired', title: 'Aired episode', airingAt: Date.now() / 1000 - 3600, catalog: 'tv/1' },
      { id: 'next', title: 'Next episode', airingAt: Date.now() / 1000 + 240, catalog: 'tv/2' },
    ].map(item => ({ ...item, timeKnown: true, episode: 1, catalogSeason: 1 }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => new Response(JSON.stringify(String(input).includes('airing-schedule') ? { results: entries }
      : String(input).includes('/season/') ? { episodes: [{ season_number: 1, episode_number: 1, air_date: '2020-01-01' }] }
      : { id: 1, name: 'Verified catalog series', overview: 'A real synopsis.', original_language: 'en' })));
    const { container } = render(<AiringSchedulePage type="tv" controls={controls} />);
    await screen.findByText('Aired episode');
    expect([...container.querySelectorAll('.af-airing-copy strong')].map(node => node.textContent)).toEqual(['Aired episode', 'Next episode', 'Later episode with a very long complete title']);
    expect(container.querySelector('.is-next strong')?.textContent).toBe('Next episode');
    fireEvent.click(screen.getByRole('combobox', { name: 'Titles' }));
    const libraryOption = await screen.findByRole('option', { name: 'My library' });
    fireEvent.pointerDown(libraryOption);
    fireEvent.mouseUp(libraryOption);
    fireEvent.click(libraryOption);
    expect(screen.queryByText('Next episode')).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: /Aired episode/ }));
    expect(await screen.findByText('A real synopsis.')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark watched' }));
    await waitFor(() => expect(mark).toHaveBeenCalledWith(expect.objectContaining({ key: 'tv-1', title: 'Verified catalog series' }), ['cinesrc-s1e1']));
    fireEvent.click(screen.getByRole('button', { name: 'Close episode details' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('includes shorts and children’s anime only when requested and preserves the availability filter', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => new Response(JSON.stringify({ results: String(input).includes('includeShortsAndKids=1') ? [{
      id: 'short', title: 'GelPiyo 2', episode: 6, airingAt: Date.now() / 1000, timeKnown: true, catalog: 'tv/309774',
    }] : [] })));
    render(<AiringSchedulePage type="anime" />);
    fireEvent.click(screen.getByRole('button', { name: /More filters/ }));
    const shorts = await screen.findByRole('switch', { name: "Include shorts & children's anime" });
    expect((shorts as HTMLInputElement).checked).toBe(false);
    expect(await screen.findByText(/No episodes match these filters/)).toBeTruthy();
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('includeShortsAndKids');
    fireEvent.click(shorts);
    expect(await screen.findByRole('link', { name: /GelPiyo 2/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: /Show unavailable titles/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(String(fetchMock.mock.calls[2][0])).toContain('includeShortsAndKids=1');
    expect(String(fetchMock.mock.calls[2][0])).toContain('includeUnavailable=1');
    await screen.findByRole('link', { name: /GelPiyo 2/ });
    fireEvent.click(shorts);
    expect(await screen.findByText(/No episodes match these filters/)).toBeTruthy();
    expect(String(fetchMock.mock.calls[3][0])).not.toContain('includeShortsAndKids');
    expect(String(fetchMock.mock.calls[3][0])).toContain('includeUnavailable=1');
  });
});
