import { useEffect, useMemo, useRef, useState } from 'react';
import { isMoviePlayable, navigate, playHref, post, request, RequestError, titleHref, webHref, type Title } from './catalog';
import { PageHeading } from './DirectoryChrome';
import { Artwork, Icon } from './components';
import { effectiveWatchStatus, savedRating, type Library, type LibraryControls, type SavedTitle } from './library';
import { useToast } from './Toast';
import { activateTvInput, recordTvInput, usesTvInput } from './tv-input';

const SCREENSAVER_MINS_KEY = 'afterframe.screensaverMinutes';
const TV_PAIR_SESSION_KEY = 'afterframe.tvPair';

export interface ActiveTvPair {
  code: string;
  tvToken: string;
}

export function readScreensaverMinutes(): number {
  try {
    const val = Number(localStorage.getItem(SCREENSAVER_MINS_KEY));
    return val === 0 || val === 2 || val === 5 || val === 10 ? val : 5;
  } catch {
    return 5;
  }
}

export function writeScreensaverMinutes(minutes: number): void {
  try { localStorage.setItem(SCREENSAVER_MINS_KEY, String(minutes)); } catch { /* ignore */ }
}

export function readActiveTvPair(): ActiveTvPair | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem(TV_PAIR_SESSION_KEY) || 'null');
    if (raw && typeof raw.code === 'string' && typeof raw.tvToken === 'string') return raw as ActiveTvPair;
  } catch { /* ignore */ }
  return null;
}

export function writeActiveTvPair(pair: ActiveTvPair | null): void {
  try {
    if (pair) sessionStorage.setItem(TV_PAIR_SESSION_KEY, JSON.stringify(pair));
    else sessionStorage.removeItem(TV_PAIR_SESSION_KEY);
  } catch { /* ignore */ }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('afterframe-tv-pair-change', { detail: pair }));
  }
}

export type SpatialDirection = 'up' | 'down' | 'left' | 'right';

export interface TvFocusInfo {
  label: string;
  kind: string;
}

export interface TvScreenItem {
  label: string;
  kind: string;
  href: string;
}

const TV_FOCUS_CLASS = 'af-tv-focused';

export function describeFocusedElement(element: HTMLElement | null): TvFocusInfo {
  if (!element || element === document.body || element === document.documentElement) {
    return { label: '', kind: '' };
  }
  const clean = (raw: string | null | undefined) => (raw || '').replace(/\s+/g, ' ').trim().slice(0, 72);
  const card = element.closest('.af-media-card, .af-up-next-card, .af-lib-card, .af-collection-part, .af-lineup-row, .af-relation-card');
  if (card) {
    const title = clean(card.querySelector('strong')?.textContent) || clean(element.getAttribute('aria-label')) || clean(element.textContent);
    return { label: title || 'Title', kind: 'Title' };
  }
  const episode = element.closest('.af-episode');
  if (episode) {
    const code = clean(episode.querySelector('.af-ep-code')?.textContent);
    const title = clean(episode.querySelector('.af-episode-title')?.textContent);
    const label = [code, title].filter(Boolean).join(' · ') || clean(element.textContent);
    return { label: label || 'Episode', kind: 'Episode' };
  }
  const label = clean(element.getAttribute('aria-label')) || clean(element.getAttribute('title')) || clean(element.textContent);
  if (element.closest('.af-header, .af-nav')) return { label: label || 'Navigation', kind: 'Navigation' };
  if (element.closest('.af-filters, .af-route-tabs, .af-season-tabs')) return { label: label || 'Filter', kind: 'Filter' };
  if (element.tagName === 'BUTTON') return { label: label || 'Button', kind: 'Button' };
  if (element.tagName === 'A') return { label: label || 'Link', kind: 'Link' };
  return { label: label || 'Control', kind: 'Control' };
}

export function clearTvFocusHighlight(): void {
  if (typeof document === 'undefined') return;
  for (const node of document.querySelectorAll(`.${TV_FOCUS_CLASS}`)) {
    node.classList.remove(TV_FOCUS_CLASS);
  }
}

export function applyTvFocus(element: HTMLElement | null): TvFocusInfo {
  if (!element) return { label: '', kind: '' };
  element.focus({ preventScroll: true });
  if (document.activeElement !== element) return { label: '', kind: '' };
  clearTvFocusHighlight();
  element.classList.add(TV_FOCUS_CLASS);
  const reduced = document.documentElement.classList.contains('reduce-motion')
    || (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const inOverlay = element.closest('[role="dialog"], [role="listbox"], details[open]');
  element.scrollIntoView?.({ block: inOverlay ? 'nearest' : 'center', inline: 'nearest', behavior: reduced || inOverlay ? 'instant' : 'smooth' });
  const info = describeFocusedElement(element);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<TvFocusInfo>('afterframe-tv-focus-change', { detail: info }));
  }
  return info;
}

const EXCLUDED_TV_SELECTORS = [
  '.af-skip',
  '.af-card-save',
  '.af-card-dismiss',
  '.af-eye',
  '.af-shelf-arrows button',
  '.af-feature-indicators *',
  '.af-results-bar a',
  '.af-episode-watch-btn',
].join(', ');

export function collectSpatialCandidates(): HTMLElement[] {
  const overlays = [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], [role="listbox"]:not(#af-search-results), .af-popover-popup[data-open], details.af-player-menu[open]')];
  const modal = overlays.reverse().find(el => !el.closest('[aria-hidden="true"], [inert]') && el.getClientRects().length > 0);
  const root: Document | HTMLElement = modal ?? document;
  const selector = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), textarea:not(:disabled), select:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';
  const filtered = [...root.querySelectorAll<HTMLElement>(selector)].filter(el => {
    if (el.getClientRects().length === 0) return false;
    if (el.matches('.af-rail, .af-up-next-rail')) return false;
    for (let ancestor = el.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor.matches('details:not([open])') && !ancestor.querySelector(':scope > summary')?.contains(el)) return false;
    }
    if (el.matches(EXCLUDED_TV_SELECTORS)) return false;
    if (el.closest('[aria-hidden="true"], [inert]')) return false;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 20 && rect.height >= 20;
  });

  // Deduplicate cards/episodes that contain multiple inner interactive links so each card is 1 focus stop.
  const seenContainers = new Set<Element>();
  return filtered.filter(el => {
    const container = el.closest('.af-media-card, .af-up-next-card, .af-lib-card, .af-collection-part, .af-relation-card, .af-episode');
    if (!container) return true;
    const play = filtered.find(candidate => container.contains(candidate) && candidate.matches('a[href*="/play"], a.af-up-next-play, .af-primary'));
    if (play && el !== play) return false;
    if (seenContainers.has(container)) return false;
    seenContainers.add(container);
    return true;
  });
}

export function collectTvScreenItems(): TvScreenItem[] {
  if (typeof document === 'undefined') return [];
  const candidates = collectSpatialCandidates();
  const items: TvScreenItem[] = [];
  const seenHref = new Set<string>();
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;

  // Prefer primary content items (titles, episodes, play actions) over chrome/back links
  const isContentEl = (el: HTMLElement) => Boolean(
    el.closest('.af-media-card, .af-up-next-card, .af-lib-card, .af-collection-part, .af-relation-card, .af-episode, .af-hero-actions, .af-detail-actions'),
  );
  const contentOnly = candidates.filter(isContentEl);
  const pool = contentOnly.length > 0 ? contentOnly : candidates;

  const prioritized = [...pool].sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    const aVis = ra.bottom > 0 && ra.top < vh * 1.4 ? 0 : 1;
    const bVis = rb.bottom > 0 && rb.top < vh * 1.4 ? 0 : 1;
    if (aVis !== bVis) return aVis - bVis;
    return ra.top - rb.top || ra.left - rb.left;
  });

  for (const el of prioritized) {
    if (items.length >= 12) break;
    const anchor = el.tagName === 'A' ? (el as HTMLAnchorElement) : el.querySelector<HTMLAnchorElement>('a[href]');
    const rawHref = anchor?.getAttribute('href') || '';
    if (!rawHref.startsWith('/')) continue;
    if (seenHref.has(rawHref)) continue;
    const info = describeFocusedElement(el);
    if (!info.label) continue;
    seenHref.add(rawHref);
    items.push({ label: info.label, kind: info.kind || 'Title', href: rawHref });
  }
  return items;
}

function pickInitialFocusTarget(candidates: readonly HTMLElement[]): HTMLElement | null {
  if (!candidates.length) return null;
  const playerAction = candidates.find(el => el.matches('.af-player-play-btn, .af-mobile-touch-play'));
  if (playerAction) return playerAction;
  // Prioritize primary hero CTA or first visible content card/episode
  const inViewport = (el: HTMLElement) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth; };
  const primaryHero = candidates.find(el => inViewport(el) && el.closest('.af-hero, .af-detail-actions') && el.classList.contains('af-primary'));
  if (primaryHero) return primaryHero;
  const content = candidates.find(el => inViewport(el) && el.closest('main .af-media-card, main .af-up-next-card, main .af-lib-card, main .af-episode'));
  if (content) return content;
  const mainAction = candidates.find(el => inViewport(el) && el.closest('main') && el.classList.contains('af-primary'));
  if (mainAction) return mainAction;
  const visible = candidates.find(el => {
    const rect = el.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < window.innerHeight;
  });
  return visible ?? candidates[0];
}

export function findSpatialTarget(
  currentRect: { left: number; top: number; width: number; height: number },
  candidates: readonly { element: HTMLElement; rect: { left: number; top: number; width: number; height: number } }[],
  direction: SpatialDirection,
): HTMLElement | null {
  const cx = currentRect.left + currentRect.width / 2;
  const cy = currentRect.top + currentRect.height / 2;
  const isHorizontal = direction === 'left' || direction === 'right';
  const rowTolerance = Math.max(64, currentRect.height * 0.72);
  let bestStrict: { el: HTMLElement; score: number } | null = null;
  let bestFallback: { el: HTMLElement; score: number } | null = null;

  for (const { element, rect } of candidates) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    const tx = rect.left + rect.width / 2;
    const ty = rect.top + rect.height / 2;
    const dx = tx - cx;
    const dy = ty - cy;

    let primary = 0;
    let secondary = 0;
    if (direction === 'right') { if (dx <= 12) continue; primary = dx; secondary = Math.abs(dy); }
    else if (direction === 'left') { if (dx >= -12) continue; primary = -dx; secondary = Math.abs(dy); }
    else if (direction === 'down') { if (dy <= 24) continue; primary = dy; secondary = Math.abs(dx); }
    else { if (dy >= -24) continue; primary = -dy; secondary = Math.abs(dx); }

    if (isHorizontal) {
      // Strictly stay in the same horizontal row so Left/Right never jumps diagonally across shelves
      if (secondary <= rowTolerance) {
        const score = primary + secondary * 3.5;
        if (!bestStrict || score < bestStrict.score) bestStrict = { el: element, score };
      }
    } else {
      // Strongly prefer the closest vertical band so Down/Up steps shelf by shelf instead of skipping rows
      const score = primary * 3.2 + secondary * 0.5;
      if (!bestStrict || score < bestStrict.score) bestStrict = { el: element, score };
      if (!bestFallback || score < bestFallback.score) bestFallback = { el: element, score };
    }
  }
  return bestStrict?.el ?? bestFallback?.el ?? null;
}

export function moveSpatialFocus(direction: SpatialDirection): boolean {
  const all = collectSpatialCandidates();
  if (!all.length) return false;
  const highlighted = document.querySelector<HTMLElement>(`.${TV_FOCUS_CLASS}`);
  const active = document.activeElement instanceof HTMLElement && all.includes(document.activeElement)
    ? document.activeElement
    : (document.activeElement === document.body && highlighted && all.includes(highlighted) ? highlighted : null);

  if (!active) {
    const initial = pickInitialFocusTarget(all);
    if (!initial) return false;
    applyTvFocus(initial);
    return true;
  }

  if (direction === 'down' && active.closest('header.af-header')) {
    const initial = pickInitialFocusTarget(all.filter(el => el.closest('main')));
    if (initial) {
      applyTvFocus(initial);
      return true;
    }
  }

  // Cross content shelves as regions; auxiliary headings and carousel arrows
  // must not steal Down from the hero or the cards in the preceding shelf.
  if (direction === 'up' || direction === 'down') {
    const regionSelector = '.af-hero, .af-section';
    const region = active.closest(regionSelector);
    if (region) {
      const regions = [...document.querySelectorAll<HTMLElement>(regionSelector)].filter(el => (el.matches('.af-hero') || el.querySelector('.af-rail, .af-up-next-rail')) && !el.closest('[aria-hidden="true"], [inert]') && all.some(candidate => el.contains(candidate)));
      const index = regions.indexOf(region as HTMLElement);
      const next = regions[index + (direction === 'down' ? 1 : -1)];
      if (next) {
        const content = all.filter(el => next.contains(el) && el.closest('.af-media-card, .af-up-next-card, .af-lib-card, .af-hero-actions, .af-hero .af-actions'));
        const x = active.getBoundingClientRect().left;
        const target = content.sort((a, b) => Math.abs(a.getBoundingClientRect().left - x) - Math.abs(b.getBoundingClientRect().left - x))[0];
        if (target) { applyTvFocus(target); return true; }
      }
    }
  }

  // Inside horizontal rails/action rows, Left/Right steps cleanly through siblings in DOM order
  if (direction === 'left' || direction === 'right') {
    const rail = active.closest('.af-rail, .af-up-next-rail, .af-hero-actions, .af-hero .af-actions, .af-detail-actions, .af-filters, .af-route-tabs');
    if (rail) {
      const inRail = all.filter(el => rail.contains(el));
      const idx = inRail.indexOf(active);
      if (idx >= 0) {
        const nextIdx = direction === 'right' ? idx + 1 : idx - 1;
        if (nextIdx >= 0 && nextIdx < inRail.length) {
          applyTvFocus(inRail[nextIdx]);
          return true;
        }
        // At rail edge, don't jump diagonally to another shelf
        return false;
      }
    }
  }

  const currentRect = active.getBoundingClientRect();
  const candidates = all.filter(el => el !== active).map(element => ({ element, rect: element.getBoundingClientRect() }));
  const next = findSpatialTarget(currentRect, candidates, direction);
  if (next) {
    applyTvFocus(next);
    return true;
  }

  // If no candidate found vertically, scroll gently so off-screen rows come into view.
  if (direction === 'down' || direction === 'up') {
    window.scrollBy({ top: direction === 'down' ? Math.round(window.innerHeight * 0.55) : -Math.round(window.innerHeight * 0.55), behavior: 'smooth' });
  }
  return false;
}

export function pickScreensaverSlides(library: Library): (SavedTitle & Title)[] {
  const videos = Object.values(library.saved).filter((item): item is SavedTitle & Title => item.type !== 'comic');
  const curated = videos.filter(item => {
    const score = savedRating(library.ratings[item.key]);
    const status = effectiveWatchStatus(item, library);
    return score >= 9 || status === 'planned' || status === 'watching';
  });
  const pool = curated.length ? curated : videos;
  return pool.filter(item => Boolean(item.backdrop || item.poster)).slice(0, 12);
}

export function AmbientScreensaver({
  slides,
  onDismiss,
}: Readonly<{
  slides: readonly (SavedTitle & Title)[];
  onDismiss: () => void;
}>) {
  const [index, setIndex] = useState(0);
  const indexRef = useRef(index);
  indexRef.current = index;
  const [clock, setClock] = useState(() => new Date());

  useEffect(() => {
    const slideTimer = window.setInterval(() => {
      setIndex(i => (slides.length ? (i + 1) % slides.length : 0));
    }, 10_000);
    const clockTimer = window.setInterval(() => setClock(new Date()), 30_000);
    const onKey = (event: KeyboardEvent) => {
      const activeSlide = slides[indexRef.current];
      if (event.key === 'Enter' && activeSlide) {
        event.preventDefault();
        onDismiss();
        const unplayableMovie = activeSlide.type === 'movie' && !isMoviePlayable(activeSlide);
        navigate(unplayableMovie ? titleHref(activeSlide) : (activeSlide.type === 'tv' ? playHref(activeSlide, { season: 1, number: 1 }) : playHref(activeSlide)));
        return;
      }
      onDismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearInterval(slideTimer);
      clearInterval(clockTimer);
      window.removeEventListener('keydown', onKey);
    };
  }, [slides, onDismiss]);

  const current = slides[index];
  const timeText = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(clock);

  return (
    <div className="af-screensaver" role="dialog" aria-modal="true" aria-label="TV Cinema Ambient Screensaver" onClick={onDismiss}>
      {current?.backdrop && <img className="af-screensaver-bg" src={current.backdrop} alt="" />}
      <div className="af-screensaver-scrim" />
      <div className="af-screensaver-clock af-tabular">{timeText}</div>
      <div className="af-screensaver-caption" onClick={e => e.stopPropagation()}>
        <span className="af-entity-kicker">Afterframe Cinema Ambient</span>
        {current ? (
          <>
            <h2>{current.title}</h2>
            <p className="af-meta">
              {[current.year, current.genre, current.rating?.score ? `IMDb ${current.rating.score.toFixed(1)}` : ''].filter(Boolean).join(' · ')}
            </p>
            <div className="af-actions">
              <a
                className="af-button af-primary"
                href={current.type === 'movie' && !isMoviePlayable(current)
                  ? titleHref(current)
                  : (current.type === 'tv' ? playHref(current, { season: 1, number: 1 }) : playHref(current))}
                onClick={onDismiss}
              >
                <Icon name={current.type === 'movie' && !isMoviePlayable(current) ? 'right' : 'play'} size="sm" />
                <span>{current.type === 'movie' && !isMoviePlayable(current) ? 'Press Enter for Details' : 'Press Enter to Watch'}</span>
              </a>
              <button type="button" className="af-button af-secondary" onClick={onDismiss}>
                Dismiss
              </button>
            </div>
          </>
        ) : (
          <>
            <h2>Your cinema awaits</h2>
            <p className="af-meta">Save titles to Plan to Watch or rate favorites to showcase them here.</p>
            <button type="button" className="af-button af-secondary" onClick={onDismiss}>Dismiss</button>
          </>
        )}
      </div>
    </div>
  );
}

export function TvControlsHost({ library, isPlayer, isReader = false }: Readonly<{ library: Library; isPlayer: boolean; isReader?: boolean }>) {
  const [activePair, setActivePair] = useState<ActiveTvPair | null>(readActiveTvPair);
  const [screensaverOpen, setScreensaverOpen] = useState(false);
  const [tvHud, setTvHud] = useState<{ label: string; kind: string } | null>(null);
  const idleTimerRef = useRef<number | undefined>(undefined);
  const hudTimerRef = useRef<number | undefined>(undefined);
  const stateRef = useRef({
    path: typeof window !== 'undefined' ? window.location.pathname : '/',
    title: 'Afterframe TV',
    mediaKey: '',
    paused: true,
    isPlaying: isPlayer,
    focusedLabel: '',
    focusedKind: '',
    screenItems: [] as TvScreenItem[],
  });
  stateRef.current.isPlaying = isPlayer;

  const flashHud = (label: string, kind: string) => {
    if (!label) return;
    setTvHud({ label, kind });
    window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => setTvHud(null), 3000);
  };

  useEffect(() => {
    const onPairChange = (event: Event) => setActivePair((event as CustomEvent<ActiveTvPair | null>).detail ?? null);
    const onPreview = () => setScreensaverOpen(true);
    const onPointerDown = () => { clearTvFocusHighlight(); delete document.documentElement.dataset.tvInput; };
    window.addEventListener('afterframe-tv-pair-change', onPairChange);
    window.addEventListener('afterframe-preview-screensaver', onPreview);
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    return () => {
      window.removeEventListener('afterframe-tv-pair-change', onPairChange);
      window.removeEventListener('afterframe-preview-screensaver', onPreview);
      window.removeEventListener('pointerdown', onPointerDown);
      window.clearTimeout(hudTimerRef.current);
    };
  }, []);

  // Keep the paired phone connected across routes.
  useEffect(() => {
    if (!activePair?.code || typeof EventSource === 'undefined') return;
    const source = new EventSource(`/api/pair/${activePair.code}/events`);
    source.onerror = () => {
      void request(`/api/pair/${activePair.code}`).catch(err => {
        if (err instanceof RequestError && err.status === 404) {
          source.close();
          writeActiveTvPair(null);
          flashHud('TV pairing expired — reconnect in TV & Remote', 'Remote');
        }
      });
    };
    source.addEventListener('command', event => {
      try {
        const cmd = JSON.parse((event as MessageEvent).data) as { type: string; action?: string; href?: string };
        activateTvInput();
        setScreensaverOpen(false);
        window.dispatchEvent(new CustomEvent('afterframe-tv-remote-activity', { detail: cmd }));
        if (cmd.type === 'pair') {
          flashHud('Phone remote connected', 'Remote');
          const initial = pickInitialFocusTarget(collectSpatialCandidates());
          if (initial && !isPlayer) applyTvFocus(initial);
          return;
        }
        if (cmd.type === 'navigate' && typeof cmd.href === 'string' && cmd.href.startsWith('/') && !cmd.href.startsWith('//') && !cmd.href.includes('\\')) {
          navigate(cmd.href);
          flashHud('Opening on TV…', 'Navigation');
        } else if (cmd.type === 'home') {
          navigate('home');
          flashHud('Home', 'Navigation');
        } else if (cmd.type === 'back') {
          window.history.back();
          flashHud('Back', 'Navigation');
        } else if (cmd.type === 'scroll' && cmd.action) {
          window.scrollBy({ top: cmd.action === 'down' ? Math.round(window.innerHeight * 0.65) : -Math.round(window.innerHeight * 0.65), behavior: 'smooth' });
        } else if (cmd.type === 'dpad' && cmd.action) {
          if (cmd.action === 'ok') {
            const target = document.querySelector<HTMLElement>(`.${TV_FOCUS_CLASS}`)
              ?? (document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);
            if (target && target.matches('a[href], button:not(:disabled), [tabindex]:not([tabindex="-1"])')) {
              const info = describeFocusedElement(target);
              flashHud(info.label || 'Selected', 'Opening');
              target.click();
            } else {
              const initial = pickInitialFocusTarget(collectSpatialCandidates());
              if (initial) {
                const info = applyTvFocus(initial);
                flashHud(info.label, info.kind || 'Selected');
              }
            }
          } else if (['up', 'down', 'left', 'right'].includes(cmd.action)) {
            moveSpatialFocus(cmd.action as SpatialDirection);
          }
        } else if (cmd.type === 'playback' && cmd.action) {
          const labels: Record<string, string> = {
            'toggle-play': 'Play / Pause',
            'seek-back': 'Rewind 10s',
            'seek-forward': 'Forward 10s',
            mute: 'Mute / Unmute',
            subtitles: 'Subtitles',
            fullscreen: 'Fullscreen',
          };
          flashHud(labels[cmd.action] || cmd.action, 'Playback');
          window.dispatchEvent(new CustomEvent('afterframe-remote-playback', { detail: cmd.action }));
        }
      } catch { /* ignore */ }
    });
    return () => source.close();
  }, [activePair?.code, isPlayer]);

  // Report live Now Playing, current route, selected TV focus, AND visible screen items to paired Phone Companion
  useEffect(() => {
    const syncToPhone = () => {
      if (!activePair) return;
      stateRef.current.screenItems = stateRef.current.isPlaying ? [] : collectTvScreenItems();
      void post(`/api/pair/${activePair.code}/now-playing`, {
        tvToken: activePair.tvToken,
        ...stateRef.current,
      }).catch(error_ => {
        if (error_ instanceof Error && /not found|404|expired/i.test(error_.message)) {
          writeActiveTvPair(null);
        }
      });
    };

    const onNowPlaying = (event: Event) => {
      const detail = (event as CustomEvent<{ path: string; title: string; mediaKey: string; paused: boolean; isPlaying?: boolean }>).detail;
      if (!detail) return;
      stateRef.current = {
        ...stateRef.current,
        path: detail.path,
        title: detail.title,
        mediaKey: detail.mediaKey,
        paused: detail.paused,
        isPlaying: detail.isPlaying ?? true,
      };
      syncToPhone();
    };

    const currentPageTitle = () => document.title.replace(/\s*·\s*Afterframe$/i, '').trim() || 'Afterframe TV';

    const onFocusChange = (event: Event) => {
      const detail = (event as CustomEvent<TvFocusInfo>).detail;
      if (!detail) return;
      stateRef.current = {
        ...stateRef.current,
        path: window.location.pathname,
        ...(stateRef.current.isPlaying ? {} : { title: currentPageTitle() }),
        focusedLabel: detail.label,
        focusedKind: detail.kind,
      };
      flashHud(detail.label, detail.kind || 'Selected');
      syncToPhone();
    };

    let autoFocusTimer = 0;
    let mutateTimer = 0;
    const onNavigate = () => {
      window.clearTimeout(autoFocusTimer);
      stateRef.current = {
        ...stateRef.current,
        path: window.location.pathname,
        title: currentPageTitle(),
        mediaKey: '',
        paused: true,
        isPlaying: false,
        focusedLabel: '',
        focusedKind: '',
        screenItems: [],
      };
      syncToPhone();
      autoFocusTimer = window.setTimeout(() => {
        if (!stateRef.current.isPlaying) {
          stateRef.current = {
            ...stateRef.current,
            path: window.location.pathname,
            title: currentPageTitle(),
          };
        }
        if (activePair && !isPlayer) {
          const initial = pickInitialFocusTarget(collectSpatialCandidates());
          if (initial) {
            applyTvFocus(initial);
            return;
          }
        }
        syncToPhone();
      }, 360);
    };

    let observer: MutationObserver | null = null;
    const mainEl = typeof document !== 'undefined' ? document.getElementById('main') : null;
    if (activePair && mainEl && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => {
        if (stateRef.current.isPlaying) return;
        window.clearTimeout(mutateTimer);
        mutateTimer = window.setTimeout(() => {
          stateRef.current.title = currentPageTitle();
          if (!document.querySelector(`.${TV_FOCUS_CLASS}`) && !isPlayer) {
            const initial = pickInitialFocusTarget(collectSpatialCandidates());
            if (initial) {
              applyTvFocus(initial);
              return;
            }
          }
          syncToPhone();
        }, 420);
      });
      observer.observe(mainEl, { childList: true, subtree: true });
    }

    window.addEventListener('afterframe-now-playing', onNowPlaying);
    window.addEventListener('afterframe-tv-focus-change', onFocusChange);
    window.addEventListener('afterframe-navigate', onNavigate);
    if (activePair) onNavigate();
    return () => {
      window.clearTimeout(autoFocusTimer);
      window.clearTimeout(mutateTimer);
      observer?.disconnect();
      window.removeEventListener('afterframe-now-playing', onNowPlaying);
      window.removeEventListener('afterframe-tv-focus-change', onFocusChange);
      window.removeEventListener('afterframe-navigate', onNavigate);
    };
  }, [activePair, isPlayer]);

  // Directional input works immediately, without a separate display preference.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      recordTvInput(event);
      // Reading owns page-turning and long-strip scrolling keys.
      if (isReader && !target?.closest('[role="dialog"], [role="alertdialog"], .af-popover-popup[data-open]')) return;
      const field = target?.closest('input, textarea, select, [contenteditable]');
      const textField = field && !(field instanceof HTMLInputElement && ['checkbox', 'radio', 'range', 'button', 'submit'].includes(field.type));
      if (textField) {
        const multiLineOrSelect = field.matches('textarea, select, [contenteditable], [role="combobox"]');
        if (['ArrowUp', 'ArrowDown'].includes(event.key) && multiLineOrSelect) return;
        const isFieldBack = ['BrowserBack', 'GoBack'].includes(event.key) || (event.key === 'Escape' && usesTvInput());
        if (isFieldBack) {
          event.preventDefault();
          const candidates = collectSpatialCandidates().filter(el => el !== field);
          const rect = field.getBoundingClientRect();
          const measured = candidates.map(element => ({ element, rect: element.getBoundingClientRect() }));
          const next = findSpatialTarget(rect, measured, 'down') ?? findSpatialTarget(rect, measured, 'up') ?? candidates[0];
          if (next) applyTvFocus(next);
          return;
        }
        if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      }
      if (field instanceof HTMLInputElement && field.type === 'range' && ['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      if (field instanceof HTMLInputElement && ['checkbox', 'radio'].includes(field.type) && event.key === 'Enter') {
        event.preventDefault(); field.click(); return;
      }
      // Mouse/keyboard players retain their established seek/volume shortcuts.
      if (isPlayer && !usesTvInput()) return;
      const map: Record<string, SpatialDirection> = {
        ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
      };
      const dir = map[event.key];
      if (dir) {
        moveSpatialFocus(dir);
        event.preventDefault();
      } else if (event.key === 'Enter' && isPlayer && !target?.closest('a, button, summary')) {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent('afterframe-remote-playback', { detail: 'toggle-play' }));
      } else if (['Backspace', 'BrowserBack', 'GoBack', 'Escape'].includes(event.key)) {
        const menu = target?.closest<HTMLDetailsElement>('details[open]');
        const dialog = target?.closest<HTMLElement>('[role="listbox"], [role="dialog"], [role="alertdialog"], .af-popover-popup[data-open]');
        if (dialog && event.key === 'Escape') return;
        if (menu) {
          event.preventDefault();
          menu.open = false;
          applyTvFocus(menu.querySelector('summary'));
        } else if (dialog) {
          event.preventDefault();
          const close = dialog.querySelector<HTMLElement>('button[aria-label^="Close"], button[aria-label^="Cancel"]');
          if (close) close.click();
          else target?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        } else if (['BrowserBack', 'GoBack'].includes(event.key) || usesTvInput()) {
          event.preventDefault();
          if (document.fullscreenElement) void document.exitFullscreen?.();
          else window.history.back();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    // Dialogs contain arrow events at their boundary. Handle plain dialog buttons
    // before that boundary, while leaving composite widgets' own keys intact.
    const onDialogKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!/^(Arrow|Enter|Escape|Backspace|BrowserBack|GoBack)/.test(event.key) || !target?.closest('[role="listbox"], [role="dialog"], [role="alertdialog"], .af-popover-popup[data-open]')) return;
      if ((event.key.startsWith('Arrow') || event.key === 'Enter') && target.closest('[role="combobox"], [role="listbox"], [role="menu"], [role="tablist"]')) return;
      onKeyDown(event);
      if (event.defaultPrevented) event.stopPropagation();
    };
    window.addEventListener('keydown', onDialogKeyDown, true);

    let rafId = 0;
    let lastGamepadMove = 0;
    const pollGamepads = (now: number) => {
      if (typeof navigator.getGamepads !== 'function') {
        rafId = 0;
        return;
      }
      const pads = navigator.getGamepads();
      const pad = pads.find(Boolean);
      if (!pad) {
        rafId = 0;
        return;
      }
      if (now - lastGamepadMove > 220) {
        const [ax, ay] = pad.axes;
        const up = pad.buttons[12]?.pressed || (ay !== undefined && ay < -0.6);
        const down = pad.buttons[13]?.pressed || (ay !== undefined && ay > 0.6);
        const left = pad.buttons[14]?.pressed || (ax !== undefined && ax < -0.6);
        const right = pad.buttons[15]?.pressed || (ax !== undefined && ax > 0.6);
        const ok = pad.buttons[0]?.pressed;
        const back = pad.buttons[1]?.pressed;
        if (up) { activateTvInput(); moveSpatialFocus('up'); lastGamepadMove = now; }
        else if (down) { activateTvInput(); moveSpatialFocus('down'); lastGamepadMove = now; }
        else if (left) { activateTvInput(); moveSpatialFocus('left'); lastGamepadMove = now; }
        else if (right) { activateTvInput(); moveSpatialFocus('right'); lastGamepadMove = now; }
        else if (ok) { activateTvInput(); (document.activeElement as HTMLElement | null)?.click(); lastGamepadMove = now; }
        else if (back) { activateTvInput(); document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'BrowserBack', bubbles: true })); lastGamepadMove = now; }
      }
      rafId = requestAnimationFrame(pollGamepads);
    };
    const startGamepadLoop = () => { if (!rafId) rafId = requestAnimationFrame(pollGamepads); };
    const stopGamepadIfNone = () => {
      if (rafId && (typeof navigator.getGamepads !== 'function' || !navigator.getGamepads().some(Boolean))) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
    if (typeof navigator.getGamepads === 'function' && navigator.getGamepads().some(Boolean)) {
      startGamepadLoop();
    }
    window.addEventListener('gamepadconnected', startGamepadLoop);
    window.addEventListener('gamepaddisconnected', stopGamepadIfNone);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keydown', onDialogKeyDown, true);
      window.removeEventListener('gamepadconnected', startGamepadLoop);
      window.removeEventListener('gamepaddisconnected', stopGamepadIfNone);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [isPlayer, isReader]);

  // Screensaver idle timer (#59)
  useEffect(() => {
    if (isPlayer) {
      window.clearTimeout(idleTimerRef.current);
      return;
    }
    const resetIdle = () => {
      window.clearTimeout(idleTimerRef.current);
      const mins = readScreensaverMinutes();
      if (mins <= 0) return;
      idleTimerRef.current = window.setTimeout(() => setScreensaverOpen(true), mins * 60_000);
    };
    resetIdle();
    const events = ['pointerdown', 'keydown', 'mousemove', 'wheel'];
    for (const ev of events) window.addEventListener(ev, resetIdle, { passive: true });
    return () => {
      window.clearTimeout(idleTimerRef.current);
      for (const ev of events) window.removeEventListener(ev, resetIdle);
    };
  }, [isPlayer]);

  const slides = useMemo(() => pickScreensaverSlides(library), [library]);

  return (
    <>
      {tvHud && !screensaverOpen && (
        <div className="af-tv-hud" role="status" aria-live="polite">
          <span className="af-tv-hud-kind">{tvHud.kind}</span>
          <strong>{tvHud.label}</strong>
        </div>
      )}
      {screensaverOpen && <AmbientScreensaver slides={slides} onDismiss={() => setScreensaverOpen(false)} />}
    </>
  );
}

export function TvToolsPage({ controls }: Readonly<{ controls: LibraryControls }>) {
  const { notify } = useToast();
  const [screensaverMins, setScreensaverMins] = useState(readScreensaverMinutes);
  const [activePair, setActivePair] = useState<ActiveTvPair | null>(readActiveTvPair);
  const [pairStatus, setPairStatus] = useState<'idle' | 'ready' | 'paired'>(() => (readActiveTvPair() ? 'ready' : 'idle'));
  const [lastCommand, setLastCommand] = useState('');

  useEffect(() => {
    document.title = 'TV & Remote · Afterframe';
    const onActivity = (event: Event) => {
      const cmd = (event as CustomEvent<{ type: string; action?: string }>).detail;
      if (!cmd) return;
      setPairStatus('paired');
      setLastCommand(`${cmd.type}${cmd.action ? `: ${cmd.action}` : ''}`);
    };
    window.addEventListener('afterframe-tv-remote-activity', onActivity);
    return () => window.removeEventListener('afterframe-tv-remote-activity', onActivity);
  }, []);

  async function createPairing() {
    try {
      const res = await post<ActiveTvPair>('/api/pair', {});
      writeActiveTvPair(res);
      setActivePair(res);
      setPairStatus('ready');
    } catch { /* ignore */ }
  }

  function disconnectPairing() {
    writeActiveTvPair(null);
    setActivePair(null);
    setPairStatus('idle');
    setLastCommand('');
  }

  const remoteUrl = activePair && typeof window !== 'undefined'
    ? `${window.location.origin}${webHref(`remote/${activePair.code}`)}`
    : '';
  const showcaseTitles = useMemo(() => pickScreensaverSlides(controls.library).slice(0, 6), [controls.library]);

  return (
    <div className="af-wrap af-directory af-couch-page">
      <PageHeading title="TV & Remote">
        The interface adapts to your screen automatically. Connect a phone remote or choose an idle screensaver.
      </PageHeading>

      <aside className="af-couch-mobile-hint" aria-label="Phone companion shortcut">
        <div>
          <strong>Using Afterframe on your phone?</strong>
          <p className="af-meta">Open Phone Remote to enter a TV pairing code and control your living-room screen.</p>
        </div>
        <a className="af-button af-primary af-control-compact" href={webHref('remote')}>Open Phone Remote</a>
      </aside>

      <div className="af-couch-grid">
        <section className="af-couch-card">
          <h2>Phone-as-Remote Pairing</h2>
          <p className="af-meta">
            Pair a phone to control this TV across every page with a tactile D-pad, mobile search keyboard, playback controls, and live companion view.
          </p>
          {activePair ? (
            <div className="af-pair-box">
              <div className="af-pair-badge" aria-label={`TV pairing code ${activePair.code}`}>
                <span className="af-meta">Pairing code</span>
                <strong className="af-pair-code af-tabular">{activePair.code}</strong>
              </div>
              <div className="af-pair-copy">
                <span className="af-meta">{pairStatus === 'paired' ? 'Phone connected' : 'Ready to pair'}</span>
                <p className="af-meta">Open on your phone:</p>
                <a className="af-text-link" href={webHref(`remote/${activePair.code}`)}>{remoteUrl}</a>
                {lastCommand && <span className="af-meta">Last command: {lastCommand}</span>}
                <div className="af-actions">
                  <button
                    type="button"
                    className="af-button af-secondary af-control-compact"
                    onClick={() => {
                      void navigator.clipboard?.writeText(remoteUrl).then(() => {
                        notify({ message: `Copied remote link for ${activePair.code}.`, tone: 'success' });
                      }).catch(() => {});
                    }}
                  >
                    Copy remote link
                  </button>
                  <button type="button" className="af-text-link af-danger-link" onClick={disconnectPairing}>
                    Unpair
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="af-actions">
              <button type="button" className="af-button af-secondary" onClick={() => void createPairing()}>
                Generate pairing code
              </button>
              <a className="af-text-link" href={webHref('remote')}>Open Phone Remote</a>
            </div>
          )}
        </section>

        <section className="af-couch-card">
          <h2>TV Cinema Ambient Screensaver</h2>
          <p className="af-meta">
            Automatically showcases backdrops from your Plan to Watch and top-rated favorites while the screen sits idle.
          </p>
          <fieldset className="af-pacing-pills" aria-label="Screensaver idle timeout">
            {[
              [0, 'Off'],
              [2, '2 min'],
              [5, '5 min'],
              [10, '10 min'],
            ].map(([mins, label]) => (
              <button
                key={String(mins)}
                type="button"
                className={`af-pacing-pill ${screensaverMins === mins ? 'is-active' : ''}`}
                aria-pressed={screensaverMins === mins}
                onClick={() => {
                  setScreensaverMins(Number(mins));
                  writeScreensaverMinutes(Number(mins));
                }}
              >
                {label}
              </button>
            ))}
          </fieldset>
          <div className="af-actions">
            <button
              type="button"
              className="af-button af-secondary af-control-compact"
              onClick={() => window.dispatchEvent(new Event('afterframe-preview-screensaver'))}
            >
              Preview screensaver now
            </button>
          </div>
        </section>
      </div>

      {showcaseTitles.length > 0 && (
        <section className="af-section">
          <h2>Quick launch on TV</h2>
          <div className="af-collection-strip">
            {showcaseTitles.map(item => (
              <div key={item.key} className="af-collection-part">
                <a href={titleHref(item)}>
                  <div className="af-collection-poster">
                    <Artwork src={item.poster} alt={item.title} fallback={<Icon name="film" />} />
                  </div>
                  <strong>{item.title}</strong>
                </a>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
