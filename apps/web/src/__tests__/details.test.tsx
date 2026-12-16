import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { playbackLanguage } from '@afterframe/shared/subtitles';
import { DetailsPage, EpisodeRatingsHeatmap } from '../Details';
import { cleanComicSynopsis, ComicDetailsPage } from '../Comics';
import { ComicCard } from '../ComicCard';
import { MediaCard } from '../components';
import { AnimePage } from '../Discovery';
import type { LibraryControls } from '../library';

describe('Episode ratings navigation', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  const item = { key: 'tv-99901', id: 99901, type: 'tv' as const, title: 'Long series' };
  const episode = (number: number) => ({ episode_number: number, name: `Episode title ${number}`, vote_average: 8.2, vote_count: 100, air_date: '2020-01-01' });

  async function choose(label: string, option: string) {
    fireEvent.click(screen.getByRole('combobox', { name: label }));
    const node = await screen.findByRole('option', { name: option });
    fireEvent.pointerDown(node);
    fireEvent.mouseUp(node);
    fireEvent.click(node);
  }

  it('keeps long seasons bounded and makes every episode after 40 reachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ seasons: [
      { season_number: 1, name: 'Season 1', episodes: Array.from({ length: 101 }, (_, index) => episode(index + 1)) },
    ] }));
    render(<EpisodeRatingsHeatmap item={item} controls={makeControls()} />);
    const grid = await screen.findByRole('list', { name: 'Season 1 episode ratings' });
    expect(within(grid).getAllByRole('link')).toHaveLength(30);
    expect(screen.getByRole('button', { name: 'Previous episode ratings' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Next episode ratings' }));
    expect(screen.getByRole('link', { name: /Play S1 E41:/ }).getAttribute('href')).toContain('s1e41');
    await choose('Ratings episode range', 'Episodes 91–101');
    expect(screen.getByRole('link', { name: /Play S1 E101:/ }).getAttribute('href')).toContain('s1e101');
    expect(within(grid).getAllByRole('link')).toHaveLength(11);
    expect(screen.getByRole('button', { name: 'Next episode ratings' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('Showing 91–101 of 101 episodes');
  });

  it('resets the page when changing seasons and preserves sparse absolute episode numbers', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ seasons: [
      { season_number: 1, name: 'Season 1', episodes: Array.from({ length: 61 }, (_, index) => episode(index + 1)) },
      { season_number: 2, name: 'Season 2', episodes: [episode(501), episode(507), episode(900)] },
    ] }));
    const { container } = render(<EpisodeRatingsHeatmap item={item} controls={makeControls()} />);
    await screen.findByRole('link', { name: /Play S1 E1:/ });
    await choose('Ratings episode range', 'Episode 61');
    await choose('Ratings season', 'Season 2');
    const grid = screen.getByRole('list', { name: 'Season 2 episode ratings' });
    expect(within(grid).getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([
      expect.stringContaining('s2e501'), expect.stringContaining('s2e507'), expect.stringContaining('s2e900'),
    ]);
    expect(screen.queryByRole('combobox', { name: 'Ratings episode range' })).toBeNull();
    expect(container.querySelector('.af-heatmap-empty')).toBeNull();
  });

  it('keeps personal ratings, unrated episodes and future episodes distinct', async () => {
    const controls = makeControls();
    controls.library.ratings[`${item.key}/cinesrc-s1e1`] = { item, score: 9, scale: 10, updated: 1 };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ seasons: [
      { season_number: 1, name: 'Season 1', episodes: [episode(1), { ...episode(2), vote_average: null }, { ...episode(3), air_date: '2099-01-01' }] },
    ] }));
    render(<EpisodeRatingsHeatmap item={item} controls={controls} />);
    await screen.findByRole('link', { name: /Play S1 E1:/ });
    expect(screen.queryByRole('link', { name: /S1 E3:/ })).toBeNull();
    expect(screen.getByLabelText(/S1 E3:.*not aired yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'My ratings (1)' }));
    expect(screen.getByRole('link', { name: /Play S1 E1:.*rated 9.0/ })).toBeTruthy();
    expect(screen.getByLabelText(/S1 E2:.*not rated/)).toBeTruthy();
  });

  it('identifies IMDb and TMDB scores visibly and in accessible names', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ seasons: [
      { season_number: 1, name: 'Season 1', episodes: [
        { ...episode(1), vote_average: 9.1, rating_source: 'imdb' },
        { ...episode(2), vote_average: 7.2, rating_source: 'tmdb' },
      ] },
    ] }));
    render(<EpisodeRatingsHeatmap item={item} controls={makeControls()} />);
    const imdb = await screen.findByRole('link', { name: /Play S1 E1:.*rated 9.1 · IMDb/ });
    const tmdb = screen.getByRole('link', { name: /Play S1 E2:.*rated 7.2 · TMDB/ });
    expect(within(imdb).getByText('IMDb')).toBeTruthy();
    expect(within(tmdb).getByText('TMDB')).toBeTruthy();
  });

  it('requests IMDb scores for later pages and seasons without hiding unrated seasons', async () => {
    const seasons = [
      { season_number: 1, name: 'Season 1', episodes: Array.from({ length: 31 }, (_, i) => ({ ...episode(i + 1), vote_average: i < 30 ? 8.2 : null })) },
      { season_number: 2, name: 'Season 2', episodes: [{ ...episode(1), vote_average: null }] },
    ];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input), window.location.origin);
      const current = structuredClone(seasons);
      if (url.searchParams.get('page') === '1') current[0].episodes[30].vote_average = 9.5;
      if (url.searchParams.get('season') === '2') current[1].episodes[0].vote_average = 8.7;
      return Response.json({ seasons: current });
    });
    render(<EpisodeRatingsHeatmap item={item} controls={makeControls()} />);
    await screen.findByRole('link', { name: /Play S1 E1:/ });
    fireEvent.click(screen.getByRole('button', { name: 'Next episode ratings' }));
    expect(await screen.findByRole('link', { name: /Play S1 E31:.*rated 9.5/ })).toBeTruthy();
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/ratings-map?season=1&page=1'))).toBe(true);
    await choose('Ratings season', 'Season 2');
    expect(await screen.findByRole('link', { name: /Play S2 E1:.*rated 8.7/ })).toBeTruthy();
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/ratings-map?season=2&page=0'))).toBe(true);
  });

  it('retains the grid and supports retry when a page update fails', async () => {
    let recover = false;
    const seasons = [{ season_number: 1, name: 'Season 1', episodes: Array.from({ length: 31 }, (_, i) => episode(i + 1)) }];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      if (String(input).includes('page=1') && !recover) return Response.json({ error: 'Unavailable' }, { status: 503 });
      return Response.json({ seasons });
    });
    render(<EpisodeRatingsHeatmap item={item} controls={makeControls()} />);
    await screen.findByRole('link', { name: /Play S1 E1:/ });
    fireEvent.click(screen.getByRole('button', { name: 'Next episode ratings' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('link', { name: /Play S1 E31:/ })).toBeTruthy();
    recover = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry ratings' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

function makeControls(overrides: Partial<LibraryControls> = {}): LibraryControls {
  return {
    account: null,
    library: { saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {}, notifications: {}, folders: {} },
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
    ...overrides,
  };
}

describe('Shared discovery cards', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  it('uses one dated metadata line for upcoming films and hides missing-score notices on cards', () => {
    const item = { key: 'movie-99900', id: 99900, type: 'movie' as const, title: 'Future film', year: '2099', date: '2099-12-16', ratingStatus: 'unrated' as const };
    const controls = makeControls({ toggleSaved: vi.fn(async () => true) });
    const { container, rerender } = render(<MediaCard item={item} controls={controls} landscape />);
    expect(container.querySelector('.af-card-meta')?.textContent).toBe('Dec 16, 2099 · Movie');
    expect(container.querySelector('.af-card-ratings')?.textContent).toBe('Not yet released');
    expect(container.textContent?.match(/2099/g)).toHaveLength(1);
    expect(screen.queryByText(/IMDb.*unavailable/)).toBeNull();
    const add = screen.getByRole('button', { name: 'Add Future film to Library' });
    expect(add.title).toBe('Add to Library');
    fireEvent.click(add);
    expect(controls.toggleSaved).toHaveBeenCalledWith(item);
    rerender(<MediaCard item={{ ...item, rating: { score: 8.3 } }} controls={controls} landscape />);
    expect(screen.getByText('Not yet released')).toBeTruthy();
    expect(screen.getByText(/8.3/)).toBeTruthy();
    rerender(<MediaCard item={{ ...item, date: '2020-01-01', year: '2020', rating: { score: 8.2 } }} controls={controls} landscape />);
    expect(screen.queryByText('Not yet released')).toBeNull();
    expect(screen.getByText(/8.2/)).toBeTruthy();
    expect(container.querySelector('.af-card-meta')?.textContent).toBe('2020 · Movie');
  });

  it('keeps anime and manga posters clean with 3-line metadata and MAL rating below', async () => {
    const controls = makeControls();
    const futureAiring = Math.floor((Date.now() + 3 * 86_400_000) / 1000);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      results: [
        {
          id: 1,
          title: { english: 'The Apothecary Diaries Season 3' },
          catalog: 'tv/220542',
          catalogSeason: 3,
          format: 'TV',
          status: 'RELEASING',
          startDate: { year: 2026 },
          episodes: 12,
          mal: 8.64,
          hasDub: true,
          subAiring: true,
          dubAiring: true,
          nextAiringEpisode: { episode: 11, airingAt: futureAiring },
        },
        {
          id: 2,
          title: { english: 'Standard Seasonal Anime' },
          catalog: 'tv/220543',
          format: 'TV',
          status: 'FINISHED',
          startDate: { year: 2026 },
          episodes: 12,
          mal: 8.1,
        },
      ],
    }));
    const { container } = render(<AnimePage query="season=FALL&year=2026" controls={controls} />);
    await screen.findByText('The Apothecary Diaries Season 3');
    expect(container.querySelector('.af-poster-badge')).toBeNull();
    expect(container.querySelector('.af-poster-airing')).toBeNull();
    const cards = container.querySelectorAll('.af-media-card');
    expect(cards).toHaveLength(2);
    const airingMeta = cards[0].querySelector('.af-card-meta')?.textContent ?? '';
    expect(airingMeta).toMatch(/^Ep 11 · .+ · Sub\/Dub$/);
    expect(airingMeta.match(/Sub/g)).toHaveLength(1);
    expect(airingMeta.match(/Dub/g)).toHaveLength(1);
    expect(cards[0].querySelector('.af-card-ratings')?.textContent).toBe('★ 8.6 MAL');
    expect(cards[1].querySelector('.af-card-meta')?.textContent).toBe('2026 · TV · 12 ep');
    expect(cards[1].querySelector('.af-card-ratings')?.textContent).toBe('★ 8.1 MAL');

    cleanup();
    const comic = {
      id: 'comic-42',
      key: 'comic-comic-42',
      type: 'comic' as const,
      title: 'Solo Leveling',
      format: 'manhwa',
      year: 2018,
      status: 'completed',
      latestChapter: '200',
      latestAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      mal: 8.76,
    };
    const { container: comicContainer } = render(<ComicCard item={comic} controls={controls} />);
    expect(comicContainer.querySelector('.af-poster-badge')).toBeNull();
    expect(comicContainer.querySelector('.af-poster-airing')).toBeNull();
    expect(comicContainer.querySelector('.af-card-meta')?.textContent).toBe('Ch. 200 · 2h ago · Manhwa');
    expect(comicContainer.querySelector('.af-card-ratings')?.textContent).toBe('★ 8.8 MAL');
  });
});

describe('Anime filler details', () => {
  it('counts regular seasons and leaves specials unwatched when the series is Completed', async () => {
    const item = { key: 'tv-99101', id: 99101, type: 'tv' as const, title: 'Specials fixture' };
    const controls = makeControls();
    controls.library.saved[item.key] = { ...item, added: 1, watchStatus: 'completed' };
    controls.library.watched[`${item.key}/cinesrc-s1e1`] = { item, updated: 1 };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/99101') return Response.json({ id: 99101, name: item.title, number_of_seasons: 2, number_of_episodes: 2,
        seasons: [{ season_number: 0, name: 'Specials', episode_count: 1 }, { season_number: 1, name: 'Season 1', episode_count: 1 }] });
      if (url === '/api/tv/99101/season/0') return Response.json({ episodes: [{ season_number: 0, episode_number: 1, name: 'Optional special', air_date: '2020-01-01' }] });
      if (url === '/api/tv/99101/season/1') return Response.json({ episodes: [{ season_number: 1, episode_number: 1, name: 'Regular episode', air_date: '2020-01-01' }] });
      return Response.json({ results: [], seasons: [] });
    });
    render(<DetailsPage type="tv" id={99101} controls={controls} />);
    await screen.findByText('1 season');
    fireEvent.click(screen.getByRole('tab', { name: 'Specials' }));
    const watched = await screen.findByRole('button', { name: 'Mark Optional special as watched' });
    expect(watched.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('Specials are optional and do not count toward series completion.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Mark specials watched' })).toBeTruthy();
  });

  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  it('shows a series count, labels filler, preserves manual play, and saves the auto-skip preference', async () => {
    const episodes = [1, 2, 3].map(number => ({ season_number: 1, episode_number: number, name: `Episode title ${number}`, air_date: '2020-01-01' }));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/tv/99100') return Response.json({ id: 99100, name: 'Anime fixture', original_language: 'ja', genres: [{ id: 16 }], seasons: [{ season_number: 1, episode_count: 3, name: 'Season 1' }] });
      if (url === '/api/tv/99100/season/1') return Response.json({ episodes });
      if (url === '/api/anime/tv/99100/filler') return Response.json({ status: 'available', episodes: { s1e1: true, s1e2: false, s1e3: false }, total: 3, classified: 3, fillerCount: 1, source: { name: 'MyAnimeList via Tenrai', url: 'https://tenrai.org/' } });
      return Response.json({ results: [], seasons: [] });
    });
    const controls = makeControls();
    const { rerender } = render(<DetailsPage type="tv" id={99100} controls={controls} />);
    expect(await screen.findByText('Filler', { exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    expect(await screen.findByText(/1 filler episodes/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Episode title 1' }).getAttribute('href')).toContain('s1e1');
    fireEvent.click(screen.getByRole('switch', { name: /Automatically skip filler episodes/ }));
    expect(controls.setPreference).toHaveBeenCalledWith('skipFiller', true, 'Automatically skip filler episodes');
    controls.library.preferences.skipFiller = true;
    rerender(<DetailsPage type="tv" id={99100} controls={controls} />);
    await waitFor(() => expect(screen.getByRole('link', { name: /Play S1 E2/ }).getAttribute('href')).toContain('s1e2'));
    expect(screen.getByRole('link', { name: 'Episode title 1' })).toBeTruthy();
    expect(controls.toggleWatched).not.toHaveBeenCalled();
  });
});

describe('DetailsPage & ComicDetailsPage regressions', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it.each(['2099-03-03', null])('does not offer undated episodes of an unreleased show (premiere: %s)', async premiere => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const path = String(input);
      if (path === '/api/tv/259878') return Response.json({
        id: 259878, name: 'Vought Rising', status: 'In Production', first_air_date: premiere,
        last_episode_to_air: null,
        seasons: [{ season_number: 1, name: 'Season 1', episode_count: 8, air_date: premiere }],
      });
      if (path === '/api/tv/259878/season/1') return Response.json({ episodes: Array.from({ length: 8 }, (_, index) => ({
        season_number: 1, episode_number: index + 1, name: `Episode ${index + 1}`,
        air_date: index === 0 ? premiere : null,
      })) });
      return Response.json({ results: [], seasons: [] });
    });
    const { container } = render(<DetailsPage type="tv" id={259878} controls={makeControls()} />);
    await screen.findByText('Episode 8', { selector: '.af-episode-title' });
    await waitFor(() => expect(container.querySelector('.af-hero-play')).toBeNull());
    expect(container.querySelector('a[href*="/tv/259878/s1e"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /Mark season watched/ })).toBeNull();
    expect(screen.getAllByText('Air date TBA')).toHaveLength(premiere ? 7 : 8);
  });

  it('keeps episode play separate from spoiler reveal, labels watched actions, and defers ratings until watched', async () => {
    const item = { key: 'tv-99903', id: 99903, type: 'tv' as const, title: 'Episode actions fixture' };
    const controls = makeControls({ toggleWatched: vi.fn(async () => {}) });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const path = String(input);
      if (path === '/api/tv/99903') return Response.json({ id: 99903, name: item.title, seasons: [{ season_number: 1, episode_count: 2 }] });
      if (path === '/api/tv/99903/season/1') return Response.json({ episodes: [
        { season_number: 1, episode_number: 1, name: 'First adventure', runtime: 25, still_path: '/fixture.jpg', air_date: '2020-01-01', overview: 'A spoiler-filled description.' },
        { season_number: 1, episode_number: 2, name: 'Future adventure', air_date: '2099-01-01' },
      ] });
      return Response.json({ results: [], seasons: [] });
    });
    const { container, rerender } = render(<DetailsPage type="tv" id={item.id} controls={controls} />);
    const play = await screen.findByRole('link', { name: 'Play episode 1: First adventure' });
    expect(play.getAttribute('href')).toContain('s1e1');
    expect(screen.getByRole('button', { name: 'Reveal thumbnail for First adventure' })).toBeTruthy();
    fireEvent.click(container.querySelector('.af-spoiler-still')!);
    expect(container.querySelector('.af-spoiler-still img')?.classList.contains('af-blurred')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Reveal thumbnail for First adventure' }));
    await waitFor(() => expect(container.querySelector('.af-spoiler-still img')?.classList.contains('af-blurred')).toBe(false));
    expect(screen.queryByRole('combobox', { name: 'Personal rating for First adventure' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Play episode 2: Future adventure' })).toBeNull();
    expect(container.querySelector('.af-episode-card .af-episode-meta-row')?.textContent).toBe('~25 min · Jan 1, 2020');
    fireEvent.click(screen.getByRole('button', { name: 'Mark First adventure as watched' }));
    expect(controls.toggleWatched).toHaveBeenCalledWith(expect.objectContaining({ key: item.key }), `${item.key}/cinesrc-s1e1`);
    controls.library.watched[`${item.key}/cinesrc-s1e1`] = { item, updated: Date.now() };
    rerender(<DetailsPage type="tv" id={item.id} controls={controls} />);
    expect(screen.getByRole('button', { name: 'Mark First adventure as unwatched' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('combobox', { name: 'Personal rating for First adventure' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Blur spoilers for this series' }));
    expect(controls.setPreference).not.toHaveBeenCalled();
    expect(controls.library.preferences.blur).toBeUndefined();
    expect(localStorage.getItem(`afterframe.spoilers.${item.key}`)).toBe('false');
  });

  it('cleans manga promotions, groups tracking tools, and marks chapter editions read without changing the saved reading position', async () => {
    const id = '00000000-0000-0000-0000-000000999001';
    const item = { id, key: `comic-${id}`, type: 'comic' as const, title: 'Manga fixture', format: 'manga', languages: ['en'], defaultLanguage: 'en', lastChapter: '273',
      synopsis: 'A **real story** with [a name](https://example.com). ___ **Official English Volumes:** [VIZ](https://viz.com)' };
    expect(cleanComicSynopsis(item.synopsis)).toBe('A real story with a name.');
    const controls = makeControls({ recordReading: vi.fn() });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const path = String(input);
      if (path === `/api/comics/${id}`) return Response.json(item);
      if (path.startsWith(`/api/comics/${id}/chapters?`)) return Response.json({ totalChapters: 273, results: [
        { id: 'ch-1', label: 'Chapter 1', number: '1', language: 'en' },
        { id: 'ch-1-alt', label: 'Chapter 1', number: '1', language: 'en', groups: ['Another edition'] },
        { id: 'ch-2', label: 'Chapter 2', number: '2', language: 'en' },
      ] });
      return Response.json({ results: [] });
    });
    const { container, rerender } = render(<ComicDetailsPage id={id} query="" controls={controls} />);
    const mark = await screen.findByRole('button', { name: 'Mark Chapter 1 as read' });
    const progress = screen.getByRole('progressbar', { name: 'Chapter reading progress' });
    expect(progress.getAttribute('max')).toBe('273');
    expect(screen.queryByText(/Official English/)).toBeNull();
    expect(container.querySelector('.af-details-footer')).toBeNull();
    fireEvent.click(mark);
    expect(controls.recordReading).toHaveBeenCalledWith(expect.objectContaining({ chapterMarks: { 'n:1': true } }));
    controls.library.reading[item.key] = { item, chapter: 'ch-2', label: 'Chapter 2', language: 'en', page: 5, listPage: 1, updated: 1, chapterNumber: 2, chapterMarks: { 'n:1': true } };
    rerender(<ComicDetailsPage id={id} query="" controls={controls} />);
    expect(screen.getByRole('button', { name: 'Mark Chapter 1 as unread' }).getAttribute('aria-pressed')).toBe('true');
    expect(progress.getAttribute('value')).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Mark Chapter 1 as unread' }));
    expect(controls.recordReading).toHaveBeenLastCalledWith(expect.objectContaining({ chapter: 'ch-2', page: 5, chapterMarks: { 'n:1': false } }));
    fireEvent.click(screen.getByRole('button', { name: 'Downloads' }));
    expect(await screen.findByRole('button', { name: 'Download next 5 chapters' })).toBeTruthy();
    expect(screen.queryByText('Cache next 5 chapters')).toBeNull();
  });

  it('defaults to Season 1 (never Specials S0), orders Specials last, renders PNG logo & Trailer, and links Play S1 E1 immediately', async () => {
    window.history.replaceState(null, '', '/tv/1405');
    let resolveSeason1!: (res: Response) => void;
    const pendingSeason1 = new Promise<Response>(resolve => { resolveSeason1 = resolve; });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/1405') {
        return new Response(JSON.stringify({
          id: 1405,
          name: 'Dexter',
          first_air_date: '2006-10-01',
          last_episode_to_air: { air_date: '2013-09-22' },
          status: 'Ended',
          number_of_seasons: 2,
          number_of_episodes: 24,
          overview: 'Miami blood spatter analyst with a dark secret.',
          backdrop_path: '/dexterbg.jpg',
          genres: [{ id: 80, name: 'Crime' }],
          seasons: [
            { season_number: 0, name: 'Specials', episode_count: 85 },
            { season_number: 2, name: 'Season 2', episode_count: 12 },
            { season_number: 1, name: 'Season 1', episode_count: 12 },
          ],
          images: { logos: [{ file_path: '/dexterlogo.png', iso_639_1: 'en', vote_average: 9 }] },
          videos: { results: [{ id: 'v1', key: 'YQeUmSD1c3g', name: 'Official Trailer', site: 'YouTube', type: 'Trailer', official: true }] },
          credits: { cast: [{ id: 1, name: 'Michael C. Hall', character: 'Dexter Morgan' }], crew: [] },
        }), { status: 200 });
      }
      if (url === '/api/tv/1405/season/1') return pendingSeason1;
      if (url === '/api/tv/1405/related') return new Response(JSON.stringify({ results: [] }), { status: 200 });
      if (url === '/api/tv/1405/ratings-map') return new Response(JSON.stringify({ seasons: [] }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const { container } = render(<DetailsPage type="tv" id={1405} controls={makeControls()} />);

    // Primary CTA must be an immediate link to /tv/1405/s1e1 even while Season 1 is still loading!
    const playLink = await waitFor(() => {
      const el = screen.getByRole('link', { name: /Play S1 E1/i });
      return el as HTMLAnchorElement;
    });
    expect(playLink.getAttribute('href')).toContain('/tv/1405/s1e1');

    // Season tabs must order Season 1, Season 2, then Specials last — with Season 1 selected by default
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(t => t.textContent)).toEqual(['Season 1', 'Season 2', 'Specials']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');

    // PNG logo + accessible sr-only H1 + Trailer button
    expect(container.querySelector('img.af-title-logo')?.getAttribute('src')).toContain('/dexterlogo.png');
    expect(screen.getByRole('button', { name: /Trailer/i })).toBeTruthy();

    resolveSeason1(new Response(JSON.stringify({
      episodes: [{ season_number: 1, episode_number: 1, name: 'Dexter', air_date: '2006-10-01', runtime: 53 }],
    }), { status: 200 }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Dexter' })).toBeTruthy());
  });

  it('displays Manga chapter count directly inside the hero metadata facts bar', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/comics/manga-1') {
        return new Response(JSON.stringify({
          id: 'manga-1',
          key: 'comic-manga-1',
          type: 'comic',
          format: 'manga',
          title: 'Vagabond',
          year: 1998,
          status: 'hiatus',
          lastChapter: '327',
          author: ['Takehiko Inoue'],
          genres: [{ id: 'g1', name: 'Action' }],
          languages: ['en'],
          defaultLanguage: 'en',
        }), { status: 200 });
      }
      if (url.startsWith('/api/comics/manga-1/chapters')) {
        return new Response(JSON.stringify({
          results: [{ id: 'ch-1', label: 'Chapter 1', number: '1', language: 'en' }],
          totalChapters: 327,
        }), { status: 200 });
      }
      if (url === '/api/comics/manga-1/related') return new Response(JSON.stringify({ results: [] }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const { container } = render(<ComicDetailsPage id="manga-1" query="" controls={makeControls()} />);

    const chapterLink = await waitFor(() => {
      const el = container.querySelector('.af-title-facts a.af-fact-link');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(chapterLink.textContent).toBe('327 chapters');
    expect(chapterLink.getAttribute('href')).toBe('#chapters');
  });

  it('normalizes legacy OpenSubtitles ISO-639-2/B codes like pob to human-readable names', () => {
    expect(playbackLanguage('pob')).toBe('Portuguese (Brazil)');
    expect(playbackLanguage('scc')).toBe('Serbian');
    expect(playbackLanguage('rum')).toBe('Romanian');
    expect(playbackLanguage('en')).toBe('English');
  });

  it('removes Shuffle button and shows Sub/Dub toggle with distinct airing dates on dubbed anime details', async () => {
    window.history.replaceState(null, '', '/tv/220542');
    window.localStorage.removeItem('afterframe.animeShowAudio');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/220542') {
        return new Response(JSON.stringify({
          id: 220542,
          name: 'The Apothecary Diaries',
          original_language: 'ja',
          first_air_date: '2023-10-21',
          status: 'Returning Series',
          number_of_seasons: 3,
          number_of_episodes: 60,
          genres: [{ id: 16, name: 'Animation' }],
          seasons: [
            { season_number: 1, name: 'Season 1', episode_count: 24, air_date: '2023-10-21' },
            { season_number: 2, name: 'Season 2', episode_count: 24, air_date: '2025-01-10' },
            { season_number: 3, name: 'Season 3', episode_count: 12, air_date: '2026-10-02' },
          ],
          anime_dub: { available: true, next_episode_to_air: { season_number: 3, episode_number: 7, air_date: '2026-11-27' } },
        }), { status: 200 });
      }
      if (url === '/api/tv/220542/season/1') {
        return new Response(JSON.stringify({
          dub_available: true,
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Maomao', air_date: '2023-10-21', dub_aired: true, dub_air_date: '2023-11-04', runtime: 24 },
            { season_number: 1, episode_number: 2, name: 'Chilly Apothecary', air_date: '2023-10-28', dub_aired: false, dub_air_date: '2099-01-01', runtime: 24 },
          ],
        }), { status: 200 });
      }
      if (url === '/api/tv/220542/related') return new Response(JSON.stringify({ results: [] }), { status: 200 });
      if (url === '/api/tv/220542/ratings-map') return new Response(JSON.stringify({ seasons: [] }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    });

    render(<DetailsPage type="tv" id={220542} controls={makeControls()} />);

    await waitFor(() => expect(screen.getByRole('link', { name: 'Maomao' })).toBeTruthy());
    // Shuffle must be gone
    expect(screen.queryByRole('button', { name: /Shuffle/i })).toBeNull();
    // All 3 seasons must render as tabs
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Season 1', 'Season 2', 'Season 3']);
    // Sub/Dub toggle must render; Ep 2 is playable in Sub
    const subBtn = screen.getByRole('button', { name: 'Sub' });
    const dubBtn = screen.getByRole('button', { name: 'Dub' });
    expect(subBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('link', { name: 'Chilly Apothecary' })).toBeTruthy();

    // Switching to Dub shows Dub airing dates and marks unaired dub episode as upcoming (not a link)
    fireEvent.click(dubBtn);
    expect(dubBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('link', { name: 'Chilly Apothecary' })).toBeNull();
    expect(screen.getByText(/Airs.*2099/)).toBeTruthy();
  });

  it('defaults dubbed anime to Dub when preferred audio is English and hides Play CTA for unaired TV shows', async () => {
    window.history.replaceState(null, '', '/tv/330001');
    window.localStorage.removeItem('afterframe.animeShowAudio');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/330001') {
        return new Response(JSON.stringify({
          id: 330001,
          name: 'Future Anime',
          original_language: 'ja',
          first_air_date: '2099-04-01',
          status: 'Planned',
          number_of_seasons: 1,
          number_of_episodes: 12,
          genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 12, air_date: '2099-04-01' }],
          anime_dub: { available: true },
        }), { status: 200 });
      }
      if (url === '/api/tv/330001/season/1') {
        return new Response(JSON.stringify({
          dub_available: true,
          episodes: [
            { season_number: 1, episode_number: 1, name: 'Premiere', air_date: '2099-04-01', dub_aired: false, dub_air_date: '2099-04-15' },
          ],
        }), { status: 200 });
      }
      if (url === '/api/tv/330001/related') return new Response(JSON.stringify({ results: [] }), { status: 200 });
      if (url === '/api/tv/330001/ratings-map') return new Response(JSON.stringify({ seasons: [] }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const controls = makeControls({
      library: {
        saved: {}, watched: {}, ratings: {}, progress: {}, reading: {}, history: {}, notifications: {}, folders: {},
        preferences: { audioLanguage: 'English' },
      },
    });
    render(<DetailsPage type="tv" id={330001} controls={controls} />);

    await waitFor(() => expect(screen.getByText('Premiere')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Dub' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('link', { name: /Play S1 E1/i })).toBeNull();
  });

  it('replaces episode range pagination with Load more and searches episodes by number or name across the season', async () => {
    window.history.replaceState(null, '', '/tv/73223');
    const episodes = Array.from({ length: 120 }, (_, index) => {
      const number = index + 1;
      let name = `Black Clover Chapter ${number}`;
      if (number === 100) name = "We Won't Lose to You";
      if (number === 105) name = 'Smiles, Tears';
      return { season_number: 1, episode_number: number, name, air_date: '2019-01-01', runtime: 24 };
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/tv/73223') {
        return new Response(JSON.stringify({
          id: 73223,
          name: 'Black Clover',
          original_language: 'ja',
          first_air_date: '2017-10-03',
          status: 'Returning Series',
          number_of_seasons: 1,
          number_of_episodes: 120,
          genres: [{ id: 16, name: 'Animation' }],
          seasons: [{ season_number: 1, name: 'Season 1', episode_count: 120, air_date: '2017-10-03' }],
        }), { status: 200 });
      }
      if (url === '/api/tv/73223/season/1') return new Response(JSON.stringify({ episodes }), { status: 200 });
      if (url === '/api/tv/73223/related') return new Response(JSON.stringify({ results: [] }), { status: 200 });
      if (url === '/api/tv/73223/ratings-map') return new Response(JSON.stringify({ seasons: [] }), { status: 200 });
      if (url === '/api/anime/tv/73223/filler') return new Response(JSON.stringify({ status: 'unavailable' }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const { container } = render(<DetailsPage type="tv" id={73223} controls={makeControls()} />);

    await waitFor(() => expect(screen.getByRole('link', { name: 'Black Clover Chapter 1' })).toBeTruthy());
    expect(screen.queryByRole('combobox', { name: 'Episode range' })).toBeNull();
    expect(container.querySelectorAll('.af-episode-card')).toHaveLength(24);
    expect(screen.getByText('Showing 24 of 120 episodes')).toBeTruthy();

    // Progressive Load more reveals the next 24 episodes
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(container.querySelectorAll('.af-episode-card')).toHaveLength(48);
    expect(screen.getByRole('link', { name: 'Black Clover Chapter 25' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Black Clover Chapter 48' })).toBeTruthy();

    // Search by episode number finds episodes beyond the currently loaded batch
    const searchInput = screen.getByRole('searchbox', { name: 'Search episodes' });
    fireEvent.change(searchInput, { target: { value: '105' } });
    expect(screen.getByRole('link', { name: 'Smiles, Tears' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Black Clover Chapter 1' })).toBeNull();

    // Search with prefixed format like "ep 100" ranks exact episode match first
    fireEvent.change(searchInput, { target: { value: 'ep 100' } });
    const cards = container.querySelectorAll('.af-episode-card .af-episode-title');
    expect(cards[0]?.textContent).toBe("We Won't Lose to You");

    // Search by episode title
    fireEvent.change(searchInput, { target: { value: 'smiles' } });
    expect(screen.getByRole('link', { name: 'Smiles, Tears' })).toBeTruthy();

    // No-match state offers Clear search
    fireEvent.change(searchInput, { target: { value: 'no-such-episode-xyz' } });
    expect(screen.getByText('No matching episodes')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(container.querySelectorAll('.af-episode-card')).toHaveLength(24);
  });

  it('lets a long synopsis expand and collapse without losing any text', async () => {
    const longOverview = "Matt Hagen's meteoric rise from Gotham street kid to Hollywood leading man is tragically cut short when a local crime boss's actions leave him horribly disfigured. Abandoned by his team and with nothing left, Matt seeks out a mysterious scientist who promises to restore his face at a terrifying cost.";
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/movie/555101') {
        return new Response(JSON.stringify({
          id: 555101,
          title: 'Clayface',
          release_date: '2026-10-19',
          runtime: 109,
          overview: longOverview,
          genres: [{ id: 27, name: 'Horror' }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    });

    const { container } = render(<DetailsPage type="movie" id={555101} controls={makeControls()} />);
    const overviewEl = await waitFor(() => {
      const el = container.querySelector('.af-hero-split .af-overview');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(overviewEl.textContent).toBe(longOverview);

    const expand = screen.getByRole('button', { name: 'Read full synopsis' });
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(expand.getAttribute('aria-controls')).toBe(overviewEl.id);
    fireEvent.click(expand);
    expect(screen.getByRole('button', { name: 'Show less' }).getAttribute('aria-expanded')).toBe('true');
    expect(overviewEl.classList.contains('is-collapsed')).toBe(false);
    expect(overviewEl.textContent).toBe(longOverview);
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(overviewEl.classList.contains('is-collapsed')).toBe(true);
  });

  it('groups personal tools while keeping playback, watch progress, and cast in the title summary', async () => {
    const item = { key: 'tv-99902', id: 99902, type: 'tv' as const, title: 'Details fixture' };
    const controls = makeControls({ rate: vi.fn(async () => true) });
    controls.library.watched[`${item.key}/cinesrc-s1e1`] = { item, updated: 1 };
    controls.library.watched[`${item.key}/cinesrc-s1e2`] = { item, updated: 1 };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const path = String(input);
      if (path === '/api/tv/99902') return Response.json({ id: 99902, name: item.title, overview: 'A short description.',
        seasons: [{ season_number: 1, episode_count: 8 }], credits: { cast: [{ id: 1, name: 'Cast member' }] } });
      if (path === '/api/tv/99902/season/1') return Response.json({ episodes: Array.from({ length: 8 }, (_, i) => ({
        season_number: 1, episode_number: i + 1, name: `Episode ${i + 1}`, air_date: '2020-01-01',
      })) });
      return Response.json({ results: [], seasons: [] });
    });
    const { container } = render(<DetailsPage type="tv" id={item.id} controls={controls} />);
    const progress = await screen.findByRole('progressbar', { name: 'Episode watch progress' });
    expect(progress.getAttribute('value')).toBe('2');
    expect(progress.getAttribute('max')).toBe('8');
    const hero = container.querySelector('.af-details-hero')!;
    expect(within(hero as HTMLElement).getByText('25%')).toBeTruthy();
    expect(screen.getByLabelText('Credits summary').closest('.af-copy')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Read full synopsis' })).toBeNull();
    await screen.findByRole('link', { name: 'Play S1 E3' });
    const disclosure = hero.querySelector('details')!;
    expect(disclosure.open).toBe(false);
    disclosure.open = true;
    fireEvent.click(screen.getByRole('combobox', { name: 'Your rating' }));
    const score = await screen.findByRole('option', { name: '9 / 10' });
    fireEvent.pointerDown(score);
    fireEvent.mouseUp(score);
    fireEvent.click(score);
    expect(controls.rate).toHaveBeenCalledWith(expect.objectContaining({ key: item.key }), 9);
    fireEvent.click(screen.getByRole('button', { name: 'Add personal note' }));
    expect(screen.getByRole('region', { name: `Edit personal note for ${item.title}` })).toBeTruthy();
  });

  it('stays on Season 2 when marking the final episode watched, prioritizes Season 2 ratings, and keeps ratings dropdown independent of the episode list', async () => {
    const item = { key: 'tv-99905', id: 99905, type: 'tv' as const, title: 'Dexter: Resurrection' };
    const s1Episodes = Array.from({ length: 4 }, (_, i) => ({
      season_number: 1, episode_number: i + 1, name: `S1 Ep ${i + 1}`, air_date: '2025-01-01',
    }));
    const s2Episodes = Array.from({ length: 6 }, (_, i) => ({
      season_number: 2, episode_number: i + 1, name: `S2 Ep ${i + 1}`, air_date: '2026-01-01',
    }));
    const watchedMap: LibraryControls['library']['watched'] = {};
    for (const ep of s1Episodes) watchedMap[`${item.key}/cinesrc-s1e${ep.episode_number}`] = { item, updated: 1 };
    for (const ep of s2Episodes.slice(0, 5)) watchedMap[`${item.key}/cinesrc-s2e${ep.episode_number}`] = { item, updated: 2 };
    const progressMap: LibraryControls['library']['progress'] = {
      [`${item.key}/cinesrc-s2e6`]: {
        item,
        episode: { season: 2, number: 6, title: 'S2 Ep 6' },
        time: 600,
        duration: 3000,
        updated: 3,
      },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const path = String(input);
      if (path === '/api/tv/99905') {
        return Response.json({
          id: 99905,
          name: item.title,
          seasons: [
            { season_number: 1, name: 'Season 1', episode_count: 4 },
            { season_number: 2, name: 'Season 2', episode_count: 6 },
          ],
        });
      }
      if (path === '/api/tv/99905/season/1') return Response.json({ episodes: s1Episodes });
      if (path === '/api/tv/99905/season/2') return Response.json({ episodes: s2Episodes });
      if (path.startsWith('/api/tv/99905/ratings-map')) {
        return Response.json({
          seasons: [
            {
              season_number: 1,
              name: 'Season 1',
              episodes: s1Episodes.map(ep => ({ episode_number: ep.episode_number, name: ep.name, vote_average: 8.8, vote_count: 500, air_date: ep.air_date, rating_source: 'imdb' })),
            },
            {
              season_number: 2,
              name: 'Season 2',
              episodes: s2Episodes.map((ep, idx) => ({ episode_number: ep.episode_number, name: ep.name, vote_average: idx < 3 ? 9.1 : null, vote_count: idx < 3 ? 400 : 0, air_date: ep.air_date, rating_source: idx < 3 ? 'imdb' : null })),
            },
          ],
        });
      }
      return Response.json({ results: [] });
    });

    const toggleWatched = vi.fn(async () => {});
    const controls = makeControls({ toggleWatched });
    controls.library.watched = watchedMap;
    controls.library.progress = progressMap;

    const { container, rerender } = render(<DetailsPage type="tv" id={item.id} controls={controls} />);

    // Both the episode list AND the ratings heatmap prioritize Season 2
    await screen.findByText('S2 Ep 6');
    expect(screen.getByRole('tab', { name: 'Season 2' }).getAttribute('aria-selected')).toBe('true');
    const s2RatingsGrid = await screen.findByRole('list', { name: 'Season 2 episode ratings' });
    // Empty/unrated heatmap cells render the same 3-slot structure as rated cells so dimensions match
    const cells = Array.from(s2RatingsGrid.querySelectorAll('.af-heatmap-cell'));
    expect(cells).toHaveLength(6);
    expect(cells.every(cell => cell.querySelectorAll('.af-heatmap-episode, .af-heatmap-score, .af-heatmap-rating-source').length === 3)).toBe(true);

    // Manually marking S2 E6 watched clears progress and marks watched -> must NOT teleport to Season 1
    fireEvent.click(screen.getByRole('button', { name: 'Mark S2 Ep 6 as watched' }));
    expect(toggleWatched).toHaveBeenCalledWith(expect.objectContaining({ key: item.key }), `${item.key}/cinesrc-s2e6`);

    const completedControls = makeControls({ toggleWatched });
    completedControls.library.watched = { ...watchedMap, [`${item.key}/cinesrc-s2e6`]: { item, updated: 4 } };
    completedControls.library.progress = {};
    rerender(<DetailsPage type="tv" id={item.id} controls={completedControls} />);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Season 2' }).getAttribute('aria-selected')).toBe('true');
      expect(screen.getByText('S2 Ep 6')).toBeTruthy();
    });

    // Switching Ratings dropdown from Season 2 to Season 1 must NOT swap the episode list to Season 1
    fireEvent.click(screen.getByRole('combobox', { name: 'Ratings season' }));
    const s1Option = await screen.findByRole('option', { name: 'Season 1' });
    fireEvent.pointerDown(s1Option);
    fireEvent.mouseUp(s1Option);
    fireEvent.click(s1Option);

    await screen.findByRole('list', { name: 'Season 1 episode ratings' });
    expect(screen.getByRole('tab', { name: 'Season 2' }).getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('#episodes')?.textContent).toContain('S2 Ep 6');
  });

  it('recommends Season 3 E9 and opens Season 3 even when Season 1 has an unwatched or legacy-keyed episode', async () => {
    window.history.replaceState(null, '', '/tv/99906');
    const item = { key: 'tv-99906', id: 99906, type: 'tv' as const, title: 'Frontier Series' };
    const s1Episodes = [
      { season_number: 1, episode_number: 1, name: 'S1 Legacy Watched', air_date: '2022-01-01' },
      { season_number: 1, episode_number: 2, name: 'S1 Unwatched Gap', air_date: '2022-01-08' },
    ];
    const s3Episodes = [
      { season_number: 3, episode_number: 8, name: 'S3 Ep 8', air_date: '2024-01-01' },
      { season_number: 3, episode_number: 9, name: 'S3 Ep 9', air_date: '2024-01-08' },
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const path = String(input);
      if (path === '/api/tv/99906') {
        return Response.json({
          id: 99906,
          name: item.title,
          first_air_date: '2022-01-01',
          seasons: [
            { season_number: 1, name: 'Season 1', episode_count: 2 },
            { season_number: 3, name: 'Season 3', episode_count: 2 },
          ],
        });
      }
      if (path === '/api/tv/99906/season/1') return Response.json({ episodes: s1Episodes });
      if (path === '/api/tv/99906/season/3') return Response.json({ episodes: s3Episodes });
      return Response.json({ results: [], seasons: [] });
    });

    const controls = makeControls();
    controls.library.watched[`${item.key}/s1e1`] = { item, updated: 1 };
    controls.library.watched[`${item.key}/cinesrc-s3e8`] = { item, updated: 2 };

    render(<DetailsPage type="tv" id={item.id} controls={controls} />);

    // Hero CTA and initial season selection must prioritize S3 E9 after highest watched S3 E8
    const playLink = await screen.findByRole('link', { name: 'Play S3 E9' });
    expect(playLink.getAttribute('href')).toContain('/tv/99906/s3e9');
    expect(screen.getByRole('tab', { name: 'Season 3' }).getAttribute('aria-selected')).toBe('true');

    // Switching to Season 1 renders legacy /s1e1 as watched while S1 E2 remains unwatched
    fireEvent.click(screen.getByRole('tab', { name: 'Season 1' }));
    await screen.findByText('S1 Legacy Watched');
    expect(screen.getByRole('button', { name: 'Mark S1 Legacy Watched as unwatched' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Mark S1 Unwatched Gap as watched' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('hides Play and shows In theaters for a recent theatrical-only movie until digital release', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    let includeDigital = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const path = String(input);
      if (path === '/api/movie/1170608') {
        return Response.json({
          id: 1170608,
          title: 'Dune: Part Three',
          status: 'Released',
          release_date: yesterday,
          release_dates: {
            results: [{
              iso_3166_1: 'US',
              release_dates: includeDigital
                ? [{ type: 3, release_date: `${yesterday}T00:00:00.000Z` }, { type: 4, release_date: `${yesterday}T00:00:00.000Z` }]
                : [{ type: 3, release_date: `${yesterday}T00:00:00.000Z` }],
            }],
          },
        });
      }
      return Response.json({ results: [] });
    });

    const { unmount } = render(<DetailsPage type="movie" id={1170608} controls={makeControls()} />);
    expect(await screen.findByText('In theaters')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Play' })).toBeNull();
    unmount();
    cleanup();

    includeDigital = true;
    render(<DetailsPage type="movie" id={1170608} controls={makeControls()} />);
    expect(await screen.findByRole('link', { name: 'Play' })).toBeTruthy();
    expect(screen.queryByText('In theaters')).toBeNull();
  });
});
