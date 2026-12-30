import { ModalToastHost, useToast } from './Toast';
import { Icon, type IconName } from './Icons';
export { Icon } from './Icons';
import { InlineMessage } from './Feedback';
import { Dialog } from '@base-ui/react/dialog';
import { Popover } from '@base-ui/react/popover';
import { videoCategory, videoKindLabel } from '@afterframe/shared/discover';
import { Children, memo, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { comicCover, comicDetailsHref, formatDate, imagePath, libraryItemHref, movieAvailability, navigate, normalizeTitles, readerHref, request, resumeHref, searchHref, titleHref, webHref, type CatalogRating, type Comic, type Title, type TitleResults } from './catalog';
import { AccountButton } from './Account';
import { accountDisplayName, accountInitial, resumeEntries, type LibraryControls } from './library';
import { isComicNotification, notificationDate, notificationHref, notificationMessage, notificationMutationKey } from './notifications';
import { useSettings } from './settings-context';
import { usesTvInput } from './tv-input';
import { hasUnseenWhatsNew } from './whats-new';

export function Artwork({ fallback, src, decoding = 'async', ...props }: ComponentProps<'img'> & { fallback?: ReactNode }) {
  const [failed, setFailed] = useState<string>();
  return src && failed !== src ? <img {...props} decoding={decoding} src={src} alt={props.alt ?? ''} onError={() => setFailed(src)} /> : fallback;
}

export function tmdbImageSet(src: string | undefined, widths: readonly number[]) {
  const path = src ? /^https:\/\/image\.tmdb\.org\/t\/p\/w\d+(\/[a-z0-9]+\.(?:jpg|png|webp))$/i.exec(src)?.[1] : undefined;
  if (!path) return;
  return widths.map(width => {
    const url = imagePath(path, `w${width}`);
    return `${url} ${width}w`;
  }).join(', ');
}

export function tmdbImageSize(src: string | undefined, size: string) {
  return src ? src.replace(/^(https:\/\/image\.tmdb\.org\/t\/p\/)w\d+(\/)/i, `$1${size}$2`) : src;
}

export function HeroBackdrop({ src, sizes }: Readonly<{ src?: string; sizes: string }>) {
  return <Artwork className="af-backdrop" src={src} srcSet={tmdbImageSet(src, [300, 780, 1280])}
    sizes={sizes} fetchPriority="high" />;
}

export function Loading({ label, shape = 'posters' }: Readonly<{ label: string; shape?: 'posters' | 'releases' | 'hero' | 'rows' | 'details' }>) {
  const count = { posters: 6, releases: 3, hero: 1, rows: 3, details: 4 }[shape];
  return <div data-route-loading={shape === 'hero' || shape === 'details' ? true : undefined}>
    {label && <output className="af-state">{label}</output>}
    <div className={`af-placeholder af-placeholder-${shape}`} aria-hidden="true">
      {Array.from({ length: count }, (_, index) => <span key={index} />)}
    </div>
  </div>;
}

export function CatalogProblem({ error, retry }: Readonly<{ error: string; retry: () => void }>) {
  const [managed, setManaged] = useState<boolean>();
  const openSettings = useSettings();
  const setup = /(?:connect the catalog|tmdb credential|film and tv catalog|catalog key|catalog rejected the api credential)/i.test(error);
  useEffect(() => {
    if (!setup) return;
    const task = new AbortController();
    request<{ managedIntegrations: boolean }>('/api/status', { signal: task.signal })
      .then(result => setManaged(result.managedIntegrations)).catch(() => {});
    return () => task.abort();
  }, [setup]);
  if (setup) {
    return <section className="af-setup-guide" aria-label="Catalog setup">
      <div className="af-setup-header">
        <span className="af-empty-emblem" aria-hidden="true"><Icon name="film" /></span>
        <div>
          <h2>Connect your film and TV catalog</h2>
          <p className="af-meta" role="alert">
            {managed
              ? 'The film and TV catalog is unavailable. Ask the server administrator to check its credentials.'
              : error}
          </p>
        </div>
      </div>
      {managed !== true && <p className="af-meta af-setup-hint">
        Add a free TMDB Read Access Token or API key in Settings to unlock movies, TV shows, anime schedules, and release notifications.
      </p>}
      <div className="af-actions">
        {managed !== true && <button className="af-button af-primary" type="button" onClick={event => openSettings('integrations', event.currentTarget, retry)}>Configure catalog</button>}
        <ActionLink href={webHref('comics')}>Browse manga</ActionLink>
        <ActionLink href={webHref('edition/sintel')}>Watch free classic</ActionLink>
        <ActionLink href={webHref('watchlist')}>Open library</ActionLink>
      </div>
    </section>;
  }
  return <div className="af-empty-state">
    <span className="af-empty-emblem" aria-hidden="true"><Icon name="film" /></span>
    <div className="af-empty-copy">
      <p role="alert">{error}</p>
      <div className="af-actions">
        <button type="button" className="af-button af-secondary" onClick={retry}>Retry</button>
      </div>
    </div>
  </div>;
}

export function MutationStatus({ itemKey, controls, pending = 'Saving…' }: Readonly<{ itemKey: string; controls: LibraryControls; pending?: string }>) {
  if (controls.problems[itemKey]) {
    return <InlineMessage compact className="af-mutation-message">{controls.problems[itemKey]}</InlineMessage>;
  }
  if (!controls.isPending(itemKey)) return null;
  const statusText = controls.completing.includes(itemKey) ? 'Marking aired episodes…' : pending;
  return <output className="af-mutation-message">{statusText}</output>;
}

export function ActionLink({ href, primary = false, children, label }: Readonly<{ href: string; primary?: boolean; children: ReactNode; label?: string }>) {
  return <a className={`af-button ${primary ? 'af-primary' : 'af-secondary'}`} href={href} aria-label={label}>{children}</a>;
}

export function SaveButton({ item, controls, compact = false, size = 'default' }: Readonly<{ item: Title | Comic; controls: LibraryControls; compact?: boolean; size?: 'default' | 'compact' }>) {
  const saved = Boolean(controls.library.saved[item.key]);
  const list = item.type === 'comic' ? 'Reading' : 'Library';
  return <><button type="button" className={compact ? 'af-icon-button af-card-save' : `af-button af-secondary${size === 'compact' ? ' af-control-compact' : ''}`}
    aria-pressed={saved} aria-label={compact ? `${saved ? 'Remove' : 'Add'} ${item.title} ${saved ? 'from' : 'to'} ${list}` : undefined}
    title={compact ? `${saved ? 'Remove from' : 'Add to'} ${list}` : undefined}
    aria-busy={controls.isPending(item.key)} disabled={!controls.ready || controls.isPending(item.key)} onClick={() => void controls.toggleSaved(item)}>
    <Icon name={saved ? 'check' : 'plus'} />{!compact && (saved ? `In ${list}` : list)}
  </button><MutationStatus itemKey={item.key} controls={controls} /></>;
}

export function useOptionalRating<T>(url?: string) {
  const [result, setResult] = useState<{ url: string; value?: T; malId?: number; failed?: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!url) return;
    const task = new AbortController();
    request<{ rating: T | null; malId?: number }>(url, { signal: task.signal })
      .then(({ rating, malId }) => {
        if (!task.signal.aborted) {
          setResult({
            url,
            value: rating ?? undefined,
            malId: Number.isSafeInteger(malId) && (malId ?? 0) > 0 ? malId : undefined,
          });
        }
      })
      .catch(() => { if (!task.signal.aborted) setResult({ url, failed: true }); })
      .finally(() => { if (!task.signal.aborted) setRetrying(false); });
    return () => task.abort();
  }, [url, attempt]);
  const current = result?.url === url ? result : undefined;
  return { value: current?.value, malId: current?.malId, failed: current?.failed, retrying, retry: () => {
    setRetrying(true);
    setAttempt(count => count + 1);
  } };
}

export function RatingProblem({ name, rating }: Readonly<{ name: string; rating: ReturnType<typeof useOptionalRating> }>) {
  if (!rating.failed && !rating.retrying) return null;
  return <output className="af-meta">{rating.retrying ? `Checking ${name}…` : <>
    {name} rating could not load. <button type="button" className="af-text-link" onClick={rating.retry}>Retry {name}</button>
  </>}</output>;
}

const imdbIdPattern = /^tt\d{5,12}$/i;

function externalImdbUrl(imdbId?: string | null): string | undefined {
  if (typeof imdbId !== 'string') return undefined;
  const trimmed = imdbId.trim();
  return imdbIdPattern.test(trimmed) ? `https://www.imdb.com/title/${encodeURIComponent(trimmed)}/` : undefined;
}

function externalMalUrl(malId?: number | null, malType: 'anime' | 'manga' = 'anime'): string | undefined {
  if (typeof malId !== 'number' || !Number.isSafeInteger(malId) || malId < 1) return undefined;
  return `https://myanimelist.net/${malType}/${malId}`;
}

export function Score({
  rating,
  mal,
  ratingStatus,
  malDecimals = 2,
  imdbId,
  malId,
  malType = 'anime',
}: Readonly<{
  rating?: CatalogRating;
  mal?: number;
  ratingStatus?: Title['ratingStatus'];
  malDecimals?: 1 | 2;
  imdbId?: string | null;
  malId?: number | null;
  malType?: 'anime' | 'manga';
}>) {
  const imdbHref = externalImdbUrl(imdbId);
  const malHref = externalMalUrl(malId, malType);
  const imdbTitle = rating?.votes
    ? `${rating.votes.toLocaleString()} IMDb votes${imdbHref ? ' · Open on IMDb' : ''}`
    : (imdbHref ? 'Open on IMDb' : undefined);
  const malTitle = malHref ? 'Open on MyAnimeList' : undefined;
  return <>
    {rating && rating.score > 0 && (
      imdbHref ? (
        <a
          className="af-score af-score-link"
          href={imdbHref}
          target="_blank"
          rel="noopener noreferrer"
          title={imdbTitle}
          aria-label={`IMDb ${rating.score.toFixed(1)} (opens on IMDb in a new tab)`}
        >
          <span aria-hidden="true">★</span> {rating.score.toFixed(1)} <small>IMDb</small>
        </a>
      ) : (
        <span className="af-score" title={imdbTitle}><span aria-hidden="true">★</span> {rating.score.toFixed(1)} <small>IMDb</small></span>
      )
    )}
    {!rating && ratingStatus && ratingStatus !== 'rated' && <span className="af-meta af-rating-empty"
      title={ratingStatus === 'unrated' ? 'No IMDb score is available from the ratings provider yet.' : 'The IMDb ratings provider could not be reached. Try again later.'}>
      {ratingStatus === 'unrated' ? 'IMDb score unavailable' : 'IMDb unavailable'}
    </span>}
    {mal != null && mal > 0 && (
      malHref ? (
        <a
          className="af-score af-score-link"
          href={malHref}
          target="_blank"
          rel="noopener noreferrer"
          title={malTitle}
          aria-label={`MyAnimeList ${mal.toFixed(malDecimals)} (opens on MyAnimeList in a new tab)`}
        >
          <span aria-hidden="true">★</span> {mal.toFixed(malDecimals)} <small>MAL</small>
        </a>
      ) : (
        <span className="af-score"><span aria-hidden="true">★</span> {mal.toFixed(malDecimals)} <small>MAL</small></span>
      )
    )}
  </>;
}

export function ReleaseStatus({ item }: Readonly<{ item: Title }>) {
  const availability = movieAvailability(item);
  if (availability === 'unreleased') {
    const date = formatDate(item.date);
    return <span className="af-card-release">Not yet released{date && <> · <time dateTime={item.date}>{date}</time></>}</span>;
  }
  if (availability === 'theatrical') {
    const digitalDate = item.homeReleaseDate ? formatDate(item.homeReleaseDate) : '';
    return <span className="af-card-release">In theaters{digitalDate && <> · Digital <time dateTime={item.homeReleaseDate!}>{digitalDate}</time></>}</span>;
  }
  return null;
}

export const MediaCard = memo(function MediaCard({ item, controls, href, context, percent, landscape = false, eager, onDismiss, children }: Readonly<{
  item: Title; controls: LibraryControls; href?: string; context?: string; percent?: number; landscape?: boolean; eager?: boolean; onDismiss?: () => void;
  children?: ReactNode;
}>) {
  const mediaTypeLabel = videoKindLabel(item);
  const label = [item.year, landscape ? mediaTypeLabel : item.genre].filter(Boolean).join(' · ');
  const availability = movieAvailability(item);
  const unreleased = availability === 'unreleased';
  const theatrical = availability === 'theatrical';
  const releaseLabel = [item.date ? formatDate(item.date) : 'Release date TBA', mediaTypeLabel].join(' · ');
  const art = landscape ? item.backdrop || item.poster : item.poster;
  const backdrop = landscape ? item.backdrop : undefined;
  const tmdbBackdrop = backdrop?.startsWith('https://image.tmdb.org/t/p/w1280/') ? backdrop : undefined;
  const srcSet = backdrop ? tmdbImageSet(backdrop, [300, 780]) : tmdbImageSet(item.poster, [185, 342, 500]);
  return <article className="af-media-card">
    <a href={href ?? titleHref(item)}>
      <span className={`af-poster ${landscape ? 'af-landscape' : ''} ${landscape && !item.backdrop && item.poster ? 'af-landscape-fallback' : ''}`}>
        {<Artwork fallback={<Icon name="film" />} src={tmdbBackdrop ? tmdbBackdrop.replace('/w1280/', '/w780/') : art} srcSet={srcSet}
          sizes={landscape ? '(max-width: 600px) 70vw, 320px' : '(max-width: 480px) 46vw, (max-width: 760px) 31vw, (max-width: 1040px) 23vw, 220px'}
          alt="" loading={eager ? 'eager' : 'lazy'} decoding="async" />}
        {context && <span className="af-resume-icon"><Icon name="play" /></span>}
        {percent != null && <progress className="af-progress af-card-progress" max={100} value={percent} aria-label={`${item.title} progress`} />}
      </span>
      <strong title={item.title}>{item.title}</strong>
      <span className="af-card-meta">{context || (unreleased ? releaseLabel : label)}</span>
      {!context && <span className="af-card-ratings">
        {unreleased && <span className="af-card-release">Not yet released</span>}
        {theatrical && <span className="af-card-release">In theaters</span>}
        <Score rating={item.rating} mal={item.mal} malDecimals={1} />
      </span>}
    </a>
    {onDismiss ? <button type="button" className="af-icon-button af-card-save af-card-dismiss"
      aria-label={`Remove ${item.title} from Continue Watching`} title="Remove from Continue Watching"
      onClick={onDismiss}><Icon name="close" /></button>
      : !context && <SaveButton item={item} controls={controls} compact />}
    {children}
  </article>;
});

export function Shelf({ title, children, href, hrefLabel = 'View all', actions, landscape = false, contentKey, contentDir, busy = false, status, footer, className = '' }: Readonly<{
  title: string; children: ReactNode; href?: string; hrefLabel?: string; actions?: ReactNode; landscape?: boolean;
  contentKey?: string; contentDir?: 'next' | 'prev'; busy?: boolean; status?: ReactNode; footer?: ReactNode; className?: string;
}>) {
  const rail = useRef<HTMLDivElement>(null);
  const railId = useId();
  const pendingScroll = useRef<number | null>(null);
  const [edges, setEdges] = useState({ previous: false, next: false });
  const childCount = Children.count(children);

  useLayoutEffect(() => {
    const node = rail.current;
    if (!node) {
      pendingScroll.current = null;
      setEdges(current => current.previous || current.next ? { previous: false, next: false } : current);
      return;
    }
    const measure = () => {
      // The rail's focus inset can leave the first snap a few pixels from zero.
      const previous = node.scrollLeft > 4;
      const next = node.scrollWidth - node.clientWidth - node.scrollLeft > 4;
      setEdges(current => current.previous === previous && current.next === next ? current : { previous, next });
    };
    let settleTimer: ReturnType<typeof setTimeout>;
    const settle = () => { pendingScroll.current = null; };
    const onScroll = () => {
      measure();
      if (!('onscrollend' in node)) {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(settle, 150);
      }
    };
    const resize = new ResizeObserver(measure);
    resize.observe(node);
    node.addEventListener('scroll', onScroll, { passive: true });
    node.addEventListener('scrollend', settle);
    pendingScroll.current = null;
    measure();
    return () => {
      clearTimeout(settleTimer);
      resize.disconnect();
      node.removeEventListener('scroll', onScroll);
      node.removeEventListener('scrollend', settle);
    };
  }, [childCount, landscape, contentKey, busy, status]);

  function scroll(direction: number) {
    const node = rail.current;
    if (!node) return;
    const first = node.firstElementChild as HTMLElement | null;
    const next = first?.nextElementSibling as HTMLElement | null;
    const step = first && next ? next.offsetLeft - first.offsetLeft : node.clientWidth;
    const distance = Math.max(1, Math.floor(node.clientWidth / step)) * step;
    const target = Math.max(0, Math.min(node.scrollWidth - node.clientWidth, (pendingScroll.current ?? node.scrollLeft) + direction * distance));
    pendingScroll.current = target;
    node.scrollTo({ left: target, behavior: (document.documentElement.classList.contains('reduce-motion') || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) ? 'instant' : 'smooth' });
  }
  return <section className={`af-section ${className}`.trim()} aria-label={title}>
    <header className="af-section-head">
      <div className="af-section-head-main">
        <h2>{title}</h2>
        {href && <a className="af-text-link af-section-link" href={href}>{hrefLabel} <Icon name="right" /></a>}
      </div>
      {(actions || edges.previous || edges.next) && <div className="af-shelf-controls">
        {actions}
        {(actions || edges.previous || edges.next) && <div className="af-shelf-arrows" data-allow-rapid-click="">
          <button type="button" className="af-icon-button" aria-label={`Scroll ${title} left`} aria-controls={railId} aria-disabled={busy || !edges.previous} onClick={() => { if (!busy && edges.previous) scroll(-1); }}><Icon name="left" /></button>
          <button type="button" className="af-icon-button" aria-label={`Scroll ${title} right`} aria-controls={railId} aria-disabled={busy || !edges.next} onClick={() => { if (!busy && edges.next) scroll(1); }}><Icon name="right" /></button>
        </div>}
      </div>}
    </header>
    {status ? <div id={railId} className="af-shelf-state">{status}</div> : <div key={contentKey} id={railId} className={`af-rail ${landscape ? 'af-wide-rail' : ''}`} data-dir={contentDir} ref={rail}
      tabIndex={0} role="group" aria-label={`${title} titles`}
      aria-busy={busy || undefined} onWheel={() => { pendingScroll.current = null; }} onTouchStart={() => { pendingScroll.current = null; }}
      onPointerDown={() => { pendingScroll.current = null; }} onKeyDown={() => { pendingScroll.current = null; }}>{children}</div>}
    {footer && <div className="af-shelf-footer">{footer}</div>}
  </section>;
}

const pages = [
  ['Movies', 'movies'], ['TV Shows', 'tv'], ['Anime', 'anime'],
  ['Manga', 'comics'], ['For You', 'recommendations'], ['Watch Party', 'party'],
];

const moreDestinations = [
  { href: 'downloads', title: 'Downloads', subtitle: 'Read saved manga chapters offline', icon: 'download' as IconName },
  { href: 'new', title: 'New & Upcoming', subtitle: 'Recent and upcoming premieres', icon: 'clock' as IconName },
  { href: 'insights', title: 'Library insights', subtitle: 'Charts and Year in Review', icon: 'list' as IconName },
  { href: 'tv-remote', title: 'TV & Remote', subtitle: 'Phone remote and screensaver', icon: 'film' as IconName },
  { href: 'remote', title: 'Phone Remote', subtitle: 'Pair your phone as a TV remote', icon: 'play' as IconName },
] as const;

type SearchFilter = '' | 'anime' | 'movie' | 'tv' | 'comic';
const searchFilters: readonly (readonly [SearchFilter, string])[] = [
  ['', 'All'], ['anime', 'Anime'], ['movie', 'Movies'], ['tv', 'TV'], ['comic', 'Manga'],
];

type SearchEntry =
  | { kind: 'video'; key: string; title: string; subtitle: string; href: string; art?: string; mediaType: 'movie' | 'tv'; mediaId: number; rating?: CatalogRating; mal?: number }
  | { kind: 'comic'; key: string; title: string; subtitle: string; href: string; art?: string; malId?: number | null; mal?: number }
  | { kind: 'library'; key: string; title: string; subtitle: string; href: string; art?: string; isComic: boolean }
  | { kind: 'command'; key: string; title: string; subtitle: string; icon: IconName; run: () => void };

const comicFormatNames: Record<string, string> = { manga: 'Manga', manhwa: 'Manhwa', manhua: 'Manhua', comic: 'Comic' };
const recentSearchKey = 'afterframe.recentSearches';

function readRecentSearches(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(recentSearchKey) || '[]');
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 5) : [];
  } catch { return []; }
}

function saveRecentSearch(term: string) {
  const clean = term.trim();
  if (!clean) return;
  try {
    const next = [clean, ...readRecentSearches().filter(item => item.toLowerCase() !== clean.toLowerCase())].slice(0, 5);
    localStorage.setItem(recentSearchKey, JSON.stringify(next));
  } catch { /* Storage optional. */ }
}

type VideoSearchEntry = Extract<SearchEntry, { kind: 'video' }>;
type ComicSearchEntry = Extract<SearchEntry, { kind: 'comic' }>;
type RemoteSearchEntry = VideoSearchEntry | ComicSearchEntry;

function formatSearchSubtitle(kindLabel: string, year?: number | string) {
  return year ? `${kindLabel} · ${year}` : kindLabel;
}

function mapVideoResults(results: Title[]): VideoSearchEntry[] {
  return results.slice(0, 5).map(item => ({
    kind: 'video',
    key: item.key,
    title: item.title,
    subtitle: formatSearchSubtitle(videoKindLabel(item), item.year),
    href: titleHref(item),
    art: item.poster,
    mediaType: item.type,
    mediaId: item.id,
    rating: item.rating,
    mal: item.mal,
  }));
}

function mapComicResults(results: Comic[]): ComicSearchEntry[] {
  return results.slice(0, 3).map(item => ({
    kind: 'comic',
    key: item.key,
    title: item.title,
    subtitle: formatSearchSubtitle(comicFormatNames[item.format || ''] || 'Manga', item.year),
    href: comicDetailsHref(item.id),
    art: comicCover(item.poster, 256),
    malId: item.malId,
    mal: item.mal,
  }));
}

function applyVideoFacts(
  entries: RemoteSearchEntry[],
  facts: Record<string, { rating?: CatalogRating | null; mal?: number | null }>,
): RemoteSearchEntry[] {
  return entries.map(entry => {
    if (entry.kind !== 'video') return entry;
    const info = facts[entry.key];
    return info ? { ...entry, rating: info.rating ?? entry.rating, mal: info.mal ?? entry.mal } : entry;
  });
}

function applyComicRatings(
  entries: RemoteSearchEntry[],
  ratings: Record<string, number>,
): RemoteSearchEntry[] {
  return entries.map(entry => (
    entry.kind === 'comic' && entry.malId && ratings[String(entry.malId)]
      ? { ...entry, mal: ratings[String(entry.malId)] }
      : entry
  ));
}

async function enrichSearchVideoFacts(
  videos: VideoSearchEntry[],
  signal: AbortSignal,
  updateResults: (updater: (current: RemoteSearchEntry[]) => RemoteSearchEntry[]) => void,
) {
  const videoKeys = videos.map(v => `${v.mediaType}:${v.mediaId}`);
  if (!videoKeys.length) return;
  try {
    const { facts } = await request<{ facts: Record<string, { rating?: CatalogRating | null; mal?: number | null }> }>(
      `/api/catalog/facts?titles=${videoKeys.join(',')}`,
      { signal },
    );
    if (!signal.aborted && facts) {
      updateResults(current => applyVideoFacts(current, facts));
    }
  } catch { /* Optional facts enrichment. */ }
}

async function enrichSearchComicRatings(
  comics: ComicSearchEntry[],
  signal: AbortSignal,
  updateResults: (updater: (current: RemoteSearchEntry[]) => RemoteSearchEntry[]) => void,
) {
  const mangaIds = comics.flatMap(c => (c.malId ? [String(c.malId)] : []));
  if (!mangaIds.length) return;
  try {
    const { ratings } = await request<{ ratings: Record<string, number> }>(
      `/api/mal/manga/batch?ids=${mangaIds.join(',')}`,
      { signal },
    );
    if (!signal.aborted && ratings) {
      updateResults(current => applyComicRatings(current, ratings));
    }
  } catch { /* Optional rating enrichment. */ }
}

function Search({ open, close, finalFocus, controls }: Readonly<{ open: boolean; close: () => void; finalFocus: () => HTMLElement | false | null; controls: LibraryControls }>) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<SearchFilter>('');
  const [remoteResults, setRemoteResults] = useState<RemoteSearchEntry[]>([]);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => readRecentSearches());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const openSettings = useSettings();

  useEffect(() => {
    if (open) {
      setRecentSearches(readRecentSearches());
      setSelectedKey(null);
    }
  }, [open]);

  const trimmed = query.trim();
  const needle = trimmed.toLowerCase();

  const quickCommands: Extract<SearchEntry, { kind: 'command' }>[] = [
    { kind: 'command', key: 'cmd-party', title: 'Watch Party', subtitle: 'Create or join a room, then pick what to watch together', icon: 'user', run: () => { navigate('party'); close(); } },
    { kind: 'command', key: 'cmd-watchlist', title: 'Library', subtitle: 'Collection, folders, smart folders, and Pick for Me', icon: 'bookmark', run: () => { navigate('watchlist'); close(); } },
    { kind: 'command', key: 'cmd-insights', title: 'Library insights', subtitle: 'Rating charts, activity, and Year in Review', icon: 'list', run: () => { navigate('insights'); close(); } },
    { kind: 'command', key: 'cmd-downloads', title: 'Downloads', subtitle: 'Read saved manga chapters offline', icon: 'download', run: () => { navigate('downloads'); close(); } },
    { kind: 'command', key: 'cmd-releases', title: 'New & Upcoming', subtitle: 'Recent and upcoming movie, TV, and anime premieres', icon: 'clock', run: () => { navigate('new'); close(); } },
    { kind: 'command', key: 'cmd-tv-remote', title: 'TV & Remote', subtitle: 'Phone remote pairing and screensaver', icon: 'film', run: () => { navigate('tv-remote'); close(); } },
    { kind: 'command', key: 'cmd-remote', title: 'Phone Remote', subtitle: 'Pair your phone to control Afterframe on a TV', icon: 'play', run: () => { navigate('remote'); close(); } },
    { kind: 'command', key: 'cmd-whats-new', title: 'What’s new', subtitle: 'Recent features and release notes', icon: 'grid', run: () => { navigate('whats-new'); close(); } },
    { kind: 'command', key: 'cmd-comics', title: 'Manga', subtitle: 'Browse and read manga, manhwa, and manhua', icon: 'book', run: () => { navigate('comics'); close(); } },
    { kind: 'command', key: 'cmd-settings', title: 'Settings', subtitle: 'Playback, spoilers, auto-cache, interface, and API keys', icon: 'settings', run: () => { close(); openSettings('general', null); } },
    { kind: 'command', key: 'cmd-shortcuts', title: 'Keyboard shortcuts', subtitle: 'View all keyboard shortcuts (?)', icon: 'search', run: () => { close(); window.dispatchEvent(new Event('afterframe-shortcuts')); } },
  ];

  const continueItems: Extract<SearchEntry, { kind: 'library' }>[] = !trimmed ? [
    ...resumeEntries(controls.library).filter(([, entry]) => !filter || videoCategory(entry.item) === filter).slice(0, 2).map(([key, entry]) => ({
      kind: 'library' as const,
      key: `resume-${key}`,
      title: entry.item.title,
      subtitle: entry.episode ? `Continue watching · S${entry.episode.season} E${entry.episode.number}` : 'Continue watching',
      href: resumeHref(entry.item, key, entry.episode),
      art: entry.item.poster,
      isComic: false,
    })),
    ...Object.values(controls.library.reading).filter(() => !filter || filter === 'comic').sort((a, b) => b.updated - a.updated).slice(0, 1).map(entry => ({
      kind: 'library' as const,
      key: `reading-${entry.item.key}`,
      title: entry.item.title,
      subtitle: `Continue reading · ${entry.label} · Page ${entry.page}`,
      href: readerHref(entry.item, entry.chapter, entry.language, entry.listPage, entry.page),
      art: comicCover(entry.item.poster, 256),
      isComic: true,
    })),
  ] : [];

  const libraryMatches: Extract<SearchEntry, { kind: 'library' }>[] = trimmed
    ? Object.values(controls.library.saved)
      .filter(item => item.title.toLowerCase().includes(needle) && (!filter || videoCategory(item) === filter))
      .slice(0, 3)
      .map(item => ({
        kind: 'library',
        key: `lib-${item.key}`,
        title: item.title,
        subtitle: `In Library · ${videoKindLabel(item)}`,
        href: libraryItemHref(item),
        art: item.type === 'comic' ? comicCover(item.poster, 256) : item.poster,
        isComic: item.type === 'comic',
      }))
    : [];

  const matchedCommands = filter ? [] : trimmed
    ? quickCommands.filter(cmd => cmd.title.toLowerCase().includes(needle) || cmd.subtitle.toLowerCase().includes(needle)).slice(0, 2)
    : quickCommands;

  const remoteFiltered = remoteResults.filter(entry => !libraryMatches.some(lib => lib.href === entry.href));
  const groups: { key: string; label: string; entries: SearchEntry[] }[] = (trimmed
    ? [
      { key: 'library', label: 'In your library', entries: libraryMatches },
      { key: 'titles', label: 'Titles', entries: remoteFiltered },
      { key: 'commands', label: 'Commands', entries: matchedCommands },
    ]
    : [
      { key: 'watching', label: 'Continue watching', entries: continueItems.filter(item => !item.isComic) },
      { key: 'reading', label: 'Continue reading', entries: continueItems.filter(item => item.isComic) },
      { key: 'commands', label: 'Commands', entries: matchedCommands },
    ]).filter(group => group.entries.length > 0);
  const results = groups.flatMap(group => group.entries);
  const selected = results.length ? Math.max(0, results.findIndex(item => item.key === selectedKey)) : -1;
  const activeKey = results[selected]?.key;

  useEffect(() => {
    if (!open || !trimmed) return;
    const task = new AbortController();
    const runSearch = async () => {
      try {
        const [videoRes, comicRes] = await Promise.allSettled([
          filter === 'comic' ? Promise.resolve({ results: [] })
            : request<TitleResults>(`/api/search?q=${encodeURIComponent(trimmed)}${filter ? `&type=${filter}` : ''}`, { signal: task.signal }),
          filter && filter !== 'comic' ? Promise.resolve({ results: [] })
            : request<{ results: Comic[] }>(`/api/comics?q=${encodeURIComponent(trimmed)}`, { signal: task.signal }),
        ]);
        if (task.signal.aborted) return;
        const videos = videoRes.status === 'fulfilled'
          ? mapVideoResults(normalizeTitles(videoRes.value.results))
          : [];
        const comics = comicRes.status === 'fulfilled' && Array.isArray(comicRes.value.results)
          ? mapComicResults(comicRes.value.results)
          : [];
        const failure = videoRes.status === 'rejected' && (filter || comicRes.status === 'rejected')
          ? videoRes.reason
          : comicRes.status === 'rejected' && filter === 'comic' ? comicRes.reason : null;
        if (failure) {
          setError(failure instanceof Error ? failure.message : 'Search is temporarily unavailable.');
          return;
        }
        setRemoteResults([...videos, ...comics]);
        enrichSearchVideoFacts(videos, task.signal, setRemoteResults).catch(() => {});
        enrichSearchComicRatings(comics, task.signal, setRemoteResults).catch(() => {});
      } finally {
        if (!task.signal.aborted) setPending(false);
      }
    };
    const timer = setTimeout(() => {
      runSearch().catch(() => {});
    }, 220);
    return () => { clearTimeout(timer); task.abort(); };
  }, [open, trimmed, filter, attempt]);

  function onInput(value: string) {
    setQuery(value);
    if (value.trim() === trimmed) return;
    setPending(Boolean(value.trim()));
    setSelectedKey(null);
    setRemoteResults([]);
    setError('');
  }

  function onFilter(value: SearchFilter) {
    if (value === filter) return;
    setFilter(value);
    setPending(Boolean(trimmed));
    setSelectedKey(null);
    setRemoteResults([]);
    setError('');
    input.current?.focus();
  }

  function openFullSearch() {
    if (!trimmed) return;
    saveRecentSearch(trimmed);
    navigate(searchHref(trimmed, { type: filter }));
    close();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    openFullSearch();
  }

  function activateEntry(entry: SearchEntry) {
    if (trimmed) saveRecentSearch(trimmed);
    if (entry.kind === 'command') {
      entry.run();
      return;
    }
    navigate(entry.href);
    close();
  }

  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const filters = input.current?.closest('form')?.querySelector<HTMLElement>('.af-search-filters button[aria-pressed="true"]');
    if ((event.key === 'ArrowUp' && selected <= 0) || ['BrowserBack', 'GoBack'].includes(event.key) || (event.key === 'Escape' && usesTvInput())) {
      event.preventDefault(); event.stopPropagation(); filters?.focus(); return;
    }
    if (event.key === 'ArrowDown' && (!results.length || selected === results.length - 1)) {
      event.preventDefault();
      (input.current?.closest('form')?.querySelector<HTMLElement>('.af-all-results button') ?? filters)?.focus();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const entry = results[selected];
      if (entry) activateEntry(entry);
      else openFullSearch();
      return;
    }
    if (!results.length || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    setSelectedKey(results[(selected + direction + results.length) % results.length].key);
  }

  useEffect(() => {
    if (!open || selected < 0) return;
    document.getElementById(`af-search-${selected}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, selected, activeKey]);

  let searchStatus = '';
  if (error) searchStatus = error;
  else if (pending) searchStatus = 'Searching…';
  else if (trimmed && !results.length) searchStatus = 'No titles found.';
  else if (!trimmed && filter && !results.length) searchStatus = 'Search for a title to get started.';

  return <Dialog.Portal>
    <Dialog.Backdrop className="af-scrim" />
    <Dialog.Popup className="af-modal af-search-modal" initialFocus={input} finalFocus={finalFocus}>
      <header className="af-section-head af-search-heading"><Dialog.Title>Search<span className="af-search-commands-title"> &amp; Commands</span></Dialog.Title><Dialog.Close className="af-icon-button" aria-label="Close search"><Icon name="close" /></Dialog.Close></header>
      <form onSubmit={submit}>
        <label className="af-search-field"><Icon name="search" /><input ref={input} type="search" name="q" autoComplete="off" spellCheck={false} enterKeyHint="search" placeholder="Search movies, TV, anime, manga…" aria-label="Search movies, TV, anime, and manga" value={query}
          role="combobox" aria-autocomplete="list" aria-expanded={results.length > 0} aria-controls="af-search-results"
          aria-activedescendant={results[selected] ? `af-search-${selected}` : undefined}
          onChange={event => onInput(event.target.value)} onKeyDown={onKey} /></label>
        <div className="af-search-filters" role="group" aria-label="Search type">
          {searchFilters.map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value}
            onClick={() => onFilter(value)}>{label}</button>)}
        </div>
        <div className="af-search-scroll">
        {!trimmed && recentSearches.length > 0 && <div className="af-recent-searches">
          <div className="af-palette-head">
            <span>Recent searches</span>
            <button type="button" className="af-text-link" onClick={() => { try { localStorage.removeItem(recentSearchKey); } catch { /* ignore */ } setRecentSearches([]); input.current?.focus(); }}>Clear</button>
          </div>
          <div className="af-recent-chips">
            {recentSearches.map(term => (
              <button key={term} type="button" className="af-chip-btn" onClick={() => { onInput(term); input.current?.focus(); }}>{term}</button>
            ))}
          </div>
        </div>}
        <output className="af-search-status">{searchStatus}</output>
        {pending && !results.length && <div className="af-search-skeleton" aria-hidden="true">
          {[0, 1, 2].map(index => <div key={index}><span /><div><span /><span /></div></div>)}
        </div>}
        <div role="listbox" id="af-search-results" aria-label="Matching titles and commands" hidden={!results.length}>
          {groups.map(group => <div role="group" aria-labelledby={`af-search-group-${group.key}`} key={group.key}>
            <div className="af-search-group-heading" id={`af-search-group-${group.key}`}>{group.label}</div>
            {group.entries.map(item => {
              const index = results.indexOf(item);
              return item.kind === 'command' ? (
                <button
                  type="button"
                  role="option"
                  aria-selected={index === selected}
                  tabIndex={-1}
                  id={`af-search-${index}`}
                  key={item.key}
                  onClick={() => activateEntry(item)}
                  className="af-search-result af-search-command"
                >
                  <span className="af-result-art af-command-icon"><Icon name={item.icon} /></span>
                  <span className="af-search-result-copy"><strong>{item.title}</strong><span className="af-search-result-meta">{item.subtitle}</span></span>
                  <Icon name="right" />
                </button>
              ) : (
                <a role="option" aria-selected={index === selected} tabIndex={-1} id={`af-search-${index}`}
                  key={item.key} href={item.href} onClick={() => { if (trimmed) { saveRecentSearch(trimmed); } close(); }} className="af-search-result">
                  <span className="af-result-art"><Artwork src={tmdbImageSize(item.art, 'w92')} fallback={<span className="af-result-art-fallback" aria-hidden="true"><Icon name={item.kind === 'comic' || (item.kind === 'library' && item.isComic) ? 'book' : 'film'} /></span>} /></span>
                  <span className="af-search-result-copy"><strong>{item.title}</strong><span className="af-search-result-meta"><span>{item.subtitle}</span>{item.kind !== 'library' && ((item.kind === 'video' && item.rating && item.rating.score > 0) || (item.mal != null && item.mal > 0)) && <><span aria-hidden="true"> · </span><Score rating={item.kind === 'video' ? item.rating : undefined} mal={item.mal} /></>}</span></span>
                  <Icon name="right" />
                </a>
              );
            })}
          </div>)}
        </div>
        </div>
        {trimmed && <div className="af-actions af-all-results">
          <button type="submit" className="af-button af-secondary">See all results</button>
          {error && <button type="button" className="af-text-link" onClick={() => { setError(''); setPending(true); setAttempt(value => value + 1); }}>Retry suggestions</button>}
        </div>}
        <footer className="af-search-footer" aria-hidden="true">
          <span><kbd className="af-kbd">↑</kbd><kbd className="af-kbd">↓</kbd> Navigate</span>
          <span><kbd className="af-kbd">↵</kbd> Open</span>
          <span><kbd className="af-kbd">Esc</kbd> Close</span>
        </footer>
      </form>
      <ModalToastHost />
    </Dialog.Popup>
  </Dialog.Portal>;
}

function NotificationsBell({ controls }: Readonly<{ controls: LibraryControls }>) {
  const [open, setOpen] = useState(false);
  const openSettings = useSettings();
  const { notify } = useToast();
  const entries = Object.entries(controls.library.notifications).sort(([, a], [, b]) => {
    if (a.read !== b.read) return a.read ? 1 : -1;
    return b.created - a.created;
  });
  const unread = entries.filter(([, entry]) => !entry.read).length;

  let popoverContent: ReactNode;
  if (!controls.account) {
    popoverContent = (
      <div className="af-notif-empty">
        <p className="af-meta">Sign in to follow new episodes, season premieres, and manga chapters.</p>
        <AccountButton className="af-button af-primary">Sign in</AccountButton>
      </div>
    );
  } else if (entries.length === 0) {
    popoverContent = <p className="af-meta af-notif-empty">All caught up. Release updates for followed series and manga will appear here.</p>;
  } else {
    popoverContent = (
      <ul className="af-notif-list">
        {entries.slice(0, 6).map(([key, entry]) => {
          const isComic = isComicNotification(entry);
          const href = notificationHref(entry);
          const date = notificationDate(entry.created);
          const itemMutationKey = notificationMutationKey(key);
          return (
            <li key={key} className={`af-notif-item ${entry.read ? '' : 'is-unread'}`}>
              <a
                href={href}
                onClick={() => {
                  if (!entry.read) void controls.markNotification(key);
                  setOpen(false);
                }}
              >
                <strong>
                  {entry.title}
                  {isComic && <span className="af-whats-new-tag is-manga af-notif-kind-tag">Manga</span>}
                </strong>
                <span className="af-meta">{notificationMessage(entry)}</span>
                {date && <time className="af-meta" dateTime={date.iso}>{date.label}</time>}
              </a>
              <div className="af-notif-item-actions">
                {entry.source?.startsWith('https://') && (
                  <a className="af-text-link af-notif-mark" href={entry.source} target="_blank" rel="noopener noreferrer">Source</a>
                )}
                {!entry.read && (
                  <button
                    type="button"
                    className="af-text-link af-notif-mark"
                    aria-label={`Mark notification for ${entry.title} as read`}
                    disabled={!controls.ready || controls.isPending(itemMutationKey)}
                    onClick={() => {
                      void controls.markNotification(key).then(ok => {
                        if (!ok) notify({ message: 'Could not mark notification as read.', tone: 'error' });
                      });
                    }}
                  >
                    Mark read
                  </button>
                )}
              </div>
              <MutationStatus itemKey={itemMutationKey} controls={controls} />
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className="af-icon-button af-notif-trigger"
        aria-label={unread ? `Notifications (${unread} unread)` : 'Notifications'}
        title="Release notifications"
      >
        <Icon name="bell" />
        {unread > 0 && <span className="af-notif-badge" aria-hidden="true">{unread > 9 ? '9+' : unread}</span>}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="af-popover-positioner" side="bottom" align="end" sideOffset={8} collisionPadding={12}>
          <Popover.Popup className="af-popover-popup af-notif-popover">
            <div className="af-popover-head">
              <Popover.Title className="af-popover-title">Notifications</Popover.Title>
              <div className="af-notif-head-actions">
                {unread > 0 && (
                  <button
                    type="button"
                    className="af-text-link af-popover-done"
                    disabled={!controls.ready || controls.isPending('notifications-read-all')}
                    onClick={() => {
                      void controls.markAllNotificationsRead().then(ok => {
                        if (!ok) notify({ message: 'Could not mark all notifications as read.', tone: 'error' });
                      });
                    }}
                  >
                    Mark all read
                  </button>
                )}
                <button
                  type="button"
                  className="af-icon-button af-notif-settings-btn"
                  aria-label="Notification settings"
                  title="Notification settings"
                  onClick={event => {
                    setOpen(false);
                    openSettings('general', event.currentTarget, undefined, 'Notifications');
                  }}
                >
                  <Icon name="settings" size="sm" />
                </button>
                <a className="af-text-link af-popover-done" href={webHref('notifications')} onClick={() => setOpen(false)}>View all</a>
              </div>
            </div>
            <MutationStatus itemKey="notifications-read-all" controls={controls} />
            {popoverContent}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function MoreToolsMenu({ hasNewUpdates }: Readonly<{ hasNewUpdates: boolean }>) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        ref={triggerRef}
        className={`af-icon-button af-whats-new-btn ${hasNewUpdates ? 'has-unread' : ''}`}
        aria-label={hasNewUpdates ? 'More tools and updates (new updates available)' : 'More tools'}
        title="More tools"
      >
        <Icon name="grid" />
        {hasNewUpdates && <span className="af-unread-dot" aria-hidden="true" />}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={8} collisionPadding={12} className="af-popover-positioner">
          <Popover.Popup className="af-popover-popup af-more-popover" aria-label="More tools and views">
            <nav className="af-more-menu-list" aria-label="Additional views">
              {moreDestinations.map(dest => (
                <a
                  key={dest.href}
                  href={webHref(dest.href)}
                  className="af-more-menu-item"
                  onClick={() => setOpen(false)}
                >
                  <Icon name={dest.icon} size="sm" />
                  <span className="af-more-menu-copy">
                    <strong>{dest.title}</strong>
                    <small>{dest.subtitle}</small>
                  </span>
                </a>
              ))}
              <button
                type="button"
                className="af-more-menu-item af-more-menu-divider"
                onClick={() => {
                  setOpen(false);
                  window.dispatchEvent(new CustomEvent('afterframe-open-whats-new', { detail: triggerRef.current }));
                }}
              >
                <Icon name="more" size="sm" />
                <span className="af-more-menu-copy">
                  <strong>What’s new{hasNewUpdates ? ' · Updated' : ''}</strong>
                  <small>Recent features and changelog</small>
                </span>
              </button>
            </nav>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function Header({ controls, route }: Readonly<{ controls: LibraryControls; route: string }>) {
  const [search, setSearch] = useState(false);
  const [browse, setBrowse] = useState(false);
  const [hasNewUpdates, setHasNewUpdates] = useState(() => hasUnseenWhatsNew());
  const [titleSection, setTitleSection] = useState<string>('');
  const navRef = useRef<HTMLElement>(null);
  const [pill, setPill] = useState<{ x: number; width: number; ready: boolean; animate: boolean }>({ x: 0, width: 0, ready: false, animate: false });
  const hadPillRef = useRef(false);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const searchReturn = useRef<HTMLElement | null>(null);
  const searchNavigated = useRef(false);
  const browseTrigger = useRef<HTMLButtonElement>(null);
  const browseOpeningSettings = useRef(false);
  const openSettings = useSettings();
  const path = route.split('?')[0];
  useEffect(() => {
    setTitleSection('');
    const onSection = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (typeof detail === 'string') setTitleSection(detail);
    };
    window.addEventListener('afterframe-section', onSection);
    return () => window.removeEventListener('afterframe-section', onSection);
  }, [path]);
  const isNavCurrent = (link: string) => {
    if (path === link) return true;
    if (titleSection) return link === titleSection;
    return (link === 'movies' && path.startsWith('movie/'))
      || (link === 'tv' && path.startsWith('tv/'))
      || (link === 'comics' && (path === 'manga' || path.startsWith('comic/')))
      || (link === 'party' && path.startsWith('party/'));
  };
  const isHome = path === 'home' || path === 'main';
  const activeNavKey = isHome ? 'home' : (pages.find(([, link]) => isNavCurrent(link))?.[1] ?? '');

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const measure = () => {
      const active = nav.querySelector<HTMLAnchorElement>('a[aria-current="page"]');
      if (!active || active.offsetWidth === 0) {
        hadPillRef.current = false;
        setPill(prev => prev.ready ? { ...prev, ready: false } : prev);
        return;
      }
      const x = active.offsetLeft;
      const width = active.offsetWidth;
      const animate = hadPillRef.current;
      hadPillRef.current = true;
      setPill(prev => prev.x === x && prev.width === width && prev.ready && prev.animate === animate
        ? prev : { x, width, ready: true, animate });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [activeNavKey]);
  const singleKeyEnabled = controls.library.preferences.singleKeyShortcuts !== false;
  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable=true]')) return;
      const isCmdK = event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey);
      const isSlash = singleKeyEnabled && event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey;
      if (isCmdK || isSlash) {
        event.preventDefault();
        if (search || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        const current = document.activeElement;
        searchReturn.current = current instanceof HTMLElement && current !== document.body ? current : searchTrigger.current;
        searchNavigated.current = false;
        setSearch(true);
      }
    };
    window.addEventListener('keydown', shortcut);
    const openSearchEvent = () => {
      searchReturn.current = searchTrigger.current;
      searchNavigated.current = false;
      setSearch(true);
    };
    const openBrowseEvent = () => {
      browseOpeningSettings.current = false;
      setBrowse(true);
    };
    window.addEventListener('afterframe-open-search', openSearchEvent);
    window.addEventListener('afterframe-open-browse', openBrowseEvent);
    const onSeenWhatsNew = () => setHasNewUpdates(hasUnseenWhatsNew());
    window.addEventListener('afterframe-whats-new-seen', onSeenWhatsNew);
    return () => {
      window.removeEventListener('keydown', shortcut);
      window.removeEventListener('afterframe-open-search', openSearchEvent);
      window.removeEventListener('afterframe-open-browse', openBrowseEvent);
      window.removeEventListener('afterframe-whats-new-seen', onSeenWhatsNew);
    };
  }, [search, singleKeyEnabled]);
  const isLibraryActive = ['watchlist', 'watched', 'insights', 'ratings', 'reading', 'downloads', 'history', 'notifications'].includes(path);
  const accountName = accountDisplayName(controls.account);
  const avatarInitial = accountInitial(controls.account);
  const avatarColor = controls.account?.avatarColor || 'ember';
  const resolveSearchFinalFocus = () => {
    if (searchNavigated.current) return false;
    return searchReturn.current?.isConnected ? searchReturn.current : searchTrigger.current;
  };
  return <header className="af-header">
    <a className="af-brand" href={webHref('home')}><img src="/art/favicon.svg" width={25} height={25} alt="" />afterframe</a>
    <nav ref={navRef} className={`af-nav ${pill.ready ? 'has-indicator' : ''}`} aria-label="Main navigation">
      {pill.ready && <span
        className={`af-nav-indicator ${pill.animate ? 'is-animated' : ''}`}
        style={{ transform: `translateX(${pill.x}px)`, width: `${pill.width}px` }}
        aria-hidden="true"
      />}
      <a href={webHref('home')} aria-current={isHome ? 'page' : undefined}>Home</a>
      {pages.map(([label, link]) => <a href={webHref(link)} key={link} aria-current={isNavCurrent(link) ? 'page' : undefined}>{label}</a>)}
    </nav>
    <div className="af-tools">
      <Dialog.Root open={search} onOpenChange={open => {
        if (open) { searchReturn.current = searchTrigger.current; searchNavigated.current = false; }
        setSearch(open);
      }}>
        <Dialog.Trigger ref={searchTrigger} className="af-icon-button af-search-trigger" aria-label="Search" aria-keyshortcuts="/ Control+K Meta+K" title="Search (/ or Ctrl/Command + K)"><Icon name="search" /><span>Search</span></Dialog.Trigger>
        <Search open={search} controls={controls} close={() => { searchNavigated.current = true; setSearch(false); }}
          finalFocus={resolveSearchFinalFocus} />
      </Dialog.Root>
      <a
        className="af-icon-button af-header-library-link"
        href={webHref('watchlist')}
        aria-label="Library"
        aria-current={isLibraryActive ? 'page' : undefined}
      >
        <Icon name="bookmark" /><span>Library</span>
      </a>
      <span className="af-tools-divider" aria-hidden="true" />
      <div className="af-tool-icons">
        <MoreToolsMenu hasNewUpdates={hasNewUpdates} />
        <NotificationsBell controls={controls} />
        <button type="button" className="af-icon-button af-settings" aria-label="Settings" aria-haspopup="dialog" title="Settings"
          onClick={event => openSettings('general', event.currentTarget)}><Icon name="settings" /></button>
      </div>
      <AccountButton className={`af-account ${accountName ? 'is-signed-in' : ''}`}>
        {accountName ? <>
          <span className="af-account-avatar" data-avatar-color={avatarColor} aria-hidden="true">{avatarInitial}</span>
          <span className="af-account-name">{accountName}</span>
        </> : 'Sign in'}
      </AccountButton>
      <Dialog.Root open={browse} onOpenChange={open => { if (open) { browseOpeningSettings.current = false; } setBrowse(open); }}>
        <Dialog.Trigger ref={browseTrigger} className="af-icon-button af-menu-trigger" aria-label="Browse"><Icon name="menu" /></Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Backdrop className="af-scrim" />
          <Dialog.Popup className="af-modal af-menu" finalFocus={() => browseOpeningSettings.current ? false : browseTrigger.current}>
            <div className="af-sheet-handle af-menu-handle" aria-hidden="true" />
            <header className="af-section-head"><Dialog.Title>Browse</Dialog.Title><Dialog.Close className="af-icon-button" aria-label="Close navigation"><Icon name="close" /></Dialog.Close></header>
            <nav aria-label="Browse menu">
              <div className="af-menu-group">
                <button type="button" className="af-menu-search-btn" aria-haspopup="dialog" onClick={() => {
                  browseOpeningSettings.current = true;
                  searchReturn.current = browseTrigger.current;
                  searchNavigated.current = false;
                  setBrowse(false);
                  setSearch(true);
                }}>Search</button>
                {pages.map(([label, destination]) => <a href={webHref(destination)} onClick={() => setBrowse(false)} key={destination} aria-current={path === destination ? 'page' : undefined}>{label}</a>)}
              </div>
              <div className="af-menu-group af-menu-group-tools">
                {moreDestinations.map(dest => <a href={webHref(dest.href)} onClick={() => setBrowse(false)} key={dest.href}>{dest.title}</a>)}
                <button type="button" aria-haspopup="dialog" onClick={() => {
                  browseOpeningSettings.current = true;
                  setBrowse(false);
                  window.dispatchEvent(new CustomEvent('afterframe-open-whats-new', { detail: browseTrigger.current }));
                }}>
                  What’s new{hasNewUpdates ? ' · New' : ''}
                </button>
                <button type="button" aria-haspopup="dialog" onClick={() => {
                  browseOpeningSettings.current = true;
                  setBrowse(false);
                  openSettings('general', browseTrigger.current);
                }}>Settings</button>
              </div>
            </nav>
            <ModalToastHost />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  </header>;
}

export function MobileNav({ route }: Readonly<{ route: string }>) {
  const path = route.split('?')[0];
  const isHome = path === 'home' || path === 'main';
  const isBrowse = ['movies', 'tv', 'anime', 'new', 'recommendations'].includes(path) || path.startsWith('movie/') || path.startsWith('tv/');
  const isComics = path === 'comics' || path === 'manga' || path.startsWith('comic/');
  const isLibrary = ['watchlist', 'watched', 'insights', 'ratings', 'reading', 'downloads', 'history', 'notifications'].includes(path);
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    setHidden(false);
    if (typeof window.matchMedia === 'function' && !window.matchMedia('(max-width: 45rem)').matches) return;
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      const delta = y - lastY;
      const nearBottom = y + window.innerHeight >= document.documentElement.scrollHeight - 64;
      if (y <= 32 || nearBottom) setHidden(false);
      else if (delta > 10 && y > 64) setHidden(true);
      else if (delta < -8) setHidden(false);
      lastY = y;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [path]);

  return <nav className={`af-mobile-nav ${hidden ? 'is-scroll-hidden' : ''}`} aria-label="Mobile navigation">
    <a href={webHref('home')} aria-current={isHome ? 'page' : undefined}>
      <Icon name="home" /><span>Home</span>
    </a>
    <button type="button" aria-haspopup="dialog" className={isBrowse ? 'is-active' : undefined} onClick={() => window.dispatchEvent(new Event('afterframe-open-browse'))}>
      <Icon name="film" /><span>Browse</span>
    </button>
    <a href={webHref('comics')} aria-current={isComics ? 'page' : undefined}>
      <Icon name="book" /><span>Manga</span>
    </a>
    <button type="button" onClick={() => window.dispatchEvent(new Event('afterframe-open-search'))}>
      <Icon name="search" /><span>Search</span>
    </button>
    <a href={webHref('watchlist')} aria-current={isLibrary ? 'page' : undefined}>
      <Icon name="bookmark" /><span>Library</span>
    </a>
  </nav>;
}
