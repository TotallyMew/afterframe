import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Title } from '../catalog';
import { computeLibraryStats, type Library, type LibraryControls } from '../library';
import { computeSeasonalLineupStats } from '../SeasonalLineup';
import { UniverseSection, type UniverseData } from '../UniverseSection';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const libraryFixture: Library = {
  saved: {
    'movie-1': { key: 'movie-1', id: 1, type: 'movie', title: 'Dune', added: 1000, watchStatus: 'completed' },
    'movie-2': { key: 'movie-2', id: 2, type: 'movie', title: 'Dune: Part Two', added: 2000, watchStatus: 'planned' },
  },
  watched: {
    'movie-1': { item: { key: 'movie-1', id: 1, type: 'movie', title: 'Dune' }, updated: 1000 },
  },
  ratings: {
    'movie-1': { item: { key: 'movie-1', id: 1, type: 'movie', title: 'Dune' }, score: 9, scale: 10, updated: 1000 },
    'tv-10/s1e1': { item: { key: 'tv-10', id: 10, type: 'tv', title: 'Severance' }, score: 10, scale: 10, updated: 2000 },
  },
  progress: {},
  preferences: {},
  reading: {},
  history: {},
  notifications: {},
  folders: {},
};

function makeControls(): LibraryControls {
  return {
    account: null,
    library: libraryFixture,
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

describe('Phase 2 features (#11, #12, #15, #17, #48)', () => {
  it('excludes episode ratings from title-level mean score', () => {
    const stats = computeLibraryStats(libraryFixture, 'video', '');
    expect(stats.ratedCount).toBe(1);
    expect(stats.meanScore).toBe(9);
  });

  it('computes seasonal lineup wrap-up stats', () => {
    const items = [
      { title: { key: 'tv-1', id: 1, type: 'tv', title: 'Frieren' } as Title, status: 'completed' as const, score: 10 },
      { title: { key: 'tv-2', id: 2, type: 'tv', title: 'Dandadan' } as Title, status: 'watching' as const, score: 8 },
      { title: { key: 'tv-3', id: 3, type: 'tv', title: 'Show C' } as Title, status: 'dropped' as const, score: 0 },
    ];
    expect(computeSeasonalLineupStats(items)).toEqual({
      totalTracked: 3,
      watching: 1,
      completed: 1,
      planned: 0,
      droppedOrHold: 1,
      meanScore: 9,
      topTitle: { title: 'Frieren', score: 10 },
    });
  });

  it('renders movie collection progress, manga handoff, watch order, and adaptation links', async () => {
    const payload: UniverseData = {
      collection: {
        id: 726871,
        name: 'Dune Collection',
        parts: [
          { id: 1, media_type: 'movie', title: 'Dune', release_date: '2021-10-22' },
          { id: 2, media_type: 'movie', title: 'Dune: Part Two', release_date: '2024-03-01' },
        ],
      },
      mangaHandoff: {
        anilistId: 99,
        comicId: 'manga-abc',
        title: 'Frieren: Beyond Journey’s End',
        chapters: 130,
        relationType: 'SOURCE',
        estimatedChapter: 60,
      },
      watchOrder: [
        { id: 500, relationType: 'SEQUEL', title: 'Separate sequel', format: 'TV', year: 2026, episodes: 12, catalog: { type: 'tv', id: 501 } },
        { id: 502, relationType: 'SEQUEL', title: 'Included season', catalog: { type: 'movie', id: 1 } },
        { id: 503, relationType: 'SEQUEL', title: 'Unverified sequel' },
      ],
      adaptations: [
        { id: 600, kind: 'Light Novel', relationType: 'ADAPTATION', title: 'Side Novel', year: 2024 },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }),
    );

    render(
      <UniverseSection
        type="movie"
        id={1}
        currentTitle={{ key: 'movie-1', id: 1, type: 'movie', title: 'Dune' }}
        controls={makeControls()}
      />,
    );

    expect(await screen.findByText('Dune Collection')).toBeTruthy();
    expect(screen.getByText('1 of 2 watched in this collection')).toBeTruthy();
    expect(screen.getByText('Continue in the Manga')).toBeTruthy();
    expect(screen.getByText(/Approx\. handoff around Ch\. 60/i)).toBeTruthy();
    expect(screen.getByText('Related titles')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Separate sequel/ }).getAttribute('href')).toBe('/tv/501');
    expect(screen.queryByText('Included season')).toBeNull();
    expect(screen.queryByText('Unverified sequel')).toBeNull();
    expect(screen.queryByText('Adaptations & universe links')).toBeNull();
  });
});
