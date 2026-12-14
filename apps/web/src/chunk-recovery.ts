const CHUNK_RELOAD_KEY = 'afterframe.chunk-reload';
const CHUNK_RELOAD_COOLDOWN_MS = 20_000;

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /unable to preload css/i,
  /failed to load module script/i,
  /loading (?:css )?chunk .* failed/i,
];

let hardReloadPending = false;

export function markHardReloadNeeded(): void {
  hardReloadPending = true;
}

export function shouldHardReloadOnNavigate(): boolean {
  return hardReloadPending;
}

export function resetHardReloadFlag(): void {
  hardReloadPending = false;
}

export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const name = error instanceof Error ? error.name : '';
  if (name === 'ChunkLoadError') return true;
  const message = error instanceof Error ? error.message : String(error);
  return CHUNK_ERROR_PATTERNS.some(pattern => pattern.test(message));
}

export function reloadForChunkError(
  pathname = typeof window !== 'undefined' ? window.location.pathname : '/',
  now = Date.now(),
  reload: () => void = () => { window.location.reload(); },
): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  try {
    const raw = sessionStorage.getItem(CHUNK_RELOAD_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { path?: string; at?: number };
      if (parsed.path === pathname && typeof parsed.at === 'number' && now - parsed.at < CHUNK_RELOAD_COOLDOWN_MS) {
        return false;
      }
    }
    sessionStorage.setItem(CHUNK_RELOAD_KEY, JSON.stringify({ path: pathname, at: now }));
  } catch {
    // If sessionStorage is unavailable, avoid risking an unguarded reload loop.
    return false;
  }
  reload();
  return true;
}

export function withChunkRecovery<T>(loader: () => Promise<T>): () => Promise<T> {
  return () => loader().catch(error => {
    if (isChunkLoadError(error) && reloadForChunkError()) {
      return new Promise<never>(() => {});
    }
    throw error;
  });
}
