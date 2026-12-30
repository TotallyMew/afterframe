import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmProvider, useConfirm } from '../ConfirmDialog';
import { clearGuestLibrary, guestSummary, indexLibraryProgress, isWatchedKey, resumeEntries, resumeFor, titleCoverage, useLibrary, watchedEpisodeCount } from '../library';
import { clearPendingPlayback, readOfflineReading, removeOfflineReading, saveOfflineReading } from '../offline-reading';
import type { Title } from '../catalog';

const sampleMovie: Title = {
  key: 'movie-42',
  id: 42,
  type: 'movie',
  title: 'Arrival',
  year: '2016',
};

const sampleSeries: Title = {
  key: 'tv-99',
  id: 99,
  type: 'tv',
  title: 'Severance',
  year: '2022',
  totalEpisodes: 2,
};

function Harness({ series = sampleSeries }: Readonly<{ series?: Title }>) {
  const confirm = useConfirm();
  const controls = useLibrary(confirm);
  return <div>
    <p data-testid="state">{controls.state}</p>
    <p data-testid="saved">{controls.library.saved[sampleMovie.key] ? 'yes' : 'no'}</p>
    <p data-testid="series-status">{controls.library.saved[series.key]?.watchStatus ?? 'none'}</p>
    <p data-testid="series-completed-at">{controls.library.saved[series.key]?.completedAt ?? 'none'}</p>
    <p data-testid="msg">{controls.mutationMessage}</p>
    <p data-testid="error">{controls.error}</p>
    <p data-testid="recoverable">{controls.recoverable.length}</p>
    <button type="button" onClick={() => void controls.toggleSaved(sampleMovie)}>Toggle save</button>
    <button type="button" onClick={() => void controls.toggleWatched(series, `${series.key}/cinesrc-s1e1`)}>Watch ep 1</button>
    <button type="button" onClick={() => void controls.toggleWatched(series, `${series.key}/cinesrc-s1e2`)}>Watch ep 2</button>
    <button type="button" onClick={() => void controls.toggleWatched(series, `${series.key}/s1e1`)}>Watch legacy ep 1</button>
    <button type="button" onClick={() => void controls.toggleWatched(series, `${series.key}/cinesrc-s0e1`)}>Watch special 1</button>
    <button type="button" onClick={() => void controls.markEpisodesWatched(series, ['cinesrc-s1e1', 'cinesrc-s1e2'])}>Mark season watched</button>
    <button type="button" onClick={() => void controls.setStatus(series, 'hold', { id: series.id })}>Put series on hold</button>
    <button type="button" onClick={() => void controls.setStatus(series, 'dropped', { id: series.id })}>Drop series</button>
    <button type="button" onClick={() => void controls.setStatus(series, 'completed', {
      id: series.id, number_of_episodes: 9, number_of_seasons: 2,
      seasons: [{ season_number: 0, name: 'Specials', episode_count: 7 }, { season_number: 1, name: 'Season 1', episode_count: 2 }],
      last_episode_to_air: { season_number: 1, episode_number: 2, name: 'Finale', air_date: '2020-01-01' },
    })}>Complete series</button>
    <button type="button" onClick={() => controls.recordProgress(`${series.key}/s1e1`, {
      item: series,
      episode: { season: 1, number: 1 },
      time: 20,
      duration: 2400,
      updated: Date.now(),
      ranges: [[0, 20]],
    })}>Brief click</button>
    <button type="button" onClick={() => controls.recordProgress(`${series.key}/s1e1`, {
      item: series,
      episode: { season: 1, number: 1 },
      time: 300,
      duration: 2400,
      updated: Date.now(),
      ranges: [[0, 300]],
    })}>Watch 5 min</button>
    <button type="button" onClick={() => void controls.setPreference('autoAddWatching', false, 'Auto-add')}>Disable auto-add</button>
    {controls.undoable && <button type="button" onClick={() => void controls.undo(controls.undoable!)}>Undo</button>}
  </div>;
}

describe('useLibrary and ConfirmProvider', () => {
  it('batches large imports and preserves guest data if a later batch skips an entry', async () => {
    localStorage.setItem('afterframe.saved', JSON.stringify({ [sampleMovie.key]: { ...sampleMovie, added: 1 } }));
    const sizes: number[] = [];
    const snapshots: boolean[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) === '/api/account/import') {
        const body = String(init?.body);
        expect(new TextEncoder().encode(body).length).toBeLessThan(2_097_152);
        const count = Object.keys(JSON.parse(body).library.saved).length;
        sizes.push(count);
        snapshots.push(JSON.parse(body).includeLibrary);
        const skipped = sizes.length === 2 ? 1 : 0;
        return Response.json({ ok: true, totalImported: count - skipped, skipped, library: snapshots.at(-1) ? {} : undefined });
      }
      return Response.json({ account: { id: 31, username: 'reader' }, library: {} });
    });
    const { result } = renderHook(() => useLibrary());
    await waitFor(() => expect(result.current.state).toBe('account'));
    const saved = Object.fromEntries(Array.from({ length: 5100 }, (_, id) => [
      'movie-' + id, { ...sampleMovie, id, key: 'movie-' + id, title: '映'.repeat(240), added: 1 },
    ]));
    await act(async () => {
      expect(await result.current.importLibrary({ saved }, { clearGuest: true })).toEqual({ totalImported: 5099, skipped: 1 });
    });
    expect(sizes.length).toBeGreaterThan(1);
    expect(snapshots).toEqual(sizes.map((_, index) => index === sizes.length - 1));
    expect(sizes.every(size => size <= 5000)).toBe(true);
    expect(guestSummary().saved).toBe(1);
  });

  it('completes only regular episodes, corrects the total, and leaves specials and their playback progress alone', async () => {
    localStorage.setItem('afterframe.saved', JSON.stringify({ [sampleSeries.key]: { ...sampleSeries, added: 1, watchStatus: 'watching' } }));
    const special = { item: sampleSeries, episode: { season: 0, number: 1 }, time: 100, duration: 200, ranges: [[0, 100]], updated: 1 };
    localStorage.setItem('afterframe.progress', JSON.stringify({ 'tv-99/cinesrc-s0e1': special }));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json(String(input) === '/api/account'
      ? { account: null, library: null }
      : { episodes: [1, 2].map(number => ({ season_number: 1, episode_number: number, name: `Episode ${number}`, air_date: '2020-01-01' })) }));
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));
    fireEvent.click(screen.getByRole('button', { name: 'Complete series' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark completed' }));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('completed'));
    expect(JSON.parse(localStorage.getItem('afterframe.saved')!)[sampleSeries.key].totalEpisodes).toBe(2);
    expect(Object.keys(JSON.parse(localStorage.getItem('afterframe.watched')!)).sort()).toEqual(['tv-99/cinesrc-s1e1', 'tv-99/cinesrc-s1e2']);
    expect(JSON.parse(localStorage.getItem('afterframe.progress')!)['tv-99/cinesrc-s0e1']).toEqual(special);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/season/0'))).toBe(false);
  });

  it('completes without prompting when all aired episodes are already watched and only counts unwatched episodes in the prompt', async () => {
    localStorage.setItem('afterframe.saved', JSON.stringify({ [sampleSeries.key]: { ...sampleSeries, added: 1, watchStatus: 'watching' } }));
    localStorage.setItem('afterframe.watched', JSON.stringify({
      'tv-99/cinesrc-s1e1': { item: sampleSeries, updated: 1 },
      'tv-99/cinesrc-s1e2': { item: sampleSeries, updated: 1 },
    }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json(String(input) === '/api/account'
      ? { account: null, library: null }
      : { episodes: [1, 2].map(number => ({ season_number: 1, episode_number: number, name: `Episode ${number}`, air_date: '2020-01-01' })) }));
    const { unmount } = render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));
    fireEvent.click(screen.getByRole('button', { name: 'Complete series' }));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('completed'));
    expect(screen.queryByRole('button', { name: 'Mark completed' })).toBeNull();
    unmount();

    localStorage.setItem('afterframe.saved', JSON.stringify({ [sampleSeries.key]: { ...sampleSeries, added: 1, watchStatus: 'watching' } }));
    localStorage.setItem('afterframe.watched', JSON.stringify({
      'tv-99/cinesrc-s1e1': { item: sampleSeries, updated: 1 },
    }));
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));
    fireEvent.click(screen.getByRole('button', { name: 'Complete series' }));
    expect(await screen.findByText(/Mark 1 aired episode of “Severance” as watched\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mark completed' }));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('completed'));
  });

  it('excludes legacy and current specials from episode counts and partial series coverage', () => {
    const item = { ...sampleSeries, totalEpisodes: 2 };
    const library = { saved: {}, watched: {
      'tv-99/cinesrc-s1e1': { item, updated: 1 }, 'tv-99/cinesrc-s0e1': { item, updated: 1 }, 'tv-99/s0e2': { item, updated: 1 },
    }, progress: { 'tv-99/s0e3': { item, time: 100, duration: 200, updated: 2, ranges: [[0, 100]] as [number, number][] } }, ratings: {}, reading: {}, history: {}, notifications: {}, preferences: {} };
    expect(watchedEpisodeCount(item, library)).toEqual({ watched: 1, total: 2 });
    expect(titleCoverage(item, library)).toBe(50);
  });

  it('scans a large watched list a constant number of times across title cards and preserves resume positions', () => {
    let scans = 0;
    const items = Array.from({ length: 200 }, (_, i) => ({ ...sampleSeries, key: 'tv-' + i, totalEpisodes: 40 }));
    const watched = new Proxy(Object.fromEntries(items.flatMap(item =>
      Array.from({ length: 35 }, (_, i) => [item.key + '/s1e' + (i + 1), { item, updated: 1 }]))),
    { ownKeys: obj => { scans++; return Reflect.ownKeys(obj); } });
    const progress = { item: items[0], time: 100, duration: 200, updated: 2, ranges: [[0, 100]] as [number, number][] };
    const library = { saved: {}, watched, progress: { 'tv-0/s1e36': progress }, ratings: {}, reading: {}, history: {}, notifications: {}, preferences: {} };
    const index = indexLibraryProgress(library);
    for (const item of items) {
      expect(index.counts.get(item.key)).toBe(35);
      expect(titleCoverage(item, library, index)).toBe(item === items[0] ? 88 : 87);
    }
    expect(index.resume.get('tv-0')).toBe(progress);
    expect(scans).toBeLessThanOrEqual(2);
  });

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reopens a completed guest anime when an unwatched episode airs and persists the correction', async () => {
    const series = { ...sampleSeries, originalLanguage: 'ja', watchStatus: 'completed', added: Date.now() - 86400000, completedAt: Date.now() - 3600000 };
    const watched = { 'tv-99/cinesrc-s1e1': { item: sampleSeries, updated: Date.now() - 3600000 } };
    localStorage.setItem('afterframe.saved', JSON.stringify({ [series.key]: series }));
    localStorage.setItem('afterframe.watched', JSON.stringify(watched));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json(String(input) === '/api/account'
      ? { account: null, library: null }
      : { last_episode_to_air: { season_number: 1, episode_number: 2, air_date: new Date().toISOString().slice(0, 10) } }));
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('watching'));
    const persisted = JSON.parse(localStorage.getItem('afterframe.saved')!)[series.key];
    expect(persisted.completedAt).toBeUndefined();
    expect(persisted.added).toBe(series.added);
    expect(JSON.parse(localStorage.getItem('afterframe.watched')!)).toEqual(watched);
  });

  it.each(['already watched', 'future', 'missing', 'provider failure'])('keeps a guest series completed for %s episodes', async scenario => {
    localStorage.setItem('afterframe.saved', JSON.stringify({ [sampleSeries.key]: { ...sampleSeries, added: 1, watchStatus: 'completed', completedAt: 2 } }));
    if (scenario === 'already watched') localStorage.setItem('afterframe.watched', JSON.stringify({ 'tv-99/s1e2': { item: sampleSeries, updated: 1 } }));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (String(input) === '/api/account') return Response.json({ account: null, library: null });
      if (scenario === 'provider failure') return Response.json({ error: 'Unavailable' }, { status: 503 });
      return Response.json({ last_episode_to_air: scenario === 'missing' ? null : {
        season_number: 1, episode_number: 2, air_date: scenario === 'future' ? '2099-01-01' : '2020-01-01',
      } });
    });
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('series-status').textContent).toBe('completed');
    expect(screen.getByTestId('state').textContent).toBe('guest');
  });

  it('does not overwrite a manual status change while a release check is pending', async () => {
    localStorage.setItem('afterframe.saved', JSON.stringify({ [sampleSeries.key]: { ...sampleSeries, added: 1, watchStatus: 'completed', completedAt: 2 } }));
    let resolveDetails!: (response: Response) => void;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => String(input) === '/api/account'
      ? Response.json({ account: null, library: null })
      : new Promise<Response>(resolve => { resolveDetails = resolve; }));
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Put series on hold' }));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('hold'));
    await act(async () => resolveDetails(Response.json({ last_episode_to_air: { season_number: 1, episode_number: 2, air_date: '2020-01-01' } })));
    expect(screen.getByTestId('series-status').textContent).toBe('hold');
    expect(JSON.parse(localStorage.getItem('afterframe.saved')!)[sampleSeries.key].watchStatus).toBe('hold');
  });

  it('leaves idle accounts asleep and revalidates once on the next interaction', async () => {
    vi.useFakeTimers();
    const account = { id: 12, username: 'syncer' };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ account, cursor: 'a', library: {} }))
      .mockResolvedValueOnce(Response.json({ account, cursor: 'b', partial: true, library: { saved: { one: sampleMovie } } }))
      .mockResolvedValueOnce(Response.json({ account: null, library: null }));
    const { result } = renderHook(() => useLibrary());
    await act(async () => { await vi.advanceTimersByTimeAsync(90 * 60_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.pointerDown(document.body);
      fireEvent.click(document.body);
      fireEvent.keyDown(document.body, { key: 'Tab' });
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]?.headers).toEqual({ 'X-Library-Revision': 'a' });
    expect(result.current.library.saved.one).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'afterframe.account-sync', newValue: JSON.stringify({ accountId: null }),
      }));
    });
    expect(result.current.state).toBe('guest');
    expect(result.current.library.saved.one).toBeUndefined();
  });

  it('checks for newly aired episodes while a guest library stays open', async () => {
    vi.useFakeTimers();
    let episode = 1;
    localStorage.setItem('afterframe.saved', JSON.stringify({ [sampleSeries.key]: { ...sampleSeries, added: 1, watchStatus: 'completed', completedAt: 2 } }));
    localStorage.setItem('afterframe.watched', JSON.stringify({ 'tv-99/cinesrc-s1e1': { item: sampleSeries, updated: 1 } }));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json(String(input) === '/api/account'
      ? { account: null, library: null }
      : { last_episode_to_air: { season_number: 1, episode_number: episode, air_date: '2020-01-01' } }));
    await act(async () => { render(<ConfirmProvider><Harness /></ConfirmProvider>); });
    expect(screen.getByTestId('series-status').textContent).toBe('completed');
    episode = 2;
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60000); });
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/account')).toHaveLength(1);
    expect(screen.getByTestId('series-status').textContent).toBe('watching');
  });

  it('saves, confirms removal via Base UI dialog, and undoes guest edits', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ account: null, library: null }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));

    fireEvent.click(screen.getByText('Toggle save'));
    await waitFor(() => expect(screen.getByTestId('saved').textContent).toBe('yes'));

    // Removing opens Base UI confirm dialog (never window.confirm)
    fireEvent.click(screen.getByText('Toggle save'));
    const confirmBtn = await screen.findByRole('button', { name: 'Remove' });
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(screen.getByTestId('saved').textContent).toBe('no'));

    // Undo restores the removed movie
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(screen.getByTestId('saved').textContent).toBe('yes'));
  });

  it('transitions to expired state and defers edit on 401', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/account') {
        return new Response(JSON.stringify({ account: { id: 7, username: 'alex' }, library: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'Sign in to update this library.' }), { status: 401, headers: { 'content-type': 'application/json' } });
    });

    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('account'));

    fireEvent.click(screen.getByText('Toggle save'));
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('expired'));
    expect(screen.getByTestId('error').textContent).toContain('alex');
    expect(JSON.parse(sessionStorage.getItem('afterframe.deferred-edits') || '[]')).toHaveLength(1);
  });

  it('auto-adds a series as Watching after meaningful playback or an episode, and respects the setting toggle', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ account: null, library: null }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));

    // A brief 20-second click should NOT auto-add the series
    fireEvent.click(screen.getByText('Brief click'));
    expect(screen.getByTestId('series-status').textContent).toBe('none');

    // Watching 5 minutes auto-adds the series as Watching
    fireEvent.click(screen.getByText('Watch 5 min'));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('watching'));

    // When disabled in settings, marking an episode watched does not re-add an unsaved series
    cleanup();
    localStorage.clear();
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));
    fireEvent.click(screen.getByText('Disable auto-add'));
    await waitFor(() => expect(JSON.parse(localStorage.getItem('afterframe.preferences') || '{}').autoAddWatching).toBe(false));
    fireEvent.click(screen.getByText('Watch ep 1'));
    await waitFor(() => expect(Object.keys(JSON.parse(localStorage.getItem('afterframe.watched') || '{}'))).toContain('tv-99/cinesrc-s1e1'));
    expect(screen.getByTestId('series-status').textContent).toBe('none');
  });

  it('automatically marks a series completed when all regular episodes are watched and reopens when unmarking one', async () => {
    localStorage.setItem('afterframe.saved', JSON.stringify({
      [sampleSeries.key]: { ...sampleSeries, added: 1, watchStatus: 'planned' },
    }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ account: null, library: null }),
    );
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));

    // Watching episode 1 transitions planned -> watching
    fireEvent.click(screen.getByRole('button', { name: 'Watch ep 1' }));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('watching'));

    // Watching a special or duplicate legacy key for episode 1 must NOT trigger completion
    fireEvent.click(screen.getByRole('button', { name: 'Watch special 1' }));
    await waitFor(() => expect(Object.keys(JSON.parse(localStorage.getItem('afterframe.watched') || '{}'))).toContain('tv-99/cinesrc-s0e1'));
    expect(screen.getByTestId('series-status').textContent).toBe('watching');

    fireEvent.click(screen.getByRole('button', { name: 'Watch legacy ep 1' }));
    await waitFor(() => expect(Object.keys(JSON.parse(localStorage.getItem('afterframe.watched') || '{}'))).toContain('tv-99/s1e1'));
    expect(screen.getByTestId('series-status').textContent).toBe('watching');

    // Watching the final regular episode transitions watching -> completed with completedAt
    fireEvent.click(screen.getByRole('button', { name: 'Watch ep 2' }));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('completed'));
    expect(screen.getByTestId('series-completed-at').textContent).not.toBe('none');

    // Unwatching a special keeps the series completed
    fireEvent.click(screen.getByRole('button', { name: 'Watch special 1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark unwatched' }));
    await waitFor(() => expect(Object.keys(JSON.parse(localStorage.getItem('afterframe.watched') || '{}'))).not.toContain('tv-99/cinesrc-s0e1'));
    expect(screen.getByTestId('series-status').textContent).toBe('completed');

    // Unwatching a regular episode moves completed -> watching and clears completedAt
    fireEvent.click(screen.getByRole('button', { name: 'Watch ep 2' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark unwatched' }));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('watching'));
    expect(screen.getByTestId('series-completed-at').textContent).toBe('none');

    // Undo restores both the watched episode and completed status
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('completed'));
    expect(Object.keys(JSON.parse(localStorage.getItem('afterframe.watched') || '{}'))).toContain('tv-99/cinesrc-s1e2');
  });

  it('auto-completes via Mark season watched and preserves hold/dropped or autoAddWatching=false', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ account: null, library: null }),
    );
    const { unmount } = render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));

    // Unsaved series with autoAddWatching enabled auto-adds directly as completed when all episodes are marked
    fireEvent.click(screen.getByRole('button', { name: 'Mark season watched' }));
    await waitFor(() => expect(screen.getByTestId('series-status').textContent).toBe('completed'));
    unmount();

    // Respects hold and dropped statuses
    for (const status of ['hold', 'dropped'] as const) {
      localStorage.clear();
      localStorage.setItem('afterframe.saved', JSON.stringify({
        [sampleSeries.key]: { ...sampleSeries, added: 1, watchStatus: status },
      }));
      const view = render(<ConfirmProvider><Harness /></ConfirmProvider>);
      await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));
      fireEvent.click(screen.getByRole('button', { name: 'Mark season watched' }));
      await waitFor(() => expect(Object.keys(JSON.parse(localStorage.getItem('afterframe.watched') || '{}'))).toContain('tv-99/cinesrc-s1e2'));
      expect(screen.getByTestId('series-status').textContent).toBe(status);
      view.unmount();
    }

    // Respects autoAddWatching: false when unsaved
    localStorage.clear();
    localStorage.setItem('afterframe.preferences', JSON.stringify({ autoAddWatching: false }));
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));
    fireEvent.click(screen.getByRole('button', { name: 'Mark season watched' }));
    await waitFor(() => expect(Object.keys(JSON.parse(localStorage.getItem('afterframe.watched') || '{}'))).toContain('tv-99/cinesrc-s1e2'));
    expect(screen.getByTestId('series-status').textContent).toBe('none');
  });

  it('clears guest preferences in clearGuestLibrary and removes offline/pending reading entries cleanly', async () => {
    localStorage.setItem('afterframe.preferences', JSON.stringify({ autoplay: false }));
    expect(guestSummary().preferences).toBe(1);
    expect(guestSummary().total).toBe(1);
    await clearGuestLibrary();
    expect(guestSummary().preferences).toBe(0);
    expect(guestSummary().total).toBe(0);

    const comicItem = { key: 'comic-c1', id: 'c1', type: 'comic' as const, title: 'Manga 1' };
    saveOfflineReading({
      item: comicItem,
      chapter: 'ch-1',
      label: 'Chapter 1',
      language: 'en',
      listPage: 1,
      page: 5,
      updated: 1000,
    }, 42, true);
    expect(readOfflineReading('comic-c1', 42)?.page).toBe(5);
    expect(JSON.parse(localStorage.getItem('afterframe.pendingPlayback.42') || '{}')['reading/comic-c1']).toBeTruthy();

    removeOfflineReading(42, 'comic-c1');
    expect(readOfflineReading('comic-c1', 42)).toBeUndefined();
    expect(JSON.parse(localStorage.getItem('afterframe.pendingPlayback.42') || '{}')['reading/comic-c1']).toBeUndefined();

    saveOfflineReading({
      item: comicItem,
      chapter: 'ch-1',
      label: 'Chapter 1',
      language: 'en',
      listPage: 1,
      page: 7,
      updated: 2000,
    }, 42, true);
    clearPendingPlayback(42);
    expect(localStorage.getItem('afterframe.pendingPlayback.42')).toBeNull();
  });

  it('replaces changed sections including deletions and retains other sections on refresh', async () => {
    const account = { id: 12, username: 'syncer' };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ account, cursor: 'a', library: { saved: { one: sampleMovie }, preferences: { autoplay: true } } }))
      .mockResolvedValueOnce(Response.json({ account, cursor: 'b', partial: true, library: { saved: {} } }));
    const { result } = renderHook(() => useLibrary());
    await waitFor(() => expect(result.current.state).toBe('account'));
    expect(result.current.library.saved.one).toBeTruthy();
    await act(async () => { await result.current.refresh(); });
    expect(fetchMock.mock.calls[1][1]?.headers).toEqual({ 'X-Library-Revision': 'a' });
    expect(result.current.library.saved).toEqual({});
    expect(result.current.library.preferences).toEqual({ autoplay: true });
  });

  it.each(['current', 'legacy', 'offline'])('saves one paired playback checkpoint with a %s API', async mode => {
    const posted: Array<{ kind?: string; playback?: Array<{ kind: string }> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) === '/api/account') return Response.json({ account: { id: 12, username: 'syncer' }, library: {} });
      const body = JSON.parse(String(init?.body));
      posted.push(body);
      if (mode === 'legacy' && body.playback) return Response.json({ error: 'Invalid library entry.' }, { status: 400 });
      if (mode === 'offline') throw new Error('offline');
      return Response.json({ ok: true });
    });
    const { result } = renderHook(() => useLibrary());
    await waitFor(() => expect(result.current.state).toBe('account'));
    const mediaKey = 'movie-42/cinesrc';
    const id = '11111111-2222-3333-4444-555555555555';
    const progress = { item: sampleMovie, updated: Date.now(), time: 12, duration: 7200 };
    await act(async () => {
      result.current.recordProgress(mediaKey, progress);
      result.current.recordHistory(id, { ...progress, mediaKey, coverage: 12, started: progress.updated - 12000, completed: false });
    });
    expect(posted[0].playback?.map(edit => edit.kind)).toEqual(['progress', 'history']);
    expect(posted.slice(1).map(edit => edit.kind)).toEqual(mode === 'legacy' ? ['progress', 'history'] : []);
    const pending = JSON.parse(localStorage.getItem('afterframe.pendingPlayback.12') || '{}');
    expect(Object.keys(pending)).toEqual(mode === 'offline' ? [`progress/${mediaKey}`, `history/${id}`] : []);
  });

  it('flushes immediate progress ahead of queued history, coalesces progress updates, refreshes on focus, and syncs subtitles', async () => {
    let resolveHistory!: (res: Response) => void;
    const posted: Array<{ kind: string; key: string; value: Record<string, unknown>; keepalive?: boolean }> = [];
    let accountCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/api/account') {
        accountCalls += 1;
        return Response.json({ account: { id: 12, username: 'syncer' }, library: {} });
      }
      if (url === '/api/account/library') {
        const body = JSON.parse(String(init?.body || '{}'));
        posted.push({ kind: body.kind, key: body.key, value: body.value, keepalive: init?.keepalive });
        if (body.kind === 'history') {
          return new Promise<Response>(resolve => { resolveHistory = resolve; });
        }
        return Response.json({ ok: true, revision: Date.now() });
      }
      return Response.json({});
    });

    function SyncHarness() {
      const confirm = useConfirm();
      const controls = useLibrary(confirm);
      return <div>
        <p data-testid="sync-state">{controls.state}</p>
        <p data-testid="sub-url">{controls.library.subtitles?.['tv-99/cinesrc-s1e7']?.url ?? ''}</p>
        <button type="button" onClick={() => controls.recordHistory('h-1', {
          item: sampleSeries,
          mediaKey: 'tv-99/cinesrc-s1e7',
          episode: { season: 1, number: 7 },
          started: 1000,
          updated: 2000,
          duration: 2400,
          time: 600,
          coverage: 600,
          completed: false,
        })}>Queue history</button>
        <button type="button" onClick={() => controls.recordProgress('tv-99/cinesrc-s1e7', {
          item: sampleSeries,
          episode: { season: 1, number: 7 },
          time: 700,
          duration: 2400,
          updated: 2100,
          ranges: [[0, 700]],
        })}>Queue p1</button>
        <button type="button" onClick={() => controls.recordProgress('tv-99/cinesrc-s1e7', {
          item: sampleSeries,
          episode: { season: 1, number: 7 },
          time: 800,
          duration: 2400,
          updated: 2200,
          ranges: [[0, 800]],
        })}>Queue p2</button>
        <button type="button" onClick={() => controls.recordProgress('tv-99/cinesrc-s1e7', {
          item: sampleSeries,
          episode: { season: 1, number: 7 },
          time: 1800,
          duration: 2400,
          updated: 2300,
          ranges: [[0, 1800]],
        }, { immediate: true })}>Flush immediate</button>
        <button type="button" onClick={() => controls.recordSubtitle('tv-99/cinesrc-s1e7', {
          url: 'https://subs.example.com/ep7.srt',
          language: 'English',
          releaseGroup: 'ion10',
          provider: 'cinesrc',
          updated: 2400,
        })}>Save sub</button>
      </div>;
    }

    render(<ConfirmProvider><SyncHarness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('sync-state').textContent).toBe('account'));
    const initialAccountCalls = accountCalls;

    // Start an in-flight history request, queue two progress updates (coalesced), then flush immediate progress
    fireEvent.click(screen.getByRole('button', { name: 'Queue history' }));
    await waitFor(() => expect(posted.some(entry => entry.kind === 'history')).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'Queue p1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Queue p2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Flush immediate' }));

    // Immediate progress POST fires even while history POST is still pending
    await waitFor(() => expect(posted.some(entry => entry.kind === 'progress' && entry.value.time === 1800)).toBe(true));
    const immediateCall = posted.find(entry => entry.kind === 'progress' && entry.value.time === 1800);
    expect(immediateCall?.keepalive).toBe(true);
    // Coalesced p1/p2 were superseded by the immediate flush and never posted
    expect(posted.some(entry => entry.kind === 'progress' && entry.value.time === 700)).toBe(false);
    expect(posted.some(entry => entry.kind === 'progress' && entry.value.time === 800)).toBe(false);

    await act(async () => {
      resolveHistory(Response.json({ ok: true, revision: Date.now() }));
    });

    // Synced subtitle choice updates library state and posts kind: 'subtitles'
    fireEvent.click(screen.getByRole('button', { name: 'Save sub' }));
    await waitFor(() => expect(screen.getByTestId('sub-url').textContent).toBe('https://subs.example.com/ep7.srt'));
    await waitFor(() => expect(posted.some(entry => entry.kind === 'subtitles' && entry.key === 'tv-99/cinesrc-s1e7')).toBe(true));

    // Focus refresh is throttled at 5s and triggers after threshold passes
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    fireEvent.focus(window);
    await waitFor(() => expect(accountCalls).toBeGreaterThan(initialAccountCalls));
    nowSpy.mockRestore();
  });

  it('prevents earlier Season 1 progress from hijacking Continue Watching or unwatching legacy keys incorrectly', async () => {
    const series = { ...sampleSeries, totalEpisodes: 30 };
    const baseLibrary = {
      saved: {},
      watched: {
        'tv-99/cinesrc-s3e8': { item: series, updated: 100 },
        'tv-99/s1e1': { item: series, updated: 50 },
      },
      ratings: {},
      progress: {
        'tv-99/cinesrc-s1e1': {
          item: series,
          episode: { season: 1, number: 1 },
          time: 120,
          duration: 2400,
          updated: 9000,
          ranges: [[0, 120]] as [number, number][],
        },
        'tv-99/cinesrc-s1e2': {
          item: series,
          episode: { season: 1, number: 2 },
          time: 150,
          duration: 2400,
          updated: 9500,
          ranges: [[0, 150]] as [number, number][],
        },
        'tv-99/cinesrc-s3e9': {
          item: series,
          episode: { season: 3, number: 9 },
          time: 600,
          duration: 2400,
          updated: 5000,
          ranges: [[0, 600]] as [number, number][],
        },
      },
      preferences: {},
      reading: {},
      history: {},
      notifications: {},
    };

    // Unwatched S1 progress behind S3E8 watched must not replace S3E9 progress
    expect(isWatchedKey(baseLibrary.watched, 'tv-99/cinesrc-s1e1')).toBe(true);
    expect(resumeEntries(baseLibrary).map(([k]) => k)).toEqual(['tv-99/cinesrc-s3e9']);
    expect(resumeFor(baseLibrary, series)?.episode).toEqual({ season: 3, number: 9 });
    const rewatch = {
      ...baseLibrary, progress: { 'tv-99/cinesrc-s1e1': baseLibrary.progress['tv-99/cinesrc-s1e1'] },
      rewatches: { 'tv-99': { itemKey: series.key, title: series.title, count: 0, history: [], updated: 500,
        activeRun: { runNumber: 1, startedAt: 500, episodes: [] } } },
    };
    expect(resumeFor(rewatch, series)?.episode).toEqual({ season: 1, number: 1 });

    // Without S3 progress, opening an unwatched S1 episode still returns undefined instead of S1
    const withoutS3Progress = {
      ...baseLibrary,
      progress: {
        'tv-99/cinesrc-s1e2': baseLibrary.progress['tv-99/cinesrc-s1e2'],
      },
    };
    expect(resumeEntries(withoutS3Progress)).toEqual([]);
    expect(resumeFor(withoutS3Progress, series)).toBeUndefined();

    // Even with zero watched episodes, regular TV entries deduplicate per show and keep furthest episode (S3E9 over newer S1E2)
    const zeroWatchedBothProgress = {
      ...baseLibrary,
      watched: {},
      progress: {
        'tv-99/cinesrc-s1e2': baseLibrary.progress['tv-99/cinesrc-s1e2'],
        'tv-99/cinesrc-s3e9': baseLibrary.progress['tv-99/cinesrc-s3e9'],
      },
    };
    expect(resumeEntries(zeroWatchedBothProgress).map(([k]) => k)).toEqual(['tv-99/cinesrc-s3e9']);

    // Active rewatch run allows earlier unwatched season progress
    const activeRewatchLibrary = {
      ...withoutS3Progress,
      rewatches: {
        [series.key]: {
          itemKey: series.key,
          title: series.title,
          count: 1,
          history: [],
          activeRun: { runNumber: 2, startedAt: 1000, episodes: [] },
          updated: 1000,
        },
      },
    };
    expect(resumeEntries(activeRewatchLibrary).map(([k]) => k)).toEqual(['tv-99/cinesrc-s1e2']);

    // Legacy /s1e1 watched key is cleanly removed when toggling canonical cinesrc-s1e1 key
    localStorage.setItem('afterframe.watched', JSON.stringify({ 'tv-99/s1e1': { item: series, updated: 100 } }));
    localStorage.setItem('afterframe.preferences', JSON.stringify({ confirmRemoval: false }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ account: null, library: null }));
    render(<ConfirmProvider><Harness /></ConfirmProvider>);
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('guest'));
    fireEvent.click(screen.getByRole('button', { name: 'Watch ep 1' }));
    await waitFor(() => {
      const stored = JSON.parse(localStorage.getItem('afterframe.watched') || '{}') as Record<string, unknown>;
      expect(stored['tv-99/s1e1']).toBeUndefined();
      expect(stored['tv-99/cinesrc-s1e1']).toBeUndefined();
    });
  });
});
