/**
 * Pacing for outbound searches, all in memory. Nothing here is saved: a restart starts empty.
 *
 * - CallBudget: one call must answer inside its time limit, queue wait and retry included.
 * - SearchGate: a few searches at a time, a gap between starts, a short line, and a plain
 *   "busy, try again" instead of a long wait.
 * - SearchMemory: finished searches kept for a short time, with a size cap. A value keeps the
 *   fetched-on date it had when it was fetched.
 */

import { ReasonError } from './reasons.js'

export type Sleep = (ms: number) => Promise<void>

export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** The time one call may still use. Real time, so a slow network cannot hide behind a test clock. */
export class CallBudget {
	private readonly deadline: number

	constructor(
		totalMs: number,
		private readonly now: () => number = Date.now,
	) {
		this.deadline = now() + totalMs
	}

	remaining(): number {
		return Math.max(0, this.deadline - this.now())
	}
}

export class BusyError extends ReasonError {
	constructor() {
		super('Search is busy: other searches are waiting. Try again in a few seconds.', 'busy')
		this.name = 'BusyError'
	}
}

interface Waiter {
	resolve: (release: () => void) => void
	reject: (err: Error) => void
	expire: ReturnType<typeof setTimeout>
}

export interface GateLimits {
	inFlight: number
	gapMs: number
	queueMax: number
}

export class SearchGate {
	private active = 0
	private lastStart = Number.NEGATIVE_INFINITY
	private readonly waiting: Waiter[] = []
	private gapTimer: ReturnType<typeof setTimeout> | null = null

	constructor(
		private readonly limits: GateLimits,
		private readonly now: () => number = Date.now,
	) {}

	/**
	 * Resolves with the release function when it is this search's turn. Rejects with BusyError
	 * at once when the line is full, and when the turn does not come within maxWaitMs.
	 */
	acquire(maxWaitMs: number): Promise<() => void> {
		if (this.waiting.length === 0 && this.canStart()) return Promise.resolve(this.start())
		if (maxWaitMs <= 0 || this.waiting.length >= this.limits.queueMax) {
			return Promise.reject(new BusyError())
		}
		return new Promise((resolve, reject) => {
			const waiter: Waiter = {
				resolve,
				reject,
				expire: setTimeout(() => {
					const at = this.waiting.indexOf(waiter)
					if (at >= 0) this.waiting.splice(at, 1)
					reject(new BusyError())
				}, maxWaitMs),
			}
			this.waiting.push(waiter)
			this.pump()
		})
	}

	private canStart(): boolean {
		return this.active < this.limits.inFlight && this.now() - this.lastStart >= this.limits.gapMs
	}

	private start(): () => void {
		this.active++
		this.lastStart = this.now()
		let released = false
		return () => {
			if (released) return
			released = true
			this.active--
			this.pump()
		}
	}

	private pump(): void {
		if (this.gapTimer) {
			clearTimeout(this.gapTimer)
			this.gapTimer = null
		}
		while (this.waiting.length > 0 && this.active < this.limits.inFlight) {
			const wait = this.lastStart + this.limits.gapMs - this.now()
			if (wait > 0) {
				this.gapTimer = setTimeout(() => {
					this.gapTimer = null
					this.pump()
				}, wait)
				this.gapTimer.unref?.()
				return
			}
			const next = this.waiting.shift() as Waiter
			clearTimeout(next.expire)
			next.resolve(this.start())
		}
	}
}

export class SearchMemory<T> {
	private readonly entries = new Map<string, { value: T; storedAt: number }>()

	constructor(
		private readonly ttlMs: number,
		private readonly max: number,
	) {}

	get(key: string, now: number): T | undefined {
		const hit = this.entries.get(key)
		if (!hit) return undefined
		if (now - hit.storedAt >= this.ttlMs) {
			this.entries.delete(key)
			return undefined
		}
		return hit.value
	}

	set(key: string, value: T, now: number): void {
		if (this.ttlMs <= 0) return
		this.entries.delete(key)
		this.entries.set(key, { value, storedAt: now })
		for (const [oldKey, entry] of this.entries) {
			if (this.entries.size <= this.max && now - entry.storedAt < this.ttlMs) break
			this.entries.delete(oldKey)
		}
	}

	get size(): number {
		return this.entries.size
	}
}

/** Retry-After as milliseconds: whole seconds or an HTTP date. Undefined when absent or unreadable. */
export function retryAfterMs(
	value: string | undefined,
	now: number = Date.now(),
): number | undefined {
	const raw = value?.trim()
	if (!raw) return undefined
	if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10) * 1000
	const at = Date.parse(raw)
	return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}
