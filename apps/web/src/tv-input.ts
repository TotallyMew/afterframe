export function activateTvInput(): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.tvInput = 'true';
  }
}

/** TV hardware/media keys activate remote navigation even on TVs reporting a mouse. */
export function recordTvInput(event: KeyboardEvent): void {
  if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
    && /^(BrowserBack|GoBack|Media|Channel|ColorF)/.test(event.key)) {
    activateTvInput();
  }
}

export function usesTvInput(): boolean {
  return typeof window !== 'undefined' && (document.documentElement.dataset.tvInput === 'true'
    || (typeof window.matchMedia === 'function'
      && window.matchMedia('(min-width: 960px) and (min-height: 540px) and (hover: none) and (any-pointer: coarse), (min-width: 960px) and (min-height: 540px) and (hover: none) and (any-pointer: none)').matches));
}
