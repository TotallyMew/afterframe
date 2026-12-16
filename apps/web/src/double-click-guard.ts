export const BUTTON_DOUBLE_CLICK_GUARD_MS = 400;
export const NAVIGATION_CLICK_GUARD_MS = 650;
export const GUARDED_SELECTOR = 'button, a.af-button, a.af-reader-cap-arrow, [role="button"], summary.af-player-btn';

const actionCooldowns = new Map<string, number>();

function isElementDisabled(target: HTMLElement): boolean {
  if (target instanceof HTMLButtonElement && target.disabled) return true;
  return target.hasAttribute('disabled') || target.getAttribute('aria-disabled') === 'true';
}

function resolveCooldownMs(target: HTMLElement, guardGroup: string): number {
  const rawCooldown = target.closest<HTMLElement>('[data-click-cooldown]')?.dataset.clickCooldown;
  if (rawCooldown !== undefined) {
    const parsed = Number(rawCooldown);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return guardGroup ? NAVIGATION_CLICK_GUARD_MS : BUTTON_DOUBLE_CLICK_GUARD_MS;
}

/**
 * Installs a capture-phase click listener that suppresses accidental double-clicks
 * on buttons and button-like controls without flashing `disabled` (preserving focus).
 */
export function installDoubleClickGuard(root: Document | HTMLElement = document): () => void {
  let lastClick: { element: HTMLElement; at: number } | null = null;
  const groupLastClickAt = new Map<string, number>();

  const onClick = (event: Event) => {
    if (!(event instanceof MouseEvent)) return;
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>(GUARDED_SELECTOR) : null;
    if (!target) {
      lastClick = null;
      return;
    }
    if (event.defaultPrevented) return;
    if (isElementDisabled(target)) return;
    if (target.closest('[data-allow-rapid-click]')) {
      lastClick = null;
      return;
    }

    const guardGroup = target.closest<HTMLElement>('[data-click-guard]')?.dataset.clickGuard?.trim() || '';
    const cooldownMs = resolveCooldownMs(target, guardGroup);
    const now = performance.now();

    const isMultiClick = event.detail > 1;
    const isSameElementRepeat = lastClick !== null && lastClick.element === target && now - lastClick.at < cooldownMs;
    const prevGroupAt = guardGroup ? groupLastClickAt.get(guardGroup) : undefined;
    const isSameGroupRepeat = prevGroupAt !== undefined && now - prevGroupAt < cooldownMs;

    if (isMultiClick || isSameElementRepeat || isSameGroupRepeat) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }

    lastClick = { element: target, at: now };
    if (guardGroup) {
      groupLastClickAt.set(guardGroup, now);
    }
  };

  root.addEventListener('click', onClick, { capture: true });
  return () => {
    root.removeEventListener('click', onClick, { capture: true });
    lastClick = null;
    groupLastClickAt.clear();
  };
}

/**
 * Leading-edge logical cooldown for navigation or actions that may trigger across
 * component remounts, keyboard shortcuts, or auto-advance timers.
 */
export function claimActionCooldown(key: string, cooldownMs = NAVIGATION_CLICK_GUARD_MS): boolean {
  const now = performance.now();
  const prev = actionCooldowns.get(key);
  if (prev !== undefined && now - prev < cooldownMs) {
    return false;
  }
  actionCooldowns.set(key, now);
  return true;
}

export function resetActionCooldowns(): void {
  actionCooldowns.clear();
}
