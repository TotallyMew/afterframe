import { useCallback, useEffect, useRef, useState } from 'react';
import type { Season } from './catalog';
import { Icon } from './components';

const SCROLL_EDGE_THRESHOLD = 4;
const ACTIVE_TAB_MARGIN = 16;

function prefersReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('reduce-motion')) {
    return true;
  }
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

function scrollHorizontally(node: HTMLElement, left: number, instant = false): void {
  const maxScroll = Math.max(0, node.scrollWidth - node.clientWidth);
  const target = Math.max(0, Math.min(maxScroll, left));
  if (typeof node.scrollTo === 'function') {
    node.scrollTo({
      left: target,
      behavior: instant || prefersReducedMotion() ? 'instant' : 'smooth',
    });
  } else {
    node.scrollLeft = target;
  }
}

export function SeasonTabs({
  seasons,
  season,
  onSelectSeason,
  ariaLabel = 'Seasons',
  idPrefix,
  className = '',
  compactLabels = false,
}: Readonly<{
  seasons: readonly Season[];
  season: number | undefined;
  onSelectSeason: (seasonNumber: number) => void;
  ariaLabel?: string;
  idPrefix?: string;
  className?: string;
  compactLabels?: boolean;
}>) {
  const listRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  const measureEdges = useCallback(() => {
    const node = listRef.current;
    if (!node) return;
    const left = node.scrollLeft > SCROLL_EDGE_THRESHOLD;
    const right = node.scrollWidth - node.clientWidth - node.scrollLeft > SCROLL_EDGE_THRESHOLD;
    setEdges(current => (current.left === left && current.right === right ? current : { left, right }));
  }, []);

  useEffect(() => {
    const node = listRef.current;
    if (!node) return;
    measureEdges();
    const onScroll = () => measureEdges();
    node.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measureEdges) : null;
    observer?.observe(node);
    return () => {
      node.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      observer?.disconnect();
    };
  }, [measureEdges, seasons.length, compactLabels]);

  useEffect(() => {
    const node = listRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaY === 0 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const maxScroll = node.scrollWidth - node.clientWidth;
      if (maxScroll <= 1) return;
      const canLeft = node.scrollLeft > 0;
      const canRight = node.scrollLeft < maxScroll - 1;
      if ((event.deltaY > 0 && canRight) || (event.deltaY < 0 && canLeft)) {
        event.preventDefault();
        node.scrollLeft = Math.max(0, Math.min(maxScroll, node.scrollLeft + event.deltaY));
      }
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, [seasons.length]);

  useEffect(() => {
    const node = listRef.current;
    if (!node) return;
    const activeTab = node.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!activeTab) return;
    const maxScroll = node.scrollWidth - node.clientWidth;
    if (maxScroll <= 1) return;
    const tabLeft = activeTab.offsetLeft;
    const tabRight = tabLeft + activeTab.offsetWidth;
    const viewLeft = node.scrollLeft;
    const viewRight = viewLeft + node.clientWidth;
    if (tabLeft < viewLeft + ACTIVE_TAB_MARGIN) {
      scrollHorizontally(node, tabLeft - ACTIVE_TAB_MARGIN);
    } else if (tabRight > viewRight - ACTIVE_TAB_MARGIN) {
      scrollHorizontally(node, tabRight - node.clientWidth + ACTIVE_TAB_MARGIN);
    }
  }, [season, seasons.length]);

  if (seasons.length <= 1) return null;

  const overflowing = edges.left || edges.right;

  function scrollTabs(direction: -1 | 1) {
    const node = listRef.current;
    if (!node) return;
    const step = Math.max(120, Math.round(node.clientWidth * 0.7));
    scrollHorizontally(node, node.scrollLeft + direction * step);
  }

  const wrapClasses = [
    'af-season-tabs-wrap',
    className,
    edges.left ? 'can-scroll-left' : '',
    edges.right ? 'can-scroll-right' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={wrapClasses}>
      {overflowing && (
        <button
          type="button"
          className="af-icon-button af-season-scroll-btn is-left"
          aria-label="Scroll seasons left"
          disabled={!edges.left}
          onClick={() => scrollTabs(-1)}
        >
          <Icon name="left" size="sm" />
        </button>
      )}
      <div
        ref={listRef}
        className={`af-season-tabs ${className}`.trim()}
        role="tablist"
        aria-label={ariaLabel}
      >
        {seasons.map((option, idx) => (
          <button
            key={option.season_number}
            id={idPrefix ? `${idPrefix}-${option.season_number}` : undefined}
            type="button"
            role="tab"
            aria-selected={season === option.season_number}
            tabIndex={season === option.season_number ? 0 : -1}
            className="af-season-tab"
            onClick={() => onSelectSeason(option.season_number)}
            onKeyDown={event => {
              let nextIdx = -1;
              if (event.key === 'ArrowRight') nextIdx = (idx + 1) % seasons.length;
              else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + seasons.length) % seasons.length;
              else if (event.key === 'Home') nextIdx = 0;
              else if (event.key === 'End') nextIdx = seasons.length - 1;
              if (nextIdx < 0) return;
              event.preventDefault();
              onSelectSeason(seasons[nextIdx].season_number);
              const tabs = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              tabs?.[nextIdx]?.focus();
            }}
          >
            {compactLabels ? (option.season_number === 0 ? 'Specials' : `S${option.season_number}`) : option.name}
          </button>
        ))}
      </div>
      {overflowing && (
        <button
          type="button"
          className="af-icon-button af-season-scroll-btn is-right"
          aria-label="Scroll seasons right"
          disabled={!edges.right}
          onClick={() => scrollTabs(1)}
        >
          <Icon name="right" size="sm" />
        </button>
      )}
    </div>
  );
}
