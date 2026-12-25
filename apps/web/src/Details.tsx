import { ModalToastHost } from './Toast';
import { Dialog } from '@base-ui/react/dialog';
import { isAnimeTitle, videoKindLabel } from '@afterframe/shared/discover';
import { isSpecialEpisodeKey, regularSeriesCounts } from '@afterframe/shared/library';
import { samePlaybackLanguage } from '@afterframe/shared/subtitles';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { DetailsSynopsis } from './DetailsSynopsis';
import {
  episodeKey, episodeLabel, episodePosition, filterEpisodes, formatDate, imagePath, isAired, isMoviePlayable, normalizeTitle,
  normalizeTitles, playHref, previousBrowse, request, timeCode, today, webHref,
  type CatalogRating, type Details as TitleDetails, type DetailsImage, type DetailsVideo,
  type Episode, type MediaType, type Season, type Title, type TitleResults,
} from './catalog';
import { Artwork, HeroBackdrop, Icon, Loading, MediaCard, MutationStatus, RatingProblem, ReleaseStatus, SaveButton, Score, Shelf, useOptionalRating } from './components';
import { EmptyState } from './EmptyState';
import { effectiveWatchStatus, getSeason, highestWatchedRegularEpisode, isWatchedKey, progressPercent, resumeFor, savedRating, watchStatuses, type Library, type LibraryControls, type WatchStatus } from './library';
import { FolderPickerPopover } from './library/FolderPickerPopover';
import { buildRatingComparisonCandidates, HeadToHeadModal } from './library/HeadToHeadModal';
import { PersonalNoteCard } from './library/PersonalNoteCard';
import { RewatchCard } from './library/RewatchCard';
import { normalizeEpisodeKey, SeriesPacingEstimator } from './PacingEstimator';
import { readAnimeAudioPreference, writeAnimeAudioPreference } from './player/types';
import { currentSearchParams, subscribeRoute } from './router';
import { SeasonTabs } from './SeasonTabs';
import { AfSelect, FilterPopover, SwitchField } from './UiControls';
import { UniverseSection } from './UniverseSection';
import { useFillerGuide, withFillerEpisodes, type FillerGuide } from './filler';

function personInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const lastPart = parts.at(-1)!;
  return (parts.length === 1 ? parts[0].slice(0, 2) : `${parts[0][0]}${lastPart[0]}`).toUpperCase();
}

const episodeBatchSize = 24;
const ratingOptions = [
  { value: '0', label: 'Choose 1–10' },
  ...Array.from({ length: 10 }, (_, index) => ({ value: String(index + 1), label: `${index + 1} / 10` })),
];
const watchStatusOptions = Object.entries(watchStatuses).map(([value, label]) => ({ value, label }));

export function episodeDurationText(key: string, catalogMinutes: number | undefined, library: Library): string {
  const knownSec = library.progress[key]?.duration
    || Object.values(library.history).find(entry => entry.mediaKey === key && entry.duration > 0)?.duration;
  if (knownSec && knownSec > 0) return `${Math.max(1, Math.round(knownSec / 60))} min`;
  return catalogMinutes ? `~${catalogMinutes} min` : '';
}

export function orderSeasons(seasons: readonly Season[] | undefined): Season[] {
  const valid = (seasons ?? []).filter(entry => entry.episode_count > 0 && entry.season_number >= 0);
  const regular = valid.filter(entry => entry.season_number > 0).sort((a, b) => a.season_number - b.season_number);
  const specials = valid.filter(entry => entry.season_number === 0);
  return [...regular, ...specials];
}

function pickTitleLogo(logos?: DetailsImage[]): { url: string; width?: number; height?: number } | undefined {
  if (!logos?.length) return undefined;
  const preferred = logos.filter(entry => entry.iso_639_1 === 'en' && entry.file_path && !entry.file_path.endsWith('.svg'));
  const pool = preferred.length
    ? preferred
    : logos.filter(entry => (!entry.iso_639_1 || entry.iso_639_1 === 'en') && entry.file_path && !entry.file_path.endsWith('.svg'));
  const best = [...pool].sort((a, b) => (b.vote_average ?? 0) - (a.vote_average ?? 0))[0];
  const url = best ? imagePath(best.file_path, 'w500') : undefined;
  if (!url || !best) return undefined;
  const width = best.width && best.width > 0 ? best.width : undefined;
  const height = best.height && best.height > 0 ? best.height : undefined;
  return { url, width, height };
}

function trailerKindScore(kind: string): number {
  if (kind === 'Trailer') return 4;
  if (kind === 'Teaser') return 2;
  return 0;
}

function pickTrailer(videos?: DetailsVideo[]): DetailsVideo | undefined {
  const yt = (videos ?? []).filter(v => v.site === 'YouTube' && /^[\w-]{6,20}$/.test(v.key));
  if (!yt.length) return undefined;
  const score = (v: DetailsVideo) => trailerKindScore(v.type) + (v.official ? 2 : 0);
  return [...yt].sort((a, b) => score(b) - score(a))[0];
}

function upcoming(details: TitleDetails) {
  const next = details.next_episode_to_air;
  const nextDub = details.anime_dub?.next_episode_to_air;
  const hasSubNext = Boolean(next?.air_date && next.air_date >= today());
  const hasDubNext = Boolean(nextDub?.air_date && nextDub.air_date >= today());
  const subPrefix = hasDubNext ? 'Sub ' : '';
  const episode = hasSubNext && next
    ? `${subPrefix}${episodeLabel(next)} airs ${formatDate(next.air_date)}`
    : '';
  const dubEpisode = hasDubNext && nextDub
    ? `Dub S${nextDub.season_number} E${nextDub.episode_number} airs ${formatDate(nextDub.air_date)}`
    : '';
  const season = (details.seasons ?? []).filter(item => item.season_number > 0 && item.air_date && item.air_date > today())
    .sort((a, b) => (a.air_date ?? '').localeCompare(b.air_date ?? ''))[0];
  const seasonNote = season && (!episode || season.season_number !== next?.season_number)
    ? `Season ${season.season_number} premieres ${formatDate(season.air_date)}` : '';
  return [episode, dubEpisode, seasonNote].filter(Boolean).join(' · ');
}

function TrailerModal({ video, title, open, onOpenChange }: Readonly<{
  video: DetailsVideo;
  title: string;
  open: boolean;
  onOpenChange: (next: boolean) => void;
}>) {
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Backdrop className="af-scrim" />
      <Dialog.Popup className="af-modal af-trailer-modal">
        <header className="af-section-head af-trailer-head">
          <Dialog.Title>{title} · {video.type || 'Trailer'}</Dialog.Title>
          <Dialog.Close className="af-icon-button" aria-label="Close trailer">
            <Icon name="close" />
          </Dialog.Close>
        </header>
        {open && <div className="af-trailer-frame">
          <iframe
            src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent(video.key)}?autoplay=1&rel=0`}
            title={`${title} ${video.name || 'Trailer'}`}
            allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
            allowFullScreen
            sandbox="allow-scripts allow-same-origin allow-presentation"
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>}
        <ModalToastHost />
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

type RatingsMapSeason = {
  season_number: number;
  name: string;
  episodes: { episode_number: number; name: string; vote_average: number | null; vote_count: number; air_date?: string; rating_source?: 'imdb' | 'tmdb' | null }[];
};

function ratingTier(score: number): 'great' | 'good' | 'mixed' | 'low' {
  if (score >= 9.0) return 'great';
  if (score >= 8.0) return 'good';
  if (score >= 7.0) return 'mixed';
  return 'low';
}

const episodeRatingOptions = [
  { value: '0', label: 'Rate ep' },
  ...Array.from({ length: 10 }, (_, index) => ({ value: String(10 - index), label: `★ ${10 - index}/10` })),
];

const ratingsPageSize = 30;

export function EpisodeRatingsHeatmap({
  item,
  controls,
  preferredSeason,
}: Readonly<{
  item: Title;
  controls: LibraryControls;
  preferredSeason?: number;
}>) {
  const hostRef = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  const [seasons, setSeasons] = useState<RatingsMapSeason[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [ratingsPending, setRatingsPending] = useState(false);
  const [ratingsAttempt, setRatingsAttempt] = useState(0);
  const [sourceMode, setSourceMode] = useState<'catalog' | 'personal'>('catalog');
  const [selection, setSelection] = useState<{ season: number | null; page: number }>(() => ({
    season: preferredSeason && preferredSeason > 0 ? preferredSeason : null,
    page: 0,
  }));
  const prevPreferredSeasonRef = useRef(preferredSeason);

  useEffect(() => {
    if (preferredSeason === prevPreferredSeasonRef.current) return;
    prevPreferredSeasonRef.current = preferredSeason;
    if (preferredSeason && preferredSeason > 0) {
      setSelection({ season: preferredSeason, page: 0 });
    }
  }, [preferredSeason]);

  useEffect(() => {
    const node = hostRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: '240px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    const task = new AbortController();
    setRatingsPending(true);
    setFailed(false);
    const query = selection.season !== null || selection.page > 0
      ? `?${selection.season !== null ? `season=${selection.season}&` : ''}page=${selection.page}` : '';
    request<{ seasons: RatingsMapSeason[] }>(`/api/tv/${item.id}/ratings-map${query}`, { signal: task.signal })
      .then(data => {
        if (!task.signal.aborted && Array.isArray(data.seasons)) setSeasons(data.seasons);
      })
      .catch(() => { if (!task.signal.aborted) setFailed(true); })
      .finally(() => { if (!task.signal.aborted) setRatingsPending(false); });
    return () => task.abort();
  }, [visible, item.id, selection.season, selection.page, ratingsAttempt]);

  const personalRatingsCount = useMemo(
    () => Object.keys(controls.library.ratings).filter(key => key.startsWith(`${item.key}/`)).length,
    [controls.library.ratings, item.key],
  );

  const populated = useMemo(
    () => (seasons ?? []).filter(s => s.episodes.length > 0)
      .sort((a, b) => a.season_number - b.season_number),
    [seasons],
  );
  const activeSeason = populated.find(s => s.season_number === selection.season) ?? populated[0];
  const episodes = useMemo(
    () => [...(activeSeason?.episodes ?? [])].sort((a, b) => a.episode_number - b.episode_number),
    [activeSeason],
  );
  const pageCount = Math.ceil(episodes.length / ratingsPageSize);
  const page = Math.min(selection.page, Math.max(0, pageCount - 1));
  const pageStart = page * ratingsPageSize;
  const visibleEpisodes = episodes.slice(pageStart, pageStart + ratingsPageSize);
  const rangeOptions = Array.from({ length: pageCount }, (_, index) => {
    const first = episodes[index * ratingsPageSize].episode_number;
    const last = episodes[Math.min((index + 1) * ratingsPageSize, episodes.length) - 1].episode_number;
    return { value: String(index), label: first === last ? `Episode ${first}` : `Episodes ${first}–${last}` };
  });

  const effectiveMode = personalRatingsCount > 0 ? sourceMode : 'catalog';

  if ((failed && seasons === null) || (seasons !== null && populated.length === 0)) return null;

  return <section ref={hostRef} className="af-section af-heatmap-section" id="ratings-map" aria-labelledby="ratings-map-heading">
    <header className="af-section-head">
      <div>
        <h2 id="ratings-map-heading">Ratings by episode</h2>
        <p className="af-meta">IMDb scores, with TMDB fallback. Select a score to start watching.</p>
      </div>
      <div className="af-heatmap-controls">
        {personalRatingsCount > 0 && (
          <fieldset className="af-pacing-pills" aria-label="Episode ratings source">
            <button
              type="button"
              className={`af-pacing-pill ${effectiveMode === 'catalog' ? 'is-active' : ''}`}
              aria-pressed={effectiveMode === 'catalog'}
              onClick={() => setSourceMode('catalog')}
            >
              Catalog
            </button>
            <button
              type="button"
              className={`af-pacing-pill ${effectiveMode === 'personal' ? 'is-active' : ''}`}
              aria-pressed={effectiveMode === 'personal'}
              onClick={() => setSourceMode('personal')}
            >
              My ratings ({personalRatingsCount})
            </button>
          </fieldset>
        )}
        <div className="af-heatmap-legend" aria-hidden="true">
          <span data-tier="great">9.0+</span>
          <span data-tier="good">8.0+</span>
          <span data-tier="mixed">7.0+</span>
          <span data-tier="low">&lt;7.0</span>
        </div>
      </div>
    </header>
    {!seasons ? <Loading label="Loading episode ratings…" shape="rows" /> : (
      <div className="af-heatmap-panel">
        <div className="af-heatmap-toolbar">
          {populated.length > 1 ? <AfSelect
            ariaLabel="Ratings season"
            className="af-heatmap-season"
            value={String(activeSeason.season_number)}
            options={populated.map(s => ({ value: String(s.season_number), label: s.name }))}
            onChange={value => setSelection({ season: Number(value), page: 0 })}
          /> : <p className="af-heatmap-season-name">{activeSeason.name}</p>}
          {pageCount > 1 && <AfSelect
            ariaLabel="Ratings episode range"
            value={String(page)}
            options={rangeOptions}
            onChange={value => setSelection({ season: activeSeason.season_number, page: Number(value) })}
          />}
        </div>
        <ol className="af-heatmap-grid" role="list" aria-label={`${activeSeason.name} episode ratings`} aria-busy={ratingsPending || undefined}>
          {visibleEpisodes.map(ep => {
            const season = activeSeason.season_number;
            const myScore = savedRating(controls.library.ratings[episodeKey(item, { episode_number: ep.episode_number, name: ep.name, season_number: season })]);
            const score = effectiveMode === 'personal' ? (myScore > 0 ? myScore : null) : ep.vote_average;
            const playable = isAired(ep);
            const source = effectiveMode === 'personal' ? 'Yours' : ep.rating_source === 'imdb' ? 'IMDb' : 'TMDB';
            const mySuffix = myScore > 0 && effectiveMode === 'catalog' ? ` · Your rating ${myScore}/10` : '';
            const label = `S${season} E${ep.episode_number}: ${ep.name}, ${score == null ? 'not rated' : `rated ${score.toFixed(1)} · ${source}${mySuffix}`}`;
            const content = <>
              <span className="af-heatmap-episode">E{ep.episode_number}</span>
              <strong className="af-heatmap-score">{score == null ? '–' : effectiveMode === 'personal' ? score : score.toFixed(1)}</strong>
              <span className="af-heatmap-rating-source" aria-hidden={score == null || undefined}>{score != null ? source : '\u00A0'}</span>
            </>;
            return <li key={ep.episode_number}>
              {playable && score != null ? <a
                className={`af-heatmap-cell ${myScore > 0 ? 'has-personal-rating' : ''}`}
                data-tier={ratingTier(score)}
                href={playHref(item, { season, number: ep.episode_number, title: ep.name })}
                aria-label={`Play ${label}`}
                title={label}
              >{content}</a> : <span
                className={`af-heatmap-cell ${score == null ? 'is-unrated' : 'is-upcoming'}`}
                data-tier={score == null ? undefined : ratingTier(score)}
                role="img" aria-label={`${label}${playable ? '' : ', not aired yet'}`}
                title={label}
              >{content}</span>}
            </li>;
          })}
        </ol>
        <div className="af-heatmap-footer">
          <p className="af-meta" role="status">Showing {pageStart + 1}–{pageStart + visibleEpisodes.length} of {episodes.length} episodes</p>
          {failed && <p className="af-meta" role="alert">Couldn’t update these ratings. <button type="button" className="af-text-link" onClick={() => setRatingsAttempt(value => value + 1)}>Retry ratings</button></p>}
          {pageCount > 1 && <nav className="af-heatmap-pagination" aria-label="Episode ratings pages">
            <button type="button" className="af-button af-secondary af-control-compact" disabled={page === 0}
              aria-label="Previous episode ratings" onClick={() => setSelection({ season: activeSeason.season_number, page: page - 1 })}>
              <Icon name="left" size="sm" /> Previous
            </button>
            <button type="button" className="af-button af-secondary af-control-compact" disabled={page === pageCount - 1}
              aria-label="Next episode ratings" onClick={() => setSelection({ season: activeSeason.season_number, page: page + 1 })}>
              Next <Icon name="right" size="sm" />
            </button>
          </nav>}
        </div>
      </div>
    )}
  </section>;
}

function formatDubEpisodeDate(episode: Episode, available: boolean): string {
  if (!episode.dub_air_date) return available ? 'Dub available' : 'Dub TBA';
  if (available) return formatDate(episode.dub_air_date);
  const prefix = episode.dub_estimated ? 'Est.' : 'Airs';
  return `${prefix} ${formatDate(episode.dub_air_date)}`;
}

function formatEpisodeDateLabel(episode: Episode, animeAudio: 'sub' | 'dub' | undefined, available: boolean): string {
  if (animeAudio === 'dub') return formatDubEpisodeDate(episode, available);
  if (!episode.air_date) return 'Air date TBA';
  if (animeAudio === 'sub') return available ? formatDate(episode.air_date) : `Airs ${formatDate(episode.air_date)}`;
  return available ? formatDate(episode.air_date) : `Airs ${formatDate(episode.air_date)}`;
}

function EpisodeThumbnail({
  image,
  protect,
  revealed,
  available,
  href,
  episodeName,
  onRevealToggle,
  onSelectPlay,
}: Readonly<{
  image: string | undefined;
  protect: boolean;
  revealed: boolean;
  available: boolean;
  href: string;
  episodeName: string;
  onRevealToggle: () => void;
  onSelectPlay?: () => void;
}>) {
  const fallback = <span className="af-still-fallback" aria-hidden="true"><Icon name="film" /></span>;
  if (image && protect) {
    return (
      <span className={`af-still af-spoiler-still ${revealed ? 'is-revealed' : ''}`}>
        <Artwork src={image} className={revealed ? undefined : 'af-blurred'} loading="lazy" fallback={fallback} />
        <button type="button" className="af-eye" aria-label={`${revealed ? 'Hide' : 'Reveal'} thumbnail for ${episodeName}`}
          title={`${revealed ? 'Hide' : 'Reveal'} thumbnail`} aria-pressed={revealed} onClick={onRevealToggle}><Icon name="eye" /></button>
      </span>
    );
  }
  if (available) {
    return (
      <a className="af-still af-still-link" href={href} onClick={onSelectPlay} tabIndex={-1} aria-hidden="true">
        <Artwork src={image} loading="lazy" fallback={fallback} />
        <span className="af-still-play"><Icon name="play" /></span>
      </a>
    );
  }
  return <span className="af-still"><Artwork src={image} loading="lazy" fallback={fallback} /></span>;
}

function EpisodeRow({
  item, episode, controls, isResumeTarget, animeAudio, onSelectPlay, onToggleWatchedStart, blurSpoilers,
}: Readonly<{
  item: Title;
  episode: Episode;
  controls: LibraryControls;
  isResumeTarget: boolean;
  animeAudio?: 'sub' | 'dub';
  onSelectPlay?: () => void;
  onToggleWatchedStart?: () => void;
  blurSpoilers: boolean;
}>) {
  const key = episodeKey(item, episode);
  const marked = isWatchedKey(controls.library.watched, key);
  const protect = !marked && blurSpoilers;
  const [revealed, setRevealed] = useState(false);
  useEffect(() => { setRevealed(false); }, [protect]);
  const image = imagePath(episode.still_path, 'w300');
  const available = animeAudio === 'dub' ? episode.dub_aired === true : isAired(episode);
  const progress = !marked ? controls.library.progress[key] : undefined;
  const hasProgress = Boolean(progress && progress.time > 5 && progress.time < progress.duration);
  const runtimeLabel = episodeDurationText(key, episode.runtime, controls.library);
  const dateLabel = formatEpisodeDateLabel(episode, animeAudio, available);
  const status = [runtimeLabel, dateLabel].filter(Boolean).join(' · ');
  const href = playHref(item, episodePosition(episode));
  const personalScore = savedRating(controls.library.ratings[key]);
  const rewatchRun = controls.library.rewatches?.[item.key]?.activeRun;
  const inRewatch = rewatchRun?.episodes.includes(key) ?? false;

  return <article className={`af-episode af-episode-card ${isResumeTarget ? 'is-resume' : ''} ${marked ? 'is-watched' : ''}`}>
    <div className="af-episode-media">
      <EpisodeThumbnail
        image={image}
        protect={protect}
        revealed={revealed}
        available={available}
        href={href}
        episodeName={episode.name}
        onRevealToggle={() => setRevealed(value => !value)}
        onSelectPlay={onSelectPlay}
      />
      <span className="af-ep-code af-tabular" aria-hidden="true">E{episode.episode_number}</span>
      {hasProgress && progress && (
        <progress className="af-progress af-still-progress" value={progressPercent(progress)} max={100} aria-hidden="true" />
      )}
    </div>
    <div className="af-episode-copy">
      {available ? <a className="af-episode-title" href={href} onClick={onSelectPlay}>{episode.name}</a>
        : <span className="af-episode-title af-upcoming">{episode.name}</span>}
        <div className="af-episode-meta-row">
          {isResumeTarget && <span className="af-ep-state-tag">Resume</span>}
          {episode.filler === true && <span className="af-ep-state-tag">Filler</span>}
          <span className="af-meta af-tabular">{status}</span>
        </div>
      {episode.overview && <details>
        <summary>Description</summary>
        <p>{episode.overview}</p>
      </details>}
      {hasProgress && progress && <p className="af-meta af-tabular af-episode-resume-note">
        {controls.library.preferences.resume !== false ? 'Resume at' : 'Last position'} {timeCode(progress.time)}
      </p>}
      <div className="af-episode-actions">
        {available && <a className="af-text-link af-episode-play" href={href} onClick={onSelectPlay}
          aria-label={`${hasProgress ? 'Resume' : 'Play'} episode ${episode.episode_number}: ${episode.name}`}>
          <Icon name="play" size="sm" /> {hasProgress ? 'Resume' : 'Play'}
        </a>}
        <div className="af-episode-secondary-actions">
          {rewatchRun && available && <button type="button" className={`af-pacing-pill ${inRewatch ? 'is-active' : ''}`}
            aria-pressed={inRewatch} aria-label={`Mark ${episode.name} as watched in rewatch #${rewatchRun.runNumber}`}
            disabled={!controls.ready || controls.isPending(`rewatch/${item.key}`)} onClick={() => void controls.toggleRewatchEpisode(item, key)}>
            {inRewatch && <Icon name="check" size="sm" />} R#{rewatchRun.runNumber}
          </button>}
          {available && (marked || personalScore > 0) && <AfSelect className="af-ep-rating-select" size="compact"
            ariaLabel={`Personal rating for ${episode.name}`} value={String(personalScore)}
            disabled={!controls.ready || controls.isPending(key)} options={episodeRatingOptions}
            onChange={value => void controls.rateEpisode(item, key, `S${episode.season_number} E${episode.episode_number}`, Number(value))} />}
          <button type="button" className="af-icon-button af-watched af-watched-inline"
            aria-label={`Mark ${episode.name} as ${marked ? 'unwatched' : 'watched'}`}
            title={marked ? 'Mark as unwatched' : 'Mark as watched'} aria-pressed={marked}
            disabled={!available || !controls.ready || controls.isPending(key)} onClick={() => { onToggleWatchedStart?.(); void controls.toggleWatched(item, key); }}>
            <Icon name="check" />
          </button>
        </div>
      </div>
      <MutationStatus itemKey={key} controls={controls} />
    </div>
  </article>;
}

function resolveEffectiveAudio(isAnimeTitle: boolean, dubAvailable: boolean, audioMode: 'sub' | 'dub'): 'sub' | 'dub' | undefined {
  if (!isAnimeTitle) return undefined;
  return dubAvailable ? audioMode : 'sub';
}

function formatSeasonWatchedFact(airedCount: number, watchedCount: number, totalCount: number): string {
  if (airedCount > 0) return `${watchedCount} of ${airedCount} watched`;
  return totalCount > 0 ? `${totalCount} episodes` : '';
}

function EpisodesBody({
  item,
  season,
  error,
  loadedSeason,
  episodes,
  filteredEpisodes,
  visibleEpisodes,
  searchQuery,
  isDubView,
  seasonHasDub,
  seasonName,
  resumeEpisode,
  effectiveAudio,
  controls,
  onRetry,
  onSwitchToSub,
  onLoadMore,
  onClearSearch,
  onToggleWatchedStart,
  blurSpoilers,
}: Readonly<{
  item: Title;
  season: number | undefined;
  error: string;
  loadedSeason: number | undefined;
  episodes: Episode[];
  filteredEpisodes: Episode[];
  visibleEpisodes: Episode[];
  searchQuery: string;
  isDubView: boolean;
  seasonHasDub: boolean;
  seasonName: string | undefined;
  resumeEpisode?: { season: number; number: number };
  effectiveAudio?: 'sub' | 'dub';
  controls: LibraryControls;
  onRetry: () => void;
  onSwitchToSub: () => void;
  onLoadMore: () => void;
  onClearSearch: () => void;
  onToggleWatchedStart?: () => void;
  blurSpoilers: boolean;
}>) {
  if (season == null) return <p className="af-state">No seasons are listed.</p>;
  if (error) {
    return (
      <p className="af-state" role="alert">
        {error} <button className="af-text-link" type="button" onClick={onRetry}>Retry</button>
      </p>
    );
  }
  if (loadedSeason !== season) return <Loading label="Loading episodes…" shape="rows" />;
  if (episodes.length === 0) return <p className="af-state">No episodes are listed for this season.</p>;
  if (isDubView && !seasonHasDub) {
    return (
      <output className="af-state">
        English dub is not available for {seasonName || 'this season'} yet.{' '}
        <button type="button" className="af-text-link" onClick={onSwitchToSub}>Switch to Sub</button>
      </output>
    );
  }
  if (filteredEpisodes.length === 0) {
    return (
      <EmptyState
        compact
        icon="search"
        title="No matching episodes"
        description={`No episodes match “${searchQuery.trim()}”.`}
        actions={<button type="button" className="af-button af-secondary" onClick={onClearSearch}>Clear search</button>}
      />
    );
  }
  return (
    <>
      <div className={`af-episode-grid ${controls.library.preferences.compact ? 'af-compact' : ''}`}>
        {visibleEpisodes.map(episode => (
          <div key={episodeKey(item, episode)}>
            <EpisodeRow
              item={item}
              episode={episode}
              controls={controls}
              blurSpoilers={blurSpoilers}
              isResumeTarget={resumeEpisode?.season === episode.season_number && resumeEpisode.number === episode.episode_number}
              animeAudio={effectiveAudio}
              onSelectPlay={effectiveAudio ? () => writeAnimeAudioPreference(item.key, effectiveAudio) : undefined}
              onToggleWatchedStart={onToggleWatchedStart}
            />
          </div>
        ))}
      </div>
      {visibleEpisodes.length < filteredEpisodes.length && (
        <div className="af-episode-load-more">
          <p className="af-meta af-tabular">Showing {visibleEpisodes.length} of {filteredEpisodes.length} episodes</p>
          <button type="button" className="af-button af-secondary" onClick={onLoadMore}>
            Load more
          </button>
        </div>
      )}
    </>
  );
}

function Episodes({ item, seasons, season, onSelectSeason, resumeEpisode, controls, readSeason, isAnimeTitle, showHasDub, fillerGuide }: Readonly<{
  item: Title;
  seasons: Season[];
  season: number | undefined;
  onSelectSeason: (seasonNumber: number) => void;
  resumeEpisode?: { season: number; number: number };
  controls: LibraryControls;
  readSeason: (season: number) => Promise<Episode[]>;
  isAnimeTitle: boolean;
  showHasDub: boolean;
  fillerGuide?: FillerGuide;
  fillerLoading: boolean;
  onRetryFiller: () => void;
}>) {
  const [results, setResults] = useState<{ season: number; episodes: Episode[] }>();
  const [error, setError] = useState('');
  const [visibleCount, setVisibleCount] = useState(episodeBatchSize);
  const [episodeQuery, setEpisodeQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [markingSeason, setMarkingSeason] = useState(false);
  const [spoilerOverride, setSpoilerOverride] = useState<boolean | null>(() => {
    try { const stored = localStorage.getItem(`afterframe.spoilers.${item.key}`); return stored === 'true' ? true : stored === 'false' ? false : null; }
    catch { return null; }
  });
  const blurSpoilers = spoilerOverride ?? controls.library.preferences.blur !== false;
  const setSeriesSpoilers = (value: boolean | null) => {
    setSpoilerOverride(value);
    try {
      const key = `afterframe.spoilers.${item.key}`;
      if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, String(value));
    } catch { /* Series overrides are optional local preferences. */ }
  };
  const manualAudioRef = useRef(false);
  const [audioMode, setAudioMode] = useState<'sub' | 'dub'>(() => {
    if (!isAnimeTitle) return 'sub';
    const saved = readAnimeAudioPreference(item.key);
    if (saved) return saved;
    return samePlaybackLanguage(controls.library.preferences.audioLanguage, 'English') ? 'dub' : 'sub';
  });

  useEffect(() => {
    if (!isAnimeTitle || !controls.ready || manualAudioRef.current || readAnimeAudioPreference(item.key)) return;
    setAudioMode(samePlaybackLanguage(controls.library.preferences.audioLanguage, 'English') ? 'dub' : 'sub');
  }, [isAnimeTitle, controls.ready, controls.library.preferences.audioLanguage, item.key]);

  useEffect(() => {
    if (season == null) return;
    let active = true;
    setError('');
    readSeason(season).then(episodes => {
      if (active) {
        setError('');
        setResults({ season, episodes });
      }
    }).catch(error_ => { if (active) setError(error_.message); });
    return () => { active = false; };
  }, [season, readSeason, attempt]);

  const currentSeasonObj = seasons.find(entry => entry.season_number === season);
  const episodes = useMemo(() => (results?.season === season ? (results?.episodes ?? []) : []), [results, season]);
  const seasonHasDub = episodes.some(ep => ep.dub_aired !== undefined || Boolean(ep.dub_air_date));
  const dubAvailable = isAnimeTitle && (showHasDub || seasonHasDub);
  const effectiveAudio = resolveEffectiveAudio(isAnimeTitle, dubAvailable, audioMode);
  const isDubView = effectiveAudio === 'dub';
  const aired = isDubView ? episodes.filter(ep => ep.dub_aired === true) : episodes.filter(isAired);
  const watched = aired.filter(episode => isWatchedKey(controls.library.watched, episodeKey(item, episode))).length;
  const unwatchedAired = aired.filter(episode => !isWatchedKey(controls.library.watched, episodeKey(item, episode)));
  const trimmedQuery = episodeQuery.trim();
  const filteredEpisodes = useMemo(() => filterEpisodes(episodes, episodeQuery), [episodes, episodeQuery]);
  const visibleEpisodes = filteredEpisodes.slice(0, visibleCount);
  const seasonYear = currentSeasonObj?.air_date?.slice(0, 4);
  const seasonFacts = [
    currentSeasonObj?.name,
    seasonYear,
    isDubView && seasonHasDub ? `${aired.length} of ${episodes.length} dubbed` : '',
    formatSeasonWatchedFact(aired.length, watched, episodes.length),
    trimmedQuery ? `${filteredEpisodes.length} matching` : '',
  ].filter(Boolean).join(' · ');

  function handleAudioMode(next: 'sub' | 'dub') {
    manualAudioRef.current = true;
    setAudioMode(next);
    writeAnimeAudioPreference(item.key, next);
  }

  function selectSeason(seasonNumber: number) {
    onSelectSeason(seasonNumber);
    setVisibleCount(episodeBatchSize);
    setEpisodeQuery('');
    setError('');
  }

  function clearSearch() {
    setEpisodeQuery('');
    setVisibleCount(episodeBatchSize);
  }

  async function handleMarkSeasonWatched() {
    if (!unwatchedAired.length || markingSeason || !controls.ready) return;
    if (season !== undefined) onSelectSeason(season);
    setMarkingSeason(true);
    try {
      const episodeIds = unwatchedAired.map(ep => episodeKey(item, ep).slice(item.key.length + 1));
      await controls.markEpisodesWatched(item, episodeIds);
    } finally {
      setMarkingSeason(false);
    }
  }

  const episodesBody = (
    <EpisodesBody
      item={item}
      season={season}
      error={error}
      loadedSeason={results?.season}
      episodes={episodes}
      filteredEpisodes={filteredEpisodes}
      visibleEpisodes={visibleEpisodes}
      searchQuery={episodeQuery}
      isDubView={isDubView}
      seasonHasDub={seasonHasDub}
      seasonName={currentSeasonObj?.name}
      resumeEpisode={resumeEpisode}
      effectiveAudio={effectiveAudio}
      controls={controls}
      onRetry={() => { setError(''); setAttempt(value => value + 1); }}
      onSwitchToSub={() => handleAudioMode('sub')}
      onLoadMore={() => setVisibleCount(current => current + episodeBatchSize)}
      onClearSearch={clearSearch}
      onToggleWatchedStart={season !== undefined ? () => onSelectSeason(season) : undefined}
      blurSpoilers={blurSpoilers}
    />
  );

  return <section id="episodes" className="af-section" tabIndex={-1} aria-labelledby="episodes-heading">
    <header className="af-section-head af-episodes-head">
      <div>
        <h2 id="episodes-heading">Episodes</h2>
        {seasonFacts && <p className="af-meta af-tabular">{seasonFacts}</p>}
      </div>
      <div className="af-episode-tools">
        <FilterPopover label="Options" size="compact" icon="settings">
          <div className="af-episode-options">
            <SwitchField label="Blur spoilers for this series" checked={blurSpoilers} onChange={setSeriesSpoilers} />
            {spoilerOverride !== null && <button className="af-text-link" type="button" onClick={() => setSeriesSpoilers(null)}>Use global spoiler setting</button>}
            {isAnimeTitle && (fillerGuide?.fillerCount ?? 0) > 0 && <>
              <SwitchField label="Automatically skip filler episodes" checked={controls.library.preferences.skipFiller === true}
                disabled={!controls.ready || controls.isPending('preference/skipFiller')}
                onChange={checked => void controls.setPreference('skipFiller', checked, 'Automatically skip filler episodes')} />
              <p className="af-meta">{fillerGuide!.fillerCount} filler episodes · <a className="af-text-link" href="https://tenrai.org/" target="_blank" rel="noopener noreferrer">MyAnimeList via Tenrai</a></p>
            </>}
          </div>
        </FilterPopover>
        {dubAvailable && <fieldset className="af-audio-switch" aria-label="Episode audio">
          <button
            type="button"
            className="af-audio-switch-btn"
            aria-pressed={effectiveAudio === 'sub'}
            onClick={() => handleAudioMode('sub')}
          >Sub</button>
          <button
            type="button"
            className="af-audio-switch-btn"
            aria-pressed={effectiveAudio === 'dub'}
            onClick={() => handleAudioMode('dub')}
          >Dub</button>
        </fieldset>}
        {unwatchedAired.length > 0 && <button type="button" className="af-button af-secondary af-control-compact af-tool-btn" disabled={!controls.ready || markingSeason} onClick={() => void handleMarkSeasonWatched()}>
          <Icon name="check" /><span>{markingSeason ? 'Marking…' : season === 0 ? 'Mark specials watched' : 'Mark season watched'}</span>
        </button>}
        {episodes.length > 1 && <label className="af-sr-field">
          <span className="sr-only">Search episodes</span>
          <input
            type="search"
            className="af-input af-control-compact af-episode-search"
            placeholder="Search episode # or name"
            value={episodeQuery}
            onChange={event => { setEpisodeQuery(event.target.value); setVisibleCount(episodeBatchSize); }}
          />
        </label>}
      </div>
    </header>

    <SeasonTabs seasons={seasons} season={season} onSelectSeason={selectSeason} />
    {season === 0 && <p className="af-meta">Specials are optional and do not count toward series completion.</p>}

    {currentSeasonObj?.overview && <p className="af-season-overview">{currentSeasonObj.overview}</p>}

    {episodesBody}
  </section>;
}

function resolveCreditSummary(directors: string[], creators: string[]): { role: string; names: string[] } {
  if (directors.length) return { role: 'Directed by', names: directors };
  if (creators.length) return { role: 'Created by', names: creators };
  return { role: '', names: [] };
}

function formatTitleLengthFact(type: MediaType, details: TitleDetails, item: Title): string {
  if (type === 'tv') {
    const count = regularSeriesCounts(details).seasons;
    if (!count) return '';
    return `${count} ${count === 1 ? 'season' : 'seasons'}`;
  }
  return item.duration ? `${item.duration} min` : '';
}

function formatTvPlayLabel(
  resumeEpisode: { season: number; number: number } | undefined,
  selection: { episode: Episode; replay: boolean } | undefined,
  regular: Season[],
): string {
  if (resumeEpisode) return `Resume S${resumeEpisode.season} E${resumeEpisode.number}`;
  if (selection) return selection.replay ? 'Watch again' : `Play ${episodeLabel(selection.episode)}`;
  return regular.length > 0 ? `Play S${regular[0].season_number} E1` : 'Play';
}

function resolveSeasonParam(orderedSeasons: Season[]): number | undefined {
  // Parse ?season= strictly so missing param never coerces to 0 (Specials)
  const rawSeasonParam = currentSearchParams().get('season');
  const parsedSeason = rawSeasonParam !== null && rawSeasonParam.trim() !== '' ? Number(rawSeasonParam) : Number.NaN;
  if (Number.isInteger(parsedSeason) && orderedSeasons.some(entry => entry.season_number === parsedSeason)) {
    return parsedSeason;
  }
  return undefined;
}

function resolveInitialSeason(
  orderedSeasons: Season[],
  resumeEpisode: { season: number; number: number } | undefined,
  selection: { episode: Episode; replay: boolean } | undefined,
  regular: Season[],
): number | undefined {
  const fromParam = resolveSeasonParam(orderedSeasons);
  if (fromParam !== undefined) return fromParam;
  if (resumeEpisode && orderedSeasons.some(entry => entry.season_number === resumeEpisode.season)) {
    return resumeEpisode.season;
  }
  if (selection && !selection.replay && orderedSeasons.some(entry => entry.season_number === selection.episode.season_number)) {
    return selection.episode.season_number;
  }
  return regular[0]?.season_number;
}

function formatDetailsYearRange(type: MediaType, item: Title, details: TitleDetails): string {
  const start = item.year;
  const end = details.last_episode_to_air?.air_date?.slice(0, 4);
  if (type === 'tv' && start && end && end !== start && (details.status === 'Ended' || details.status === 'Canceled')) {
    return `${start}–${end}`;
  }
  return formatDate(item.date) || start || '';
}

function DetailsHeroSection({
  type,
  item,
  details,
  controls,
  imdb,
  mal,
  logo,
  trailer,
  startingEpisode,
  playLabel,
  resume,
  resumePct,
  watchedEpisodeCount,
  starring,
  creditRole,
  creditNames,
  facts,
  genres,
  scheduling,
  onLogoError,
  onOpenTrailer,
  onOpenCompare,
}: Readonly<{
  type: MediaType;
  item: Title & { totalEpisodes?: number };
  details: TitleDetails;
  controls: LibraryControls;
  imdb: ReturnType<typeof useOptionalRating<CatalogRating>>;
  mal: ReturnType<typeof useOptionalRating<number>>;
  logo: { url: string; width?: number; height?: number } | undefined;
  trailer: DetailsVideo | undefined;
  startingEpisode: { season: number; number: number; title?: string } | undefined;
  playLabel: string;
  resume: ReturnType<typeof resumeFor>;
  resumePct: number;
  watchedEpisodeCount: number;
  starring: string[];
  creditRole: string;
  creditNames: string[];
  facts: string[];
  genres?: string;
  scheduling: string;
  onLogoError: () => void;
  onOpenTrailer: () => void;
  onOpenCompare: () => void;
}>) {
  const saved = controls.library.saved[item.key];
  const marked = Boolean(controls.library.watched[item.key]);
  const showMoviePlay = type === 'movie' && (isMoviePlayable(item) || Boolean(resume));
  const totalEpisodes = item.totalEpisodes ?? 0;
  const watchedCount = Math.min(watchedEpisodeCount, totalEpisodes);
  const watchedPercent = totalEpisodes > 0 ? Math.round(watchedCount / totalEpisodes * 100) : 0;

  return (
    <section className={`af-hero af-details-hero af-cinema-hero ${item.backdrop ? '' : 'af-no-backdrop'}`}>
      {item.backdrop && <HeroBackdrop src={item.backdrop} sizes="100vw" />}
      <div className="af-wrap af-hero-inner">
        <a className="af-text-link af-back" href={previousBrowse(isAnimeTitle(item) ? 'anime' : (type === 'movie' ? 'movies' : 'tv'))}><Icon name="left" /> Back to browse</a>
        <div className="af-details-main af-hero-split">
          {!item.backdrop && item.poster && <Artwork className="af-fallback-poster" src={item.poster} fallback={<span className="af-fallback-poster af-art-fallback"><Icon name="film" /></span>} />}
          <div className="af-copy">
            {logo ? <>
              <h1 className="sr-only">{item.title}</h1>
              <img className="af-title-logo" src={logo.url} width={logo.width} height={logo.height} alt="" decoding="async" fetchPriority="high" onError={onLogoError} />
            </> : <h1>{item.title}</h1>}
            <div className="af-meta af-details-meta af-title-facts af-tabular">
              <span>{videoKindLabel(item)}</span>
              {facts.map(fact => <span key={fact}>{fact}</span>)}
              <span className="af-title-scores"><Score rating={imdb.value ?? item.rating} mal={mal.value} imdbId={item.imdb} malId={mal.malId} malType="anime" /></span>
            </div>
            {genres && <p className="af-details-genres">{genres}</p>}
            <RatingProblem name="IMDb" rating={imdb} /><RatingProblem name="MyAnimeList" rating={mal} />
            <ReleaseStatus item={item} />
            {item.description && <DetailsSynopsis key={item.key} text={item.description} />}

            {Boolean(starring.length || creditNames.length) && <aside className="af-hero-credits" aria-label="Credits summary">
              {starring.length > 0 && <div className="af-hero-credit-group">
                <span className="af-hero-credit-label">Starring</span>
                <p>{starring.join(', ')}</p>
              </div>}
              {creditRole && creditNames.length > 0 && <div className="af-hero-credit-group">
                <span className="af-hero-credit-label">{creditRole}</span>
                <p>{creditNames.join(', ')}</p>
              </div>}
            </aside>}

            {type === 'tv' && totalEpisodes > 0 && <div className="af-hero-watch-progress" aria-label="Watch progress">
              <p className="af-tabular" aria-live="polite"><span><strong>{watchedCount} of {totalEpisodes}</strong> episodes watched</span><span>{watchedPercent}%</span></p>
              <progress aria-label="Episode watch progress" value={watchedCount} max={totalEpisodes} />
              {resume && <p className="af-meta">Resume at {timeCode(resume.time)}</p>}
            </div>}

            <div className="af-hero-cta-row">
              {type === 'tv' && startingEpisode && (
                <a className={`af-button af-primary af-hero-play ${resumePct > 0 ? 'has-progress' : ''}`} href={playHref(item, startingEpisode)}>
                  <Icon name="play" />
                  <span>{playLabel}</span>
                  {resumePct > 0 && <span className="af-hero-play-bar" style={{ width: `${resumePct}%` }} aria-hidden="true" />}
                </a>
              )}
              {showMoviePlay && (
                <a className={`af-button af-primary af-hero-play ${resumePct > 0 ? 'has-progress' : ''}`} href={playHref(item)}>
                  <Icon name="play" />
                  <span>{resume ? 'Resume' : 'Play'}</span>
                  {resumePct > 0 && <span className="af-hero-play-bar" style={{ width: `${resumePct}%` }} aria-hidden="true" />}
                </a>
              )}
              <SaveButton item={item} controls={controls} />
              {trailer && <button type="button" className="af-text-link af-trailer-btn" onClick={onOpenTrailer}>
                <Icon name="trailer" /><span>Trailer</span>
              </button>}
              {saved && <AfSelect
                ariaLabel="Watch status"
                value={effectiveWatchStatus(saved, controls.library)}
                disabled={!controls.ready || controls.isPending(item.key)}
                options={watchStatusOptions}
                onChange={value => void controls.setStatus(item, value as WatchStatus, details)}
              />}
              {type === 'movie' && !saved && <button type="button" className="af-button af-secondary" disabled={!controls.ready || controls.isPending(item.key)}
                aria-pressed={marked} onClick={() => void controls.toggleWatched(item)}>{marked ? <><Icon name="check" />Completed</> : 'Mark completed'}</button>}
            </div>

            <details className="af-details-tools">
              <summary><Icon name="more" size="sm" /><span>Rate & organize</span></summary>
              <div className="af-details-tools-body">
                <div className="af-hero-utilities">
                  <div className="af-rating af-rating-inline">
                    <span>Your rating</span>
                    <AfSelect size="compact" ariaLabel="Your rating" value={String(savedRating(controls.library.ratings[item.key]))}
                      disabled={!controls.ready || controls.isPending(item.key)} options={ratingOptions}
                      onChange={value => void controls.rate(item, Number(value))} />
                  </div>
                  <FolderPickerPopover size="compact" itemKey={item.key} itemTitle={item.title} controls={controls} />
                </div>
                <PersonalNoteCard itemKey={item.key} title={item.title} controls={controls} />
                <RewatchCard item={item} totalEpisodes={item.totalEpisodes} controls={controls} />
                {buildRatingComparisonCandidates(controls.library, type).some(candidate => candidate.key !== item.key) &&
                  <button type="button" className="af-text-link af-calibrate-action" onClick={onOpenCompare}>
                    <Icon name="shuffle" size="sm" /> Calibrate rating
                  </button>}
              </div>
            </details>
            {scheduling && <p className="af-schedule">{scheduling}</p>}
          </div>
        </div>
      </div>
    </section>
  );
}

const showStatusLabels: Record<string, string> = {
  'Returning Series': 'Ongoing',
  Ended: 'Ended',
  Canceled: 'Canceled',
  'In Production': 'In production',
  Planned: 'Planned',
  Pilot: 'Pilot',
};

function useInitialEpisodeSelection(options: {
  type: MediaType;
  id: number;
  item: Title | undefined;
  ready: boolean;
  hasResumeEpisode: boolean;
  regular: Season[];
  readSeason: (season: number) => Promise<Episode[]>;
  watched: LibraryControls['library']['watched'];
  skipFiller: boolean;
}) {
  const { type, id, item, ready, hasResumeEpisode, regular, readSeason, watched, skipFiller } = options;
  const [selection, setSelection] = useState<{ episode: Episode; replay: boolean }>();
  const [selectionResolved, setSelectionResolved] = useState(false);

  useEffect(() => {
    setSelection(undefined);
    setSelectionResolved(false);
  }, [type, id]);

  useEffect(() => {
    if (type !== 'tv' || !item || !ready || hasResumeEpisode) return;
    const title = item;
    let active = true;
    setSelectionResolved(false);
    async function chooseEpisode() {
      const highestWatched = highestWatchedRegularEpisode(title.key, watched);
      const cachedSeasons = new Map<number, Episode[]>();
      const loadSeasonEpisodes = async (seasonNumber: number) => {
        const cachedSeason = cachedSeasons.get(seasonNumber);
        if (cachedSeason) return cachedSeason;
        const episodes = (await readSeason(seasonNumber)).filter(episode => isAired(episode) && (!skipFiller || episode.filler !== true));
        cachedSeasons.set(seasonNumber, episodes);
        return episodes;
      };

      if (highestWatched) {
        for (const season of regular) {
          if (season.season_number < highestWatched.season) continue;
          const episodes = await loadSeasonEpisodes(season.season_number);
          if (!active) return;
          const next = episodes.find(episode =>
            !isWatchedKey(watched, episodeKey(title, episode))
            && (season.season_number > highestWatched.season || episode.episode_number > highestWatched.number),
          );
          if (next) { setSelection({ episode: next, replay: false }); setSelectionResolved(true); return; }
        }
      }

      let first: Episode | undefined;
      for (const season of regular) {
        const episodes = await loadSeasonEpisodes(season.season_number);
        if (!active) return;
        first ??= episodes[0];
        const next = episodes.find(episode => !isWatchedKey(watched, episodeKey(title, episode)));
        if (next) { setSelection({ episode: next, replay: false }); setSelectionResolved(true); return; }
      }
      if (active) {
        setSelection(first ? { episode: first, replay: true } : undefined);
        setSelectionResolved(true);
      }
    }
    void chooseEpisode().catch(() => {
      if (active) { setSelection(undefined); setSelectionResolved(true); }
    });
    return () => { active = false; };
  }, [type, item, ready, hasResumeEpisode, regular, readSeason, watched, skipFiller]);

  return { selection, selectionResolved };
}

function DetailsCastSection({
  cast,
  crew,
  studios,
}: Readonly<{
  cast: NonNullable<NonNullable<TitleDetails['credits']>['cast']>;
  crew: NonNullable<NonNullable<TitleDetails['credits']>['crew']>;
  studios?: NonNullable<TitleDetails['production_companies']>;
}>) {
  const seenStudioNames = new Set<string>();
  const validStudios = (studios ?? []).filter(company => {
    if (!Number.isSafeInteger(company.id) || company.id <= 0 || !company.name) return false;
    const norm = company.name.trim().toLowerCase();
    if (!norm || seenStudioNames.has(norm)) return false;
    seenStudioNames.add(norm);
    return true;
  });
  if (!cast.length && !crew.length && !validStudios.length) return null;
  return (
    <section className="af-section" id="cast" tabIndex={-1}>
      <header className="af-section-head"><h2>Cast &amp; crew</h2></header>
      {cast.length > 0 && <div className="af-cast">{cast.map(person => {
        const art = imagePath(person.profile_path, 'w185');
        return <a className="af-person af-person-link" key={person.id} href={webHref(`person/${person.id}`)}>
          <Artwork src={art} loading="lazy" fallback={<span className="af-person-initials" aria-hidden="true">{personInitials(person.name)}</span>} />
          <p><strong>{person.name}</strong>{person.character && <small>{person.character}</small>}</p>
        </a>;
      })}</div>}
      {crew.length > 0 && <dl className="af-crew">{crew.map((person, index) => (
        <div key={`${person.id}-${index}`}>
          <dt>{person.job}</dt>
          <dd>
            {Number.isSafeInteger(person.id) && person.id > 0
              ? <a className="af-credit-link" href={webHref(`person/${person.id}`)}>{person.name}</a>
              : person.name}
          </dd>
        </div>
      ))}</dl>}
      {validStudios.length > 0 && (
        <div className="af-studios-row" aria-label="Studios">
          <span className="af-studios-label">Studios</span>
          <div className="af-studio-chips">
            {validStudios.map(company => (
              <a key={company.id} className="af-studio-chip" href={webHref(`studio/${company.id}`)}>
                <Icon name="building" size="sm" />
                <span>{company.name}</span>
              </a>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function useRelatedTitles(type: MediaType, id: number) {
  const [related, setRelated] = useState<Title[]>([]);
  const [relatedError, setRelatedError] = useState(false);
  const [relatedAttempt, setRelatedAttempt] = useState(0);

  useEffect(() => {
    const task = new AbortController();
    request<TitleResults>(`/api/${type}/${id}/related`, { signal: task.signal })
      .then(result => {
        const titles = normalizeTitles(result.results);
        if (!task.signal.aborted) { setRelated(titles); setRelatedError(false); }
      }).catch(() => { if (!task.signal.aborted) setRelatedError(true); });
    return () => task.abort();
  }, [type, id, relatedAttempt]);

  const retryRelated = () => setRelatedAttempt(value => value + 1);
  return { related, relatedError, retryRelated };
}

function useTitleDetailsData(type: MediaType, id: number) {
  const [details, setDetails] = useState<TitleDetails>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    request<TitleDetails>(`/api/${type}/${id}`, { signal }).then(value => {
      if (signal.aborted) return;
      setDetails(value);
      document.title = `${normalizeTitle(value, type).title} · Afterframe`;
    }).catch(error_ => { if (!signal.aborted) setError(error_.message); });
    return () => controller.abort();
  }, [type, id, attempt]);

  const item = useMemo(() => details && { ...normalizeTitle(details, type), totalEpisodes: regularSeriesCounts(details).episodes }, [details, type]);

  useEffect(() => {
    if (item && isAnimeTitle(item)) {
      window.dispatchEvent(new CustomEvent('afterframe-section', { detail: 'anime' }));
    }
  }, [item]);

  const imdb = useOptionalRating<CatalogRating>(item?.imdb ? `/api/imdb?id=${encodeURIComponent(item.imdb)}&status=1` : undefined);
  const isAnime = Boolean(item && isAnimeTitle(item));
  const firstSeasonNum = details?.seasons?.find(entry => entry.season_number > 0)?.season_number ?? 1;
  const mal = useOptionalRating<number>(isAnime ? `/api/mal/catalog/${type}/${id}?season=${firstSeasonNum}&status=1` : undefined);
  const { related, relatedError, retryRelated } = useRelatedTitles(type, id);
  const retryDetails = () => { setError(''); setAttempt(value => value + 1); };

  return { details, item, error, related, relatedError, imdb, mal, retryDetails, retryRelated };
}

function buildDetailsViewModel(options: {
  type: MediaType;
  details: TitleDetails;
  item: Title;
  watched: LibraryControls['library']['watched'];
  resume: ReturnType<typeof resumeFor>;
  selection: { episode: Episode; replay: boolean } | undefined;
  selectionResolved: boolean;
  orderedSeasons: Season[];
  regular: Season[];
  logoFailed: boolean;
}) {
  const { type, details, item, watched, resume, selection, selectionResolved, orderedSeasons, regular, logoFailed } = options;
  const cast = details.credits?.cast?.slice(0, 8) ?? [];
  const starring = cast.slice(0, 4).map(person => person.name);
  const crewJobs = new Set(['Director', 'Writer', 'Screenplay', 'Director of Photography', 'Original Music Composer', 'Editor']);
  const crew = details.credits?.crew?.filter(person => crewJobs.has(person.job)).slice(0, 10) ?? [];
  const directors = [...new Set(crew.filter(person => person.job === 'Director').map(person => person.name))];
  const creators = details.created_by?.map(person => person.name) ?? [];
  const { role: creditRole, names: creditNames } = resolveCreditSummary(directors, creators);
  const genres = details.genres?.slice(0, 3).map(genre => genre.name).join(', ') || item.genre;
  const scheduling = type === 'tv' ? upcoming(details) : '';
  const status = showStatusLabels[details.status ?? ''];
  const facts = [
    formatDetailsYearRange(type, item, details),
    formatTitleLengthFact(type, details, item),
    type === 'tv' ? status : '',
  ].filter((value): value is string => Boolean(value));

  const count = new Set(
    Object.keys(watched)
      .filter(key => key.startsWith(`${item.key}/`) && !isSpecialEpisodeKey(key))
      .map(normalizeEpisodeKey),
  ).size;
  const resumeEpisode = resume?.episode;
  const canShowOptimistic = !selectionResolved && regular.length > 0 && Boolean(item.date && item.date <= today());
  const optimisticEpisode = canShowOptimistic ? { season: regular[0].season_number, number: 1, title: 'Episode 1' } : undefined;
  const startingEpisode = resumeEpisode ?? (selection ? episodePosition(selection.episode) : optimisticEpisode);
  const playLabel = formatTvPlayLabel(resumeEpisode, selection, regular);
  const initialSeason = resolveInitialSeason(orderedSeasons, resumeEpisode, selection, regular);
  const logo = logoFailed ? undefined : pickTitleLogo(details.images?.logos);
  const trailer = pickTrailer(details.videos?.results);
  const resumePct = resume && resume.duration > 0 ? progressPercent(resume) : 0;

  return {
    cast, starring, crew, creditRole, creditNames, facts, genres, scheduling, count,
    resumeEpisode, startingEpisode, playLabel, initialSeason, logo, trailer, resumePct,
  };
}

export function DetailsPage({ type, id, controls }: Readonly<{ type: MediaType; id: number; controls: LibraryControls }>) {
  const { details, item, error, related, relatedError, imdb, mal, retryDetails, retryRelated } = useTitleDetailsData(type, id);
  const animeTitle = Boolean(item && type === 'tv' && isAnimeTitle(item));
  const filler = useFillerGuide(id, animeTitle);
  const [logoFailed, setLogoFailed] = useState(false);
  const [trailerOpen, setTrailerOpen] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const seasonQuery = useSyncExternalStore(subscribeRoute, () => currentSearchParams().get('season') || '');
  const prevSeasonQueryRef = useRef(seasonQuery);
  const [selectedSeason, setSelectedSeason] = useState<number | undefined>(undefined);
  const seasonLockedRef = useRef(false);
  const seasonCache = useRef(new Map<number, Promise<Episode[]>>());

  useEffect(() => {
    setLogoFailed(false);
    setTrailerOpen(false);
    setSelectedSeason(undefined);
    seasonLockedRef.current = false;
    prevSeasonQueryRef.current = currentSearchParams().get('season') || '';
  }, [type, id]);

  const orderedSeasons = useMemo(() => orderSeasons(details?.seasons), [details]);
  const regular = useMemo(() => {
    const list = orderedSeasons.filter(entry => entry.season_number > 0);
    return list.length ? list : orderedSeasons;
  }, [orderedSeasons]);

  const readSeason = useCallback((season: number) => {
    let response = seasonCache.current.get(season);
    if (!response) {
      response = getSeason(id, season).catch(error_ => { seasonCache.current.delete(season); throw error_; });
      seasonCache.current.set(season, response);
    }
    return response.then(episodes => withFillerEpisodes(episodes, filler.guide));
  }, [id, filler.guide]);

  const resume = item && controls.ready ? resumeFor(controls.library, item) : undefined;
  const watched = controls.library.watched;
  const { selection, selectionResolved } = useInitialEpisodeSelection({
    type,
    id,
    item,
    ready: controls.ready,
    hasResumeEpisode: Boolean(resume?.episode),
    regular,
    readSeason,
    watched,
    skipFiller: animeTitle && controls.library.preferences.skipFiller === true,
  });

  const handleSelectSeason = useCallback((nextSeason: number) => {
    seasonLockedRef.current = true;
    setSelectedSeason(nextSeason);
  }, []);

  const computedInitialSeason = resolveInitialSeason(orderedSeasons, resume?.episode, selection, regular);
  const initialSeasonSettled = Boolean(
    details
    && controls.ready
    && (resolveSeasonParam(orderedSeasons) !== undefined || Boolean(resume?.episode) || selectionResolved),
  );

  useEffect(() => {
    if (seasonQuery === prevSeasonQueryRef.current) return;
    prevSeasonQueryRef.current = seasonQuery;
    const fromParam = resolveSeasonParam(orderedSeasons);
    if (fromParam !== undefined) {
      seasonLockedRef.current = true;
      setSelectedSeason(fromParam);
    }
  }, [seasonQuery, orderedSeasons]);

  useEffect(() => {
    if (!initialSeasonSettled || seasonLockedRef.current || computedInitialSeason === undefined) return;
    seasonLockedRef.current = true;
    setSelectedSeason(computedInitialSeason);
  }, [initialSeasonSettled, computedInitialSeason]);

  const activeEpisodeSeason = selectedSeason ?? computedInitialSeason ?? orderedSeasons[0]?.season_number;

  if (!details || !item) {
    return (
      <div className="af-wrap af-title-page">
        <a className="af-text-link af-back" href={previousBrowse(type === 'movie' ? 'movies' : 'tv')}><Icon name="left" /> Back to browse</a>
        {error ? <div className="af-state" role="alert"><h1>Title unavailable</h1><p>{error}</p>
          <button className="af-text-link" type="button" onClick={retryDetails}>Retry</button></div>
          : <Loading label="Loading title…" shape="hero" />}
      </div>
    );
  }

  const view = buildDetailsViewModel({
    type, details, item, watched, resume, selection, selectionResolved, orderedSeasons, regular, logoFailed,
  });
  const showHeatmap = type === 'tv' && orderedSeasons.some(s => s.season_number > 0);

  return <>
    <DetailsHeroSection
      type={type}
      item={item}
      details={details}
      controls={controls}
      imdb={imdb}
      mal={mal}
      logo={view.logo}
      trailer={view.trailer}
      startingEpisode={view.startingEpisode}
      playLabel={view.playLabel}
      resume={resume}
      resumePct={view.resumePct}
      watchedEpisodeCount={view.count}
      starring={view.starring}
      creditRole={view.creditRole}
      creditNames={view.creditNames}
      facts={view.facts}
      genres={view.genres}
      scheduling={view.scheduling}
      onLogoError={() => setLogoFailed(true)}
      onOpenTrailer={() => setTrailerOpen(true)}
      onOpenCompare={() => setCompareOpen(true)}
    />

    {view.trailer && <TrailerModal video={view.trailer} title={item.title} open={trailerOpen} onOpenChange={setTrailerOpen} />}

    <div className="af-wrap af-content">
      {compareOpen && (
        <HeadToHeadModal
          open={compareOpen}
          onOpenChange={setCompareOpen}
          subject={{ key: item.key, title: item.title, poster: item.poster }}
          candidates={buildRatingComparisonCandidates(controls.library, type)}
          mode="rate"
          onConfirmScore={score => void controls.rate(item, score)}
        />
      )}
      {type === 'tv' && item.totalEpisodes && item.totalEpisodes > 0 && (
        <SeriesPacingEstimator
          item={item}
          details={details}
          watchedCount={view.count}
          totalEpisodes={item.totalEpisodes}
          library={controls.library}
          ready={controls.ready}
          fillerGuide={filler.guide}
          skipFiller={animeTitle && controls.library.preferences.skipFiller === true}
        />
      )}
      {type === 'tv' && <Episodes key={`episodes:${item.key}`}
        item={item}
        seasons={orderedSeasons}
        season={activeEpisodeSeason}
        onSelectSeason={handleSelectSeason}
        resumeEpisode={view.resumeEpisode}
        controls={controls}
        readSeason={readSeason}
        isAnimeTitle={isAnimeTitle(item)}
        showHasDub={Boolean(details.anime_dub?.available)}
        fillerGuide={filler.guide}
        fillerLoading={filler.loading}
        onRetryFiller={filler.retry}
      />}

      {showHeatmap && <EpisodeRatingsHeatmap
        key={`ratings:${item.key}`}
        item={item}
        controls={controls}
        preferredSeason={activeEpisodeSeason}
      />}

      <UniverseSection type={type} id={id} currentTitle={item} controls={controls} />

      <DetailsCastSection cast={view.cast} crew={view.crew} studios={details.production_companies} />

      {relatedError && <output className="af-state">Related titles could not load. <button className="af-text-link" type="button" onClick={retryRelated}>Retry related titles</button></output>}
      {related.length > 0 && <div id="related" tabIndex={-1}><Shelf title={type === 'tv' ? 'Related series' : 'Related films'}>
        {related.map(other => <MediaCard item={other} controls={controls} key={other.key} />)}
      </Shelf></div>}
    </div>
  </>;
}
