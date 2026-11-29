import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Dialog } from '@base-ui/react/dialog';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlayerPortal, PlayerPortalContext, PlayerScrollArea, usePlayerFullscreen } from '../player/PlayerViewport';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function Harness() {
  const stageRef = useRef<HTMLDivElement>(null);
  const { isFullscreen, windowFullscreen, toggleFullscreen } = usePlayerFullscreen(stageRef);
  const [open, setOpen] = useState(false);
  return <PlayerPortalContext.Provider value={isFullscreen ? stageRef : undefined}>
    <div ref={stageRef} data-testid="stage" data-expanded={windowFullscreen}>
      <button onClick={toggleFullscreen}>{isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}</button>
      <button onClick={() => setOpen(true)}>Subtitles</button>
    </div>
    <Dialog.Root open={open} onOpenChange={setOpen}><PlayerPortal>
      <Dialog.Backdrop />
      <Dialog.Popup><Dialog.Title>Subtitles</Dialog.Title><Dialog.Close>Close subtitles</Dialog.Close></Dialog.Popup>
    </PlayerPortal></Dialog.Root>
  </PlayerPortalContext.Provider>;
}

describe('Player fullscreen and overlays', () => {
  it('expands unsupported browsers and keeps sheets inside the fullscreen stage', () => {
    Object.defineProperty(document, 'fullscreenEnabled', { get: () => false, configurable: true });
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }));
    const stage = screen.getByTestId('stage');
    expect(stage.getAttribute('data-expanded')).toBe('true');
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.click(screen.getByRole('button', { name: 'Subtitles' }));
    expect(stage.contains(screen.getByRole('dialog', { name: 'Subtitles' }))).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(stage.getAttribute('data-expanded')).toBe('true');
    expect(screen.queryByRole('dialog', { name: 'Subtitles' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Exit fullscreen' }));
    expect(stage.getAttribute('data-expanded')).toBe('false');
    expect(document.body.style.overflow).toBe('');
  });

  it('falls back after a rejected fullscreen request and restores page scrolling on unmount', async () => {
    Object.defineProperty(document, 'fullscreenEnabled', { get: () => true, configurable: true });
    const { unmount } = render(<Harness />);
    const request = vi.fn().mockRejectedValue(new Error('Unsupported fullscreen'));
    screen.getByTestId('stage').requestFullscreen = request;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' })); });
    expect(request).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeTruthy();
    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('tracks native fullscreen changes and returns sheets to the body after exit', () => {
    render(<Harness />);
    const stage = screen.getByTestId('stage');
    Object.defineProperty(document, 'fullscreenElement', { get: () => stage, configurable: true });
    act(() => document.dispatchEvent(new Event('fullscreenchange')));
    expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Subtitles' }));
    expect(stage.contains(screen.getByRole('dialog'))).toBe(true);
    Object.defineProperty(document, 'fullscreenElement', { get: () => null, configurable: true });
    act(() => document.dispatchEvent(new Event('fullscreenchange')));
    expect(stage.contains(screen.getByRole('dialog'))).toBe(false);
  });

  it('reveals more content only while a scroll area has hidden options', () => {
    const { container } = render(<PlayerScrollArea moreLabel="More tracks below"><div>Tracks</div></PlayerScrollArea>);
    const scroller = container.querySelector('.af-sheet-body')!;
    Object.defineProperties(scroller, { clientHeight: { value: 100 }, scrollHeight: { value: 300 }, scrollTop: { value: 0, writable: true } });
    const scrollBy = vi.fn();
    Object.defineProperty(scroller, 'scrollBy', { value: scrollBy });
    fireEvent.scroll(scroller);
    fireEvent.click(screen.getByRole('button', { name: 'More tracks below' }));
    expect(scrollBy).toHaveBeenCalledWith({ top: 70, behavior: 'auto' });
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);
    expect(screen.queryByRole('button', { name: 'More tracks below' })).toBeNull();
  });
});
