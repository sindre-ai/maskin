import { describe, expect, it } from 'vitest'
import { awaitIdle, pendingCount, track } from '../../services/dispatch-inflight'

function deferred() {
	let resolve!: () => void
	let reject!: (err: Error) => void
	const promise = new Promise<void>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

describe('dispatch in-flight tracker', () => {
	it('is idle when nothing is tracked', async () => {
		expect(await awaitIdle(50)).toBe(0)
	})

	it('waits for tracked work and returns 0 once it has finished', async () => {
		const work = deferred()
		track(work.promise)
		expect(pendingCount()).toBe(1)
		setTimeout(work.resolve, 20)
		expect(await awaitIdle(1000)).toBe(0)
		expect(pendingCount()).toBe(0)
	})

	it('returns how many are still running when the deadline wins', async () => {
		const stuck = deferred()
		track(stuck.promise)
		const started = Date.now()
		expect(await awaitIdle(60)).toBe(1)
		expect(Date.now() - started).toBeLessThan(500)
		stuck.resolve()
		await awaitIdle(100)
	})

	it('treats rejected work as finished and leaves the rejection to the caller', async () => {
		const failing = deferred()
		const caught = track(failing.promise).catch((err: Error) => err.message)
		failing.reject(new Error('boom'))
		expect(await caught).toBe('boom')
		expect(await awaitIdle(100)).toBe(0)
	})

	it('also waits for work that starts while it is waiting', async () => {
		const first = deferred()
		const second = deferred()
		track(first.promise)
		setTimeout(() => {
			track(second.promise)
			first.resolve()
		}, 10)
		setTimeout(second.resolve, 40)
		expect(await awaitIdle(1000)).toBe(0)
	})
})
