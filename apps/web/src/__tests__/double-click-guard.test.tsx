import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComicReader } from '../ComicReader';
import {
  BUTTON_DOUBLE_CLICK_GUARD_MS,
  installDoubleClickGuard,
  NAVIGATION_CLICK_GUARD_MS,
  resetActionCooldowns,
} from '../double-click-guard';
import type { LibraryControls } from '../library';
import { PlayerPage, parsePlayerRoute } from '../PlayerPage';
import { resetCineServerMemory } from '../player/route';
import { handleSpaClick } from '../router';

function makeControls(): LibraryControls {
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
    toggleWatched: vi.fn(async () => {}),
    markEpisodesWatched: vi.fn(async () => true),
    rate: async () => true,
    rateEpisode: async () => true,
    setStatus: async () => true,
    setComicStatus: () => undefined,
    setPreference: vi.fn(async () => true),
    recordReading: () => undefined,
    removeReading: async () => true,
    recordProgress: vi.fn(),
    recordHistory: vi.fn(),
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
  };
}

describe('double-click guard', () => {
  let uninstall: (() => void) | undefined;

  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
    cleanup();
    resetActionCooldowns();
    resetCineServerMemory();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('blocks rapid double-clicks within cooldown without extending the lockout window', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    uninstall = installDoubleClickGuard(document);

    const onClick = vi.fn();
    render(<button type="button" onClick={onClick}>Action</button>);
    const btn = screen.getByRole('button', { name: 'Action' });

    fireEvent.click(btn, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);

    // Rapid second click at +100ms is blocked and does NOT reset the cooldown timer.
    now = 1100;
    fireEvent.click(btn, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);

    // Click at +350ms is still blocked (< 400ms from initial click at 1000ms).
    now = 1350;
    fireEvent.click(btn, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);

    // Click at +401ms from initial click succeeds (proving blocked clicks didn't extend window).
    now = 1000 + BUTTON_DOUBLE_CLICK_GUARD_MS + 1;
    fireEvent.click(btn, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('blocks browser multi-clicks (detail >= 2) even on first click seen on an element', () => {
    uninstall = installDoubleClickGuard(document);
    const onClick = vi.fn();
    render(<button type="button" onClick={onClick}>Multi</button>);
    const btn = screen.getByRole('button', { name: 'Multi' });

    fireEvent.click(btn, { detail: 2 });
    expect(onClick).not.toHaveBeenCalled();

    fireEvent.click(btn, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('resets consecutive tracking when another button or non-button element is clicked in between', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    uninstall = installDoubleClickGuard(document);

    const onA = vi.fn();
    const onB = vi.fn();
    render(
      <div>
        <button type="button" onClick={onA}>Button A</button>
        <button type="button" onClick={onB}>Button B</button>
        <span>Outside</span>
      </div>,
    );

    const btnA = screen.getByRole('button', { name: 'Button A' });
    const btnB = screen.getByRole('button', { name: 'Button B' });

    fireEvent.click(btnA, { detail: 1 });
    now += 50;
    fireEvent.click(btnB, { detail: 1 });
    now += 50;
    fireEvent.click(btnA, { detail: 1 });
    expect(onA).toHaveBeenCalledTimes(2);
    expect(onB).toHaveBeenCalledTimes(1);

    now += 50;
    fireEvent.click(screen.getByText('Outside'));
    now += 50;
    fireEvent.click(btnA, { detail: 1 });
    expect(onA).toHaveBeenCalledTimes(3);
  });

  it('prevents duplicate form submission on submit button double-click', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    uninstall = installDoubleClickGuard(document);

    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <button type="submit">Submit</button>
      </form>,
    );

    const submit = screen.getByRole('button', { name: 'Submit' });
    fireEvent.click(submit, { detail: 1 });
    now += 100;
    fireEvent.click(submit, { detail: 2 });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('blocks rapid clicks across DOM remounts for shared data-click-guard groups', () => {
    let now = 2000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    uninstall = installDoubleClickGuard(document);

    const onClick = vi.fn();
    function RemountingButton() {
      const [step, setStep] = useState(1);
      return (
        <button
          key={step}
          type="button"
          data-click-guard="episode-nav"
          onClick={() => {
            onClick(step);
            setStep(s => s + 1);
          }}
        >
          {`Next ${step}`}
        </button>
      );
    }

    render(<RemountingButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Next 1' }), { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenLastCalledWith(1);

    // Button remounted as "Next 2", but same guard group blocks rapid second click.
    now += 200;
    fireEvent.click(screen.getByRole('button', { name: 'Next 2' }), { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);

    now = 2000 + NAVIGATION_CLICK_GUARD_MS + 1;
    fireEvent.click(screen.getByRole('button', { name: 'Next 2' }), { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(onClick).toHaveBeenLastCalledWith(2);
  });

  it('allows rapid clicks on controls opted out via data-allow-rapid-click', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    uninstall = installDoubleClickGuard(document);

    const onSeek = vi.fn();
    render(
      <div data-allow-rapid-click="">
        <button type="button" onClick={onSeek}>Forward 10 seconds</button>
      </div>,
    );

    const btn = screen.getByRole('button', { name: 'Forward 10 seconds' });
    fireEvent.click(btn, { detail: 1 });
    now += 40;
    fireEvent.click(btn, { detail: 2 });
    now += 40;
    fireEvent.click(btn, { detail: 3 });
    expect(onSeek).toHaveBeenCalledTimes(3);
  });

  it('ignores disabled and aria-disabled buttons without consuming cooldown', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    uninstall = installDoubleClickGuard(document);

    const onClick = vi.fn();
    const { rerender } = render(<button type="button" disabled onClick={onClick}>Save</button>);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }), { detail: 1 });
    expect(onClick).not.toHaveBeenCalled();

    rerender(<button type="button" aria-disabled="true" onClick={() => { /* guarded by component */ }}>Save</button>);
    now += 50;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }), { detail: 1 });
    expect(onClick).not.toHaveBeenCalled();

    rerender(<button type="button" onClick={onClick}>Save</button>);
    now += 50;
    fireEvent.click(screen.getByRole('button', { name: 'Save' }), { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('prevents accidental double-click on Next episode in PlayerPage from skipping two episodes', async () => {
    let now = 5000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    uninstall = installDoubleClickGuard(document);

    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});

    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (/^\/api\/tv\/99102(?:\/playback)?$/.test(url)) {
        return Response.json({
          id: 99102,
          name: 'Double Click Guard Series',
          original_language: 'en',
          genres: [],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 3 }],
        });
      }
      if (url === '/api/tv/99102/season/1') {
        return Response.json({
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Episode One', air_date: '2020-01-01' },
            { season_number: 1, episode_number: 2, name: 'Episode Two', air_date: '2020-01-08' },
            { season_number: 1, episode_number: 3, name: 'Episode Three', air_date: '2020-01-15' },
          ],
        });
      }
      return Response.json({ segments: [] });
    });

    const controls = makeControls();
    window.history.replaceState(null, '', '/tv/99102/s1e1');
    const { rerender } = render(<PlayerPage route={parsePlayerRoute('tv/99102/s1e1')!} controls={controls} />);

    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Next episode' }).length).toBeGreaterThan(0));

    // First click navigates from S1E1 -> S1E2.
    fireEvent.click(screen.getAllByRole('button', { name: 'Next episode' })[0], { detail: 1 });
    expect(window.location.pathname).toBe('/tv/99102/s1e2');

    // Rerender PlayerPage for S1E2 (simulating AppShell route update while VideoStage remounts).
    await act(async () => {
      rerender(<PlayerPage route={parsePlayerRoute('tv/99102/s1e2')!} controls={controls} />);
    });

    // Accidental rapid second click (150ms later) must NOT advance to S1E3.
    now += 150;
    fireEvent.click(screen.getAllByRole('button', { name: 'Next episode' })[0], { detail: 1 });
    expect(window.location.pathname).toBe('/tv/99102/s1e2');

    // After cooldown expires, clicking Next episode advances cleanly to S1E3.
    now = 5000 + NAVIGATION_CLICK_GUARD_MS + 1;
    fireEvent.click(screen.getAllByRole('button', { name: 'Next episode' })[0], { detail: 1 });
    expect(window.location.pathname).toBe('/tv/99102/s1e3');
  });

  it('allows rapid Next page clicks in ComicReader while guarding Next chapter double-clicks', async () => {
    let now = 8000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    uninstall = installDoubleClickGuard(document);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/comics/dc-1') {
        return Response.json({ id: 'dc-1', key: 'comic-dc-1', type: 'comic', title: 'Guard Manga' });
      }
      if (url === '/api/comics/dc-1/chapters/ch-1') {
        return Response.json({
          chapter: { id: 'ch-1', label: 'Chapter 1', language: 'en' },
          pages: ['/p/1', '/p/2', '/p/3'],
        });
      }
      return Response.json({
        results: [
          { id: 'ch-1', label: 'Chapter 1', language: 'en' },
          { id: 'ch-2', label: 'Chapter 2', language: 'en' },
          { id: 'ch-3', label: 'Chapter 3', language: 'en' },
        ],
        neighbors: {
          previous: null,
          next: { entry: { id: 'ch-2', label: 'Chapter 2', language: 'en' }, page: 1 },
        },
      });
    });

    const controls = makeControls();
    const onSpa = (event: MouseEvent) => handleSpaClick(event);
    document.addEventListener('click', onSpa);
    try {
      window.history.replaceState(null, '', '/comic/dc-1/read/ch-1?lang=en');
      const { rerender } = render(<ComicReader id="dc-1" chapterId="ch-1" query="lang=en" controls={controls} />);
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Chapter 1' })).toBeTruthy());
      await waitFor(() => expect(screen.getAllByRole('link', { name: 'Next chapter' }).length).toBeGreaterThan(0));

      // Rapid Next page clicks work immediately without guard interference.
      const nextPageBtn = screen.getByRole('button', { name: 'Next page' });
      fireEvent.click(nextPageBtn, { detail: 1 });
      now += 40;
      fireEvent.click(nextPageBtn, { detail: 2 });
      expect(screen.getByAltText('Manga page 3')).toBeTruthy();

      // Clicking Next chapter advances once; rapid double-click on the next chapter link is blocked.
      now += 100;
      const firstChapterClickAt = now;
      fireEvent.click(screen.getAllByRole('link', { name: 'Next chapter' })[0], { detail: 1 });
      expect(window.location.pathname).toBe('/comic/dc-1/read/ch-2');

      // Simulate remounted chapter 2 with its own Next chapter link pointing to ch-3.
      vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
        const url = String(input);
        if (url === '/api/comics/dc-1') {
          return Response.json({ id: 'dc-1', key: 'comic-dc-1', type: 'comic', title: 'Guard Manga' });
        }
        if (url === '/api/comics/dc-1/chapters/ch-2') {
          return Response.json({
            chapter: { id: 'ch-2', label: 'Chapter 2', language: 'en' },
            pages: ['/p/2-1'],
          });
        }
        return Response.json({
          results: [
            { id: 'ch-1', label: 'Chapter 1', language: 'en' },
            { id: 'ch-2', label: 'Chapter 2', language: 'en' },
            { id: 'ch-3', label: 'Chapter 3', language: 'en' },
          ],
          neighbors: {
            previous: { entry: { id: 'ch-1', label: 'Chapter 1', language: 'en' }, page: 1 },
            next: { entry: { id: 'ch-3', label: 'Chapter 3', language: 'en' }, page: 1 },
          },
        });
      });

      await act(async () => {
        rerender(<ComicReader id="dc-1" chapterId="ch-2" query="lang=en" controls={controls} />);
      });
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Chapter 2' })).toBeTruthy());
      await waitFor(() => expect(screen.getAllByRole('link', { name: 'Next chapter' }).length).toBeGreaterThan(0));

      now = firstChapterClickAt + 120;
      fireEvent.click(screen.getAllByRole('link', { name: 'Next chapter' })[0], { detail: 1 });
      expect(window.location.pathname).toBe('/comic/dc-1/read/ch-2');

      now = firstChapterClickAt + NAVIGATION_CLICK_GUARD_MS + 1;
      fireEvent.click(screen.getAllByRole('link', { name: 'Next chapter' })[0], { detail: 1 });
      expect(window.location.pathname).toBe('/comic/dc-1/read/ch-3');
    } finally {
      document.removeEventListener('click', onSpa);
    }
  });
});
