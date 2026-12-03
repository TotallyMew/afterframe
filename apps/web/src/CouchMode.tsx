import { useEffect, useMemo, useRef, useState } from 'react';
import { navigate, playHref, post, titleHref, webHref, type Title } from './catalog';
import { PageHeading } from './Catalogue';
import { Artwork, Icon } from './components';
import { effectiveWatchStatus, savedRating, type Library, type LibraryControls, type SavedTitle } from './library';
import { useToast } from './Toast';

const COUCH_KEY = 'afterframe.couchMode';
const SCREENSAVER_MINS_KEY = 'afterframe.screensaverMinutes';
const TV_PAIR_SESSION_KEY = 'afterframe.tvPair';

export interface ActiveTvPair {
  code: string;
  tvToken: string;
}

export function readCouchMode(): boolean {
  try { return localStorage.getItem(COUCH_KEY) === 'true'; } catch { return false; }
}

export function writeCouchMode(enabled: boolean): void {
  try { localStorage.setItem(COUCH_KEY, enabled ? 'true' : 'false'); } catch { /* ignore */ }
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.couch = enabled ? 'true' : 'false';
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('afterframe-couch-change', { detail: enabled }));
  }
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
  clearTvFocusHighlight();
  if (!element) return { label: '', kind: '' };
  element.classList.add(TV_FOCUS_CLASS);
  element.focus({ preventScroll: true });
  const reduced = document.documentElement.classList.contains('reduce-motion')
    || (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  element.scrollIntoView?.({ block: 'center', inline: 'center', behavior: reduced ? 'instant' : 'smooth' });
  const info = describeFocusedElement(element);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<TvFocusInfo>('afterframe-tv-focus-change', { detail: info }));
  }
  return info;
}

function collectSpatialCandidates(): HTMLElement[] {
  const modal = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
  const root: Document | HTMLElement = modal ?? document;
  const selector = 'a[href], button:not(:disabled), [tabindex]:not([tabindex="-1"])';
  return [...root.querySelectorAll<HTMLElement>(selector)].filter(el => {
    if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') return false;
    if (el.matches('.af-skip, .af-card-save, .af-card-dismiss, .af-eye, .af-shelf-arrows button')) return false;
    if (el.closest('[aria-hidden="true"], [inert]')) return false;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 8 && rect.height >= 8;
  });
}

function pickInitialFocusTarget(candidates: readonly HTMLElement[]): HTMLElement | null {
  if (!candidates.length) return null;
  const main = document.getElementById('main');
  if (main) {
    const inMain = candidates.filter(el => main.contains(el));
    if (inMain.length) {
      const visibleInMain = inMain.find(el => {
        const rect = el.getBoundingClientRect();
        return rect.bottom > 0 && rect.top < window.innerHeight;
      });
      return visibleInMain ?? inMain[0];
    }
  }
  return candidates[0];
}

export function findSpatialTarget(
  currentRect: { left: number; top: number; width: number; height: number },
  candidates: readonly { element: HTMLElement; rect: { left: number; top: number; width: number; height: number } }[],
  direction: SpatialDirection,
): HTMLElement | null {
  const cx = currentRect.left + currentRect.width / 2;
  const cy = currentRect.top + currentRect.height / 2;
  let best: { el: HTMLElement; score: number } | null = null;

  for (const { element, rect } of candidates) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    const tx = rect.left + rect.width / 2;
    const ty = rect.top + rect.height / 2;
    const dx = tx - cx;
    const dy = ty - cy;

    let primary = 0;
    let secondary = 0;
    if (direction === 'right') { if (dx <= 8) continue; primary = dx; secondary = Math.abs(dy); }
    else if (direction === 'left') { if (dx >= -8) continue; primary = -dx; secondary = Math.abs(dy); }
    else if (direction === 'down') { if (dy <= 8) continue; primary = dy; secondary = Math.abs(dx); }
    else { if (dy >= -8) continue; primary = -dy; secondary = Math.abs(dx); }

    const score = primary + secondary * 2.4;
    if (!best || score < best.score) best = { el: element, score };
  }
  return best?.el ?? null;
}

export function moveSpatialFocus(direction: SpatialDirection): boolean {
  const all = collectSpatialCandidates();
  if (!all.length) return false;
  const highlighted = document.querySelector<HTMLElement>(`.${TV_FOCUS_CLASS}`);
  const active = (highlighted && all.includes(highlighted))
    ? highlighted
    : (document.activeElement instanceof HTMLElement && all.includes(document.activeElement) ? document.activeElement : null);

  if (!active) {
    const initial = pickInitialFocusTarget(all);
    if (!initial) return false;
    applyTvFocus(initial);
    return true;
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
  const [clock, setClock] = useState(() => new Date());

  useEffect(() => {
    const slideTimer = window.setInterval(() => {
      setIndex(i => (slides.length ? (i + 1) % slides.length : 0));
    }, 10_000);
    const clockTimer = window.setInterval(() => setClock(new Date()), 30_000);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Enter' && slides[index]) {
        event.preventDefault();
        onDismiss();
        navigate(slides[index].type === 'tv' ? playHref(slides[index], { season: 1, number: 1 }) : playHref(slides[index]));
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
  }, [slides, index, onDismiss]);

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
                href={current.type === 'tv' ? playHref(current, { season: 1, number: 1 }) : playHref(current)}
                onClick={onDismiss}
              >
                <Icon name="play" size="sm" />
                <span>Press Enter to Watch</span>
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

export function CouchModeHost({ library, isPlayer }: Readonly<{ library: Library; isPlayer: boolean }>) {
  const [enabled, setEnabled] = useState(readCouchMode);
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
  });
  stateRef.current.isPlaying = isPlayer;

  const flashHud = (label: string, kind: string) => {
    if (!label) return;
    setTvHud({ label, kind });
    window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => setTvHud(null), 3000);
  };

  useEffect(() => {
    document.documentElement.dataset.couch = enabled ? 'true' : 'false';
    const onChange = (event: Event) => setEnabled(Boolean((event as CustomEvent<boolean>).detail));
    const onPairChange = (event: Event) => setActivePair((event as CustomEvent<ActiveTvPair | null>).detail ?? null);
    const onPreview = () => setScreensaverOpen(true);
    const onPointerDown = () => clearTvFocusHighlight();
    window.addEventListener('afterframe-couch-change', onChange);
    window.addEventListener('afterframe-tv-pair-change', onPairChange);
    window.addEventListener('afterframe-preview-screensaver', onPreview);
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    return () => {
      window.removeEventListener('afterframe-couch-change', onChange);
      window.removeEventListener('afterframe-tv-pair-change', onPairChange);
      window.removeEventListener('afterframe-preview-screensaver', onPreview);
      window.removeEventListener('pointerdown', onPointerDown);
      window.clearTimeout(hudTimerRef.current);
    };
  }, [enabled]);

  // Persistent Phone-as-Remote SSE listener (works across ALL routes, not just /couch!)
  useEffect(() => {
    if (!activePair?.code || typeof EventSource === 'undefined') return;
    const source = new EventSource(`/api/pair/${activePair.code}/events`);
    source.addEventListener('command', event => {
      try {
        const cmd = JSON.parse((event as MessageEvent).data) as { type: string; action?: string; href?: string };
        setScreensaverOpen(false);
        window.dispatchEvent(new CustomEvent('afterframe-tv-remote-activity', { detail: cmd }));
        if (cmd.type === 'pair') {
          flashHud('Phone remote connected', 'Remote');
          const initial = pickInitialFocusTarget(collectSpatialCandidates());
          if (initial && !isPlayer) applyTvFocus(initial);
          return;
        }
        if (cmd.type === 'navigate' && cmd.href) {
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

  // Report live Now Playing, current route, AND selected TV focus to paired Phone Companion
  useEffect(() => {
    const syncToPhone = () => {
      if (!activePair) return;
      void post(`/api/pair/${activePair.code}/now-playing`, {
        tvToken: activePair.tvToken,
        ...stateRef.current,
      }).catch(() => {});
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
      if (enabled || activePair) flashHud(detail.label, detail.kind || 'Selected');
      syncToPhone();
    };

    let autoFocusTimer = 0;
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
        if ((enabled || activePair) && !isPlayer) {
          const initial = pickInitialFocusTarget(collectSpatialCandidates());
          if (initial) {
            applyTvFocus(initial);
            return;
          }
        }
        syncToPhone();
      }, 360);
    };

    window.addEventListener('afterframe-now-playing', onNowPlaying);
    window.addEventListener('afterframe-tv-focus-change', onFocusChange);
    window.addEventListener('afterframe-navigate', onNavigate);
    if (activePair) onNavigate();
    return () => {
      window.clearTimeout(autoFocusTimer);
      window.removeEventListener('afterframe-now-playing', onNowPlaying);
      window.removeEventListener('afterframe-tv-focus-change', onFocusChange);
      window.removeEventListener('afterframe-navigate', onNavigate);
    };
  }, [activePair, enabled, isPlayer]);

  // Spatial D-pad, Arrow-key, and Gamepad navigation when Couch Mode is active
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable=true]')) return;
      if (isPlayer) return;
      const map: Record<string, SpatialDirection> = {
        ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
      };
      const dir = map[event.key];
      if (dir) {
        if (moveSpatialFocus(dir)) event.preventDefault();
      } else if (event.key === 'Backspace' && !document.querySelector('[role="dialog"]')) {
        event.preventDefault();
        window.history.back();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    let rafId = 0;
    let lastGamepadMove = 0;
    const pollGamepads = (now: number) => {
      if (!isPlayer && typeof navigator.getGamepads === 'function') {
        const pads = navigator.getGamepads();
        const pad = pads.find(Boolean);
        if (pad && now - lastGamepadMove > 220) {
          const [ax, ay] = pad.axes;
          const up = pad.buttons[12]?.pressed || (ay !== undefined && ay < -0.6);
          const down = pad.buttons[13]?.pressed || (ay !== undefined && ay > 0.6);
          const left = pad.buttons[14]?.pressed || (ax !== undefined && ax < -0.6);
          const right = pad.buttons[15]?.pressed || (ax !== undefined && ax > 0.6);
          const ok = pad.buttons[0]?.pressed;
          const back = pad.buttons[1]?.pressed;
          if (up) { moveSpatialFocus('up'); lastGamepadMove = now; }
          else if (down) { moveSpatialFocus('down'); lastGamepadMove = now; }
          else if (left) { moveSpatialFocus('left'); lastGamepadMove = now; }
          else if (right) { moveSpatialFocus('right'); lastGamepadMove = now; }
          else if (ok) { (document.activeElement as HTMLElement | null)?.click(); lastGamepadMove = now; }
          else if (back) { window.history.back(); lastGamepadMove = now; }
        }
      }
      rafId = requestAnimationFrame(pollGamepads);
    };
    const startGamepadLoop = () => { if (!rafId) rafId = requestAnimationFrame(pollGamepads); };
    if (typeof navigator.getGamepads === 'function' && navigator.getGamepads().some(Boolean)) {
      startGamepadLoop();
    }
    window.addEventListener('gamepadconnected', startGamepadLoop);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('gamepadconnected', startGamepadLoop);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [enabled, isPlayer]);

  // Screensaver idle timer (#59)
  useEffect(() => {
    if (!enabled || isPlayer) {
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
  }, [enabled, isPlayer]);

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

export function CouchModePage({ controls }: Readonly<{ controls: LibraryControls }>) {
  const { notify } = useToast();
  const [enabled, setEnabled] = useState(readCouchMode);
  const [screensaverMins, setScreensaverMins] = useState(readScreensaverMinutes);
  const [activePair, setActivePair] = useState<ActiveTvPair | null>(readActiveTvPair);
  const [pairStatus, setPairStatus] = useState<'idle' | 'ready' | 'paired'>(() => (readActiveTvPair() ? 'ready' : 'idle'));
  const [lastCommand, setLastCommand] = useState('');

  useEffect(() => {
    document.title = 'TV & Couch Mode · Afterframe';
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
      <PageHeading title="TV & Couch Mode">
        10-foot living-room navigation, phone remote pairing, and Cinema Ambient screensaver.
      </PageHeading>

      <div className="af-couch-grid">
        <section className="af-couch-card">
          <h2>10-Foot Living Room Mode</h2>
          <p className="af-meta">
            Enables directional D-pad, Arrow-key, and Gamepad spatial navigation, Backspace back-navigation, and enlarged living-room focus rings across the entire app.
          </p>
          <div className="af-actions">
            <button
              type="button"
              className={`af-button ${enabled ? 'af-secondary is-active' : 'af-primary'}`}
              onClick={() => {
                const next = !enabled;
                setEnabled(next);
                writeCouchMode(next);
              }}
            >
              {enabled ? 'Couch Mode: ON' : 'Enable Couch Mode'}
            </button>
          </div>
        </section>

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
            Automatically showcases backdrops from your Plan to Watch and top-rated favorites when Couch Mode sits idle.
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
