import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, useSyncExternalStore } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Catalogue } from '../Catalogue';
import { Header } from '../components';
import { buildLibraryExport, parseLibraryImport, type LibraryControls } from '../library';
import { LibraryPage } from '../LibraryPage';
import { normalizeBackParam, normalizeRouteString, routeSnapshot, searchHref, subscribeRoute, webHref } from '../router';
import { SettingsProvider } from '../Settings';
import { useSettings } from '../settings-context';
import { ShortcutsDialog } from '../ShortcutsDialog';
import { ToastProvider, useToast } from '../Toast';
import { MobileFilterSheet } from '../UiControls';

function makeControls(overrides: Partial<LibraryControls> = {}): LibraryControls {
  return {
    account: null,
    library: { saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {}, notifications: {} },
    ready: true,
    state: 'guest',
    isPending: () => false,
    completing: [],
    problems: {},
    error: '',
    refresh: async () => {},
    toggleSaved: async () => true,
    toggleWatched: async () => {},
    markEpisodesWatched: async () => true,
    rate: async () => true,
    rateEpisode: async () => true,
    setStatus: async () => true,
    setComicStatus: () => undefined,
    setPreference: async () => true,
    recordReading: () => undefined,
    removeReading: async () => true,
    recordProgress: () => {},
    recordHistory: () => {},
    removeHistory: () => undefined,
    clearHistory: async () => true,
    markNotification: async () => true,
    markAllNotificationsRead: async () => true,
    dismissNotification: async () => true,
    clearReadNotifications: async () => true,
    createFolder: async () => undefined,
    renameFolder: () => undefined,
    deleteFolder: async () => true,
    toggleFolderItem: () => undefined,
    toggleFolderRanked: async () => true,
    reorderFolderItems: async () => true,
    saveNote: async () => true,
    startRewatch: async () => true,
    toggleRewatchEpisode: async () => true,
    finishRewatch: async () => true,
    saveSmartFolder: async () => true,
    importLibrary: async () => ({ totalImported: 0, skipped: 0 }),
    updateAccount: () => {},
    libraryBusy: false,
    recoverable: [],
    hasDeferredForOtherAccount: false,
    recover: async () => {},
    removeDeferred: () => {},
    replaying: false,
    recoveryStatus: '',
    recoveryError: '',
    undoable: undefined,
    undo: async () => {},
    mutationMessage: '',
    ...overrides,
  };
}

describe('Afterframe web enhancements', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('opens search from Browse when the compact header search is hidden', async () => {
    render(<ToastProvider><Header controls={makeControls()} route="home" /></ToastProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Browse' }));
    const browse = await screen.findByRole('dialog', { name: 'Browse' });
    fireEvent.click(within(browse).getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('combobox', { name: 'Search movies, TV, anime, and manga' })).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Browse' })).toBeNull();
  });

  it('normalizes legacy hash routes and builds clean URLs', () => {
    expect(webHref('home')).toBe('/');
    expect(webHref('movies')).toBe('/movies');
    expect(normalizeRouteString('#search=dune?type=comic')).toBe('search?type=comic&q=dune');
    expect(webHref('search=dune?type=comic')).toBe('/search?type=comic&q=dune');
    expect(searchHref('matrix', { type: 'movie' })).toBe('/search?q=matrix&type=movie');
    expect(normalizeBackParam('/movie/550')).toBe('/movie/550');
    expect(normalizeBackParam('/comic/abc-123')).toBe('/comic/abc-123');
    expect(normalizeBackParam('/edition/archive-night')).toBe('/edition/archive-night');
    expect(normalizeBackParam('//evil.example/phish')).toBeNull();
    expect(normalizeRouteString('\\\\evil.example/phish')).toBe('evil.example/phish');
  });

  it('separates upcoming premieres from recent releases, sorts visible dates, and preserves the window through filters and media changes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => new Response(JSON.stringify(String(input).includes('/api/browse') ? { results: [
      { id: 990101, media_type: 'movie', title: 'Later premiere', release_date: '2026-12-20' },
      { id: 990102, media_type: 'movie', title: 'Earlier premiere', release_date: '2026-12-02' },
    ], nextPage: null, total: 2 } : { ratings: {} })));
    render(<Catalogue route="new?period=upcoming&type=movie" controls={makeControls()} />);
    expect(screen.getByRole('heading', { name: 'New & Upcoming', level: 1 })).toBeTruthy();
    expect(await screen.findByText('Earlier premiere')).toBeTruthy();
    const request = String(fetchMock.mock.calls[0][0]);
    expect(request).toContain('collection=upcoming');
    expect(request).not.toContain('collection=new');
    expect(screen.getByText(/announced premieres in the next 30 days/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'TV Shows' }).getAttribute('href')).toContain('period=upcoming');
    expect(screen.getByRole('combobox', { name: 'Premiere window' }).textContent).toContain('Upcoming premieres');
    const rows = [...document.querySelectorAll('.af-release-row h3')].map(row => row.textContent);
    expect(rows).toEqual(['Earlier premiere', 'Later premiere']);
    fireEvent.submit(screen.getByRole('button', { name: 'Apply filters' }).closest('form')!);
    expect(window.location.search).toContain('period=upcoming');
  });

  it('respects singleKeyShortcuts: false for / and ? while keeping Ctrl+K active', () => {
    const controls = makeControls({
      library: {
        saved: {}, watched: {}, ratings: {}, progress: {},
        preferences: { singleKeyShortcuts: false },
        reading: {}, history: {}, notifications: {},
      },
    });
    const onOpenChange = vi.fn();
    render(
      <>
        <Header controls={controls} route="home" />
        <ShortcutsDialog open={false} onOpenChange={onOpenChange} singleKeyShortcuts={false} />
      </>,
    );
    fireEvent.keyDown(window, { key: '/' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.keyDown(window, { key: '?' });
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('surfaces My Library matches and quick commands inside the Command Palette', async () => {
    const controls = makeControls({
      library: {
        saved: {
          'movie-603': { key: 'movie-603', id: 603, type: 'movie', title: 'The Matrix', added: 1000, watchStatus: 'planned' },
        },
        watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {}, notifications: {},
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ results: [] }), { status: 200 }));

    render(<Header controls={controls} route="home" />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });

    // Empty query shows quick commands
    expect(await screen.findByText('Keyboard shortcuts')).toBeTruthy();

    // Typing matches saved library items instantaneously
    const input = screen.getByRole('combobox', { name: 'Search movies, TV, anime, and manga' });
    fireEvent.change(input, { target: { value: 'Matrix' } });
    expect(await screen.findByText('The Matrix')).toBeTruthy();
    expect(screen.getByText(/In Library/)).toBeTruthy();
  });

  it('opens the full search with Enter and renders the submitted query results', async () => {
    window.history.replaceState(null, '', '/movies');
    let resolveFacts!: (response: Response) => void;
    const pendingFacts = new Promise<Response>(resolve => { resolveFacts = resolve; });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      // Title cards must render while the optional rating enrichment is still pending.
      if (String(input).startsWith('/api/catalog/facts?')) return pendingFacts;
      return Response.json({
        results: String(input).startsWith('/api/search?')
          ? [{ id: 129, media_type: 'movie', title: 'Spirited Away', release_date: '2001-07-20' }]
          : [],
        ratings: {}, facts: {}, nextPage: null,
      });
    });
    const controls = makeControls();
    function Harness() {
      const route = useSyncExternalStore(subscribeRoute, routeSnapshot);
      return <><Header controls={controls} route={route} /><Catalogue key={route} route={route} controls={controls} /></>;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const input = screen.getByRole('combobox', { name: 'Search movies, TV, anime, and manga' });
    fireEvent.change(input, { target: { value: '  Spirited Away  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(window.location.pathname).toBe('/search'));
    expect(new URLSearchParams(window.location.search).get('q')).toBe('Spirited Away');
    expect(await screen.findByRole('heading', { name: 'Results for “Spirited Away”', level: 1 })).toBeTruthy();
    expect((await screen.findByRole('link', { name: 'Spirited Away 2001' })).getAttribute('href')).toContain('/movie/129');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/search?q=Spirited+Away'))).toBe(true);
    await act(async () => resolveFacts(Response.json({ facts: {} })));
    expect(screen.getByText('1 title')).toBeTruthy();
  });

  it('keeps the search page usable after a failed request and retries successfully', async () => {
    let failSearch = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (String(input).startsWith('/api/search?') && failSearch) {
        return Response.json({ error: 'Search is temporarily unavailable.' }, { status: 503 });
      }
      return Response.json({ results: [], facts: {}, nextPage: null });
    });
    render(<Catalogue route="search?q=unavailable" controls={makeControls()} />);
    expect(await screen.findByText('Search is temporarily unavailable.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Remove filter Search: unavailable' })).toBeTruthy();
    failSearch = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'No matching titles' })).toBeTruthy();
    expect(screen.getByText('0 titles')).toBeTruthy();
  });

  it('keeps arrow-selected suggestions working and ignores Enter during text composition', async () => {
    const resultScroll = vi.fn();
    window.history.replaceState(null, '', '/movies');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json({
      results: String(input).startsWith('/api/search?')
        ? [{ id: 550, media_type: 'movie', title: 'Fight Club' }]
        : [],
      ratings: {}, facts: {},
    }));
    render(<Header controls={makeControls()} route="movies" />);
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const input = screen.getByRole('combobox', { name: 'Search movies, TV, anime, and manga' });
    fireEvent.change(input, { target: { value: 'fight' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(window.location.pathname).toBe('/movies');
    const suggestion = await screen.findByRole('option', { name: /Fight Club/ });
    suggestion.scrollIntoView = resultScroll;
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(window.location.pathname).toBe('/movies');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(window.location.pathname).toBe('/movie/550');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('displays unified toasts with Undo actions', async () => {
    const onUndo = vi.fn();
    function Trigger() {
      const { notify } = useToast();
      return <button type="button" onClick={() => notify({ message: 'Saved Dune', tone: 'success', action: { label: 'Undo', onAction: onUndo } })}>Trigger</button>;
    }
    render(<ToastProvider><Trigger /></ToastProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Trigger' }));
    expect(await screen.findByText('Saved Dune')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onUndo).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText('Saved Dune')).toBeNull());
  });

  it('opens keyboard shortcuts dialog on ? key', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return <ShortcutsDialog open={open} onOpenChange={setOpen} />;
    }
    render(<Harness />);
    fireEvent.keyDown(window, { key: '?' });
    expect(await screen.findByText('Keyboard shortcuts')).toBeTruthy();
    expect(screen.getByText('Open search & command palette')).toBeTruthy();
  });

  it('renders reworked Library heading, filterable stats bar, and live-filters without Apply button or JSON export/import', async () => {
    const controls = makeControls({
      library: {
        saved: {
          'movie-1': { key: 'movie-1', id: 1, type: 'movie', title: 'Interstellar', duration: 169, added: 2000, watchStatus: 'completed' },
          'tv-2': { key: 'tv-2', id: 2, type: 'tv', title: 'Severance', added: 1000, watchStatus: 'watching' },
        },
        watched: {},
        ratings: {
          'movie-1': { item: { key: 'movie-1', id: 1, type: 'movie', title: 'Interstellar' }, score: 9, scale: 10, updated: 3000 },
        },
        progress: {}, preferences: {}, reading: {}, history: {}, notifications: {},
        folders: { f_1: { id: 'f_1', name: 'Sci-Fi', color: 'steel', items: ['movie-1'], created: 100, updated: 200 } },
      },
    });
    const exported = buildLibraryExport(controls.library);
    expect(exported.schema).toBe('afterframe-library');
    expect(exported.version).toBe(1);
    const parsed = parseLibraryImport(exported);
    expect(Object.keys(parsed?.saved ?? {})).toEqual(['movie-1', 'tv-2']);
    expect(parsed?.folders?.f_1?.name).toBe('Sci-Fi');

    render(<ToastProvider><LibraryPage path="watchlist" query="" controls={controls} /></ToastProvider>);
    expect(screen.getByRole('heading', { level: 1, name: 'Library' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Apply filters' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Export JSON' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Import JSON' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Notifications/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /^Watched/ })).toBeNull();
    expect(screen.getByText('Mean Score:')).toBeTruthy();
    expect(screen.getByText('9.00')).toBeTruthy();

    fireEvent.click(screen.getByRole('combobox', { name: 'Type' }));
    const tvOption = await screen.findByRole('option', { name: 'TV Shows' });
    fireEvent.pointerDown(tvOption);
    fireEvent.mouseUp(tvOption);
    fireEvent.click(tvOption);
    await waitFor(() => {
      expect(window.location.pathname).toBe('/watchlist');
      expect(window.location.search).toBe('?type=tv');
    });
  });

  it('portals AfSelect options inside the Settings modal portal host and updates playback preference', async () => {
    const setPreference = vi.fn(async () => true);
    const controls = makeControls({ setPreference });
    function SettingsOpener() {
      const openSettings = useSettings();
      return <button type="button" onClick={e => openSettings('general', e.currentTarget)}>Open Settings</button>;
    }
    render(
      <SettingsProvider controls={controls}>
        <SettingsOpener />
      </SettingsProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    const trigger = await screen.findByRole('combobox', { name: 'Preferred subtitles' });
    fireEvent.click(trigger);

    const option = await screen.findByRole('option', { name: 'Japanese' });
    const portalHost = document.querySelector('.af-modal-portal-host');
    expect(portalHost).not.toBeNull();
    expect(portalHost!.contains(option)).toBe(true);

    fireEvent.pointerDown(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    await waitFor(() => {
      expect(setPreference).toHaveBeenCalledWith('subtitleLanguage', 'Japanese', 'Preferred subtitles');
    });
  });

  it('collapses Browse filters into a compact mobile bar and opens the Filters bottom sheet on narrow viewports', async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('max-width: 45rem'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        results: [{ id: 550, media_type: 'movie', title: 'Fight Club', release_date: '1999-10-15', vote_average: 8.4 }],
        nextPage: null,
        totalResults: 1,
      }), { status: 200 }));

      const { container } = render(<Catalogue route="movies" controls={makeControls()} />);
      await waitFor(() => expect(container.querySelector('.af-mobile-browse-bar')).not.toBeNull());
      fireEvent.click(screen.getByRole('button', { name: /Filters/i }));
      await waitFor(() => expect(document.querySelector('.af-filter-sheet.af-mobile-sheet')).not.toBeNull());
      expect(screen.getByRole('button', { name: 'Apply filters' })).toBeTruthy();
      const dialog = screen.getByRole('dialog');
      fireEvent.change(within(dialog).getByLabelText('From year'), { target: { value: '2025' } });
      fireEvent.change(within(dialog).getByLabelText('Through year'), { target: { value: '2020' } });
      fireEvent.submit(within(dialog).getByRole('button', { name: 'Apply filters' }).closest('form')!);
      const error = within(dialog).getByRole('alert');
      expect(error.textContent).toContain('starting year');
      expect(within(dialog).getByLabelText('From year').getAttribute('aria-describedby')).toBe(error.id);
      await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByLabelText('From year')));
      fireEvent.change(within(dialog).getByLabelText('Through year'), { target: { value: '2026' } });
      fireEvent.submit(within(dialog).getByRole('button', { name: 'Apply filters' }).closest('form')!);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(window.location.search).toContain('from=2025');
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: originalMatchMedia });
    }
  });

  it('keeps toast feedback and actions inside an open sheet and restores them after closing it', async () => {
    const undo = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      const { notify } = useToast();
      return <MobileFilterSheet open={open} onOpenChange={setOpen}>
        <button onClick={() => notify({ message: 'Preference saved', action: { label: 'Undo', onAction: undo } })}>Save preference</button>
      </MobileFilterSheet>;
    }
    render(<ToastProvider><Harness /></ToastProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save preference' }));
    expect(within(dialog).getByText('Preference saved')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Undo' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close filters' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('Preference saved')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(undo).toHaveBeenCalledOnce();
    expect(screen.queryByText('Preference saved')).toBeNull();
  });
});
