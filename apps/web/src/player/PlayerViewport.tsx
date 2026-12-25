import { Dialog } from '@base-ui/react/dialog';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

export const MOBILE_PLAYER_QUERY = '(max-width: 720px), (max-width: 1024px) and (max-height: 500px)';
export const PlayerPortalContext = createContext<RefObject<HTMLDivElement | null> | undefined>(undefined);

export function PlayerPortal({ children }: Readonly<{ children: ReactNode }>) {
  const container = useContext(PlayerPortalContext);
  return <Dialog.Portal container={container}>{children}</Dialog.Portal>;
}

// Keep custom controls and captions available when element fullscreen is unsupported (e.g. iPhone).
export function usePlayerFullscreen(stageRef: RefObject<HTMLDivElement | null>) {
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [windowFullscreen, setWindowFullscreen] = useState(false);
  const inlineScroll = useRef<number | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const update = () => setNativeFullscreen(Boolean(stageRef.current && document.fullscreenElement === stageRef.current));
    document.addEventListener('fullscreenchange', update);
    return () => { mounted.current = false; document.removeEventListener('fullscreenchange', update); };
  }, [stageRef]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!windowFullscreen || !stage) return;
    const restoreFocus = document.activeElement;
    // Keep the existing video mounted. Only its ancestor path and the sheets
    // portaled inside the stage should remain interactive in fallback fullscreen.
    const background: HTMLElement[] = [];
    for (let node: HTMLElement = stage; node.parentElement && node !== document.body; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling !== node && sibling instanceof HTMLElement && !sibling.hasAttribute('inert')) {
          sibling.setAttribute('inert', '');
          background.push(sibling);
        }
      }
    }
    if (!stage.contains(restoreFocus)) stage.querySelector<HTMLElement>('.af-video-box')?.focus({ preventScroll: true });
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !stageRef.current?.querySelector('[role="dialog"], [role="listbox"]')) {
        event.preventDefault();
        setWindowFullscreen(false);
      }
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener('keydown', escape);
      for (const sibling of background) sibling.removeAttribute('inert');
      if (restoreFocus instanceof HTMLElement && restoreFocus.isConnected) restoreFocus.focus({ preventScroll: true });
    };
  }, [windowFullscreen, stageRef]);

  // Rotation can scroll the document underneath a fixed stage. Restore only
  // on a return to the inline player, never when navigating away.
  useLayoutEffect(() => {
    if (windowFullscreen || inlineScroll.current === null) return;
    const top = inlineScroll.current;
    inlineScroll.current = null;
    if (window.scrollY !== top) window.scrollTo({ top, behavior: 'instant' });
  }, [windowFullscreen]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) { void document.exitFullscreen().catch(() => {}); return; }
    if (windowFullscreen) { setWindowFullscreen(false); return; }
    const stage = stageRef.current;
    if (!stage) return;
    const enterFallback = () => {
      if (!mounted.current) return;
      inlineScroll.current = window.scrollY;
      setWindowFullscreen(true);
    };
    if (document.fullscreenEnabled && stage.requestFullscreen) {
      void stage.requestFullscreen().catch(enterFallback);
    } else enterFallback();
  }, [stageRef, windowFullscreen]);
  return { isFullscreen: nativeFullscreen || windowFullscreen, windowFullscreen, toggleFullscreen };
}

export function PlayerScrollArea({ children, className = '', moreLabel = 'More options below' }: Readonly<{
  children: ReactNode; className?: string; moreLabel?: string;
}>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const update = useCallback(() => {
    const el = scrollRef.current;
    setMore(Boolean(el && el.scrollHeight - el.clientHeight - el.scrollTop > 2));
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [children, update]);
  return <div className="af-player-scroll-wrap">
    <div ref={scrollRef} className={`af-sheet-body ${className}`} onScroll={update}>{children}</div>
    {more && <button type="button" className="af-player-scroll-more" onClick={() => {
      const el = scrollRef.current;
      el?.scrollBy({ top: el.clientHeight * 0.7, behavior: 'auto' });
    }}>{moreLabel}</button>}
  </div>;
}
