import { IconFrame } from './IconFrame';
import { SwitchField, useMediaQuery } from './UiControls';
import { ModalToastHost, useToast } from './Toast';
import { Dialog } from '@base-ui/react/dialog';
import { comicEditionCredit, comicLanguage, groupComicEditions } from '@afterframe/shared/comic-display';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { navigate, request, routeWithParams, webHref, type Comic } from './catalog';
import { ActionLink, Icon, Loading } from './components';
import { claimActionCooldown, NAVIGATION_CLICK_GUARD_MS } from './double-click-guard';
import { readingChapterKey, type LibraryControls } from './library';
import {
  cacheChapterOffline, clearOfflineChapters, formatBytesCompact, getOfflineChapter, getOfflineChapterRecord,
  listOfflineChapters, readAutoCacheConfig, runSmartAutoCache, writeAutoCacheConfig,
  type AutoCacheConfig,
} from './offline-manga';
import { offlineReadingOwner, readOfflineReading } from './offline-reading';
import './comic-reader.css';

type ReaderComic = Comic & { longStrip?: boolean };
type Chapter = { id: string; title?: string; label: string; number?: string | number; language: string; groups?: { name?: string }[]; source?: string };
type ChapterContent = { chapter: Chapter; pages: string[]; transcript?: { pages?: string[]; source?: string } };
type Neighbor = { entry: Chapter; page: number };
type ChapterNavigation = { previous: Neighbor | null; next: Neighbor | null };
type ReaderData = ChapterContent & { item: ReaderComic; offline?: boolean; offlineOwner?: number | null };
type Layout = 'single' | 'double' | 'scroll';
type Direction = 'rtl' | 'ltr';
type Fit = 'page' | 'width' | 'height' | 'original';
type EdgeProgressPos = 'left' | 'bottom' | 'right' | 'off';
type DrawerTab = 'settings' | 'chapters';
type ActiveDrawerTab = DrawerTab | null;

function readOption<T>(key: string, fallback: T): T {
  try {
    const val = JSON.parse(localStorage.getItem(`afterframe.${key}`) || 'null');
    return val === null ? fallback : (val as T);
  } catch {
    return fallback;
  }
}

function writeOption(key: string, value: unknown) {
  try { localStorage.setItem(`afterframe.${key}`, JSON.stringify(value)); }
  catch { /* The setting still works in the open reader. */ }
}

function positiveInteger(value: string | null, fallback: number) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function chaptersHref(id: string, language: string, listPage: number, chapterId: string, back: string) {
  const params = new URLSearchParams({ chapters: chapterId });
  if (language) params.set('lang', language);
  if (listPage > 1) params.set('page', String(listPage));
  if (back) params.set('back', back);
  return webHref(routeWithParams(`comic/${id}`, params));
}

function neighboringHref(id: string, { entry, page }: Neighbor, back: string) {
  const params = new URLSearchParams({ lang: entry.language });
  if (page > 1) params.set('page', String(page));
  if (back) params.set('back', back);
  return webHref(routeWithParams(`comic/${id}/read/${encodeURIComponent(entry.id)}`, params));
}

function isCompactViewport() {
  return typeof window !== 'undefined' && (window.innerWidth <= 768 || (window.innerWidth <= 1024 && window.innerHeight <= 500));
}

export function ComicReader({ id, chapterId, query, controls }: Readonly<{ id: string; chapterId: string; query: string; controls: LibraryControls }>) {
  const [data, setData] = useState<ReaderData>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const params = new URLSearchParams(query);
  const listPage = Math.min(200, positiveInteger(params.get('page'), 1));
  const position = positiveInteger(params.get('position'), 0);
  const back = params.get('back') || '';
  const retry = () => { setError(''); setAttempt(value => value + 1); };

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let revokeOffline: (() => void) | undefined;
    (navigator.onLine
      ? Promise.all([request<ReaderComic>(`/api/comics/${id}`, options), request<ChapterContent>(`/api/comics/${id}/chapters/${chapterId}`, options)])
      : Promise.reject(new Error('This chapter is not downloaded. Reconnect or choose a saved chapter in Downloads.')))
      .then(([item, chapter]) => {
        if (options.signal.aborted) return;
        if (item.type !== 'comic' || typeof item.title !== 'string' || typeof chapter.chapter?.label !== 'string' ||
          typeof chapter.chapter.language !== 'string' || !Array.isArray(chapter.pages)) {
          throw new Error('The chapter source returned an incomplete chapter.');
        }
        if (chapter.chapter.language !== 'en') throw new Error('Only English chapters are supported.');
        document.title = `${chapter.chapter.label} · ${item.title} · Afterframe`;
        setData({ item, ...chapter });
      })
      .catch(async error_ => {
        if (options.signal.aborted) return;
        const cached = await getOfflineChapter(id, chapterId).catch(() => null);
        if (options.signal.aborted) { cached?.revoke(); return; }
        if (cached && !options.signal.aborted) {
          revokeOffline = cached.revoke;
          const offlineItem: ReaderComic = { key: `comic-${id}`, id, type: 'comic', title: cached.record.comicTitle };
          const offlineChapter: Chapter = { id: chapterId, label: cached.record.chapterLabel, language: cached.record.language };
          document.title = `${offlineChapter.label} · ${offlineItem.title} · Afterframe`;
          setData({ item: offlineItem, chapter: { ...offlineChapter, number: cached.record.chapterNumber }, pages: cached.objectUrls, offline: true, offlineOwner: offlineReadingOwner() });
          return;
        }
        setError(error_.message);
      });
    return () => {
      controller.abort();
      revokeOffline?.();
    };
  }, [id, chapterId, attempt]);

  const backHref = data?.offline || !navigator.onLine ? webHref('downloads') : chaptersHref(id, data?.chapter.language || params.get('lang') || '', listPage, chapterId, back);
  if (!data) return <section className="af-wrap af-directory">
    <a className="af-text-link" href={backHref}><Icon name="left" /> Back to chapters</a>
    <h1>{error ? 'Chapter unavailable' : 'Manga reader'}</h1>
    {error ? <p className="af-state" role="alert">{error} <button className="af-text-link" type="button" onClick={retry}>Retry chapter</button></p>
      : <Loading label="Loading chapter…" shape="hero" />}
  </section>;
  if (!data.pages.length) return <section className="af-wrap af-directory">
    <a className="af-text-link" href={backHref}><Icon name="left" /> {data.item.title}</a>
    <h1>{data.chapter.label}</h1>
    <output className="af-state">This edition has no pages available.</output>
    <ActionLink href={backHref}>Back to chapters</ActionLink>
  </section>;
  return <ChapterReader key={`${chapterId}:${position}`} data={data} listPage={listPage} requestedPage={position} controls={controls} back={back} />;
}

function Transcript({ transcript, count }: Readonly<{ transcript: ChapterContent['transcript']; count: number }>) {
  const text = Array.isArray(transcript?.pages) ? transcript.pages.slice(0, count) : [];
  const supplied = text.flatMap((line, index) => typeof line === 'string' && line.trim() ? [{ line, number: index + 1 }] : []);
  if (!supplied.length) return <p className="af-meta af-reader-transcript-note">A text transcript is unavailable for this edition.</p>;
  let source: URL | undefined;
  try { if (transcript?.source) source = new URL(transcript.source); } catch { /* The page text is still available. */ }
  return <details className="af-reader-transcript">
    <summary>Text transcript</summary>
    {supplied.length < count && <p className="af-meta">Text is available for some pages of this edition.</p>}
    <ol>{supplied.map(({ line, number }) => <li key={number} value={number}><h2>Page {number}</h2><p id={`comic-transcript-page-${number}`}>{line}</p></li>)}</ol>
    {source?.protocol === 'https:' && !source.username && !source.password && <a className="af-text-link" href={source.href} target="_blank" rel="noopener noreferrer">Transcript source</a>}
  </details>;
}

function buildRetryAddress(src: string, attempt: number): string {
  if (!src || !attempt || src.startsWith('blob:')) return src;
  const sep = src.includes('?') ? '&' : '?';
  return `${src}${sep}retry=${attempt}`;
}

const ReaderImage = memo(function ReaderImage({ page, src, visible, described, onLoad }: Readonly<{ page: number; src: string; visible: boolean; described: boolean; onLoad: (page: number) => void }>) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [ratio, setRatio] = useState<string>();
  const address = buildRetryAddress(src, attempt);
  return <div className="af-reader-page" data-page-number={page} data-page-loaded={loaded || undefined} style={ratio ? { aspectRatio: ratio } : undefined}>
    {failed || !address ? <output className="af-reader-page-state">
      <p>Page {page} could not be loaded.</p>
      {address && <button className="af-button af-secondary" type="button" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>Retry page {page}</button>}
    </output> : <>
      {!loaded && visible && <output className="af-reader-page-state">Loading page {page}…</output>}
      <img key={address} src={address} alt={`Manga page ${page}`} aria-describedby={described ? `comic-transcript-page-${page}` : undefined}
        aria-hidden={!loaded || undefined} loading={visible ? 'eager' : 'lazy'} decoding="async"
        onLoad={event => {
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (naturalWidth > 0 && naturalHeight > 0) setRatio(`${naturalWidth} / ${naturalHeight}`);
          setLoaded(true);
          onLoad(page);
        }}
        onError={() => { setLoaded(false); setFailed(true); }} />
    </>}
  </div>;
});

function ExpandIcon({ expanded }: Readonly<{ expanded: boolean }>) {
  return <IconFrame size="sm">
    <path d={expanded ? 'M4 9h5V4m6 0v5h5m0 6h-5v5m-6 0v-5H4' : 'M9 4H4v5m16 0V4h-5m0 16h5v-5M4 15v5h5'} />
  </IconFrame>;
}

function FitIcon() {
  return <IconFrame size="sm">
    <path d="M4 12h16M7 9l-3 3 3 3M17 9l3 3-3 3" />
  </IconFrame>;
}

function doublePageSpread(page: number, total: number, offsetCover: boolean): number[] {
  if (offsetCover && page === 1) return [1];
  const isSpreadStart = offsetCover ? page % 2 === 0 : page % 2 === 1;
  const base = isSpreadStart ? page : page - 1;
  const first = Math.max(1, base);
  return first + 1 <= total ? [first, first + 1] : [first];
}

const FIT_LABELS: Record<Fit, string> = {
  page: 'Fit both',
  width: 'Fit width',
  height: 'Fit height',
  original: 'No limit',
};

function readInitialLayout(item: ReaderComic): Layout {
  const saved = readOption<string>('comicLayout', '');
  if (saved === 'single' || saved === 'double' || saved === 'scroll') return saved;
  if (saved === 'pages') return 'single';
  if (item.longStrip || item.format === 'manhwa' || isCompactViewport()) return 'scroll';
  return 'single';
}

function readInitialDirection(item: ReaderComic): Direction {
  const saved = readOption<string>('comicDirection', '');
  if (saved === 'rtl' || saved === 'ltr') return saved;
  return item.format === 'manga' ? 'rtl' : 'ltr';
}

function readInitialFit(): Fit {
  const saved = readOption<string>('comicFit', '');
  if (saved === 'page' || saved === 'width' || saved === 'height' || saved === 'original') return saved;
  return 'page';
}

function readInitialProgressPos(): EdgeProgressPos {
  const saved = readOption<string>('comicProgressPos', '');
  if (saved === 'left' || saved === 'bottom' || saved === 'right' || saved === 'off') return saved;
  return readOption('comicShowProgress', true) ? 'left' : 'off';
}

function readInitialDimLevel(): number {
  const saved = readOption<number>('comicDim', 0);
  return Number.isFinite(saved) ? Math.max(0, Math.min(60, Math.round(saved))) : 0;
}

function nextModalTab(key: string, current: ActiveDrawerTab): DrawerTab {
  if (key === 'Home') return 'settings';
  if (key === 'End') return 'chapters';
  return current === 'settings' ? 'chapters' : 'settings';
}

function findScrollActivePage(slots: HTMLCollection, marker: number): number | null {
  let low = 0;
  let high = slots.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (slots[mid].getBoundingClientRect().bottom > marker) high = mid;
    else low = mid + 1;
  }
  if (slots[low] && slots[low].getBoundingClientRect().top < window.innerHeight) {
    return low + 1;
  }
  return null;
}

function isTapWithinThreshold(
  event: globalThis.MouseEvent,
  origin: { x: number; y: number; time: number } | null,
): boolean {
  if (!origin) return true;
  const dist = Math.hypot(event.clientX - origin.x, event.clientY - origin.y);
  return dist <= 10 && Date.now() - origin.time <= 450;
}

async function toggleReaderFullscreen(
  nativeFullscreen: boolean,
  windowFullscreen: boolean,
  setWindowFullscreen: (next: boolean) => void,
  shell: HTMLDivElement | null,
) {
  if (nativeFullscreen || document.fullscreenElement) {
    setWindowFullscreen(false);
    await document.exitFullscreen().catch(() => {});
    return;
  }
  if (windowFullscreen) {
    setWindowFullscreen(false);
    return;
  }
  const target = document.documentElement ?? shell;
  if (target && document.fullscreenEnabled && typeof target.requestFullscreen === 'function') {
    try {
      await target.requestFullscreen();
      return;
    } catch {
      /* Fall back to window fullscreen when native fullscreen is unavailable (e.g. iOS Safari). */
    }
  }
  setWindowFullscreen(true);
}

interface ReaderShortcutContext {
  shell: HTMLDivElement | null;
  layout: Layout;
  direction: Direction;
  drawerTab: ActiveDrawerTab;
  singleKeyEnabled: boolean;
  zoom: number;
  setDrawerTab: (next: ActiveDrawerTab) => void;
  openModalTab: (next: ActiveDrawerTab, invoker?: HTMLElement | null) => void;
  stepForward: () => void;
  stepBackward: () => void;
  toggleFullscreen: () => Promise<void>;
  toggleHud: () => void;
  adjustZoom: (next: number) => void;
  flipDirection: () => void;
}

function handleSingleKeyShortcut(key: string, event: globalThis.KeyboardEvent, ctx: ReaderShortcutContext) {
  switch (key) {
    case 'f':
      event.preventDefault();
      ctx.toggleFullscreen().catch(() => {});
      break;
    case 'm':
    case 'x':
      event.preventDefault();
      ctx.toggleHud();
      break;
    case 'g':
      event.preventDefault();
      ctx.openModalTab(ctx.drawerTab === 'chapters' ? null : 'chapters', document.activeElement as HTMLElement | null);
      break;
    case 's':
      event.preventDefault();
      ctx.openModalTab(ctx.drawerTab === 'settings' ? null : 'settings', document.activeElement as HTMLElement | null);
      break;
    case '+':
    case '=':
      event.preventDefault();
      ctx.adjustZoom(ctx.zoom + 0.25);
      break;
    case '-':
      event.preventDefault();
      ctx.adjustZoom(ctx.zoom - 0.25);
      break;
    case '0':
      event.preventDefault();
      ctx.adjustZoom(1);
      break;
    case 'd':
      event.preventDefault();
      ctx.flipDirection();
      break;
    default:
      break;
  }
}

function isShortcutBlocked(event: globalThis.KeyboardEvent, target: Element | null): boolean {
  return event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey
    || Boolean(target?.closest('input, select, textarea, [contenteditable]'));
}

function tryArrowNavigation(
  event: globalThis.KeyboardEvent,
  openDialog: Element | null,
  interactiveTarget: boolean,
  ctx: ReaderShortcutContext,
): boolean {
  if (ctx.layout === 'scroll' || openDialog || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) {
    return false;
  }
  if (interactiveTarget) return true;
  event.preventDefault();
  const leftPressed = event.key === 'ArrowLeft';
  const goForward = (ctx.direction === 'rtl' && leftPressed) || (ctx.direction === 'ltr' && !leftPressed);
  if (goForward) ctx.stepForward();
  else ctx.stepBackward();
  return true;
}

function handleReaderShortcut(event: globalThis.KeyboardEvent, ctx: ReaderShortcutContext) {
  const target = event.target instanceof Element ? event.target : null;
  if (isShortcutBlocked(event, target)) return;

  const openDialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
  const isReaderDialog = Boolean(openDialog?.hasAttribute('data-reader-dialog') || (openDialog && ctx.shell?.contains(openDialog)));
  if (openDialog && !isReaderDialog) return;

  const key = event.key.toLowerCase();
  if (key === 'escape' && ctx.drawerTab) {
    event.preventDefault();
    ctx.setDrawerTab(null);
    return;
  }

  const interactiveTarget = Boolean(target?.closest('button, a, summary'));
  if (tryArrowNavigation(event, openDialog, interactiveTarget, ctx)) return;
  if (!ctx.singleKeyEnabled || interactiveTarget) return;
  if (openDialog && key !== 'g' && key !== 's') return;
  handleSingleKeyShortcut(key, event, ctx);
}

function useReaderChapters(
  itemId: string,
  chapterId: string,
  chapterLanguage: string,
  navigationAttempt: number,
  callbacks: {
    setNeighbors: (value: ChapterNavigation | null) => void;
    setChapterList: (value: Chapter[]) => void;
    setNavError: (value: string) => void;
  },
) {
  const { setNeighbors, setChapterList, setNavError } = callbacks;
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ lang: chapterLanguage, chapter: chapterId, all: '1' });
    request<{ results?: Chapter[]; neighbors?: ChapterNavigation | null; partial?: boolean }>(`/api/comics/${itemId}/chapters?${params}`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setNeighbors(result.neighbors ?? null);
        if (Array.isArray(result.results)) {
          const primary = groupComicEditions(result.results).map(group => group.find(entry => entry.id === chapterId) ?? group[0]);
          setChapterList(primary);
        }
        if (result.partial) setNavError('Some chapter sources are unavailable.');
      }).catch(async () => {
        try {
          const downloaded = (await listOfflineChapters(itemId)).filter(entry => entry.language === chapterLanguage);
          if (controller.signal.aborted) return;
          const chapters: Chapter[] = downloaded.map(entry => ({ id: entry.chapterId, label: entry.chapterLabel, language: entry.language, number: entry.chapterNumber }))
            .sort((a, b) => {
              const na = parseChapterNumber(a);
              const nb = parseChapterNumber(b);
              if (na !== undefined && nb !== undefined && na !== nb) return na - nb;
              if (na !== undefined && nb === undefined) return -1;
              if (na === undefined && nb !== undefined) return 1;
              return a.label.localeCompare(b.label, undefined, { numeric: true });
            });
          const current = await getOfflineChapterRecord(itemId, chapterId);
          if (controller.signal.aborted) return;
          const savedList = current?.chapters?.filter(entry => entry.language === chapterLanguage);
          const source = savedList?.length ? savedList : chapters;
          const downloadedIds = new Set(downloaded.map(saved => saved.chapterId));
          const index = source.findIndex(entry => entry.id === chapterId);
          const findNearest = (step: -1 | 1): Neighbor | null => {
            if (index < 0) return null;
            for (let i = index + step; i >= 0 && i < source.length; i += step) {
              const entry = source[i];
              if (downloadedIds.has(entry.id)) return { entry, page: 1 };
            }
            return null;
          };
          setChapterList(savedList?.length ? source.filter(entry => downloadedIds.has(entry.id)) : chapters);
          setNeighbors({ previous: findNearest(-1), next: findNearest(1) });
          setNavError(chapters.length ? '' : 'Chapter navigation could not load.');
        } catch {
          if (!controller.signal.aborted) setNavError('Offline chapter storage is unavailable.');
        }
      });
    return () => controller.abort();
  }, [itemId, chapterId, chapterLanguage, navigationAttempt, setNeighbors, setChapterList, setNavError]);
}

function parseChapterNumber(chapter: Chapter): number | undefined {
  if (typeof chapter.number === 'number' && Number.isFinite(chapter.number) && chapter.number >= 0) return chapter.number;
  if (typeof chapter.number === 'string') {
    const parsed = Number.parseFloat(chapter.number);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const match = /(?:ch(?:apter)?\.?\s*|#)(\d+(?:\.\d+)?)/i.exec(chapter.label);
  if (match) {
    const parsed = Number.parseFloat(match[1]);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function isFinalChapterFinished(options: {
  page: number;
  totalPages: number;
  neighbors: ChapterNavigation | null | undefined;
  item: ReaderComic;
  chapterNumber: number | undefined;
}): boolean {
  const { page, totalPages, neighbors, item, chapterNumber } = options;
  if (totalPages <= 0 || page < totalPages) return false;
  if (neighbors && neighbors.next === null && item.status?.toLowerCase() === 'completed') return true;
  if (item.lastChapter && chapterNumber !== undefined) {
    const lastNum = Number.parseFloat(item.lastChapter);
    if (Number.isFinite(lastNum) && lastNum > 0 && chapterNumber >= lastNum) return true;
  }
  return false;
}

const creditedChaptersByComic = new Map<string, Set<string>>();

function getCreditedChapters(comicKey: string): Set<string> {
  let set = creditedChaptersByComic.get(comicKey);
  if (!set) {
    if (creditedChaptersByComic.size >= 100) {
      const oldest = creditedChaptersByComic.keys().next().value;
      if (oldest) creditedChaptersByComic.delete(oldest);
    }
    set = new Set<string>();
    creditedChaptersByComic.set(comicKey, set);
  }
  return set;
}

function useSaveReadingPosition(options: {
  controls: LibraryControls;
  loaded: Set<number>;
  page: number;
  completionPage: number;
  totalPages: number;
  neighbors: ChapterNavigation | null | undefined;
  recent: LibraryControls['library']['reading'][string] | undefined;
  chapter: Chapter;
  item: ReaderComic;
  listPage: number;
  resumeAttempt: number;
  resumeResolved: RefObject<boolean>;
}) {
  const { controls, loaded, page, completionPage, totalPages, neighbors, recent, chapter, item, listPage, resumeAttempt, resumeResolved } = options;
  const lastAttempt = useRef<{ accountId: number | null; page: number; completionPage: number; retry: number; completed: boolean } | undefined>(undefined);
  const lastTickRef = useRef<number>(Date.now());
  const countedPagesRef = useRef<Set<string>>(new Set());
  const lastSavedEntryRef = useRef<LibraryControls['library']['reading'][string] | null>(null);
  const controlsRef = useRef(controls);
  controlsRef.current = controls;

  const chapterThreshold = totalPages <= 1 ? 1 : Math.max(2, Math.ceil(totalPages * 0.5));
  const initialChapterCreditedRef = useRef(false);

  useEffect(() => {
    lastTickRef.current = Date.now();
    lastSavedEntryRef.current = null;
    initialChapterCreditedRef.current = false;
  }, [chapter.id]);

  useEffect(() => {
    if (initialChapterCreditedRef.current || (!controls.ready && controls.state !== 'unavailable')) return;
    initialChapterCreditedRef.current = true;
    if (recent?.chapter === chapter.id && recent.page >= chapterThreshold && (recent.chaptersRead ?? 0) > 0) {
      getCreditedChapters(item.key).add(chapter.id);
    }
  }, [controls.ready, controls.state, recent, chapter.id, chapterThreshold, item.key]);

  useEffect(() => {
    const flushRemainingTime = () => {
      const savedEntry = lastSavedEntryRef.current;
      const lib = controlsRef.current;
      if (!savedEntry || (!lib.ready && lib.state !== 'unavailable') || lib.replaying || document.hidden) return;
      const now = Date.now();
      const deltaSeconds = Math.max(0, Math.min(90, Math.round((now - lastTickRef.current) / 1000)));
      if (deltaSeconds < 3) return;
      lastTickRef.current = now;
      const updatedEntry = {
        ...savedEntry,
        updated: now,
        readSeconds: (savedEntry.readSeconds ?? 0) + deltaSeconds,
      };
      lastSavedEntryRef.current = updatedEntry;
      void lib.recordReading(updatedEntry);
    };
    window.addEventListener('pagehide', flushRemainingTime);
    return () => {
      window.removeEventListener('pagehide', flushRemainingTime);
      flushRemainingTime();
    };
  }, [chapter.id]);

  useEffect(() => {
    const chapterNumber = parseChapterNumber(chapter);
    const completedFinalChapter = isFinalChapterFinished({ page: completionPage, totalPages, neighbors, item, chapterNumber });
    const readKey = readingChapterKey(chapter.number, chapter.id);
    const alreadySaved = recent?.chapter === chapter.id && recent.page === page && !completedFinalChapter
      && (completionPage < totalPages || recent.chapterMarks?.[readKey] === true);
    if ((!controls.ready && controls.state !== 'unavailable') || controls.replaying || !resumeResolved.current || !loaded.has(page) || alreadySaved) return;
    const accountId = controls.account?.id ?? null;
    const previous = lastAttempt.current;
    if (
      previous?.accountId === accountId
      && previous.page === page
      && previous.completionPage === completionPage
      && previous.retry === resumeAttempt
      && previous.completed === completedFinalChapter
    ) return;
    lastAttempt.current = { accountId, page, completionPage, retry: resumeAttempt, completed: completedFinalChapter };

    const now = Date.now();
    const rawElapsedSec = document.hidden ? 0 : Math.round((now - lastTickRef.current) / 1000);
    const deltaSeconds = Math.max(0, Math.min(90, rawElapsedSec));
    lastTickRef.current = now;

    const pageToken = `${chapter.id}:${page}`;
    const isNewPage = !countedPagesRef.current.has(pageToken);
    if (isNewPage) countedPagesRef.current.add(pageToken);

    const credited = getCreditedChapters(item.key);
    const reachedMeaningfulProgress = completionPage >= chapterThreshold || completedFinalChapter;
    let chapterIncrement = 0;
    if (reachedMeaningfulProgress && !credited.has(chapter.id)) {
      credited.add(chapter.id);
      chapterIncrement = 1;
    }

    const baseSeconds = recent?.readSeconds ?? 0;
    const basePages = recent?.pagesRead ?? 0;
    const baseChapters = recent?.chaptersRead ?? 0;
    const { key, id, title, year, type, format, poster } = item;
    const nextEntry = {
      item: { key, id, title, year, type, format, poster },
      chapter: chapter.id,
      label: chapter.label,
      language: chapter.language,
      page,
      listPage,
      updated: now,
      readSeconds: baseSeconds + deltaSeconds,
      pagesRead: basePages + (isNewPage ? 1 : 0),
      chaptersRead: baseChapters + chapterIncrement,
      chapterMarks: { ...recent?.chapterMarks, ...(completionPage >= totalPages && totalPages > 0 ? { [readKey]: true } : {}) },
      ...(chapterNumber !== undefined ? { chapterNumber } : {}),
    };
    lastSavedEntryRef.current = nextEntry;
    void controls.recordReading(nextEntry, { completedFinalChapter });
  }, [controls, loaded, page, completionPage, totalPages, chapterThreshold, neighbors, recent, chapter, item, listPage, resumeAttempt, resumeResolved]);
}

function ReaderTapZones({
  direction,
  hudShown,
  onStepForward,
  onStepBackward,
  onToggleHud,
  onZoomIn,
  zoneClickTimerRef,
}: Readonly<{
  direction: Direction;
  hudShown: boolean;
  onStepForward: () => void;
  onStepBackward: () => void;
  onToggleHud: () => void;
  onZoomIn: () => void;
  zoneClickTimerRef: RefObject<number | undefined>;
}>) {
  const isRtl = direction === 'rtl';
  return (
    <div className="af-reader-zones" data-allow-rapid-click="">
      <button type="button" tabIndex={-1} className="af-reader-zone af-reader-zone-prev"
        aria-label={isRtl ? 'Tap zone: next page' : 'Tap zone: previous page'}
        onClick={isRtl ? onStepForward : onStepBackward} />
      <button type="button" tabIndex={-1} className="af-reader-zone af-reader-zone-center"
        aria-label={hudShown ? 'Tap zone: hide reader controls' : 'Tap zone: show reader controls'}
        onClick={() => {
          window.clearTimeout(zoneClickTimerRef.current);
          zoneClickTimerRef.current = window.setTimeout(() => { onToggleHud(); }, 220);
        }}
        onDoubleClick={event => {
          event.stopPropagation();
          window.clearTimeout(zoneClickTimerRef.current);
          onZoomIn();
        }} />
      <button type="button" tabIndex={-1} className="af-reader-zone af-reader-zone-next"
        aria-label={isRtl ? 'Tap zone: previous page' : 'Tap zone: next page'}
        onClick={isRtl ? onStepBackward : onStepForward} />
    </div>
  );
}

function useReaderThemeColor(oledMode: boolean) {
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const previousTheme = meta?.getAttribute('content') || getComputedStyle(document.documentElement).getPropertyValue('--af-canvas').trim();
    const readerBg = getComputedStyle(document.documentElement).getPropertyValue(oledMode ? '--af-oled' : '--af-reader-canvas').trim();
    if (meta) meta.setAttribute('content', readerBg);
    const prevBodyBg = document.body.style.backgroundColor;
    document.body.style.backgroundColor = readerBg;
    return () => {
      if (meta) meta.setAttribute('content', previousTheme);
      document.body.style.backgroundColor = prevBodyBg;
    };
  }, [oledMode]);
}

function usePreloadPages(
  itemId: string,
  pages: string[],
  page: number,
  layout: Layout,
  nextChapterId?: string,
) {
  const prefetchedNextRef = useRef<string>('');
  const total = pages.length;

  useEffect(() => {
    if (layout !== 'scroll') {
      for (const offset of [1, 2]) {
        const url = pages[page - 1 + offset];
        if (!url) continue;
        const img = new Image();
        img.src = url;
      }
    }
    if (!nextChapterId || page < Math.max(1, total - 1) || prefetchedNextRef.current === nextChapterId) return;
    prefetchedNextRef.current = nextChapterId;
    const controller = new AbortController();
    request<ChapterContent>(`/api/comics/${itemId}/chapters/${nextChapterId}`, { signal: controller.signal })
      .then(nextData => {
        if (controller.signal.aborted || !nextData.pages?.[0]) return;
        const img = new Image();
        img.src = nextData.pages[0];
      }).catch(() => {});
    return () => controller.abort();
  }, [page, pages, layout, total, nextChapterId, itemId]);
}

function useScrollPageTracking(options: {
  layout: Layout;
  pinHud: boolean;
  drawerTab: ActiveDrawerTab;
  windowFullscreen: boolean;
  shellRef: RefObject<HTMLDivElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  pendingAlign: RefObject<number>;
  resumeResolved: RefObject<boolean>;
  setHudVisible: (visible: boolean) => void;
  setPage: (page: number) => void;
}) {
  const { layout, pinHud, drawerTab, windowFullscreen, shellRef, stageRef, pendingAlign, resumeResolved, setHudVisible, setPage } = options;
  const lastScrollY = useRef(0);

  useEffect(() => {
    if (layout !== 'scroll') return;
    const scrollTarget = windowFullscreen ? shellRef.current : null;
    const readScrollY = () => (windowFullscreen ? (shellRef.current?.scrollTop ?? 0) : window.scrollY);
    lastScrollY.current = readScrollY();
    let timer: number | undefined;
    const onScroll = () => {
      const y = readScrollY();
      const delta = y - lastScrollY.current;
      if (!pinHud && drawerTab === null && y > 36 && delta > 8) {
        setHudVisible(false);
      }
      lastScrollY.current = y;
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const slots = stageRef.current?.children;
        if (!slots || pendingAlign.current) return;
        const activePage = findScrollActivePage(slots, Math.min(window.innerHeight * 0.35, 220));
        if (activePage !== null) {
          resumeResolved.current = true;
          setPage(activePage);
        }
      }, 100);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    scrollTarget?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      scrollTarget?.removeEventListener('scroll', onScroll);
      clearTimeout(timer);
    };
  }, [layout, pinHud, drawerTab, windowFullscreen, shellRef, stageRef, pendingAlign, resumeResolved, setHudVisible, setPage]);
}

function useStageTapToggle(
  stageWrapRef: RefObject<HTMLDivElement | null>,
  layout: Layout,
  zoom: number,
  toggleHud: () => void,
) {
  const tapOriginRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const toggleHudRef = useRef(toggleHud);
  toggleHudRef.current = toggleHud;

  useEffect(() => {
    const node = stageWrapRef.current;
    if (!node || layout !== 'scroll' || zoom > 1) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      tapOriginRef.current = { x: event.clientX, y: event.clientY, time: Date.now() };
    };
    const onClick = (event: globalThis.MouseEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest('a, button, input, select, summary, details, [role="dialog"]')) return;
      const origin = tapOriginRef.current;
      tapOriginRef.current = null;
      if (!isTapWithinThreshold(event, origin)) return;
      toggleHudRef.current();
    };
    node.addEventListener('pointerdown', onPointerDown);
    node.addEventListener('click', onClick);
    return () => {
      node.removeEventListener('pointerdown', onPointerDown);
      node.removeEventListener('click', onClick);
    };
  }, [stageWrapRef, layout, zoom]);
}

function ReaderEdgeRail({
  progressPos,
  pages,
  page,
  layout,
  activeSet,
  pct,
  onJump,
}: Readonly<{
  progressPos: EdgeProgressPos;
  pages: string[];
  page: number;
  layout: Layout;
  activeSet: Set<number>;
  pct: string;
  onJump: (num: number) => void;
}>) {
  const isCompact = useMediaQuery('(pointer: coarse), (max-width: 48rem), (max-width: 64rem) and (max-height: 31.25rem)');
  const total = pages.length;
  if (progressPos === 'off' || total <= 1) return null;
  return (
    <div className={`af-reader-edge-rail is-${progressPos}`} aria-hidden="true">
      {!isCompact && total <= 80 ? (
        pages.map((_, idx) => {
          const num = idx + 1;
          const isCurrent = layout === 'scroll' ? num === page : activeSet.has(num);
          let stateClass = '';
          if (isCurrent) stateClass = 'is-current';
          else if (num < page) stateClass = 'is-read';
          return (
            <button
              key={num}
              type="button"
              tabIndex={-1}
              className={`af-reader-edge-tick ${stateClass}`}
              title={`Page ${num} / ${total}`}
              onClick={event => { event.stopPropagation(); onJump(num); }}
            />
          );
        })
      ) : (
        <span className="af-reader-edge-fill" style={{ '--pct': pct } as CSSProperties} />
      )}
    </div>
  );
}

function ReaderFloatingChrome({
  hudShown,
  onRevealHud,
  listHref,
  item,
  chapter,
  neighbors,
  back,
  drawerTab,
  onOpenModalTab,
  fitLabel,
  onCycleFit,
  nativeFullscreen,
  onToggleFullscreen,
}: Readonly<{
  hudShown: boolean;
  onRevealHud: () => void;
  listHref: string;
  item: ReaderComic;
  chapter: Chapter;
  neighbors?: ChapterNavigation | null;
  back: string;
  drawerTab: ActiveDrawerTab;
  onOpenModalTab: (next: ActiveDrawerTab, invoker?: HTMLElement | null) => void;
  fitLabel: string;
  onCycleFit: () => void;
  nativeFullscreen: boolean;
  onToggleFullscreen: () => void;
}>) {
  const chapterSubtitle = chapter.title ? ` · ${chapter.title}` : '';
  const chapterButtonTitle = `${chapter.label}${chapterSubtitle} — Open chapters`;
  const hudTabIndex = hudShown ? 0 : -1;

  return <>
    {!hudShown && (
      <button type="button" className="af-reader-reveal-btn" onClick={onRevealHud}>
        Show reader controls
      </button>
    )}

    <div className="af-reader-float af-reader-float-back" aria-hidden={!hudShown || undefined}>
      <a className="af-reader-capsule-btn af-reader-back-pill" href={listHref} aria-label={`Back to ${item.title}`} tabIndex={hudTabIndex}>
        <Icon name="left" />
        <span className="af-reader-back-title">{item.title}</span>
      </a>
    </div>

    <div className="af-reader-float af-reader-float-chapter" aria-hidden={!hudShown || undefined}>
      <div className="af-reader-chapter-capsule">
        {neighbors?.previous
          ? <a className="af-reader-cap-arrow" data-click-guard="chapter-nav" href={neighboringHref(item.id, neighbors.previous, back)} aria-label="Previous chapter" title="Previous chapter" tabIndex={hudTabIndex}><Icon name="left" /></a>
          : <button type="button" className="af-reader-cap-arrow" disabled aria-label="No previous chapter" tabIndex={-1}><Icon name="left" /></button>}
        <button
          type="button"
          className="af-reader-cap-label"
          aria-expanded={drawerTab === 'chapters'}
          title={chapterButtonTitle}
          tabIndex={hudTabIndex}
          onClick={event => onOpenModalTab(drawerTab === 'chapters' ? null : 'chapters', event.currentTarget)}
        >
          <span className="af-reader-cap-title">{chapter.label}</span>
        </button>
        {neighbors?.next
          ? <a className="af-reader-cap-arrow" data-click-guard="chapter-nav" href={neighboringHref(item.id, neighbors.next, back)} aria-label="Next chapter" title="Next chapter" tabIndex={hudTabIndex}><Icon name="right" /></a>
          : <button type="button" className="af-reader-cap-arrow" disabled aria-label="No next chapter" tabIndex={-1}><Icon name="right" /></button>}
      </div>
    </div>

    <nav className="af-reader-float af-reader-dock" aria-label="Reader tools" aria-hidden={!hudShown || undefined}>
      <button
        type="button"
        className="af-reader-dock-btn"
        aria-label="Chapters"
        title="Chapters (G)"
        aria-expanded={drawerTab === 'chapters'}
        tabIndex={hudTabIndex}
        onClick={event => onOpenModalTab(drawerTab === 'chapters' ? null : 'chapters', event.currentTarget)}
      >
        <Icon name="book" />
      </button>
      <button
        type="button"
        className="af-reader-dock-btn"
        aria-label="Settings"
        title="Reader settings (S)"
        aria-expanded={drawerTab === 'settings'}
        tabIndex={hudTabIndex}
        onClick={event => onOpenModalTab(drawerTab === 'settings' ? null : 'settings', event.currentTarget)}
      >
        <Icon name="settings" />
      </button>
      <button
        type="button"
        className="af-reader-dock-btn"
        aria-label={`Image sizing: ${fitLabel}`}
        title={`Image sizing: ${fitLabel} (click to cycle)`}
        tabIndex={hudTabIndex}
        onClick={onCycleFit}
      >
        <FitIcon />
      </button>
      <button
        type="button"
        className="af-reader-dock-btn"
        aria-label="Fullscreen"
        title={nativeFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
        aria-pressed={nativeFullscreen}
        tabIndex={hudTabIndex}
        onClick={onToggleFullscreen}
      >
        <ExpandIcon expanded={nativeFullscreen} />
      </button>
    </nav>
  </>;
}

function ReaderBottomBar({
  hudShown,
  layout,
  direction,
  page,
  total,
  pct,
  pageIndicator,
  visiblePages,
  neighbors,
  zoom,
  onStepBackward,
  onStepForward,
  onJump,
  onAdjustZoom,
}: Readonly<{
  hudShown: boolean;
  layout: Layout;
  direction: Direction;
  page: number;
  total: number;
  pct: string;
  pageIndicator: string;
  visiblePages: number[];
  neighbors?: ChapterNavigation | null;
  zoom: number;
  onStepBackward: () => void;
  onStepForward: () => void;
  onJump: (page: number) => void;
  onAdjustZoom: (zoom: number) => void;
}>) {
  if (!hudShown) return null;
  const firstVisible = layout === 'scroll' ? page : (visiblePages[0] ?? page);
  const lastVisible = layout === 'scroll' ? page : (visiblePages.at(-1) ?? page);
  return (
    <section className="af-reader-float af-reader-float-bottom" aria-label="Reading progress">
      <div className="af-reader-bottom-pill">
        <button type="button" className="af-reader-cap-arrow" aria-label="Previous page" data-allow-rapid-click="" disabled={firstVisible <= 1 && !neighbors?.previous} onClick={onStepBackward}>
          <Icon name="left" />
        </button>
        <input
          className="af-reader-range"
          type="range"
          dir={direction}
          min={1}
          max={total}
          value={page}
          aria-label="Page progress"
          aria-valuetext={`Page ${page} of ${total}`}
          style={{ '--pct': pct } as CSSProperties}
          onChange={event => onJump(Number(event.currentTarget.value))}
        />
        <span className="af-reader-page-badge">{pageIndicator}</span>
        <button type="button" className="af-reader-cap-arrow" aria-label="Next page" data-allow-rapid-click="" disabled={lastVisible >= total && !neighbors?.next} onClick={onStepForward}>
          <Icon name="right" />
        </button>
      </div>

      {layout !== 'scroll' && (
        <fieldset className="af-reader-zoom-pill" aria-label="Zoom controls">
          <button type="button" className="af-reader-cap-arrow" aria-label="Zoom out" data-allow-rapid-click="" disabled={zoom <= 1} onClick={() => onAdjustZoom(zoom - 0.25)}>−</button>
          <button type="button" className="af-reader-zoom-val" aria-label="Reset zoom" onClick={() => onAdjustZoom(1)}>{zoom.toFixed(1)}×</button>
          <button type="button" className="af-reader-cap-arrow" aria-label="Zoom in" data-allow-rapid-click="" disabled={zoom >= 3} onClick={() => onAdjustZoom(zoom + 0.25)}>+</button>
        </fieldset>
      )}
    </section>
  );
}

function ReaderSettingsPanel({
  layout,
  onLayoutChange,
  direction,
  onDirectionChange,
  fit,
  onFitChange,
  progressPos,
  onProgressPosChange,
  offsetCover,
  onOffsetCoverChange,
  seamlessStrip,
  onSeamlessStripChange,
  pinHud,
  onPinHudChange,
  dimLevel,
  onDimLevelChange,
  grayscale,
  onGrayscaleChange,
  oledMode,
  onOledModeChange,
  zoom,
  onAdjustZoom,
  offlineProps,
}: Readonly<{
  layout: Layout;
  onLayoutChange: (val: Layout) => void;
  direction: Direction;
  onDirectionChange: (val: Direction) => void;
  fit: Fit;
  onFitChange: (val: Fit) => void;
  progressPos: EdgeProgressPos;
  onProgressPosChange: (val: EdgeProgressPos) => void;
  offsetCover: boolean;
  onOffsetCoverChange: (checked: boolean) => void;
  seamlessStrip: boolean;
  onSeamlessStripChange: (checked: boolean) => void;
  pinHud: boolean;
  onPinHudChange: (checked: boolean) => void;
  dimLevel: number;
  onDimLevelChange: (val: number) => void;
  grayscale: boolean;
  onGrayscaleChange: (checked: boolean) => void;
  oledMode: boolean;
  onOledModeChange: (checked: boolean) => void;
  zoom: number;
  onAdjustZoom: (next: number) => void;
  offlineProps: {
    cachedCurrent: boolean;
    caching: boolean;
    cachedCount: number;
    cachedBytes: number;
    autoCache: AutoCacheConfig;
    onCacheCurrent: () => void;
    onClearComicCache: () => void;
    onAutoCacheChange: (next: AutoCacheConfig) => void;
  };
}>) {
  return <>
    <div className="af-reader-control-group">
      <span className="af-reader-control-label">Page style</span>
      <fieldset className="af-reader-segmented" aria-label="Page style">
        {([['single', 'Single'], ['double', 'Double'], ['scroll', 'Long strip']] as const).map(([val, lbl]) => (
          <button key={val} type="button" aria-pressed={layout === val} onClick={() => onLayoutChange(val)}>{lbl}</button>
        ))}
      </fieldset>
    </div>

    <div className="af-reader-control-group">
      <span className="af-reader-control-label">Reading direction</span>
      <fieldset className="af-reader-segmented" aria-label="Reading direction">
        {([['rtl', 'Right to Left'], ['ltr', 'Left to Right']] as const).map(([val, lbl]) => (
          <button key={val} type="button" aria-pressed={direction === val} onClick={() => onDirectionChange(val)}>{lbl}</button>
        ))}
      </fieldset>
    </div>

    <div className="af-reader-control-group">
      <span className="af-reader-control-label">Image sizing</span>
      <fieldset className="af-reader-segmented" aria-label="Image sizing">
        {([['page', 'Fit both'], ['width', 'Fit width'], ['height', 'Fit height'], ['original', 'No limit']] as const).map(([val, lbl]) => (
          <button key={val} type="button" aria-pressed={fit === val} onClick={() => onFitChange(val)}>{lbl}</button>
        ))}
      </fieldset>
    </div>

    <div className="af-reader-control-group">
      <span className="af-reader-control-label">Progress bar</span>
      <fieldset className="af-reader-segmented" aria-label="Progress bar placement">
        {([['left', 'Left'], ['bottom', 'Bottom'], ['right', 'Right'], ['off', 'Off']] as const).map(([val, lbl]) => (
          <button key={val} type="button" aria-pressed={progressPos === val} onClick={() => onProgressPosChange(val)}>{lbl}</button>
        ))}
      </fieldset>
    </div>

    <div className="af-reader-toggles-box">
      {layout === 'double' && <SwitchField label="Offset cover page (solo page 1)" checked={offsetCover} onChange={onOffsetCoverChange} />}

      {layout === 'scroll' && <SwitchField label="Seamless strip (no page gaps)" checked={seamlessStrip} onChange={onSeamlessStripChange} />}

      <SwitchField label="Pin controls while scrolling" checked={pinHud} onChange={onPinHudChange} />
    </div>

    <div className="af-reader-divider" />

    <div className="af-reader-control-group">
      <div className="af-reader-slider-head">
        <label htmlFor="af-reader-dim" className="af-reader-control-label">Dim screen</label>
        <span className="af-meta">{dimLevel}%</span>
      </div>
      <input
        id="af-reader-dim"
        className="af-reader-range af-reader-dim-slider"
        type="range"
        min={0}
        max={60}
        step={5}
        value={dimLevel}
        style={{ '--pct': `${(dimLevel / 60) * 100}%` } as CSSProperties}
        onChange={e => onDimLevelChange(Number(e.currentTarget.value))}
      />
    </div>

    <div className="af-reader-toggles-box">
      <SwitchField label="Grayscale pages" checked={grayscale} onChange={onGrayscaleChange} />

      <SwitchField label="True black OLED canvas" checked={oledMode} onChange={onOledModeChange} />
    </div>

    <div className="af-reader-control-group">
      <span className="af-reader-control-label">Zoom ({Math.round(zoom * 100)}%)</span>
      <fieldset className="af-reader-segmented" aria-label="Zoom">
        <button type="button" aria-label="Zoom out" data-allow-rapid-click="" disabled={zoom <= 1} onClick={() => onAdjustZoom(zoom - 0.25)}>−</button>
        <button type="button" aria-pressed={zoom === 1} onClick={() => onAdjustZoom(1)}>100%</button>
        <button type="button" aria-label="Zoom in" data-allow-rapid-click="" disabled={zoom >= 3} onClick={() => onAdjustZoom(zoom + 0.25)}>+</button>
      </fieldset>
    </div>

    <div className="af-reader-control-group">
      <span className="af-reader-control-label">
        Offline reading ({offlineProps.cachedCount} cached · {formatBytesCompact(offlineProps.cachedBytes)})
      </span>
      <div className="af-reader-toggles-box">
        <SwitchField
          label={`Smart Auto-Cache (next ${offlineProps.autoCache.count} chapters)`}
          checked={offlineProps.autoCache.enabled}
          onChange={enabled => offlineProps.onAutoCacheChange({ ...offlineProps.autoCache, enabled })}
        />
        {offlineProps.autoCache.enabled && (
          <>
            <fieldset className="af-reader-segmented" aria-label="Auto-cache chapter count">
              {([3, 5, 10] as const).map(count => (
                <button
                  key={count}
                  type="button"
                  aria-pressed={offlineProps.autoCache.count === count}
                  onClick={() => offlineProps.onAutoCacheChange({ ...offlineProps.autoCache, count })}
                >
                  Next {count}
                </button>
              ))}
            </fieldset>
            <SwitchField
              label="Auto-remove read chapters"
              checked={offlineProps.autoCache.evictRead}
              onChange={evictRead => offlineProps.onAutoCacheChange({ ...offlineProps.autoCache, evictRead })}
            />
          </>
        )}
      </div>
      <div className="af-actions">
        <button
          type="button"
          className="af-button af-secondary af-control-compact"
          disabled={offlineProps.caching || offlineProps.cachedCurrent}
          onClick={offlineProps.onCacheCurrent}
        >
          {offlineProps.cachedCurrent ? 'Chapter cached offline' : (offlineProps.caching ? 'Caching…' : 'Cache this chapter')}
        </button>
        {offlineProps.cachedCount > 0 && (
          <button type="button" className="af-text-link" onClick={offlineProps.onClearComicCache}>
            Clear cache
          </button>
        )}
      </div>
    </div>

    <div className="af-reader-shortcuts">
      <span className="af-reader-control-label">Shortcuts</span>
      <div><span>Turn page</span><kbd className="af-kbd">← / →</kbd></div>
      <div><span>Toggle controls</span><kbd className="af-kbd">M / X</kbd></div>
      <div><span>Chapters</span><kbd className="af-kbd">G</kbd></div>
      <div><span>Settings</span><kbd className="af-kbd">S</kbd></div>
      <div><span>Flip RTL / LTR</span><kbd className="af-kbd">D</kbd></div>
      <div><span>Zoom</span><kbd className="af-kbd">+ / − / 0</kbd></div>
      <div><span>Fullscreen</span><kbd className="af-kbd">F</kbd></div>
    </div>
  </>;
}

function filterReaderChapters(chapterList: Chapter[], chapterFilter: string): Chapter[] {
  const needle = chapterFilter.trim().toLowerCase();
  if (!needle) return chapterList;
  return chapterList.filter(entry => (
    String(entry.number ?? '').toLowerCase().includes(needle)
    || entry.label.toLowerCase().includes(needle)
    || (entry.title?.toLowerCase().includes(needle) ?? false)
  ));
}

function ReaderChaptersPanel({
  item,
  chapter,
  total,
  credit,
  navError,
  onRetryNavigation,
  chapterList,
  chapterFilter,
  onChapterFilterChange,
  activeChapterRef,
  back,
  listHref,
  onCloseDrawer,
}: Readonly<{
  item: ReaderComic;
  chapter: Chapter;
  total: number;
  credit: string;
  navError: string;
  onRetryNavigation: () => void;
  chapterList: Chapter[];
  chapterFilter: string;
  onChapterFilterChange: (value: string) => void;
  activeChapterRef: RefObject<HTMLAnchorElement | null>;
  back: string;
  listHref: string;
  onCloseDrawer: () => void;
}>) {
  const matchingChapters = filterReaderChapters(chapterList, chapterFilter);
  return <>
    <div className="af-reader-chapter-meta">
      <strong>{item.title}</strong>
      <span className="af-meta">{comicLanguage(chapter.language)} · {total} {total === 1 ? 'page' : 'pages'}{credit ? ` · ${credit}` : ''}</span>
    </div>
    {navError && <p className="af-meta" role="alert">{navError} <button type="button" className="af-text-link" onClick={onRetryNavigation}>Retry</button></p>}
    {chapterList.length > 0 && <label className="af-reader-chapter-search-wrap">
      <span className="sr-only">Search chapters</span>
      <input
        type="search"
        className="af-input af-reader-chapter-search"
        placeholder="Search chapter # or title"
        value={chapterFilter}
        onChange={event => onChapterFilterChange(event.target.value)}
      />
    </label>}
    {chapterList.length > 0 ? <div className="af-reader-chapter-list">
      {matchingChapters.map(entry => (
        <a key={entry.id}
          ref={entry.id === chapter.id ? activeChapterRef : undefined}
          className="af-reader-chapter-item"
          aria-current={entry.id === chapter.id ? 'page' : undefined}
          href={neighboringHref(item.id, { entry, page: 1 }, back)}
          onClick={onCloseDrawer}>
          <span>{entry.label}{entry.title ? ` · ${entry.title}` : ''}</span>
          {entry.id === chapter.id && <Icon name="check" />}
        </a>
      ))}
    </div> : <p className="af-meta">Loading chapter list…</p>}
    <div className="af-reader-chapters-footer">
      <a className="af-text-link" href={listHref}><Icon name="book" /> Back to manga details</a>
    </div>
  </>;
}

function ReaderEndFooter({
  item,
  chapter,
  listHref,
  neighbors,
  back,
  transcript,
  total,
}: Readonly<{
  item: ReaderComic;
  chapter: Chapter;
  listHref: string;
  neighbors?: ChapterNavigation | null;
  back: string;
  transcript: ChapterContent['transcript'];
  total: number;
}>) {
  return (
    <div className="af-wrap af-reader-footer-wrap">
      <footer className="af-reader-end">
        <div className="af-reader-end-meta">
          <span className="af-meta">End of {chapter.label}{chapter.title ? ` · ${chapter.title}` : ''}</span>
          <a className="af-text-link" href={listHref}><Icon name="book" /> All chapters</a>
        </div>
        {neighbors && (neighbors.previous || neighbors.next) && <nav className="af-actions" aria-label="Chapter navigation after reading" data-click-guard="chapter-nav">
          {neighbors.previous && <ActionLink href={neighboringHref(item.id, neighbors.previous, back)}><Icon name="left" /> Previous chapter</ActionLink>}
          {neighbors.next && <ActionLink primary href={neighboringHref(item.id, neighbors.next, back)}>Next chapter <Icon name="right" /></ActionLink>}
        </nav>}
      </footer>
      <Transcript transcript={transcript} count={total} />
    </div>
  );
}

function ReaderStageCanvas({
  layout,
  fit,
  direction,
  seamlessStrip,
  page,
  total,
  pages,
  visiblePages,
  transcript,
  zoom,
  pan,
  pageStyle,
  hudShown,
  saveProblem,
  controlsReady,
  controlsReplaying,
  stageWrapRef,
  stageRef,
  dragStateRef,
  zoneClickTimerRef,
  onRetrySave,
  onAdjustZoom,
  onPanChange,
  onMarkLoaded,
  onStepForward,
  onStepBackward,
  onToggleHud,
}: Readonly<{
  layout: Layout;
  fit: Fit;
  direction: Direction;
  seamlessStrip: boolean;
  page: number;
  total: number;
  pages: string[];
  visiblePages: number[];
  transcript: ChapterContent['transcript'];
  zoom: number;
  pan: { x: number; y: number };
  pageStyle: CSSProperties;
  hudShown: boolean;
  saveProblem?: string;
  controlsReady: boolean;
  controlsReplaying: boolean;
  stageWrapRef: RefObject<HTMLDivElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  dragStateRef: RefObject<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>;
  zoneClickTimerRef: RefObject<number | undefined>;
  onRetrySave: () => void;
  onAdjustZoom: (next: number) => void;
  onPanChange: (next: { x: number; y: number }) => void;
  onMarkLoaded: (num: number) => void;
  onStepForward: () => void;
  onStepBackward: () => void;
  onToggleHud: () => void;
}>) {
  return (
    <div className="af-reader-stage" data-layout={layout} ref={stageWrapRef}>
      <output className="sr-only">Page {page} of {total}</output>
      {saveProblem && <p className="af-state af-reader-save-alert" role="alert">Reading position could not be saved. {saveProblem} <button className="af-text-link" type="button" disabled={!controlsReady || controlsReplaying} onClick={onRetrySave}>Retry saving position</button></p>}

      <div
        className={`af-reader-pages ${zoom > 1 ? 'is-zoomed' : ''}`}
        data-layout={layout}
        data-fit={fit}
        data-direction={direction}
        data-seamless={seamlessStrip || undefined}
        style={Object.keys(pageStyle).length ? pageStyle : undefined}
        onDoubleClick={event => {
          if (layout === 'scroll') return;
          event.stopPropagation();
          onAdjustZoom(zoom > 1 ? 1 : 2);
        }}
        onPointerDown={event => {
          if (zoom <= 1) return;
          dragStateRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: pan.x, originY: pan.y };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const drag = dragStateRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          onPanChange({ x: drag.originX + (event.clientX - drag.startX), y: drag.originY + (event.clientY - drag.startY) });
        }}
        onPointerUp={event => {
          if (dragStateRef.current?.pointerId === event.pointerId) dragStateRef.current = null;
        }}
        onPointerCancel={() => { dragStateRef.current = null; }}
        ref={stageRef}
      >
        {visiblePages.map(num => {
          const text = transcript?.pages?.[num - 1];
          return <ReaderImage key={num} page={num} src={pages[num - 1]}
            visible={layout === 'scroll' ? Math.abs(num - page) <= 2 : visiblePages.includes(num)}
            described={typeof text === 'string' && Boolean(text.trim())}
            onLoad={onMarkLoaded} />;
        })}
      </div>

      {zoom > 1 && <button type="button" className="af-reader-zoom-reset" onClick={() => onAdjustZoom(1)} aria-label="Reset zoom">
        {Math.round(zoom * 100)}% · Reset zoom
      </button>}

      {zoom <= 1 && layout !== 'scroll' && (
        <ReaderTapZones
          direction={direction}
          hudShown={hudShown}
          onStepForward={onStepForward}
          onStepBackward={onStepBackward}
          onToggleHud={onToggleHud}
          onZoomIn={() => onAdjustZoom(2)}
          zoneClickTimerRef={zoneClickTimerRef}
        />
      )}
    </div>
  );
}

function ReaderMenuDialog({
  drawerTab,
  modalCloseRef,
  modalInvokerRef,
  onTabChange,
  settingsProps,
  chaptersProps,
}: Readonly<{
  drawerTab: ActiveDrawerTab;
  modalCloseRef: RefObject<HTMLButtonElement | null>;
  modalInvokerRef: RefObject<HTMLElement | null>;
  onTabChange: (next: ActiveDrawerTab) => void;
  settingsProps: Parameters<typeof ReaderSettingsPanel>[0];
  chaptersProps: Parameters<typeof ReaderChaptersPanel>[0];
}>) {
  const handleModalTabKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = nextModalTab(event.key, drawerTab);
    onTabChange(next);
    document.getElementById(`af-reader-tab-${next}`)?.focus();
  };

  return (
    <Dialog.Root open={drawerTab !== null} onOpenChange={next => { if (!next) onTabChange(null); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="af-reader-modal-scrim" />
        <Dialog.Popup
          className="af-reader-modal"
          data-reader-dialog="true"
          aria-label="Reader menu"
          initialFocus={modalCloseRef}
          finalFocus={() => modalInvokerRef.current?.isConnected ? modalInvokerRef.current : document.getElementById('main')}
        >
          <Dialog.Title className="sr-only">Reader menu</Dialog.Title>
          <div className="af-reader-modal-head">
            <div className="af-reader-modal-tabs" role="tablist" aria-label="Reader menu sections" tabIndex={0} onKeyDown={handleModalTabKey}>
              <button
                id="af-reader-tab-settings"
                type="button"
                role="tab"
                aria-selected={drawerTab === 'settings'}
                aria-controls="af-reader-panel-settings"
                tabIndex={drawerTab === 'settings' ? 0 : -1}
                onClick={() => onTabChange('settings')}
              >Settings</button>
              <button
                id="af-reader-tab-chapters"
                type="button"
                role="tab"
                aria-selected={drawerTab === 'chapters'}
                aria-controls="af-reader-panel-chapters"
                tabIndex={drawerTab === 'chapters' ? 0 : -1}
                onClick={() => onTabChange('chapters')}
              >Chapters</button>
            </div>
            <Dialog.Close ref={modalCloseRef} className="af-icon-button af-reader-modal-close" aria-label="Close reader menu">
              <Icon name="close" />
            </Dialog.Close>
          </div>

          <div
            className="af-reader-modal-body"
            role="tabpanel"
            id={`af-reader-panel-${drawerTab ?? 'settings'}`}
            aria-labelledby={`af-reader-tab-${drawerTab ?? 'settings'}`}
          >
            {drawerTab === 'settings'
              ? <ReaderSettingsPanel {...settingsProps} />
              : <ReaderChaptersPanel {...chaptersProps} />}
          </div>
          <ModalToastHost />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ChapterReader({ data: { item, chapter, pages, transcript, offline, offlineOwner }, listPage, requestedPage, controls, back }: Readonly<{
  data: ReaderData; listPage: number; requestedPage: number; controls: LibraryControls; back: string;
}>) {
  const { notify } = useToast();
  const ownerChanged = offline && controls.ready && (controls.account?.id ?? null) !== offlineOwner;
  const serverRecent = ownerChanged || (offline && !controls.ready) ? undefined : controls.library.reading[item.key];
  const localRecent = readOfflineReading(item.key, offline ? offlineOwner ?? null : controls.ready ? controls.account?.id ?? null : offlineReadingOwner());
  const recent = localRecent && localRecent.updated > (serverRecent?.updated ?? 0) ? localRecent : serverRecent;
  const total = pages.length;
  const bounded = (p: number) => Math.max(1, Math.min(total, p));
  const resumePage = recent?.chapter === chapter.id && (controls.ready || offline) ? recent.page : 1;
  const start = bounded(requestedPage || resumePage);
  const [page, setPage] = useState(start);
  const [loaded, setLoaded] = useState<Set<number>>(() => new Set());
  const prefs = controls.library.preferences;
  const syncReaderPref = <K extends 'readerLayout' | 'readerDirection' | 'readerFit' | 'readerProgress' | 'readerDim' | 'readerGrayscale' | 'readerOled'>(
    key: K,
    val: NonNullable<LibraryControls['library']['preferences'][K]>,
    label: string,
  ) => {
    if (controls.account && controls.ready && typeof controls.setPreference === 'function') {
      void controls.setPreference(key, val, label);
    }
  };
  const [layout, setLayout] = useState<Layout>(() => prefs.readerLayout ?? readInitialLayout(item));
  const [direction, setDirection] = useState<Direction>(() => prefs.readerDirection ?? readInitialDirection(item));
  const [fit, setFit] = useState<Fit>(() => prefs.readerFit ?? readInitialFit());
  const [offsetCover, setOffsetCover] = useState<boolean>(() => readOption('comicOffsetCover', true));
  const [seamlessStrip, setSeamlessStrip] = useState<boolean>(() => readOption('comicSeamless', true));
  const [progressPos, setProgressPos] = useState<EdgeProgressPos>(() => prefs.readerProgress ?? readInitialProgressPos());
  const [oledMode, setOledMode] = useState<boolean>(() => prefs.readerOled ?? readOption('comicOled', false));
  const [dimLevel, setDimLevel] = useState<number>(() => prefs.readerDim ?? readInitialDimLevel());
  const [grayscale, setGrayscale] = useState<boolean>(() => prefs.readerGrayscale ?? readOption('comicGrayscale', false));
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragStateRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);
  const zoneClickTimerRef = useRef<number | undefined>(undefined);
  const [hudVisible, setHudVisible] = useState(true);
  const [pinHud, setPinHud] = useState<boolean>(() => readOption('comicPinHud', false));
  const [drawerTab, setDrawerTab] = useState<ActiveDrawerTab>(null);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [windowFullscreen, setWindowFullscreen] = useState(false);
  const [neighbors, setNeighbors] = useState<ChapterNavigation | null>();
  const [chapterList, setChapterList] = useState<Chapter[]>([]);
  const [chapterFilter, setChapterFilter] = useState('');
  const [navError, setNavError] = useState('');
  const [navigationAttempt, setNavigationAttempt] = useState(0);
  const [resumeAttempt, setResumeAttempt] = useState(0);
  const [autoCache, setAutoCache] = useState<AutoCacheConfig>(readAutoCacheConfig);
  const [cachedMeta, setCachedMeta] = useState<{ count: number; bytes: number; hasCurrent: boolean }>({ count: 0, bytes: 0, hasCurrent: false });
  const [cachingChapter, setCachingChapter] = useState(false);

  const refreshOfflineMeta = useCallback(() => {
    void listOfflineChapters(item.id).then(list => {
      setCachedMeta({
        count: list.length,
        bytes: list.reduce((sum, entry) => sum + entry.totalBytes, 0),
        hasCurrent: list.some(entry => entry.chapterId === chapter.id),
      });
    }).catch(() => {});
  }, [item.id, chapter.id]);

  useEffect(() => { refreshOfflineMeta(); }, [refreshOfflineMeta]);

  useEffect(() => {
    if (!autoCache.enabled || !chapterList.length || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
    const currentIndex = chapterList.findIndex(entry => entry.id === chapter.id);
    if (currentIndex < 0) return;
    const controller = new AbortController();
    void runSmartAutoCache({
      comicId: item.id,
      comicTitle: item.title,
      chapters: chapterList,
      currentIndex,
      config: autoCache,
      fetchChapterPages: async nextId => {
        const res = await request<ChapterContent>(`/api/comics/${item.id}/chapters/${nextId}`, { signal: controller.signal });
        return Array.isArray(res.pages) ? res.pages : [];
      },
      signal: controller.signal,
    }).then(() => {
      if (!controller.signal.aborted) refreshOfflineMeta();
    }).catch(() => {});
    return () => controller.abort();
  }, [autoCache, chapterList, chapter.id, item.id, item.title, refreshOfflineMeta]);

  const resumeResolved = useRef(Boolean(requestedPage || controls.state !== 'loading'));
  const pendingAlign = useRef(layout === 'scroll' && start > 1 ? start : 0);
  const [alignNonce, setAlignNonce] = useState(0);
  const shellRef = useRef<HTMLDivElement>(null);
  const stageWrapRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const activeChapterRef = useRef<HTMLAnchorElement>(null);
  const listHref = offline ? webHref('downloads') : chaptersHref(item.id, chapter.language, listPage, chapter.id, back);
  const mutationKey = `reading/${item.key}`;
  const saveProblem = controls.problems[mutationKey];

  const visiblePages = useMemo(() => {
    if (layout === 'scroll') return pages.map((_, idx) => idx + 1);
    if (layout === 'double') return doublePageSpread(page, total, offsetCover);
    return [page];
  }, [layout, page, total, offsetCover, pages]);
  const completionPage = layout === 'double' ? (visiblePages.at(-1) ?? page) : page;

  useReaderThemeColor(oledMode);
  useReaderChapters(item.id, chapter.id, chapter.language, navigationAttempt, { setNeighbors, setChapterList, setNavError });
  useSaveReadingPosition({ controls: ownerChanged ? { ...controls, ready: false, state: 'expired' } : controls, loaded, page, completionPage, totalPages: pages.length, neighbors, recent, chapter, item, listPage, resumeAttempt, resumeResolved });
  usePreloadPages(item.id, pages, page, layout, neighbors?.next?.entry.id);
  useScrollPageTracking({ layout, pinHud, drawerTab, windowFullscreen, shellRef, stageRef, pendingAlign, resumeResolved, setHudVisible, setPage });

  useEffect(() => {
    if (drawerTab !== 'chapters') return;
    const tick = requestAnimationFrame(() => {
      activeChapterRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    });
    return () => cancelAnimationFrame(tick);
  }, [drawerTab, chapterList.length]);

  useEffect(() => {
    if (!resumeResolved.current && controls.state !== 'loading') {
      resumeResolved.current = true;
      pendingAlign.current = layout === 'scroll' && start > 1 ? start : 0;
      if (layout === 'scroll' && start > 1) setAlignNonce(n => n + 1);
      setPage(start);
    }
  }, [controls.state, layout, start]);

  useEffect(() => {
    setZoom(prev => prev === 1 ? prev : 1);
    setPan(prev => prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 });
  }, [page, layout]);

  const adjustZoom = (next: number) => {
    const clamped = Math.round(Math.max(1, Math.min(3, next)) * 100) / 100;
    setZoom(clamped);
    if (clamped <= 1) setPan({ x: 0, y: 0 });
  };

  useEffect(() => {
    const onFs = () => setNativeFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  useLayoutEffect(() => {
    const target = pendingAlign.current;
    if (layout !== 'scroll') {
      pendingAlign.current = 0;
      return;
    }
    if (!target || !stageRef.current) return;
    const tick = requestAnimationFrame(() => {
      const slot = stageRef.current?.querySelector(`[data-page-number="${target}"]`);
      if (slot) slot.scrollIntoView({ block: 'start', behavior: 'instant' });
      pendingAlign.current = 0;
    });
    return () => cancelAnimationFrame(tick);
  }, [page, layout, alignNonce]);

  const jump = (next: number) => {
    const clamped = bounded(next);
    resumeResolved.current = true;
    if (layout === 'scroll') {
      pendingAlign.current = clamped;
      setAlignNonce(n => n + 1);
    } else {
      pendingAlign.current = 0;
      window.scrollTo(0, 0);
    }
    setPage(clamped);
  };

  const stepForward = () => {
    if (layout === 'scroll') {
      if (page < total) {
        jump(page + 1);
      } else if (neighbors?.next) {
        if (!claimActionCooldown('chapter-nav', NAVIGATION_CLICK_GUARD_MS)) return;
        navigate(neighboringHref(item.id, neighbors.next, back));
      }
      return;
    }
    const step = layout === 'double' ? visiblePages.length : 1;
    const next = (visiblePages.at(-1) ?? page) + 1;
    if (next <= total) {
      resumeResolved.current = true;
      setPage(next);
      window.scrollTo(0, 0);
    } else if (neighbors?.next) {
      if (!claimActionCooldown('chapter-nav', NAVIGATION_CLICK_GUARD_MS)) return;
      navigate(neighboringHref(item.id, neighbors.next, back));
    } else if (page + step <= total) {
      setPage(bounded(page + step));
    }
  };

  const stepBackward = () => {
    if (layout === 'scroll') {
      if (page > 1) {
        jump(page - 1);
      } else if (neighbors?.previous) {
        if (!claimActionCooldown('chapter-nav', NAVIGATION_CLICK_GUARD_MS)) return;
        navigate(neighboringHref(item.id, neighbors.previous, back));
      }
      return;
    }
    if (layout === 'double' && visiblePages[0] > 1) {
      const first = visiblePages[0];
      resumeResolved.current = true;
      setPage(Math.max(1, first - (offsetCover && first === 2 ? 1 : 2)));
      window.scrollTo(0, 0);
      return;
    }
    if (layout !== 'double' && page > 1) {
      resumeResolved.current = true;
      setPage(page - 1);
      window.scrollTo(0, 0);
      return;
    }
    if (neighbors?.previous) {
      if (!claimActionCooldown('chapter-nav', NAVIGATION_CLICK_GUARD_MS)) return;
      navigate(neighboringHref(item.id, neighbors.previous, back));
    }
  };

  const toggleHud = () => {
    if (pinHud) {
      setPinHud(false);
      writeOption('comicPinHud', false);
      setHudVisible(false);
    } else {
      setHudVisible(v => !v);
    }
  };

  useStageTapToggle(stageWrapRef, layout, zoom, toggleHud);

  const cycleFit = () => {
    const order: Fit[] = ['page', 'width', 'height'];
    const next = order[(order.indexOf(fit) + 1) % order.length];
    writeOption('comicFit', next);
    setFit(next);
  };

  const isFullscreen = nativeFullscreen || windowFullscreen;
  const toggleFullscreen = () => toggleReaderFullscreen(nativeFullscreen, windowFullscreen, setWindowFullscreen, shellRef.current);

  const flipDirection = () => {
    setDirection(curr => {
      const next = curr === 'rtl' ? 'ltr' : 'rtl';
      writeOption('comicDirection', next);
      return next;
    });
  };

  const modalInvokerRef = useRef<HTMLElement | null>(null);
  const modalCloseRef = useRef<HTMLButtonElement>(null);
  const openModalTab = (next: ActiveDrawerTab, invoker?: HTMLElement | null) => {
    if (next && invoker) modalInvokerRef.current = invoker;
    setDrawerTab(next);
  };
  const singleKeyEnabled = controls.library.preferences.singleKeyShortcuts !== false;
  const shortcutsRef = useRef<(event: globalThis.KeyboardEvent) => void>(() => {});
  shortcutsRef.current = (event: globalThis.KeyboardEvent) => handleReaderShortcut(event, {
    shell: shellRef.current,
    layout,
    direction,
    drawerTab,
    singleKeyEnabled,
    zoom,
    setDrawerTab,
    openModalTab,
    stepForward,
    stepBackward,
    toggleFullscreen,
    toggleHud,
    adjustZoom,
    flipDirection,
  });

  useEffect(() => {
    const timerRef = zoneClickTimerRef;
    const onKeyDown = (event: globalThis.KeyboardEvent) => shortcutsRef.current(event);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(timerRef.current);
    };
  }, []);

  const markLoaded = useCallback((num: number) => {
    setLoaded(current => current.has(num) ? current : new Set([...current, num]));
  }, []);

  const pct = total > 1 ? `${((page - 1) / (total - 1)) * 100}%` : '100%';
  const credit = comicEditionCredit(chapter);
  const hudShown = pinHud || hudVisible || drawerTab !== null;
  const pageIndicator = layout === 'double' && visiblePages.length === 2
    ? `${visiblePages[0]}–${visiblePages[1]} / ${total}`
    : `${page} / ${total}`;
  const fitLabel = FIT_LABELS[fit];
  const imageFilter = [
    dimLevel > 0 ? `brightness(${(100 - dimLevel) / 100})` : '',
    grayscale ? 'grayscale(1)' : '',
  ].filter(Boolean).join(' ') || undefined;

  const pageStyle: CSSProperties = {
    ...(zoom > 1 ? { transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})` } : {}),
    ...(imageFilter ? { filter: imageFilter } : {}),
  };

  const activeSet = useMemo(() => new Set(visiblePages), [visiblePages]);

  return <section className="af-comic-reader" aria-label="Chapter reader" data-layout={layout} data-oled={oledMode || undefined}>
    <h1 className="sr-only" tabIndex={-1}>{chapter.label}</h1>
    <div className={`af-reader-shell ${hudShown ? '' : 'is-hud-hidden'} ${windowFullscreen ? 'is-window-fullscreen' : ''}`} data-layout={layout} ref={shellRef}>
      <ReaderFloatingChrome
        hudShown={hudShown}
        onRevealHud={() => setHudVisible(true)}
        listHref={listHref}
        item={item}
        chapter={chapter}
        neighbors={neighbors}
        back={back}
        drawerTab={drawerTab}
        onOpenModalTab={openModalTab}
        fitLabel={fitLabel}
        onCycleFit={cycleFit}
        nativeFullscreen={isFullscreen}
        onToggleFullscreen={() => { toggleFullscreen().catch(() => {}); }}
      />

      <ReaderEdgeRail
        progressPos={progressPos}
        pages={pages}
        page={page}
        layout={layout}
        activeSet={activeSet}
        pct={pct}
        onJump={jump}
      />

      <ReaderStageCanvas
        layout={layout}
        fit={fit}
        direction={direction}
        seamlessStrip={seamlessStrip}
        page={page}
        total={total}
        pages={pages}
        visiblePages={visiblePages}
        transcript={transcript}
        zoom={zoom}
        pan={pan}
        pageStyle={pageStyle}
        hudShown={hudShown}
        saveProblem={saveProblem}
        controlsReady={controls.ready}
        controlsReplaying={controls.replaying}
        stageWrapRef={stageWrapRef}
        stageRef={stageRef}
        dragStateRef={dragStateRef}
        zoneClickTimerRef={zoneClickTimerRef}
        onRetrySave={() => setResumeAttempt(v => v + 1)}
        onAdjustZoom={adjustZoom}
        onPanChange={setPan}
        onMarkLoaded={markLoaded}
        onStepForward={stepForward}
        onStepBackward={stepBackward}
        onToggleHud={toggleHud}
      />

      <ReaderBottomBar
        hudShown={hudShown}
        layout={layout}
        direction={direction}
        page={page}
        total={total}
        pct={pct}
        pageIndicator={pageIndicator}
        visiblePages={visiblePages}
        neighbors={neighbors}
        zoom={zoom}
        onStepBackward={stepBackward}
        onStepForward={stepForward}
        onJump={jump}
        onAdjustZoom={adjustZoom}
      />

      <ReaderMenuDialog
        drawerTab={drawerTab}
        modalCloseRef={modalCloseRef}
        modalInvokerRef={modalInvokerRef}
        onTabChange={setDrawerTab}
        settingsProps={{
          layout,
          onLayoutChange: val => {
            writeOption('comicLayout', val);
            if (val === 'scroll' && page > 1) {
              pendingAlign.current = page;
              setAlignNonce(n => n + 1);
            } else {
              pendingAlign.current = 0;
            }
            setLayout(val);
            syncReaderPref('readerLayout', val, 'Reader layout');
          },
          direction,
          onDirectionChange: val => { writeOption('comicDirection', val); setDirection(val); syncReaderPref('readerDirection', val, 'Reading direction'); },
          fit,
          onFitChange: val => { writeOption('comicFit', val); setFit(val); syncReaderPref('readerFit', val, 'Page fit'); },
          progressPos,
          onProgressPosChange: val => { writeOption('comicProgressPos', val); setProgressPos(val); syncReaderPref('readerProgress', val, 'Progress bar'); },
          offsetCover,
          onOffsetCoverChange: checked => { setOffsetCover(checked); writeOption('comicOffsetCover', checked); },
          seamlessStrip,
          onSeamlessStripChange: checked => { setSeamlessStrip(checked); writeOption('comicSeamless', checked); },
          pinHud,
          onPinHudChange: checked => { setPinHud(checked); setHudVisible(true); writeOption('comicPinHud', checked); },
          dimLevel,
          onDimLevelChange: next => { setDimLevel(next); writeOption('comicDim', next); syncReaderPref('readerDim', next, 'Reader dimming'); },
          grayscale,
          onGrayscaleChange: checked => { setGrayscale(checked); writeOption('comicGrayscale', checked); syncReaderPref('readerGrayscale', checked, 'Grayscale mode'); },
          oledMode,
          onOledModeChange: checked => { setOledMode(checked); writeOption('comicOled', checked); syncReaderPref('readerOled', checked, 'OLED canvas'); },
          zoom,
          onAdjustZoom: adjustZoom,
          offlineProps: {
            cachedCurrent: cachedMeta.hasCurrent,
            caching: cachingChapter,
            cachedCount: cachedMeta.count,
            cachedBytes: cachedMeta.bytes,
            autoCache,
            onCacheCurrent: () => {
              if (cachingChapter) return;
              setCachingChapter(true);
              void cacheChapterOffline({
                comicId: item.id,
                comicTitle: item.title,
                chapterId: chapter.id,
                chapterLabel: chapter.label,
                language: chapter.language,
                pages,
                chapters: chapterList,
              }).then(() => refreshOfflineMeta()).catch(error => notify({ tone: 'error', message: error instanceof Error ? error.message : 'This chapter could not be downloaded.' })).finally(() => setCachingChapter(false));
            },
            onClearComicCache: () => {
              void clearOfflineChapters(item.id).then(() => refreshOfflineMeta()).catch(error => notify({ tone: 'error', message: error instanceof Error ? error.message : 'Could not remove downloads.' }));
            },
            onAutoCacheChange: next => {
              setAutoCache(next);
              writeAutoCacheConfig(next);
            },
          },
        }}
        chaptersProps={{
          item,
          chapter,
          total,
          credit,
          navError,
          onRetryNavigation: () => { setNavError(''); setNavigationAttempt(v => v + 1); },
          chapterList,
          chapterFilter,
          onChapterFilterChange: setChapterFilter,
          activeChapterRef,
          back,
          listHref,
          onCloseDrawer: () => setDrawerTab(null),
        }}
      />
      <ReaderEndFooter
        item={item}
        chapter={chapter}
        listHref={listHref}
        neighbors={neighbors}
        back={back}
        transcript={transcript}
        total={total}
      />
    </div>
  </section>;
}
