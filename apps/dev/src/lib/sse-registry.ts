// The open server-sent event streams of this copy of the app, in one place. A copy that is told to
// stop ends them all, so each client reconnects (with its Last-Event-ID) to the new copy instead of
// being cut when the process exits. The event stream and the session log stream register here.

const streams = new Set<() => void>()

/**
 * Registers an open stream. `end` must stop the handler's own work (listeners, loops) and close the
 * response without a final "done" frame, because "done" tells the client not to reconnect.
 * Returns the function that takes it out again; call it when the stream closes on its own.
 */
export function registerStream(end: () => void): () => void {
	streams.add(end)
	return () => {
		streams.delete(end)
	}
}

/** Ends every open stream and returns how many there were. One that throws does not stop the rest. */
export function endAllStreams(): number {
	const open = [...streams]
	streams.clear()
	for (const end of open) {
		try {
			end()
		} catch {
			// The peer is already gone; nothing to end.
		}
	}
	return open.length
}

export function openStreamCount(): number {
	return streams.size
}
