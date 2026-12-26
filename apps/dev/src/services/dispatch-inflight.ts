// What a copy of the app is in the middle of dispatching. A rolling deploy stops the old copy while
// it may be between "claimed this tick or mention" and "the session row exists". Exiting then loses
// the item (it is claimed, so the other copy skips it). The drain waits on this set first.

const pending = new Set<Promise<unknown>>()

/**
 * Registers a piece of dispatch work until it settles, and returns the same promise. A rejection
 * is not handled here: the caller still owns it. Wrap the whole claim-and-start step of every
 * NOTIFY handler, cron tick and reminder timer.
 */
export function track<T>(work: Promise<T>): Promise<T> {
	pending.add(work)
	const done = () => {
		pending.delete(work)
	}
	work.then(done, done)
	return work
}

/** How many tracked pieces of work are still running. */
export function pendingCount(): number {
	return pending.size
}

/**
 * Resolves when nothing tracked is running, or when deadlineMs has passed, and returns how many
 * were still running (0 means idle). Work started while waiting is waited for too.
 */
export async function awaitIdle(deadlineMs: number): Promise<number> {
	const deadline = Date.now() + deadlineMs
	while (pending.size > 0) {
		const left = deadline - Date.now()
		if (left <= 0) break
		let timer: ReturnType<typeof setTimeout> | undefined
		await Promise.race([
			Promise.allSettled([...pending]),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, left)
			}),
		])
		clearTimeout(timer)
	}
	return pending.size
}
