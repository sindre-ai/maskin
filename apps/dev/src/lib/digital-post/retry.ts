export interface RetryOptions {
	/** Total tries, first one included. */
	attempts: number
	baseMs: number
	maxMs: number
	/** Wait between tries. Replaced in tests. */
	sleep?: (ms: number) => Promise<void>
	/** Spread so many pollers do not retry in step. 0..1, default 0.2. */
	jitter?: number
	random?: () => number
	/** Return false to stop at once (the failure will not go away by waiting). */
	isRetryable?: (err: unknown) => boolean
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Wait before try number `attempt` (1 = the wait after the first failure): doubles, capped. */
export function backoffMs(
	attempt: number,
	baseMs: number,
	maxMs: number,
	jitter = 0.2,
	random: () => number = Math.random,
): number {
	const raw = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1))
	return Math.round(raw * (1 - jitter + random() * jitter * 2))
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
	const sleep = opts.sleep ?? realSleep
	for (let attempt = 1; ; attempt++) {
		try {
			return await fn()
		} catch (err) {
			if (attempt >= opts.attempts || opts.isRetryable?.(err) === false) throw err
			await sleep(backoffMs(attempt, opts.baseMs, opts.maxMs, opts.jitter, opts.random))
		}
	}
}
