import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Library, LibraryControls } from '../library';
import { LibraryNotifications } from '../library/LibraryNotifications';
import {
  cacheChapterOffline, clearOfflineChapters, getOfflineChapter, listOfflineChapters,
  readAutoCacheConfig, runSmartAutoCache, writeAutoCacheConfig,
} from '../offline-manga';
import { ToastProvider } from '../Toast';
import { buildUpNextQueue, UpNextQueue } from '../UpNextQueue';

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await clearOfflineChapters();
  vi.restoreAllMocks();
});

const libraryWithUpdates: Library = {
  saved: {
    'tv-10': { key: 'tv-10', id: 10, type: 'tv', title: 'Severance', added: 1000, watchStatus: 'watching' },
    'comic-c1': { key: 'comic-c1', id: 'c1', type: 'comic', title: 'Chainsaw Man', added: 2000, watchStatus: 'watching' },
  },
  watched: {},
  ratings: {},
  progress: {
    'tv-10/s2e1': {
      item: { key: 'tv-10', id: 10, type: 'tv', title: 'Severance' },
      episode: { season: 2, number: 1 },
      time: 600,
      duration: 3000,
      updated: 5000,
    },
  },
  preferences: {},
  reading: {
    'comic-c1': {
      item: { key: 'comic-c1', id: 'c1', type: 'comic', title: 'Chainsaw Man' },
      chapter: 'ch-10',
      label: 'Chapter 10',
      page: 5,
      language: 'en',
      listPage: 1,
      updated: 4000,
    },
  },
  history: {},
  notifications: {
    'comic-c1-ch11': {
      kind: 'comic',
      comicId: 'c1',
      seriesId: 0,
      title: 'Chainsaw Man',
      message: 'Chapter 11 is now available.',
      read: false,
      created: 9000,
    },
    'tv-10-s2e2': {
      kind: 'tv',
      seriesId: 10,
      title: 'Severance',
      message: 'Season 2, episode 2 aired.',
      read: true,
      created: 8000,
    },
  },
  folders: {},
};

function makeControls(): LibraryControls {
  return {
    account: { id: 1, username: 'tester' },
    library: libraryWithUpdates,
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
    markNotification: async () => true,
    markAllNotificationsRead: async () => true,
    dismissNotification: async () => true,
    clearReadNotifications: async () => true,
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
  };
}

describe('Phase 4 features (#13, #18, #30, #53)', () => {
  it('builds unified Up Next queue bubbling fresh manga chapter releases to the top (#13)', () => {
    const queue = buildUpNextQueue(libraryWithUpdates);
    expect(queue.map(i => i.key)).toEqual(['comic-c1', 'tv-10']);
    expect(queue[0].freshRelease).toBe(true);
    expect(queue[0].freshLabel).toBe('New chapter');

    render(
      <ToastProvider>
        <UpNextQueue controls={makeControls()} />
      </ToastProvider>,
    );
    expect(screen.getByRole('heading', { name: 'Continue Watching & Reading' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Watch \(1\)/i }));
    expect(screen.getByText('Severance')).toBeTruthy();
    expect(screen.queryByText('Chainsaw Man')).toBeNull();
  });

  it('filters and links Manga chapter notifications inside LibraryNotifications (#18)', () => {
    render(
      <ToastProvider>
        <LibraryNotifications controls={makeControls()} />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Manga \(1\)/i }));
    const link = screen.getByRole('link', { name: 'Chainsaw Man' });
    expect(link.getAttribute('href')).toBe('/comic/c1');
    expect(screen.queryByText('Severance')).toBeNull();
  });

  it('caches chapters offline and executes Smart Auto-Cache with read-chapter eviction (#30, #53)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(new Blob(['page-bytes'], { type: 'image/png' }), { status: 200 }),
    );

    await cacheChapterOffline({
      comicId: 'c1',
      comicTitle: 'Chainsaw Man',
      chapterId: 'ch-1',
      chapterLabel: 'Chapter 1',
      language: 'en',
      pages: ['/comic-page/p1.png'],
    });

    const fetched = await getOfflineChapter('c1', 'ch-1');
    expect(fetched?.record.chapterLabel).toBe('Chapter 1');
    fetched?.revoke();

    writeAutoCacheConfig({ enabled: true, count: 3, evictRead: true });
    expect(readAutoCacheConfig()).toEqual({ enabled: true, count: 3, evictRead: true });

    const chapters = [
      { id: 'ch-1', label: 'Chapter 1', language: 'en' },
      { id: 'ch-2', label: 'Chapter 2', language: 'en' },
      { id: 'ch-3', label: 'Chapter 3', language: 'en' },
      { id: 'ch-4', label: 'Chapter 4', language: 'en' },
      { id: 'ch-5', label: 'Chapter 5', language: 'en' },
    ];
    const result = await runSmartAutoCache({
      comicId: 'c1',
      comicTitle: 'Chainsaw Man',
      chapters,
      currentIndex: 1, // Reading ch-2: ch-1 should be evicted, ch-3..ch-5 should be cached
      config: { enabled: true, count: 3, evictRead: true },
      fetchChapterPages: async id => [`/comic-page/${id}-1.png`],
    });
    expect(result).toEqual({ cached: 3, evicted: 1 });
    const remaining = await listOfflineChapters('c1');
    expect(remaining.map(r => r.chapterId).sort()).toEqual(['ch-3', 'ch-4', 'ch-5']);
  });

  it('rejects non-English downloads before requesting page images', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await expect(cacheChapterOffline({
      comicId: 'english-only', comicTitle: 'Fixture', chapterId: 'spanish',
      chapterLabel: 'Chapter 1', language: 'es', pages: ['/spanish-page'],
    })).rejects.toThrow('Only English chapters are supported.');
    expect(fetch).not.toHaveBeenCalled();
  });
});
