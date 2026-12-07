import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Header } from '../components';
import type { Library, LibraryControls } from '../library';
import { LibraryNotifications } from '../library/LibraryNotifications';
import { SettingsContext } from '../settings-context';
import { ToastProvider, useToast } from '../Toast';
import { buildUpNextQueue } from '../UpNextQueue';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeControls(overrides: Partial<LibraryControls> = {}): LibraryControls {
  const emptyLibrary: Library = {
    saved: {},
    watched: {},
    ratings: {},
    progress: {},
    preferences: {},
    reading: {},
    history: {},
    notifications: {},
    folders: {},
  };
  return {
    account: { id: 1, username: 'tester' },
    library: emptyLibrary,
    ready: true,
    state: 'account',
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
    markNotification: vi.fn(async () => true),
    markAllNotificationsRead: vi.fn(async () => true),
    dismissNotification: vi.fn(async () => true),
    clearReadNotifications: vi.fn(async () => true),
    createFolder: async () => undefined,
    renameFolder: async () => true,
    deleteFolder: async () => true,
    toggleFolderItem: async () => true,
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

describe('Notifications audit fixes', () => {
  it('links manga notifications to /comic/:id, prioritizes unread items, marks read on click, and handles invalid dates in NotificationsBell', async () => {
    const markNotification = vi.fn(async () => true);
    const markAllNotificationsRead = vi.fn(async () => false);
    const notifications: Library['notifications'] = {
      'old-unread-manga': {
        kind: 'comic',
        comicId: 'manga-uuid-1',
        seriesId: 0,
        title: 'Chainsaw Man',
        message: 'Chapter 180 is now available.',
        read: false,
        created: 1000,
      },
      'bad-date-tv': {
        kind: 'tv',
        seriesId: 42,
        title: 'Severance',
        message: 'Season 2, episode 3 aired. (TMDb)',
        read: true,
        created: Number.NaN,
      },
    };
    for (let i = 1; i <= 6; i++) {
      notifications[`read-${i}`] = {
        kind: 'tv',
        seriesId: 100 + i,
        title: `Show ${i}`,
        message: `Season 1, episode ${i} aired.`,
        read: true,
        created: 5000 + i * 100,
      };
    }

    const controls = makeControls({
      library: {
        saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {},
        notifications,
      },
      markNotification,
      markAllNotificationsRead,
    });

    render(
      <ToastProvider>
        <Header controls={controls} route="home" />
      </ToastProvider>,
    );

    const bell = screen.getByRole('button', { name: 'Notifications (1 unread)' });
    fireEvent.click(bell);

    // Unread manga item bubbles ahead of 6 newer read items and links to /comic/manga-uuid-1, NOT /tv/0.
    const mangaLink = await screen.findByRole('link', { name: /Chainsaw Man/i });
    expect(mangaLink.getAttribute('href')).toBe('/comic/manga-uuid-1');

    // Mark all read is visible even when unread === 1, and surfaces error toast on failure.
    const markAllBtn = screen.getByRole('button', { name: 'Mark all read' });
    fireEvent.click(markAllBtn);
    await waitFor(() => expect(markAllNotificationsRead).toHaveBeenCalledTimes(1));
    const alerts = await screen.findByRole('region', { name: 'Status alerts' });
    expect(within(alerts).getByText('Could not mark all notifications as read.')).toBeTruthy();

    // Individual Mark read button has a descriptive accessible label.
    expect(screen.getByRole('button', { name: 'Mark notification for Chainsaw Man as read' })).toBeTruthy();

    // Clicking the unread link marks it read.
    fireEvent.click(mangaLink);
    expect(markNotification).toHaveBeenCalledWith('old-unread-manga');
  });

  it('supports dismiss, clear read, and opening Notification settings in LibraryNotifications', async () => {
    const dismissNotification = vi.fn(async () => true);
    const clearReadNotifications = vi.fn(async () => true);
    const openSettings = vi.fn();
    const controls = makeControls({
      library: {
        saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {},
        notifications: {
          'n-unread': { kind: 'tv', seriesId: 10, title: 'Andor', message: 'Season 2, episode 1 aired.', read: false, created: 2000 },
          'n-read': { kind: 'comic', comicId: 'c1', seriesId: 0, title: 'Frieren', message: 'Chapter 131 is now available.', read: true, created: 1000 },
        },
      },
      dismissNotification,
      clearReadNotifications,
    });

    render(
      <ToastProvider>
        <SettingsContext.Provider value={openSettings}>
          <LibraryNotifications controls={controls} />
        </SettingsContext.Provider>
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Clear read' }));
    await waitFor(() => expect(clearReadNotifications).toHaveBeenCalledTimes(1));
    const alerts = await screen.findByRole('region', { name: 'Status alerts' });
    expect(within(alerts).getByText('Cleared read notifications.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification for Andor' }));
    expect(dismissNotification).toHaveBeenCalledWith('n-unread');

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(openSettings).toHaveBeenCalledWith('general', expect.any(HTMLElement), undefined, 'Notifications');
  });

  it('routes UpNextQueue fresh TV releases to the aired episode and ignores announcements', () => {
    const lib: Library = {
      saved: {
        'tv-10': { key: 'tv-10', id: 10, type: 'tv', title: 'Severance', added: 1000, watchStatus: 'watching' },
        'tv-20': { key: 'tv-20', id: 20, type: 'tv', title: 'Silo', added: 2000, watchStatus: 'watching' },
      },
      watched: {},
      ratings: {},
      progress: {},
      preferences: {},
      reading: {},
      history: {},
      notifications: {
        'tv-10-s2e5': {
          kind: 'tv',
          category: 'episode',
          seriesId: 10,
          season: 2,
          episode: 5,
          title: 'Severance',
          message: 'Season 2, episode 5 aired on 2026-11-10. (TMDb)',
          read: false,
          created: 9000,
        },
        'verified-20-s3': {
          kind: 'tv',
          category: 'announcement',
          seriesId: 20,
          season: 3,
          title: 'Silo',
          message: 'Season 3 was announced.',
          source: 'https://example.com/silo',
          read: false,
          created: 9500,
        },
      },
    };

    const queue = buildUpNextQueue(lib);
    expect(queue[0].key).toBe('tv-10');
    expect(queue[0].freshRelease).toBe(true);
    expect(queue[0].href).toContain('/tv/10/s2e5');
    expect(queue[0].actionLabel).toBe('Watch S2 E5');
    expect(queue[0].subtitle).not.toContain('(TMDb)');

    // Announcement is NOT badged as New episode and links to series details rather than S1E1.
    expect(queue[1].key).toBe('tv-20');
    expect(queue[1].freshRelease).toBe(false);
    expect(queue[1].href).toMatch(/^\/tv\/20(?:\?|$)/);
    expect(queue[1].actionLabel).toBe('Open series');
  });

  it('keeps toast open while focused, dismisses on Escape, and uses latest libraryFeedback onUndo callback', async () => {
    vi.useFakeTimers();
    const firstUndo = vi.fn();
    const secondUndo = vi.fn();

    function Trigger() {
      const { notify } = useToast();
      return (
        <button
          type="button"
          onClick={() => notify({ message: 'Copied link', duration: 1000, action: { label: 'Undo', onAction: vi.fn() } })}
        >
          Trigger
        </button>
      );
    }

    const { rerender } = render(
      <ToastProvider libraryFeedback={{ message: 'Removed from Library', onUndo: firstUndo }}>
        <Trigger />
      </ToastProvider>,
    );

    // Rerender with same message but updated onUndo closure.
    rerender(
      <ToastProvider libraryFeedback={{ message: 'Removed from Library', onUndo: secondUndo }}>
        <Trigger />
      </ToastProvider>,
    );

    const undoBtn = screen.getByRole('button', { name: 'Undo' });
    fireEvent.click(undoBtn);
    expect(firstUndo).not.toHaveBeenCalled();
    expect(secondUndo).toHaveBeenCalledTimes(1);

    // Trigger toast, focus inside it, move mouse away -> must NOT auto-dismiss while still focused!
    fireEvent.click(screen.getByRole('button', { name: 'Trigger' }));
    const toastAction = screen.getByRole('button', { name: 'Undo' });
    const toastClose = screen.getByRole('button', { name: 'Dismiss alert' });
    const region = screen.getByRole('region', { name: 'Status alerts' });

    fireEvent.focus(toastAction);
    fireEvent.mouseEnter(region);
    fireEvent.mouseLeave(region);
    // Tabbing inside toast (blur to child) must keep it paused.
    fireEvent.blur(toastAction, { relatedTarget: toastClose });
    act(() => { vi.advanceTimersByTime(5000); });
    expect(screen.getByText('Copied link')).toBeTruthy();

    // Escape key dismisses focused toast.
    fireEvent.keyDown(toastClose, { key: 'Escape' });
    expect(screen.queryByText('Copied link')).toBeNull();
  });
});
