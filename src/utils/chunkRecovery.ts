const RELOAD_MARKER_KEY = 'chunk-reload-at';
const RELOAD_QUERY_PARAM = '_chunk_reload';
const RELOAD_COOLDOWN_MS = 60_000;

const CHUNK_ERROR_PATTERNS = [
  /error loading dynamically imported module/i,
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /loading chunk [\w-]+ failed/i,
  /chunkloaderror/i,
];

export function isChunkLoadError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : String(error ?? '');
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

function reloadBypassingCache(): void {
  const url = new URL(window.location.href);
  url.searchParams.set(RELOAD_QUERY_PARAM, String(Date.now()));
  window.location.replace(url.toString());
}

/**
 * Recover once from a stale index.html that references a hashed chunk removed
 * by a newer deployment. The timestamp marker prevents a reload loop when the
 * fresh page still cannot load the chunk.
 */
export function reloadOnceForChunkError(): boolean {
  try {
    const lastReloadAt = Number(
      window.sessionStorage.getItem(RELOAD_MARKER_KEY) ?? 0
    );
    if (Date.now() - lastReloadAt < RELOAD_COOLDOWN_MS) return false;
    window.sessionStorage.setItem(RELOAD_MARKER_KEY, String(Date.now()));
  } catch {
    // If sessionStorage is unavailable, still attempt one recovery reload.
  }
  reloadBypassingCache();
  return true;
}

/** Manual Retry always fetches a fresh index instead of reusing stale HTML. */
export function forceReloadBypassingCache(): void {
  try {
    window.sessionStorage.setItem(RELOAD_MARKER_KEY, String(Date.now()));
  } catch {
    // Reloading is still useful without the loop-prevention marker.
  }
  reloadBypassingCache();
}

export function installChunkRecovery(): void {
  // Remove the cache-busting parameter after the fresh document has booted.
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has(RELOAD_QUERY_PARAM)) {
      url.searchParams.delete(RELOAD_QUERY_PARAM);
      window.history.replaceState(null, '', url.toString());
    }
  } catch {
    // URL cleanup is cosmetic; never block app startup for it.
  }

  window.addEventListener('vite:preloadError', (event) => {
    if (reloadOnceForChunkError()) event.preventDefault();
  });

  window.addEventListener('unhandledrejection', (event) => {
    if (isChunkLoadError(event.reason) && reloadOnceForChunkError()) {
      event.preventDefault();
    }
  });
}
