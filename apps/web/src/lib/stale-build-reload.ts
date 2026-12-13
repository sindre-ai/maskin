// Reloads the page once when a lazily loaded file from an older release is
// gone. Every deploy renames the hashed files under /assets, so a tab opened
// before the deploy still asks for the old names and gets a 404. Vite reports
// that as a `vite:preloadError` event; reloading picks up the new index.html.
//
// Not every failed import goes through Vite's preload wrapper (an import with
// no dependencies rejects on its own), so the route error boundary asks the
// same question with `isChunkLoadError` and reloads through the same guard.
//
// Guarded by a timestamp in sessionStorage so a genuinely missing file (or an
// offline network) shows the normal error instead of reloading in a loop.

const STORAGE_KEY = 'maskin-stale-build-reload-at'
export const RELOAD_COOLDOWN_MS = 60_000

// The message a browser gives when a lazily loaded page file cannot be fetched:
// Chrome and Edge "Failed to fetch dynamically imported module: <url>",
// Safari "Importing a module script failed.", Firefox "error loading dynamically
// imported module: <url>", webpack-style "Loading chunk 12 failed", and Vite's
// own "Unable to preload CSS for <url>".
const CHUNK_LOAD_MESSAGE =
	/failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|loading (css )?chunk \S+ failed|unable to preload css/i

export function isChunkLoadError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false
	const { name, message } = error as { name?: unknown; message?: unknown }
	if (name === 'ChunkLoadError') return true
	return typeof message === 'string' && CHUNK_LOAD_MESSAGE.test(message)
}

let initialised = false

export function shouldReloadForStaleBuild(now: number = Date.now()): boolean {
	try {
		const last = Number(sessionStorage.getItem(STORAGE_KEY))
		if (last && now - last < RELOAD_COOLDOWN_MS) return false
		sessionStorage.setItem(STORAGE_KEY, String(now))
		return true
	} catch {
		// Storage blocked: without a loop guard, don't reload at all.
		return false
	}
}

/** Reloads once for a chunk-load error. Returns false when the error is something else or the guard says no. */
export function reloadForChunkLoadError(error: unknown): boolean {
	if (!isChunkLoadError(error)) return false
	if (!shouldReloadForStaleBuild()) return false
	window.location.reload()
	return true
}

export function initStaleBuildReload(): void {
	if (initialised) return
	if (typeof window === 'undefined') return
	window.addEventListener('vite:preloadError', (event) => {
		if (!shouldReloadForStaleBuild()) return
		// Stop Vite rethrowing, so the failed import doesn't flash an error first.
		event.preventDefault()
		window.location.reload()
	})
	initialised = true
}
