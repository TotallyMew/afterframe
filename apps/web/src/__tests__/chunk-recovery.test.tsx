import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isChunkLoadError,
  markHardReloadNeeded,
  reloadForChunkError,
  resetHardReloadFlag,
} from '../chunk-recovery';
import { handleSpaClick } from '../router';

describe('chunk recovery & deploy reload', () => {
  afterEach(() => {
    sessionStorage.clear();
    resetHardReloadFlag();
  });

  it('recognizes dynamic import and preload chunk errors', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://example.com/assets/Home-abc.js'))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/Home-abc.css'))).toBe(true);
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });

  it('reloads once per route and prevents reload loops within cooldown', () => {
    const reload = vi.fn();
    expect(reloadForChunkError('/', 100_000, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // Same route within 20s cooldown is suppressed
    expect(reloadForChunkError('/', 105_000, reload)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // Different route or after cooldown reloads again
    expect(reloadForChunkError('/anime', 106_000, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);

    expect(reloadForChunkError('/anime', 130_000, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(3);

    const prevOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    try {
      expect(reloadForChunkError('/comics', 200_000, reload)).toBe(false);
      expect(reload).toHaveBeenCalledTimes(3);
    } finally {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: prevOnLine });
    }
  });

  it('lets the browser perform a full navigation on click once a SW update activates', () => {
    const anchor = document.createElement('a');
    anchor.setAttribute('href', '/');
    document.body.append(anchor);
    try {
      const preventDefaultNormal = vi.fn();
      handleSpaClick({
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: anchor,
        preventDefault: preventDefaultNormal,
      });
      expect(preventDefaultNormal).toHaveBeenCalledTimes(1);

      markHardReloadNeeded();
      const preventDefaultAfterDeploy = vi.fn();
      handleSpaClick({
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: anchor,
        preventDefault: preventDefaultAfterDeploy,
      });
      expect(preventDefaultAfterDeploy).not.toHaveBeenCalled();
    } finally {
      anchor.remove();
    }
  });
});
