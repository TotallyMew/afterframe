import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Comic, Details, Title } from '../catalog';
import { computeLibraryStats, type Library, type SavedTitle } from '../library';
import { filterPickCandidates, PickForMeButton, pickRandomCandidate } from '../library/PickForMe';
import { computeFinishEstimate, estimateReadingMinutesPerChapter, estimateSeriesWatchPace, MangaPacingEstimator, SeriesPacingEstimator } from '../PacingEstimator';
import { computeLibraryAffinity } from '../PersonStudioPage';
import { ToastProvider } from '../Toast';
import { hasUnseenWhatsNew, markWhatsNewSeen } from '../whats-new';
import { WhatsNewDialog, WhatsNewPage } from '../WhatsNew';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const baseLibrary: Library = {
  saved: {
    'movie-1': { key: 'movie-1', id: 1, type: 'movie', title: 'Dune', year: '2021', duration: 155, genre: 'Science Fiction', added: 3000, watchStatus: 'planned' },
    'movie-2': { key: 'movie-2', id: 2, type: 'movie', title: 'Run Lola Run', year: '1998', duration: 81, genre: 'Thriller', added: 2500, watchStatus: 'planned' },
    'tv-3': { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren', year: '2023', genre: 'Animation', genreIds: [16], originalLanguage: 'ja', totalEpisodes: 28, added: 2000, watchStatus: 'watching' },
    'comic-c1': { key: 'comic-c1', id: 'c1', type: 'comic', title: 'Berserk', format: 'manga', lastChapter: '375', added: 1500, watchStatus: 'planned' },
    'comic-c2': { key: 'comic-c2', id: 'c2', type: 'comic', title: 'Solo Leveling', format: 'manhwa', lastChapter: '200', added: 1000, watchStatus: 'watching' },
  },
  watched: {
    'movie-1': { item: { key: 'movie-1', id: 1, type: 'movie', title: 'Dune', duration: 155 }, updated: Date.now() - 86_400_000 },
  },
  ratings: {
    'movie-1': { item: { key: 'movie-1', id: 1, type: 'movie', title: 'Dune' }, score: 9, scale: 10, updated: 3000 },
    'tv-3': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, score: 10, scale: 10, updated: 2500 },
  },
  progress: {},
  preferences: {},
  reading: {
    'comic-c2': {
      item: { key: 'comic-c2', id: 'c2', type: 'comic', title: 'Solo Leveling', format: 'manhwa' },
      chapter: 'ch-10',
      label: 'Chapter 10',
      page: 20,
      language: 'en',
      listPage: 1,
      updated: Date.now(),
      readSeconds: 3600,
      chaptersRead: 10,
      pagesRead: 220,
      chapterNumber: 10,
    },
  },
  history: {},
  notifications: {},
  folders: {
    f_short: { id: 'f_short', name: 'Quick Night', color: 'gold', items: ['movie-2', 'tv-3'], created: 100, updated: 100 },
  },
};

describe("What's New (#60)", () => {
  it('tracks unseen state and marks updates as seen when the dialog or page opens', () => {
    expect(hasUnseenWhatsNew()).toBe(true);
    render(
      <ToastProvider>
        <WhatsNewDialog open onOpenChange={() => {}} />
      </ToastProvider>,
    );
    expect(screen.getByText('What’s new in Afterframe')).toBeTruthy();
    expect(hasUnseenWhatsNew()).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Manga' }));
    expect(screen.getByText(/Offline chapter caching/i)).toBeTruthy();
  });

  it('renders the standalone changelog page and marks seen', () => {
    localStorage.clear();
    expect(hasUnseenWhatsNew()).toBe(true);
    render(<WhatsNewPage />);
    expect(screen.getByRole('heading', { name: 'What’s new' })).toBeTruthy();
    expect(hasUnseenWhatsNew()).toBe(false);
    markWhatsNewSeen();
    expect(hasUnseenWhatsNew()).toBe(false);
  });
});

describe('Pick for Me randomizer (#5)', () => {
  const savedItems = Object.values(baseLibrary.saved) as SavedTitle[];

  it('filters by status, folder, anime type, max runtime, and comic format', () => {
    const shortMovies = filterPickCandidates(savedItems, baseLibrary, {
      mode: 'video', status: 'planned', folderId: '', mediaType: 'movie', format: '', genre: '', maxRuntimeMinutes: 90,
    });
    expect(shortMovies.map(item => item.key)).toEqual(['movie-2']);

    const animeInFolder = filterPickCandidates(savedItems, baseLibrary, {
      mode: 'video', status: '', folderId: 'f_short', mediaType: 'anime', format: '', genre: '', maxRuntimeMinutes: 0,
    });
    expect(animeInFolder.map(item => item.key)).toEqual(['tv-3']);

    const manhwaOnly = filterPickCandidates(savedItems, baseLibrary, {
      mode: 'reading', status: '', folderId: '', mediaType: '', format: 'manhwa', genre: '', maxRuntimeMinutes: 0,
    });
    expect(manhwaOnly.map(item => item.key)).toEqual(['comic-c2']);
  });

  it('avoids repeating previously rolled items until exhausted', () => {
    const pool = savedItems.filter(item => item.type !== 'comic');
    const seen = new Set([pool[0].key, pool[1].key]);
    const picked = pickRandomCandidate(pool, seen, () => 0);
    expect(picked?.key).toBe(pool[2].key);
  });

  it('opens the modal and rolls a matching pick', () => {
    render(
      <ToastProvider>
        <PickForMeButton
          mode="video"
          items={savedItems.filter(item => item.type !== 'comic')}
          library={baseLibrary}
          activeFolderId=""
          genreNames={['Science Fiction', 'Thriller', 'Animation']}
          folders={Object.values(baseLibrary.folders ?? {})}
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Pick for me/i }));
    expect(screen.getByText('Pick something to watch')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Run Lola Run' })).toBeTruthy();
  });

  it('scopes default status to the active folder when the folder only has completed items', () => {
    const completedFolderLib: Library = {
      ...baseLibrary,
      folders: {
        f_done: { id: 'f_done', name: 'Favorites', color: 'gold', items: ['movie-1'], created: 1, updated: 1 },
      },
      saved: {
        ...baseLibrary.saved,
        'movie-1': { ...baseLibrary.saved['movie-1'], watchStatus: 'completed' },
      },
    };
    const items = Object.values(completedFolderLib.saved).filter(i => i.type !== 'comic') as SavedTitle[];
    render(
      <ToastProvider>
        <PickForMeButton
          mode="video"
          items={items}
          library={completedFolderLib}
          activeFolderId="f_done"
          genreNames={['Science Fiction']}
          folders={Object.values(completedFolderLib.folders ?? {})}
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Pick for me/i }));
    expect(screen.getByRole('heading', { name: 'Dune' })).toBeTruthy();
  });
});

describe('Binge & Pacing Estimator (#7) and Reading Stats (#54)', () => {
  it('computes finish estimates and personal watch/reading paces', () => {
    const now = Date.UTC(2026, 11, 1, 12, 0, 0);
    const estimate = computeFinishEstimate({ remainingUnits: 10, minutesPerUnit: 24, unitsPerDay: 2, now });
    expect(estimate?.totalMinutes).toBe(240);
    expect(estimate?.formattedTime).toBe('4h');
    expect(estimate?.daysNeeded).toBe(5);

    const pacingLibrary: Library = {
      ...baseLibrary,
      watched: {
        'tv-3/s1e1': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, updated: now - 3 * 86_400_000 },
        'tv-3/s1e2': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, updated: now - 2 * 86_400_000 },
        'tv-3/s1e3': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, updated: now - 1 * 86_400_000 },
        'tv-3/s1e4': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, updated: now - 10_000 },
      },
    };
    const watchPace = estimateSeriesWatchPace(pacingLibrary, 'tv-3', now);
    expect(watchPace?.source).toBe('series');
    expect(watchPace?.epsPerDay).toBeGreaterThan(1);

    const readPace = estimateReadingMinutesPerChapter(baseLibrary, 'comic-c2');
    expect(readPace).toEqual({ minutesPerChapter: 6, measured: true });

    const readingStats = computeLibraryStats(baseLibrary, 'reading');
    expect(readingStats.readingSeconds).toBe(3600);
    expect(readingStats.chaptersRead).toBe(10);
    expect(readingStats.avgMinutesPerChapter).toBe(6);
  });

  it('renders interactive series and manga pacing estimators', () => {
    const item: Title = { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren', genreIds: [16], originalLanguage: 'ja', totalEpisodes: 28 };
    const details: Details = { id: 3, name: 'Frieren' };
    render(<SeriesPacingEstimator item={item} details={details} watchedCount={8} totalEpisodes={28} library={baseLibrary} />);
    expect(screen.getByText(/20 episodes left/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '4 eps/day' }));
    expect(screen.getByText(/~5 days/i)).toBeTruthy();

    cleanup();
    const comic: Comic = { key: 'comic-c2', id: 'c2', type: 'comic', title: 'Solo Leveling', lastChapter: '110' };
    render(<MangaPacingEstimator item={comic} totalChapters={110} library={baseLibrary} />);
    expect(screen.getByText(/100 chapters left/i)).toBeTruthy();
    expect(screen.getByText(/6 min\/ch \(your pace\)/i)).toBeTruthy();
  });
});

describe('Person & Studio Library Affinity (#14)', () => {
  it('computes library count, completed count, and mean rating across a filmography', () => {
    const filmography: Title[] = [
      { key: 'movie-1', id: 1, type: 'movie', title: 'Dune' },
      { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' },
      { key: 'movie-99', id: 99, type: 'movie', title: 'Unseen Film' },
    ];
    expect(computeLibraryAffinity(filmography, baseLibrary)).toEqual({
      inLibrary: 2,
      completed: 1,
      ratedCount: 2,
      meanScore: 9.5,
    });
  });
});
