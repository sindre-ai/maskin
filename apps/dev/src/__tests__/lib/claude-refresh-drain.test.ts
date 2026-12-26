import type { Database } from '@maskin/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn() },
}))

// crypto = identity so encrypted blobs round-trip as their plaintext values.
vi.mock('../../lib/crypto', () => ({
	decrypt: (input: string) => input,
	encrypt: (input: string) => input,
}))

vi.mock('../../lib/sentry', () => ({
	Sentry: { captureMessage: vi.fn() },
}))

import {
	type EncryptedOAuthData,
	refreshSlotSingleFlight,
	resetClaudeSlotLifetimes,
	waitForRunningSessionsBeforeRefresh,
} from '../../lib/claude-oauth'
import type { OAuthSlotStorage } from '../../lib/claude-oauth-slots'
import { Sentry } from '../../lib/sentry'

const HOUR = 60 * 60 * 1000
const WORKSPACE_ID = 'workspace-drain'
const LAUNCH_3H = { launchMs: 3 * HOUR }

function slot(overrides?: Partial<EncryptedOAuthData>): EncryptedOAuthData {
	return {
		encryptedAccessToken: 'access-1',
		encryptedRefreshToken: 'refresh-1',
		expiresAt: Date.now() + HOUR,
		scopes: ['read'],
		...overrides,
	}
}

/**
 * Mock DB: the workspace row is read through select().from().where().limit(),
 * the running-session count through select({ n }).from().where(). Each count
 * read takes the next value of `counts` (the last one repeats).
 */
function createMockDb(initial: { settings: Record<string, unknown> }, counts: number[]) {
	let current = initial
	const countReads = vi.fn()
	const nextCount = () => {
		countReads()
		return counts.length > 1 ? (counts.shift() as number) : counts[0]
	}
	const db = {
		select: vi.fn((fields?: unknown) => {
			if (fields) {
				return { from: () => ({ where: async () => [{ n: nextCount() }] }) }
			}
			const limit = vi.fn(async () => [current])
			const where = vi.fn().mockReturnValue({ limit, for: vi.fn().mockReturnValue({ limit }) })
			return { from: vi.fn().mockReturnValue({ where }) }
		}),
		update: vi.fn().mockReturnValue({
			set: vi.fn((patch: Record<string, unknown>) => ({
				where: vi.fn(async () => {
					if (patch.settings) current = { settings: patch.settings as Record<string, unknown> }
				}),
			})),
		}),
		execute: vi.fn(async () => [current]),
		transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
	}
	return { db: db as unknown as Database, countReads }
}

function settingsWith(primary: EncryptedOAuthData) {
	return { claude_oauth: { primary } satisfies OAuthSlotStorage }
}

function tokenEndpoint() {
	return vi.fn(async () => ({
		ok: true,
		json: async () => ({
			access_token: 'access-2',
			refresh_token: 'refresh-2',
			expires_in: 8 * 3600,
		}),
	}))
}

beforeEach(() => {
	resetClaudeSlotLifetimes()
	vi.mocked(Sentry.captureMessage).mockClear()
})

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe('waitForRunningSessionsBeforeRefresh', () => {
	it('waits while sessions are running, then returns once they have drained', async () => {
		const { db } = createMockDb({ settings: settingsWith(slot()) }, [2, 1, 0])
		const sleep = vi.fn(async () => {})

		const result = await waitForRunningSessionsBeforeRefresh(db, WORKSPACE_ID, LAUNCH_3H, {
			sleep,
			pollMs: 5,
		})

		expect(sleep).toHaveBeenCalledTimes(2)
		expect(result).toMatchObject({ waited: true, runningSessions: 0, timedOut: false })
	})

	it('returns at once when no session is running', async () => {
		const { db } = createMockDb({ settings: settingsWith(slot()) }, [0])
		const sleep = vi.fn(async () => {})

		const result = await waitForRunningSessionsBeforeRefresh(db, WORKSPACE_ID, LAUNCH_3H, { sleep })

		expect(sleep).not.toHaveBeenCalled()
		expect(result).toMatchObject({ waited: false, timedOut: false })
	})

	it('does not wait or count when the token is outside the launch buffer', async () => {
		const { db, countReads } = createMockDb(
			{ settings: settingsWith(slot({ expiresAt: Date.now() + 7 * HOUR })) },
			[3],
		)
		const sleep = vi.fn(async () => {})

		const result = await waitForRunningSessionsBeforeRefresh(db, WORKSPACE_ID, LAUNCH_3H, { sleep })

		expect(countReads).not.toHaveBeenCalled()
		expect(sleep).not.toHaveBeenCalled()
		expect(result.waited).toBe(false)
	})

	it('gives up after the bounded wait and reports how many sessions are still running', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		const { db } = createMockDb({ settings: settingsWith(slot()) }, [2])
		const sleep = vi.fn(async (ms: number) => {
			vi.setSystemTime(Date.now() + ms)
		})

		const result = await waitForRunningSessionsBeforeRefresh(db, WORKSPACE_ID, LAUNCH_3H, {
			sleep,
			maxMs: 20_000,
			pollMs: 5_000,
		})

		expect(result).toMatchObject({ waited: true, runningSessions: 2, timedOut: true })
		expect(result.waitedMs).toBe(20_000)
	})

	it('does not hold a launch past the last minutes of the token', async () => {
		const { db } = createMockDb(
			{ settings: settingsWith(slot({ expiresAt: Date.now() + 3 * 60 * 1000 })) },
			[2],
		)
		const sleep = vi.fn(async () => {})

		const result = await waitForRunningSessionsBeforeRefresh(db, WORKSPACE_ID, LAUNCH_3H, { sleep })

		expect(sleep).not.toHaveBeenCalled()
		expect(result).toMatchObject({ timedOut: true, runningSessions: 2 })
	})
})

describe('refreshSlotSingleFlight records the sessions it hits', () => {
	it('reports a warning with the number of running sessions at the refresh', async () => {
		const { db } = createMockDb({ settings: settingsWith(slot()) }, [3])
		vi.stubGlobal('fetch', tokenEndpoint())

		const result = await refreshSlotSingleFlight(db, WORKSPACE_ID, 'primary', slot(), LAUNCH_3H)

		expect(result.refreshed).toBe(true)
		expect(Sentry.captureMessage).toHaveBeenCalledWith(
			'Claude OAuth token refreshed',
			expect.objectContaining({
				level: 'warning',
				extra: expect.objectContaining({ runningSessions: 3 }),
			}),
		)
	})

	it('reports a clean refresh when nothing was running', async () => {
		const { db } = createMockDb({ settings: settingsWith(slot()) }, [0])
		vi.stubGlobal('fetch', tokenEndpoint())

		await refreshSlotSingleFlight(db, WORKSPACE_ID, 'primary', slot(), LAUNCH_3H)

		expect(Sentry.captureMessage).toHaveBeenCalledWith(
			'Claude OAuth token refreshed',
			expect.objectContaining({
				level: 'info',
				extra: expect.objectContaining({ runningSessions: 0 }),
			}),
		)
	})

	it('does not record anything when the token is not due', async () => {
		const fresh = slot({ expiresAt: Date.now() + 7 * HOUR })
		const { db } = createMockDb({ settings: settingsWith(fresh) }, [3])
		vi.stubGlobal('fetch', tokenEndpoint())

		const result = await refreshSlotSingleFlight(db, WORKSPACE_ID, 'primary', fresh, LAUNCH_3H)

		expect(result.refreshed).toBe(false)
		expect(Sentry.captureMessage).not.toHaveBeenCalled()
	})
})
