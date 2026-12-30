import type { Server } from 'node:http'
import { awaitIdle, pendingCount } from '../services/dispatch-inflight'
import { logger } from './logger'
import { endAllStreams } from './sse-registry'

/** How long this copy keeps serving after the stop signal. Covers the proxy still routing here. */
export const DRAIN_DELAY_MS_DEFAULT = 5_000
/** How long it waits for requests and dispatch work in progress before it gives up on them. */
export const DRAIN_DEADLINE_MS = 15_000

/**
 * DRAIN_DELAY_MS. 0 turns the whole drain off (exit as soon as the jobs are stopped, like before).
 * Anything that is not a whole number from 0 to 20000 falls back to the default.
 */
export function resolveDrainDelayMs(env: Record<string, string | undefined>): number {
	const raw = env.DRAIN_DELAY_MS
	if (raw === undefined || raw.trim() === '') return DRAIN_DELAY_MS_DEFAULT
	const n = Number(raw)
	return Number.isInteger(n) && n >= 0 && n <= 20_000 ? n : DRAIN_DELAY_MS_DEFAULT
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function openConnections(server: Server): Promise<number> {
	return new Promise((resolve) => {
		server.getConnections((err, count) => resolve(err ? -1 : count))
	})
}

/**
 * The drain, after the jobs have been stopped and /api/ready has started answering 503:
 * 1. keep serving normally for delayMs, so a proxy that is still sending traffic here is answered;
 * 2. end every open event stream, so clients reconnect to the new copy;
 * 3. close the server and wait for requests in progress and for tracked dispatch work, at most
 *    deadlineMs in all. Idle keep-alive connections are closed as they appear.
 * Resolves with what was still unfinished when it stopped (all zero is a clean drain). Never throws.
 */
export async function drainServer(
	server: Server,
	opts: { delayMs: number; deadlineMs: number } = {
		delayMs: DRAIN_DELAY_MS_DEFAULT,
		deadlineMs: DRAIN_DEADLINE_MS,
	},
): Promise<{ streamsEnded: number; pendingWork: number; openConnections: number }> {
	if (opts.delayMs > 0) await sleep(opts.delayMs)

	const streamsEnded = endAllStreams()
	const closed = new Promise<void>((resolve) => {
		try {
			server.close(() => resolve())
		} catch {
			// Not listening (never started, or already closed): nothing to wait for.
			resolve()
		}
	})
	server.closeIdleConnections?.()
	const idleSweep = setInterval(() => server.closeIdleConnections?.(), 100)

	let timer: ReturnType<typeof setTimeout> | undefined
	const finished = Promise.all([closed, awaitIdle(opts.deadlineMs)]).then(() => true)
	const timedOut = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), opts.deadlineMs)
	})
	const clean = await Promise.race([finished, timedOut])
	clearTimeout(timer)
	clearInterval(idleSweep)

	const result = {
		streamsEnded,
		pendingWork: pendingCount(),
		openConnections: clean ? 0 : await openConnections(server),
	}
	if (!clean) {
		logger.warn('Drain deadline reached with work still pending', {
			pendingWork: result.pendingWork,
			openConnections: result.openConnections,
			deadlineMs: opts.deadlineMs,
		})
	}
	return result
}
