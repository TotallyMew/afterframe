import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTvFocus, collectSpatialCandidates, TvControlsHost } from '../TvControls';
import { ToastProvider } from '../Toast';
import { isShortcutBlocked } from '../player/stageShortcuts';
import type { Library } from '../library';
import { SwitchField } from '../UiControls';

const library = { saved: {}, watched: {}, ratings: {}, progress: {}, preferences: {}, reading: {}, history: {}, notifications: {}, folders: {} } as Library;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = Number(this.dataset.top ?? 0);
    return { left: 0, right: 100, top, bottom: top + 44, width: 100, height: 44, x: 0, y: top, toJSON: () => ({}) };
  });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.tvInput;
});

describe('automatic directional navigation', () => {
  it('keeps focus on a switch while its setting is saving and blocks duplicate mutations', () => {
    const change = vi.fn();
    const { rerender } = render(<SwitchField label="Skip intro" checked={false} onChange={change} />);
    const toggle = screen.getByRole('switch'); toggle.focus();
    rerender(<SwitchField label="Skip intro" checked busy onChange={change} />);
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);
    expect(change).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(toggle);
  });
  it('toggles a settings switch with OK and leaves it using Down', () => {
    render(<ToastProvider><div role="dialog"><input type="checkbox" role="switch" aria-label="Skip intro" data-top="0" /><button data-top="100">Next setting</button></div><TvControlsHost library={library} isPlayer={false} /></ToastProvider>);
    const toggle = screen.getByRole('switch'); toggle.focus();
    fireEvent.keyDown(toggle, { key: 'Enter' });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.keyDown(toggle, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button'));
  });

  it('leaves a library search field with Down while preserving text editing keys', () => {
    render(<ToastProvider><main><input aria-label="Search titles" data-top="0" /><button data-top="100">All titles</button></main><TvControlsHost library={library} isPlayer={false} /></ToastProvider>);
    const input = screen.getByRole('textbox'); input.focus();
    expect(fireEvent.keyDown(input, { key: 'ArrowLeft' })).toBe(true);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button'));
  });

  it('prioritizes visible Resume over an offscreen empty library CTA and the card details link', () => {
    render(<ToastProvider><main><h1 tabIndex={-1}>Library</h1><article className="af-up-next-card"><a data-top="100" href="/tv/1">Details</a><a data-top="150" className="af-primary" href="/tv/1/s1e1">Resume</a></article><button className="af-primary" data-top="2000">Browse movies</button></main><TvControlsHost library={library} isPlayer={false} /></ToastProvider>);
    screen.getByRole('heading').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Resume' }));
  });

  it('moves from the hero into Continue Watching before its auxiliary heading buttons', () => {
    render(<ToastProvider><main><section className="af-hero"><div className="af-hero-actions"><button data-top="100">Play</button></div><button data-top="160">Next featured film</button></section><section className="af-section"><button data-top="210">Watch history</button><div className="af-up-next-rail"><article className="af-up-next-card"><a className="af-primary" data-top="280" href="/tv/1/s1e1">Resume</a></article></div></section></main><TvControlsHost library={library} isPlayer={false} /></ToastProvider>);
    screen.getByRole('button', { name: 'Play' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Resume' }));
  });

  it('starts on the visible hero action and returns there from Continue Watching', () => {
    render(<ToastProvider><header className="af-header"><a href="/">Home</a></header><main><section className="af-hero"><div className="af-actions"><button className="af-primary" data-top="100">Play</button></div></section><section className="af-section"><div className="af-up-next-rail"><article className="af-up-next-card"><a className="af-primary" data-top="280" href="/tv/1/s1e1">Resume</a></article></div></section></main><TvControlsHost library={library} isPlayer={false} /></ToastProvider>);
    screen.getByRole('link', { name: 'Home' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Play' }));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Resume' }));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Play' }));
  });

  it('preserves desktop player arrow shortcuts while letting explicit TV input navigate spatially', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    render(<ToastProvider><main><h1 tabIndex={-1}>Movie</h1><button className="af-player-play-btn">Play</button></main><TvControlsHost library={library} isPlayer /></ToastProvider>);
    const heading = screen.getByRole('heading');
    heading.focus();
    expect(isShortcutBlocked(new KeyboardEvent('keydown', { key: 'ArrowRight' }))).toBe(false);
    fireEvent.keyDown(heading, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(heading);
    fireEvent.keyDown(heading, { key: 'Escape' });
    expect(back).not.toHaveBeenCalled();

    // Explicit TV hardware key activates TV navigation mode
    fireEvent.keyDown(heading, { key: 'BrowserBack' });
    expect(back).toHaveBeenCalledOnce();
    expect(isShortcutBlocked(new KeyboardEvent('keydown', { key: 'ArrowRight' }))).toBe(true);
    fireEvent.keyDown(heading, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('button'));
  });

  it('does not hijack ArrowUp/ArrowDown inside textarea or select fields', () => {
    render(<ToastProvider>
      <main>
        <textarea aria-label="Notes" data-top="0" />
        <select aria-label="Sort" data-top="60"><option>One</option></select>
        <button data-top="120">Save</button>
      </main>
      <TvControlsHost library={library} isPlayer={false} />
    </ToastProvider>);
    const textarea = screen.getByLabelText('Notes');
    textarea.focus();
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(textarea);
    const select = screen.getByLabelText('Sort');
    select.focus();
    fireEvent.keyDown(select, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(select);
  });

  it('closes settings on Back before attempting page navigation', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const close = vi.fn();
    render(<ToastProvider><div role="dialog"><button aria-label="Close settings" onClick={close}>Close</button><button data-top="100">General</button></div><TvControlsHost library={library} isPlayer={false} /></ToastProvider>);
    screen.getByRole('button', { name: 'General' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Backspace' });
    expect(close).toHaveBeenCalledOnce(); expect(back).not.toHaveBeenCalled();
  });

  it('lets Back leave a closed composite control inside settings', () => {
    const close = vi.fn();
    render(<ToastProvider><div role="dialog"><button aria-label="Close settings" onClick={close}>Close</button><button role="combobox" aria-expanded="false">Quality</button></div><TvControlsHost library={library} isPlayer={false} /></ToastProvider>);
    screen.getByRole('combobox').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Backspace' });
    expect(close).toHaveBeenCalledOnce();
  });
  it('reaches the header from content without enabling a mode', () => {
    render(<ToastProvider>
      <header className="af-header"><a href="/movies" data-top="0">Movies</a></header>
      <main id="main"><button data-top="200">Play</button></main>
      <TvControlsHost library={library} isPlayer={false} />
    </ToastProvider>);
    screen.getByRole('button', { name: 'Play' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Movies' }));
  });

  it('scopes navigation to a dialog even when aria-modal is absent', () => {
    render(<ToastProvider>
      <main id="main" aria-hidden="true"><button>Background</button></main>
      <div role="dialog" onKeyDown={event => event.stopPropagation()}>
        <button data-top="0">Close settings</button><button data-top="100">General</button>
      </div>
      <TvControlsHost library={library} isPlayer={false} />
    </ToastProvider>);
    expect(collectSpatialCandidates().map(el => el.textContent)).toEqual(['Close settings', 'General']);
    screen.getByRole('button', { name: 'Close settings' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'General' }));
  });

  it('focuses a disclosure summary and excludes its collapsed controls', () => {
    render(<ToastProvider>
      <main id="main">
        <button data-top="100">Mark completed</button>
        <details><summary data-top="160">Rate &amp; organize</summary><button data-top="180">Add personal note</button></details>
      </main>
      <TvControlsHost library={library} isPlayer={false} />
    </ToastProvider>);
    expect(collectSpatialCandidates().map(el => el.textContent)).toEqual(['Mark completed', 'Rate & organize']);
    screen.getByRole('button', { name: 'Mark completed' }).focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.tagName).toBe('SUMMARY');
  });

  it('does not track an element that could not receive focus', () => {
    render(<button>Visible control</button>);
    const button = screen.getByRole('button');
    applyTvFocus(button);
    applyTvFocus(document.createElement('button'));
    expect(document.querySelector('.af-tv-focused')).toBe(button);
    expect(document.activeElement).toBe(button);
  });

  it('leaves reader page-turning and scrolling keys to the reader', () => {
    render(<ToastProvider>
      <main id="main"><h1 tabIndex={-1}>Chapter</h1><button>Next chapter</button></main>
      <TvControlsHost library={library} isPlayer={false} isReader />
    </ToastProvider>);
    const heading = screen.getByRole('heading');
    heading.focus();
    expect(fireEvent.keyDown(heading, { key: 'ArrowDown' })).toBe(true);
    expect(document.activeElement).toBe(heading);
  });

  it('uses remote focus and Back on non-mouse players', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    render(<ToastProvider>
      <main id="main"><h1 tabIndex={-1}>Movie</h1><button className="af-player-play-btn">Play</button></main>
      <TvControlsHost library={library} isPlayer />
    </ToastProvider>);
    screen.getByRole('heading').focus();
    expect(isShortcutBlocked(new KeyboardEvent('keydown', { key: 'ArrowRight' }))).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Play' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Backspace' });
    expect(back).toHaveBeenCalledOnce();
  });
});
