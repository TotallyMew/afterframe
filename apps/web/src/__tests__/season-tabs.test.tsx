import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Season } from '../catalog';
import { SeasonTabs } from '../SeasonTabs';

function makeSeasons(count: number): Season[] {
  return Array.from({ length: count }, (_, idx) => ({
    season_number: idx + 1,
    name: `Season ${idx + 1}`,
    episode_count: 12,
  }));
}

function mockOverflowMetrics(
  tablist: HTMLElement,
  metrics: { clientWidth: number; scrollWidth: number; scrollLeft?: number },
) {
  let scrollLeftValue = metrics.scrollLeft ?? 0;
  Object.defineProperty(tablist, 'clientWidth', { configurable: true, get: () => metrics.clientWidth });
  Object.defineProperty(tablist, 'scrollWidth', { configurable: true, get: () => metrics.scrollWidth });
  Object.defineProperty(tablist, 'scrollLeft', {
    configurable: true,
    get: () => scrollLeftValue,
    set: (value: number) => { scrollLeftValue = value; },
  });
  return () => scrollLeftValue;
}

describe('SeasonTabs', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('hides scroll buttons when seasons fit and shows them when overflowing', () => {
    const seasons = makeSeasons(20);
    const onSelectSeason = vi.fn();

    const { rerender } = render(
      <SeasonTabs seasons={seasons} season={1} onSelectSeason={onSelectSeason} />,
    );

    const tablist = screen.getByRole('tablist', { name: 'Seasons' });
    expect(screen.queryByRole('button', { name: 'Scroll seasons left' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Scroll seasons right' })).toBeNull();

    mockOverflowMetrics(tablist, { clientWidth: 400, scrollWidth: 1600, scrollLeft: 0 });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    const leftBtn = screen.getByRole('button', { name: 'Scroll seasons left' }) as HTMLButtonElement;
    const rightBtn = screen.getByRole('button', { name: 'Scroll seasons right' }) as HTMLButtonElement;
    expect(leftBtn.disabled).toBe(true);
    expect(rightBtn.disabled).toBe(false);

    fireEvent.click(rightBtn);
    expect(tablist.scrollLeft).toBeGreaterThan(0);

    fireEvent.scroll(tablist);
    expect((screen.getByRole('button', { name: 'Scroll seasons left' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Scroll seasons left' }));
    expect(tablist.scrollLeft).toBe(0);

    // Compact labels mode for player drawer
    rerender(
      <SeasonTabs
        seasons={[...seasons, { season_number: 0, name: 'Specials', episode_count: 3 }]}
        season={1}
        onSelectSeason={onSelectSeason}
        compactLabels
      />,
    );
    expect(screen.getByRole('tab', { name: 'S1' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'S20' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Specials' })).toBeTruthy();
  });

  it('translates vertical wheel events into horizontal scroll when overflowing', () => {
    const seasons = makeSeasons(15);
    render(<SeasonTabs seasons={seasons} season={1} onSelectSeason={vi.fn()} />);

    const tablist = screen.getByRole('tablist', { name: 'Seasons' });
    const getScrollLeft = mockOverflowMetrics(tablist, { clientWidth: 320, scrollWidth: 1200, scrollLeft: 0 });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    const wheelRight = new WheelEvent('wheel', { deltaY: 140, bubbles: true, cancelable: true });
    tablist.dispatchEvent(wheelRight);
    expect(wheelRight.defaultPrevented).toBe(true);
    expect(getScrollLeft()).toBe(140);

    const wheelLeft = new WheelEvent('wheel', { deltaY: -80, bubbles: true, cancelable: true });
    tablist.dispatchEvent(wheelLeft);
    expect(wheelLeft.defaultPrevented).toBe(true);
    expect(getScrollLeft()).toBe(60);
  });

  it('supports ArrowLeft, ArrowRight, Home, and End keyboard navigation', () => {
    const seasons = makeSeasons(4);
    const onSelectSeason = vi.fn();
    render(<SeasonTabs seasons={seasons} season={1} onSelectSeason={onSelectSeason} />);

    const s1 = screen.getByRole('tab', { name: 'Season 1' });
    s1.focus();

    fireEvent.keyDown(s1, { key: 'ArrowRight' });
    expect(onSelectSeason).toHaveBeenLastCalledWith(2);
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Season 2' }));

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Season 2' }), { key: 'End' });
    expect(onSelectSeason).toHaveBeenLastCalledWith(4);
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Season 4' }));

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Season 4' }), { key: 'ArrowRight' });
    expect(onSelectSeason).toHaveBeenLastCalledWith(1);

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Season 1' }), { key: 'Home' });
    expect(onSelectSeason).toHaveBeenLastCalledWith(1);

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Season 1' }), { key: 'ArrowLeft' });
    expect(onSelectSeason).toHaveBeenLastCalledWith(4);
  });
});
