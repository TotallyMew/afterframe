import { Dialog } from '@base-ui/react/dialog';
import { isAnimeTitle, matchesVideoCategory, videoKindLabel } from '@afterframe/shared/discover';
import { useMemo, useRef, useState } from 'react';
import { comicCover, isMoviePlayable, libraryItemHref, playHref, type Comic, type Title } from '../catalog';
import { Artwork, Icon, tmdbImageSet } from '../components';
import {
  effectiveWatchStatus, readingStatuses, resumeFor, savedRating, watchStatuses,
  type Folder, type Library, type SavedTitle, type WatchStatus,
} from '../library';
import { ModalToastHost } from '../Toast';
import { AfSelect, ModalPortalContext, type SelectOption } from '../UiControls';

export interface PickFilters {
  mode: 'video' | 'reading';
  status: '' | 'active' | WatchStatus;
  folderId: string;
  mediaType: '' | 'movie' | 'tv' | 'anime';
  format: string;
  genre: string;
  maxRuntimeMinutes: number;
}

const runtimeOptions: readonly SelectOption[] = [
  { value: '0', label: 'Any length' },
  { value: '60', label: 'Under 60 min' },
  { value: '90', label: 'Under 90 min' },
  { value: '120', label: 'Under 2 hours' },
  { value: '180', label: 'Under 3 hours' },
];

const videoTypeOptions: readonly SelectOption[] = [
  { value: '', label: 'All types' },
  { value: 'movie', label: 'Movies' },
  { value: 'tv', label: 'TV Shows' },
  { value: 'anime', label: 'Anime' },
];

const comicFormatOptions: readonly SelectOption[] = [
  { value: '', label: 'All formats' },
  { value: 'manga', label: 'Manga' },
  { value: 'manhwa', label: 'Manhwa' },
  { value: 'manhua', label: 'Manhua' },
  { value: 'comic', label: 'Comics' },
];

export function estimatedSessionMinutes(item: SavedTitle): number | null {
  if (item.type === 'comic') return null;
  if (item.type === 'movie') return item.duration && item.duration > 0 ? item.duration : null;
  if (item.duration && item.duration > 0) return item.duration;
  return isAnimeTitle(item) ? 24 : 45;
}

export function filterPickCandidates(
  items: readonly SavedTitle[],
  library: Library,
  filters: PickFilters,
): SavedTitle[] {
  const folder = filters.folderId ? library.folders?.[filters.folderId] : undefined;
  const folderKeys = folder ? new Set(folder.items) : null;

  return items.filter(item => {
    if (filters.mode === 'reading' ? item.type !== 'comic' : item.type === 'comic') return false;
    if (folderKeys && !folderKeys.has(item.key)) return false;

    const status = effectiveWatchStatus(item, library);
    if (filters.status === 'active') {
      if (status !== 'planned' && status !== 'watching' && status !== 'hold') return false;
    } else if (filters.status && status !== filters.status) {
      return false;
    }

    if (filters.mode === 'video' && item.type !== 'comic') {
      if (filters.mediaType && !matchesVideoCategory(item, filters.mediaType)) return false;
      if (filters.genre && item.genre !== filters.genre) return false;
      if (filters.maxRuntimeMinutes > 0) {
        const minutes = estimatedSessionMinutes(item);
        if (minutes !== null && minutes > filters.maxRuntimeMinutes) return false;
      }
    } else if (filters.mode === 'reading' && item.type === 'comic') {
      if (filters.format && (item.format || 'manga') !== filters.format) return false;
    }

    return true;
  });
}

export function pickRandomCandidate(
  candidates: readonly SavedTitle[],
  excludeKeys: ReadonlySet<string>,
  random: () => number = Math.random,
): SavedTitle | null {
  if (!candidates.length) return null;
  const fresh = candidates.filter(item => !excludeKeys.has(item.key));
  const pool = fresh.length ? fresh : candidates;
  const index = Math.min(pool.length - 1, Math.floor(random() * pool.length));
  return pool[index] ?? null;
}

function defaultStatusForPool(items: readonly SavedTitle[], library: Library): PickFilters['status'] {
  const hasPlanned = items.some(item => effectiveWatchStatus(item, library) === 'planned');
  if (hasPlanned) return 'planned';
  const hasActive = items.some(item => {
    const s = effectiveWatchStatus(item, library);
    return s === 'watching' || s === 'hold';
  });
  return hasActive ? 'active' : '';
}

function buildPrimaryActionHref(item: SavedTitle, library: Library): { href: string; label: string } {
  if (item.type === 'comic') {
    return { href: libraryItemHref(item), label: 'Open manga' };
  }
  const video = item as SavedTitle & Title;
  const isArchive = Boolean(video.archiveId) || !Number.isSafeInteger(video.id) || !/^(movie|tv)-\d+$/.test(video.key);
  if (isArchive) return { href: libraryItemHref(video), label: 'Open title' };
  if (video.type === 'tv') {
    const ep = resumeFor(library, video)?.episode ?? { season: 1, number: 1 };
    return { href: playHref(video, ep), label: `Watch S${ep.season} E${ep.number}` };
  }
  if (video.type === 'movie' && !isMoviePlayable(video) && !resumeFor(library, video)) {
    return { href: libraryItemHref(video), label: 'View details' };
  }
  return { href: playHref(video), label: 'Watch movie' };
}

function PickResultCard({
  item,
  library,
  onNavigate,
}: Readonly<{
  item: SavedTitle;
  library: Library;
  onNavigate: () => void;
}>) {
  const isComic = item.type === 'comic';
  const comic = isComic ? (item as SavedTitle & Comic) : null;
  const video = isComic ? null : (item as SavedTitle & Title);
  const poster = isComic ? comicCover(comic?.poster) : video?.poster;
  const srcSet = isComic ? undefined : tmdbImageSet(video?.poster, [185, 342]);
  const status = effectiveWatchStatus(item, library);
  const statusLabel = (isComic ? readingStatuses : watchStatuses)[status];
  const score = savedRating(library.ratings[item.key]);
  const minutes = estimatedSessionMinutes(item);
  const metaParts = [
    item.year ? String(item.year) : '',
    isComic ? (comic?.format || 'Manga') : (video?.genre || videoKindLabel(video)),
    minutes ? (video?.type === 'tv' ? `~${minutes} min/ep` : `${minutes} min`) : '',
    video?.type === 'tv' && video.totalEpisodes ? `${video.totalEpisodes} eps` : '',
  ].filter(Boolean);
  const action = buildPrimaryActionHref(item, library);

  return (
    <article className="af-pick-result" aria-live="polite">
      <a className="af-pick-poster" href={libraryItemHref(item)} onClick={onNavigate}>
        <Artwork
          src={poster}
          srcSet={srcSet}
          sizes="140px"
          alt={item.title}
          fallback={<span className="af-pick-fallback" role="img" aria-label={item.title}>
            <Icon name={item.type === 'comic' ? 'book' : 'film'} />
          </span>}
        />
      </a>
      <div className="af-pick-info">
        <div className="af-pick-badges">
          <span className={`af-pick-status is-${status}`}>
            <span className={`af-status-dot is-${status}`} aria-hidden="true" />
            {statusLabel}
          </span>
          {score > 0 && <span className="af-pick-score">★ {score}/10</span>}
          {!score && video?.rating?.score ? <span className="af-pick-score">IMDb {video.rating.score.toFixed(1)}</span> : null}
        </div>
        <h3 className="af-pick-title">
          <a href={libraryItemHref(item)} onClick={onNavigate}>{item.title}</a>
        </h3>
        {metaParts.length > 0 && <p className="af-meta">{metaParts.join(' · ')}</p>}
        {video?.description && <p className="af-pick-desc">{video.description}</p>}
        <div className="af-actions af-pick-result-actions">
          <a className="af-button af-primary af-control-compact" href={action.href} onClick={onNavigate}>
            <Icon name={isComic ? 'book' : 'play'} size="sm" />
            {action.label}
          </a>
          <a className="af-button af-secondary af-control-compact" href={libraryItemHref(item)} onClick={onNavigate}>
            Details
          </a>
        </div>
      </div>
    </article>
  );
}

export function PickForMeButton({
  mode,
  items,
  library,
  activeFolderId,
  genreNames,
  folders,
}: Readonly<{
  mode: 'video' | 'reading';
  items: readonly SavedTitle[];
  library: Library;
  activeFolderId: string;
  genreNames: readonly string[];
  folders: readonly Folder[];
}>) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<PickFilters['status']>('planned');
  const [folderId, setFolderId] = useState(activeFolderId);
  const [mediaType, setMediaType] = useState<PickFilters['mediaType']>('');
  const [format, setFormat] = useState('');
  const [genre, setGenre] = useState('');
  const [maxRuntimeMinutes, setMaxRuntimeMinutes] = useState(0);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const [seenKeys, setSeenKeys] = useState<Set<string>>(() => new Set());
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const portalHostRef = useRef<HTMLDivElement>(null);

  const labels = mode === 'reading' ? readingStatuses : watchStatuses;
  const statusOptions = useMemo<SelectOption[]>(() => [
    { value: 'planned', label: labels.planned },
    { value: 'active', label: mode === 'reading' ? 'Unfinished (Plan / Reading / Hold)' : 'Unfinished (Plan / Watching / Hold)' },
    { value: 'watching', label: labels.watching },
    { value: 'hold', label: labels.hold },
    { value: 'completed', label: labels.completed },
    { value: '', label: 'Any status' },
  ], [labels, mode]);

  const folderOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: 'All folders' },
    ...folders.map(folder => ({ value: folder.id, label: folder.name })),
  ], [folders]);

  const genreOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: 'Any genre' },
    ...genreNames.map(name => ({ value: name, label: name })),
  ], [genreNames]);

  const candidates = useMemo(
    () => filterPickCandidates(items, library, { mode, status, folderId, mediaType, format, genre, maxRuntimeMinutes }),
    [items, library, mode, status, folderId, mediaType, format, genre, maxRuntimeMinutes],
  );

  const pickedItem = useMemo(
    () => (pickedKey ? candidates.find(entry => entry.key === pickedKey) ?? null : null),
    [candidates, pickedKey],
  );

  function rollFrom(pool: readonly SavedTitle[], prevSeen: ReadonlySet<string>) {
    const next = pickRandomCandidate(pool, prevSeen);
    if (!next) {
      setPickedKey(null);
      return;
    }
    const nextSeen = new Set(prevSeen);
    if (nextSeen.size >= pool.length) nextSeen.clear();
    nextSeen.add(next.key);
    setSeenKeys(nextSeen);
    setPickedKey(next.key);
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) {
      const initialFolder = activeFolderId;
      const folderKeys = initialFolder ? new Set(library.folders?.[initialFolder]?.items ?? []) : null;
      const scopedItems = folderKeys ? items.filter(entry => folderKeys.has(entry.key)) : items;
      const initialStatus = defaultStatusForPool(scopedItems, library);
      setStatus(initialStatus);
      setFolderId(initialFolder);
      setMediaType('');
      setFormat('');
      setGenre('');
      setMaxRuntimeMinutes(0);
      const initialPool = filterPickCandidates(items, library, {
        mode, status: initialStatus, folderId: initialFolder, mediaType: '', format: '', genre: '', maxRuntimeMinutes: 0,
      });
      rollFrom(initialPool, new Set());
    }
  }

  function updateFilter(patch: Partial<PickFilters>) {
    const nextFilters: PickFilters = {
      mode, status, folderId, mediaType, format, genre, maxRuntimeMinutes,
      ...patch,
    };
    if (patch.status !== undefined) setStatus(patch.status);
    if (patch.folderId !== undefined) setFolderId(patch.folderId);
    if (patch.mediaType !== undefined) setMediaType(patch.mediaType);
    if (patch.format !== undefined) setFormat(patch.format);
    if (patch.genre !== undefined) setGenre(patch.genre);
    if (patch.maxRuntimeMinutes !== undefined) setMaxRuntimeMinutes(patch.maxRuntimeMinutes);
    const nextPool = filterPickCandidates(items, library, nextFilters);
    rollFrom(nextPool, new Set());
  }

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Trigger
        ref={triggerRef}
        className="af-button af-secondary af-control-compact af-pick-trigger"
        disabled={!items.length}
      >
        <Icon name="shuffle" size="sm" />
        <span>Pick for me</span>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="af-scrim" />
        <Dialog.Popup
          className="af-modal af-modal-structured af-pick-modal"
          initialFocus={closeRef}
          finalFocus={() => triggerRef.current?.isConnected ? triggerRef.current : document.getElementById('main')}
        >
          <ModalPortalContext.Provider value={portalHostRef}>
            <header className="af-settings-header">
              <div>
                <Dialog.Title>{mode === 'reading' ? 'Pick something to read' : 'Pick something to watch'}</Dialog.Title>
                <p className="af-meta">
                  {candidates.length === 1 ? '1 matching title' : `${candidates.length} matching titles`} in your library
                </p>
              </div>
              <Dialog.Close ref={closeRef} className="af-icon-button" aria-label="Close randomizer">
                <Icon name="close" />
              </Dialog.Close>
            </header>

            <div className="af-pick-body">
              <div className="af-pick-filters">
                <label className="af-pick-field">
                  <span>Status</span>
                  <AfSelect
                    ariaLabel="Filter by status"
                    size="compact"
                    value={status}
                    options={statusOptions}
                    onChange={val => updateFilter({ status: val as PickFilters['status'] })}
                  />
                </label>

                {folders.length > 0 && (
                  <label className="af-pick-field">
                    <span>Folder</span>
                    <AfSelect
                      ariaLabel="Filter by folder"
                      size="compact"
                      value={folderId}
                      options={folderOptions}
                      onChange={val => updateFilter({ folderId: val })}
                    />
                  </label>
                )}

                {mode === 'video' ? (
                  <>
                    <label className="af-pick-field">
                      <span>Type</span>
                      <AfSelect
                        ariaLabel="Filter by media type"
                        size="compact"
                        value={mediaType}
                        options={videoTypeOptions}
                        onChange={val => updateFilter({ mediaType: val as PickFilters['mediaType'] })}
                      />
                    </label>
                    {genreNames.length > 0 && (
                      <label className="af-pick-field">
                        <span>Genre</span>
                        <AfSelect
                          ariaLabel="Filter by genre"
                          size="compact"
                          value={genre}
                          options={genreOptions}
                          onChange={val => updateFilter({ genre: val })}
                        />
                      </label>
                    )}
                    <label className="af-pick-field">
                      <span>Length</span>
                      <AfSelect
                        ariaLabel="Filter by max length"
                        size="compact"
                        value={String(maxRuntimeMinutes)}
                        options={runtimeOptions}
                        onChange={val => updateFilter({ maxRuntimeMinutes: Number(val) || 0 })}
                      />
                    </label>
                  </>
                ) : (
                  <label className="af-pick-field">
                    <span>Format</span>
                    <AfSelect
                      ariaLabel="Filter by format"
                      size="compact"
                      value={format}
                      options={comicFormatOptions}
                      onChange={val => updateFilter({ format: val })}
                    />
                  </label>
                )}
              </div>

              {pickedItem ? (
                <PickResultCard item={pickedItem} library={library} onNavigate={() => setOpen(false)} />
              ) : (
                <div className="af-pick-empty">
                  <p>No titles match these filters.</p>
                  <button
                    type="button"
                    className="af-button af-secondary af-control-compact"
                    onClick={() => updateFilter({ status: '', folderId: '', mediaType: '', format: '', genre: '', maxRuntimeMinutes: 0 })}
                  >
                    Reset filters
                  </button>
                </div>
              )}
            </div>

            <footer className="af-pick-footer">
              <button
                type="button"
                className="af-button af-primary"
                disabled={candidates.length <= 1}
                onClick={() => rollFrom(candidates, seenKeys)}
              >
                <Icon name="shuffle" size="sm" />
                <span>{candidates.length <= 1 ? 'Only match' : 'Roll again'}</span>
              </button>
            </footer>
            <div ref={portalHostRef} className="af-modal-portal-host" />
          </ModalPortalContext.Provider>
          <ModalToastHost />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
