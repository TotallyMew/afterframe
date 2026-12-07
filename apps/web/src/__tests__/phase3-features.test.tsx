import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildLibraryExport, computeLibraryStats, parseLibraryImport, type Library, type LibraryControls, type SavedTitle } from '../library';
import { advanceComparison, createBinaryRankState, suggestScoreAtPosition } from '../library/HeadToHeadModal';
import { computeLibraryInsights, LibraryInsights } from '../library/LibraryInsights';
import { PersonalNoteCard } from '../library/PersonalNoteCard';
import { RewatchCard } from '../library/RewatchCard';
import { matchesSmartFolder } from '../library/SmartFolders';

afterEach(() => cleanup());

const now = Date.UTC(2026, 11, 2, 12, 0, 0);

const sampleLibrary: Library = {
  saved: {
    'movie-1': { key: 'movie-1', id: 1, type: 'movie', title: 'Dune', year: '2021', duration: 155, genre: 'Science Fiction', added: now - 5 * 86_400_000, completedAt: now - 3 * 86_400_000, watchStatus: 'completed' },
    'movie-2': { key: 'movie-2', id: 2, type: 'movie', title: 'Arrival', year: '2016', duration: 116, genre: 'Science Fiction', added: now - 2 * 86_400_000, watchStatus: 'planned', rating: { score: 8.1 } },
    'tv-3': { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren', year: '2023', genre: 'Animation', genreIds: [16], originalLanguage: 'ja', totalEpisodes: 28, added: now - 10 * 86_400_000, watchStatus: 'watching' },
    'comic-c1': { key: 'comic-c1', id: 'c1', type: 'comic', title: 'Berserk', format: 'manga', added: now - 4 * 86_400_000, watchStatus: 'watching' },
  },
  watched: {
    'movie-1': { item: { key: 'movie-1', id: 1, type: 'movie', title: 'Dune', duration: 155 }, updated: now - 3 * 86_400_000 },
  },
  ratings: {
    'movie-1': { item: { key: 'movie-1', id: 1, type: 'movie', title: 'Dune' }, score: 9, scale: 10, updated: now },
    'tv-3': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, score: 10, scale: 10, updated: now },
  },
  progress: {},
  preferences: {},
  reading: {
    'comic-c1': {
      item: { key: 'comic-c1', id: 'c1', type: 'comic', title: 'Berserk', format: 'manga' },
      chapter: 'ch-5',
      label: 'Chapter 5',
      page: 18,
      language: 'en',
      listPage: 1,
      updated: now - 86_400_000,
      readSeconds: 1800,
      chaptersRead: 5,
    },
  },
  history: {
    'h-1': {
      item: { key: 'movie-1', id: 1, type: 'movie', title: 'Dune' },
      mediaKey: 'movie-1',
      updated: now - 3 * 86_400_000,
      duration: 9000,
      time: 9000,
      coverage: 9000,
      completed: true,
    },
  },
  notifications: {},
  folders: {},
  notes: {
    'movie-1': { key: 'movie-1', title: 'Dune', text: 'Incredible desert cinematography.', spoiler: true, updated: now },
  },
  rewatches: {
    'movie-1': { itemKey: 'movie-1', title: 'Dune', count: 2, history: [{ runNumber: 2, startedAt: now - 86_400_000, completedAt: now }], updated: now },
  },
  smartFolders: {},
};

function makeControls(overrides: Partial<LibraryControls> = {}): LibraryControls {
  return {
    account: null,
    library: sampleLibrary,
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
    saveNote: vi.fn(async () => true),
    startRewatch: vi.fn(async () => true),
    toggleRewatchEpisode: vi.fn(async () => true),
    finishRewatch: vi.fn(async () => true),
    saveSmartFolder: vi.fn(async () => true),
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

describe('Phase 3 features (#3, #4, #6, #8, #9, #50)', () => {
  it('blurs spoiler personal notes until revealed (#3)', () => {
    const controls = makeControls();
    render(<PersonalNoteCard itemKey="movie-1" title="Dune" controls={controls} />);
    expect(screen.queryByText('Incredible desert cinematography.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Spoiler note hidden/i }));
    expect(screen.getByText('Incredible desert cinematography.')).toBeTruthy();
  });

  it('tracks explicit rewatch runs in stats and renders RewatchCard (#6)', () => {
    const stats = computeLibraryStats(sampleLibrary, 'video', '');
    expect(stats.rewatched).toBe(2);
    const controls = makeControls();
    render(<RewatchCard item={{ key: 'movie-1', id: 1, type: 'movie', title: 'Dune' }} controls={controls} />);
    expect(screen.getByText('Rewatched 2 times')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Start rewatch #4/i }));
    expect(controls.startRewatch).toHaveBeenCalledTimes(1);
  });

  it('binary-searches pairwise comparisons and suggests calibrated scores (#50)', () => {
    const candidates = [
      { key: 'a', title: 'A', score: 10 },
      { key: 'b', title: 'B', score: 8 },
      { key: 'c', title: 'C', score: 6 },
    ];
    let state = createBinaryRankState(candidates.length);
    // Subject beats pivot index 1 (score 8) -> narrows to [0, 1)
    state = advanceComparison(state, true);
    // Subject loses to pivot index 0 (score 10) -> settles at index 1
    state = advanceComparison(state, false);
    expect(state.low).toBe(1);
    expect(state.high).toBe(1);
    expect(suggestScoreAtPosition(candidates, state.low)).toBe(9);
  });

  it('evaluates smart folder rules accurately (#9)', () => {
    const items = Object.values(sampleLibrary.saved) as SavedTitle[];
    const quickMovies = items.filter(item =>
      matchesSmartFolder(item, sampleLibrary, { mode: 'video', mediaType: 'movie', status: 'planned', maxRuntime: 120 }),
    );
    expect(quickMovies.map(i => i.key)).toEqual(['movie-2']);

    const activeManga = items.filter(item =>
      matchesSmartFolder(item, sampleLibrary, { mode: 'reading', status: 'watching' }),
    );
    expect(activeManga.map(i => i.key)).toEqual(['comic-c1']);
  });

  it('computes deeper insights, score distribution, and Year in Review (#4)', () => {
    const insights = computeLibraryInsights(sampleLibrary, 'video', 2026, now);
    expect(insights.scoreDistribution.find(d => d.score === 9)?.count).toBe(1);
    expect(insights.scoreDistribution.find(d => d.score === 10)?.count).toBe(1);
    expect(insights.yearReview.completedCount).toBe(1);
    expect(insights.yearReview.hoursWatched).toBe(2.5);
    expect(insights.yearReview.hoursRead).toBe(0.5);

    render(<LibraryInsights library={sampleLibrary} mode="video" />);
    fireEvent.click(screen.getByRole('button', { name: /Deeper Insights/i }));
    expect(screen.getByRole('heading', { name: /Year in Review/i })).toBeTruthy();
    expect(screen.getByText('Score distribution (1–10)')).toBeTruthy();
  });

  it('preserves notes, rewatches, and smartFolders across export and import migration', () => {
    const bundle = buildLibraryExport({
      ...sampleLibrary,
      smartFolders: {
        sf_1: { id: 'sf_1', name: 'Quick', color: 'gold', rules: { mode: 'video', maxRuntime: 120 }, created: 1, updated: 1 },
      },
    });
    const parsed = parseLibraryImport(bundle);
    expect(parsed?.notes?.['movie-1']?.text).toBe('Incredible desert cinematography.');
    expect(parsed?.rewatches?.['movie-1']?.count).toBe(2);
    expect(parsed?.smartFolders?.sf_1?.name).toBe('Quick');
  });
});
