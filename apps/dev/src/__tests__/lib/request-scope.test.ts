import type { Database } from '@maskin/db'
import { describe, expect, it, vi } from 'vitest'
import {
	type AfterCommit,
	ownerDbFor,
	rememberOwnerDb,
	runAfterCommit,
	runDetached,
	systemDbOf,
} from '../../lib/request-scope'

const requestDb = { name: 'request transaction' } as unknown as Database
const ownerDb = { name: 'owner connection' } as unknown as Database

describe('runAfterCommit', () => {
	it('starts the work at once when the request has no transaction', () => {
		const fn = vi.fn()
		runAfterCommit(undefined, fn)
		expect(fn).toHaveBeenCalledOnce()
	})

	it('hands the work to the queue and does not start it', () => {
		const queued: Array<() => unknown> = []
		const hook: AfterCommit = (fn) => {
			queued.push(fn)
		}
		const fn = vi.fn()
		runAfterCommit(hook, fn)
		expect(fn).not.toHaveBeenCalled()
		expect(queued).toEqual([fn])
	})

	it('passes the wait option on to the queue', () => {
		const hook = vi.fn()
		const fn = vi.fn()
		runAfterCommit(hook, fn, { wait: true })
		expect(hook).toHaveBeenCalledWith(fn, { wait: true })
	})

	it('returns the work to the caller when it must wait and there is no transaction', async () => {
		const fn = vi.fn().mockResolvedValue('done')
		await runAfterCommit(undefined, fn, { wait: true })
		expect(fn).toHaveBeenCalledOnce()
	})

	it('never throws when background work fails', () => {
		expect(() => runDetached(() => Promise.reject(new Error('boom')))).not.toThrow()
		expect(() =>
			runDetached(() => {
				throw new Error('boom')
			}),
		).not.toThrow()
	})
})

describe('systemDbOf', () => {
	it('is the owner connection the scope middleware left on the request', () => {
		expect(systemDbOf({ get: () => ownerDb }, requestDb)).toBe(ownerDb)
	})

	it('falls back to db when no runtime login is configured', () => {
		expect(systemDbOf({ get: () => undefined }, requestDb)).toBe(requestDb)
	})
})

describe('ownerDbFor', () => {
	it('maps a request transaction to the owner connection it replaced', () => {
		rememberOwnerDb(requestDb, ownerDb)
		expect(ownerDbFor(requestDb)).toBe(ownerDb)
	})

	it('returns a handle that is not a request transaction unchanged', () => {
		const other = { name: 'other' } as unknown as Database
		expect(ownerDbFor(other)).toBe(other)
	})
})
