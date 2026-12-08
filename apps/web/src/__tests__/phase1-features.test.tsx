import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Comic, Details, Title } from '../catalog';
import { computeLibraryStats, type Library, type SavedTitle } from '../library';
import { filterPickCandidates, PickForMeButton, pickRandomCandidate } from '../library/PickForMe';
import {
  computeFinishEstimate, computeRemainingChapters, estimateReadingMinutesPerChapter,
  estimateSeriesWatchPace, formatDurationCompact, MangaPacingEstimator,
  resolveAiredEpisodeCount, SeriesPacingEstimator,
} from '../PacingEstimator';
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
    expect(readPace).toEqual({ minutesPerChapter: 6, measured: true, source: 'title' });

    const readingStats = computeLibraryStats(baseLibrary, 'reading');
    expect(readingStats.readingSeconds).toBe(3600);
    expect(readingStats.chaptersRead).toBe(10);
    expect(readingStats.avgMinutesPerChapter).toBe(6);
  });

  it('updates finish dates and daily time when the series or manga pace changes', async () => {
    const item: Title = { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren', genreIds: [16], originalLanguage: 'ja', totalEpisodes: 28 };
    const details: Details = { id: 3, name: 'Frieren' };
    render(<SeriesPacingEstimator item={item} details={details} watchedCount={8} totalEpisodes={28} library={baseLibrary} />);
    expect(screen.getByText(/20 episodes left/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Custom pace' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Episodes per day' }), { target: { value: '4' } });
    expect(screen.getByRole('heading', { name: `Finish around ${computeFinishEstimate({ remainingUnits: 20, minutesPerUnit: 24, unitsPerDay: 4 })?.finishDateLabel}` })).toBeTruthy();
    expect(screen.getByText('About 1h 36m per day')).toBeTruthy();

    cleanup();
    const comic: Comic = { key: 'comic-c2', id: 'c2', type: 'comic', title: 'Solo Leveling', lastChapter: '110' };
    render(<MangaPacingEstimator item={comic} totalChapters={110} library={baseLibrary} />);
    expect(screen.getByText(/100 chapters left/i)).toBeTruthy();
    expect(screen.getByText('About 30 min per day')).toBeTruthy();
    fireEvent.click(screen.getByRole('combobox', { name: 'Daily pace' }));
    const tenChapters = await screen.findByRole('option', { name: '10 chapters a day' });
    fireEvent.pointerDown(tenChapters); fireEvent.mouseUp(tenChapters); fireEvent.click(tenChapters);
    expect(screen.getByText('About 1h per day')).toBeTruthy();
    expect(screen.getByText(/Uses 6 minutes per chapter, based on your recorded reading time/)).toBeTruthy();
  });

  it('caps today’s time at the remaining workload and hides a completed plan', () => {
    const item: Title = { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren', duration: 24 };
    const { rerender } = render(<SeriesPacingEstimator item={item} details={{ id: 3 }} watchedCount={27} totalEpisodes={28} library={baseLibrary} />);
    expect(screen.getByRole('heading', { name: 'Finish today' })).toBeTruthy();
    expect(screen.getByText('About 24 min today')).toBeTruthy();
    rerender(<SeriesPacingEstimator item={item} details={{ id: 3 }} watchedCount={28} totalEpisodes={28} library={baseLibrary} />);
    expect(screen.queryByRole('region', { name: 'Time to finish estimator' })).toBeNull();
  });

  it('accepts fractional custom manga pace, updates the estimate, and restores it after remount', async () => {
    const comic: Comic = { key: 'comic-c2', id: 'c2', type: 'comic', title: 'Solo Leveling', format: 'manhwa' };
    render(<MangaPacingEstimator item={comic} totalChapters={110} library={baseLibrary} />);
    fireEvent.click(screen.getByRole('button', { name: 'Adjust pace' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Daily pace' }));
    const custom = await screen.findByRole('option', { name: 'Custom pace' });
    fireEvent.pointerDown(custom); fireEvent.mouseUp(custom); fireEvent.click(custom);
    const input = screen.getByRole('spinbutton', { name: 'Chapters per day' });
    expect(input.getAttribute('aria-invalid')).toBe('false');
    fireEvent.change(input, { target: { value: '0.5' } });
    expect(screen.getByText('About 3 min per day')).toBeTruthy();
    expect(screen.getByRole('heading', { name: `Finish around ${computeFinishEstimate({ remainingUnits: 100, minutesPerUnit: 6, unitsPerDay: 0.5 })?.finishDateLabel}` })).toBeTruthy();
    fireEvent.change(input, { target: { value: '12.5' } });
    expect(screen.getByText('About 1h 15m per day')).toBeTruthy();
    expect(localStorage.getItem('afterframe.pacing.manga')).toBe('12.5');
    cleanup();
    render(<MangaPacingEstimator item={comic} totalChapters={110} library={baseLibrary} />);
    fireEvent.click(screen.getByRole('button', { name: 'Adjust pace' }));
    expect((screen.getByRole('spinbutton', { name: 'Chapters per day' }) as HTMLInputElement).value).toBe('12.5');
    expect(screen.getByText('About 1h 15m per day')).toBeTruthy();
    fireEvent.click(screen.getByRole('combobox', { name: 'Daily pace' }));
    const preset = await screen.findByRole('option', { name: '2 chapters a day' });
    fireEvent.pointerDown(preset); fireEvent.mouseUp(preset); fireEvent.click(preset);
    expect(screen.queryByRole('spinbutton', { name: 'Chapters per day' })).toBeNull();
    expect(localStorage.getItem('afterframe.pacing.manga')).toBe('2');
    expect(screen.getByText('About 12 min per day')).toBeTruthy();
  });

  it('validates custom manga pace on blur and retains the last valid pace while editing', async () => {
    localStorage.setItem('afterframe.pacing.manga', '2.5');
    const comic: Comic = { key: 'comic-c2', id: 'c2', type: 'comic', title: 'Solo Leveling', format: 'manhwa' };
    render(<MangaPacingEstimator item={comic} totalChapters={110} library={baseLibrary} />);
    fireEvent.click(screen.getByRole('button', { name: 'Adjust pace' }));
    const input = screen.getByRole('spinbutton', { name: 'Chapters per day' });
    const heading = screen.getByRole('heading', { name: /^Finish/ }).textContent;
    fireEvent.change(input, { target: { value: '' } });
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(screen.queryByText(/Enter a pace from/)).toBeNull();
    for (const value of ['', '0', '-1', '1001']) {
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(screen.getByText(/Enter a pace from/, { selector: '.af-field-error' })).toBeTruthy();
      expect(input.getAttribute('aria-describedby')).toContain('-error');
      expect(screen.getByRole('heading', { name: /^Finish/ }).textContent).toBe(heading);
      expect(localStorage.getItem('afterframe.pacing.manga')).toBe('2.5');
    }
    await waitFor(() => expect(screen.getAllByRole('status').some(region => region.textContent?.includes('Enter a pace from'))).toBe(true));
    fireEvent.change(input, { target: { value: '0.1' } });
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(input.getAttribute('aria-describedby')).not.toContain('-error');
    expect(screen.queryByText(/Enter a pace from/, { selector: '.af-field-error' })).toBeNull();
    expect(localStorage.getItem('afterframe.pacing.manga')).toBe('0.1');
    fireEvent.change(input, { target: { value: '1000' } });
    expect(localStorage.getItem('afterframe.pacing.manga')).toBe('1000');
  });

  it('ignores corrupt or out-of-range stored manga pace values', () => {
    const comic: Comic = { key: 'comic-c2', id: 'c2', type: 'comic', title: 'Solo Leveling', format: 'manhwa' };
    for (const pace of ['invalid', 'Infinity', '0', '-1', '1001']) {
      localStorage.setItem('afterframe.pacing.manga', pace);
      render(<MangaPacingEstimator item={comic} totalChapters={110} library={baseLibrary} />);
      expect(screen.getByText('About 30 min per day')).toBeTruthy();
      expect(screen.queryByRole('spinbutton', { name: 'Chapters per day' })).toBeNull();
      cleanup();
    }
  });

  it('preserves sub-minute rates, guards NaN inputs, and formats multi-day runtimes in hours', () => {
    const now = new Date(2026, 2, 7, 23, 30, 0).getTime();
    const fast = computeFinishEstimate({ remainingUnits: 4, minutesPerUnit: 0.5, unitsPerDay: 5, now });
    expect(fast?.totalMinutes).toBe(2);
    expect(fast?.formattedTime).toBe('2 min');
    expect(fast?.daysNeeded).toBe(1);

    expect(computeFinishEstimate({ remainingUnits: 10, minutesPerUnit: Number.NaN, unitsPerDay: 2, now })).toBeNull();
    expect(computeFinishEstimate({ remainingUnits: 10, minutesPerUnit: 0, unitsPerDay: 2, now })).toBeNull();
    expect(computeFinishEstimate({ remainingUnits: 10, minutesPerUnit: 24, unitsPerDay: 0, now })).toBeNull();

    // Calendar-day addition does not drift across DST spring-forward near midnight.
    const nextDay = computeFinishEstimate({ remainingUnits: 4, minutesPerUnit: 24, unitsPerDay: 2, now });
    const expectedLabel = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(2026, 2, 8));
    expect(nextDay?.finishDateLabel).toBe(expectedLabel);

    expect(formatDurationCompact(1495)).toBe('25h');
    expect(formatDurationCompact(26400)).toBe('440h');
  });

  it('ignores bulk-marked watched bursts and deduplicates legacy episode keys', () => {
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const bulkWatched: Library['watched'] = {};
    for (let ep = 1; ep <= 24; ep++) {
      bulkWatched[`tv-9/cinesrc-s1e${ep}`] = {
        item: { key: 'tv-9', id: 9, type: 'tv', title: 'Imported Show' },
        updated: now - 1_000,
      };
    }
    const importOnlyLib: Library = { ...baseLibrary, watched: bulkWatched, history: {} };
    expect(estimateSeriesWatchPace(importOnlyLib, 'tv-9', now)).toBeNull();

    const mixedLib: Library = {
      ...baseLibrary,
      watched: {
        ...bulkWatched,
        'tv-3/s1e1': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, updated: now - 2 * 86_400_000 },
        'tv-3/cinesrc-s1e1': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, updated: now - 2 * 86_400_000 + 100 },
        'tv-3/cinesrc-s1e2': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, updated: now - 1 * 86_400_000 },
        'tv-3/cinesrc-s1e3': { item: { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren' }, updated: now + 86_400_000 },
      },
      history: {},
    };
    const pace = estimateSeriesWatchPace(mixedLib, 'tv-3', now);
    expect(pace).toEqual({ epsPerDay: 1, source: 'series' });
  });

  it('excludes unaired episodes, tracks active rewatches, and respects skip-filler', () => {
    const ongoingDetails: Details = {
      id: 3,
      name: 'Seasonal Anime',
      status: 'Returning Series',
      seasons: [{ season_number: 1, name: 'Season 1', episode_count: 12 }],
      last_episode_to_air: { season_number: 1, episode_number: 4, name: 'Ep 4', air_date: '2026-12-01' },
      next_episode_to_air: { season_number: 1, episode_number: 5, name: 'Ep 5', air_date: '2026-12-08' },
    };
    expect(resolveAiredEpisodeCount(ongoingDetails, 12)).toEqual({ airedEpisodes: 4, hasUnairedEpisodes: true });
    expect(resolveAiredEpisodeCount({ id: 4, status: 'In Production', seasons: [{ season_number: 1, name: 'S1', episode_count: 8 }] }, 8))
      .toEqual({ airedEpisodes: 0, hasUnairedEpisodes: true });

    const item: Title = { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren', genreIds: [16], originalLanguage: 'ja', totalEpisodes: 12 };
    const fillerGuide = {
      status: 'available' as const,
      episodes: { s1e1: false, s1e2: true, s1e3: true, s1e4: false, s1e5: true },
      total: 12,
      classified: 5,
      fillerCount: 3,
      source: { name: 'Guide', url: 'https://example.test' },
    };
    const libWithOneWatched: Library = {
      ...baseLibrary,
      watched: {
        'tv-3/cinesrc-s1e1': { item, updated: Date.now() - 86_400_000 },
      },
    };
    const { rerender } = render(
      <SeriesPacingEstimator
        item={item}
        details={ongoingDetails}
        watchedCount={1}
        totalEpisodes={12}
        library={libWithOneWatched}
        fillerGuide={fillerGuide}
        skipFiller
      />,
    );
    // 4 aired - 1 watched (s1e1) - 2 unwatched aired filler (s1e2, s1e3; s1e5 is unaired) = 1 episode left
    expect(screen.getByText(/1 episode left/i)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: 'Finish today' })).toBeTruthy();

    // Completed series without active rewatch hides estimator; starting a rewatch brings it back
    const completedLib: Library = {
      ...baseLibrary,
      saved: { ...baseLibrary.saved, 'tv-3': { ...baseLibrary.saved['tv-3'], watchStatus: 'completed' } },
    };
    rerender(<SeriesPacingEstimator item={item} details={{ id: 3, status: 'Ended' }} watchedCount={12} totalEpisodes={12} library={completedLib} />);
    expect(screen.queryByRole('region', { name: 'Time to finish estimator' })).toBeNull();

    const rewatchLib: Library = {
      ...completedLib,
      rewatches: {
        'tv-3': {
          itemKey: 'tv-3',
          title: 'Frieren',
          count: 0,
          history: [],
          activeRun: { runNumber: 2, startedAt: Date.now(), episodes: ['tv-3/cinesrc-s1e1', 'tv-3/cinesrc-s1e2'] },
          updated: Date.now(),
        },
      },
    };
    rerender(<SeriesPacingEstimator item={item} details={{ id: 3, status: 'Ended' }} watchedCount={12} totalEpisodes={12} library={rewatchLib} />);
    expect(screen.getByText(/10 episodes left/i)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: /Rewatch #2/i })).toBeTruthy();
  });

  it('auto-adopts personal pace after async library hydration and persists user overrides', async () => {
    const now = Date.now();
    const item: Title = { key: 'tv-3', id: 3, type: 'tv', title: 'Frieren', duration: 24, totalEpisodes: 20 };
    const emptyLib: Library = { saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {}, notifications: {} };
    const { rerender } = render(<SeriesPacingEstimator item={item} details={{ id: 3 }} watchedCount={0} totalEpisodes={20} library={emptyLib} />);
    expect((screen.getByRole('spinbutton', { name: 'Episodes per day' }) as HTMLInputElement).value).toBe('2');

    const hydratedLib: Library = {
      ...emptyLib,
      watched: {
        'tv-3/cinesrc-s1e1': { item, updated: now - 2 * 86_400_000 },
        'tv-3/cinesrc-s1e2': { item, updated: now - 1.5 * 86_400_000 },
        'tv-3/cinesrc-s1e3': { item, updated: now - 1 * 86_400_000 },
        'tv-3/cinesrc-s1e4': { item, updated: now - 0.5 * 86_400_000 },
        'tv-3/cinesrc-s1e5': { item, updated: now - 60_000 },
        'tv-3/cinesrc-s1e6': { item, updated: now - 30_000 },
      },
    };
    rerender(<SeriesPacingEstimator item={item} details={{ id: 3 }} watchedCount={6} totalEpisodes={20} library={hydratedLib} />);
    expect((screen.getByRole('radio', { name: 'My usual pace' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText('3 episodes per day, based on your history')).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: 'Custom pace' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Episodes per day' }), { target: { value: '1' } });
    cleanup();

    render(<SeriesPacingEstimator item={item} details={{ id: 3 }} watchedCount={6} totalEpisodes={20} library={hydratedLib} />);
    expect((screen.getByRole('radio', { name: 'Custom pace' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('spinbutton', { name: 'Episodes per day' }) as HTMLInputElement).value).toBe('1');
  });

  it('accepts fractional and faster custom paces and keeps the last valid estimate while an entry is invalid', () => {
    const item: Title = { key: 'tv-31', id: 31, type: 'tv', title: 'Custom pace fixture', duration: 24 };
    render(<SeriesPacingEstimator item={item} details={{ id: 31 }} watchedCount={0} totalEpisodes={60} library={baseLibrary} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Custom pace' }));
    const input = screen.getByRole('spinbutton', { name: 'Episodes per day' });
    fireEvent.change(input, { target: { value: '0.5' } });
    expect(screen.getByText('About 12 min per day')).toBeTruthy();
    fireEvent.change(input, { target: { value: '12' } });
    const heading = screen.getByRole('heading', { name: /^Finish/ }).textContent;
    expect(screen.getByText('About 4h 48m per day')).toBeTruthy();
    fireEvent.change(input, { target: { value: '0' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain('Enter a pace');
    expect(screen.getByRole('heading', { name: /^Finish/ }).textContent).toBe(heading);
    expect(localStorage.getItem('afterframe.pacing.series')).toBe('12');
    fireEvent.change(input, { target: { value: '2.5' } });
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  it('computes manga remaining chapters from grouped chapters with extras, gaps, and page-1 handling', () => {
    const comic: Comic = { key: 'comic-c9', id: 'c9', type: 'comic', title: 'Extras Manga', format: 'manga', chapterCount: '40' };
    const groupedWithExtras = [
      [{ id: 'ch-1', number: '1' }],
      [{ id: 'ch-1.5', number: '1.5' }],
      [{ id: 'ch-2', number: '2' }],
      [{ id: 'ch-50', number: '50' }],
    ];
    // Opening page 1 of chapter 1 does not prematurely deduct chapter 1
    expect(computeRemainingChapters({
      item: comic,
      totalChapters: 4,
      groupedChapters: groupedWithExtras,
      recent: { item: comic, chapter: 'ch-1', label: 'Chapter 1', page: 1, language: 'en', listPage: 1, updated: 1, chapterNumber: 1 },
    })).toBe(4);
    // Past page 1 of chapter 1.5 leaves 2 chapters (ch-2 and ch-50), unaffected by scanlation gap to ch-50
    expect(computeRemainingChapters({
      item: comic,
      totalChapters: 4,
      groupedChapters: groupedWithExtras,
      recent: { item: comic, chapter: 'ch-1.5', label: 'Chapter 1.5', page: 8, language: 'en', listPage: 1, updated: 1, chapterNumber: 1.5 },
    })).toBe(2);
    // Finishing the final chapter leaves 0 even though chapterNumber (50) !== groups.length (4)
    expect(computeRemainingChapters({
      item: comic,
      totalChapters: 4,
      groupedChapters: groupedWithExtras,
      recent: { item: comic, chapter: 'ch-50', label: 'Chapter 50', page: 18, language: 'en', listPage: 1, updated: 1, chapterNumber: 50 },
    })).toBe(0);
    // Falls back to item.chapterCount when totalChapters and lastChapter are absent
    expect(computeRemainingChapters({ item: comic, totalChapters: null })).toBe(40);

    // Rejects unreliable 3-page partial reading sample and uses format-matched fallback
    const speedLib: Library = {
      ...baseLibrary,
      reading: {
        ...baseLibrary.reading,
        'comic-c9': {
          item: comic,
          chapter: 'ch-1',
          label: 'Chapter 1',
          page: 3,
          language: 'en',
          listPage: 1,
          updated: Date.now(),
          readSeconds: 60,
          chaptersRead: 1,
          pagesRead: 3,
          chapterNumber: 1,
        },
        'comic-manga-other': {
          item: { key: 'comic-manga-other', id: 'm2', type: 'comic', title: 'Other Manga', format: 'manga' },
          chapter: 'ch-4',
          label: 'Chapter 4',
          page: 20,
          language: 'en',
          listPage: 1,
          updated: Date.now(),
          readSeconds: 1200,
          chaptersRead: 4,
          pagesRead: 80,
          chapterNumber: 4,
        },
      },
    };
    expect(estimateReadingMinutesPerChapter(speedLib, 'comic-c9', 'manga')).toEqual({
      minutesPerChapter: 5,
      measured: true,
      source: 'overall',
    });

    // Hides during preview loading
    render(<MangaPacingEstimator item={comic} totalChapters={4} groupedChapters={groupedWithExtras} library={speedLib} isPreview />);
    expect(screen.queryByRole('region', { name: 'Reading time estimator' })).toBeNull();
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
