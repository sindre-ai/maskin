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
	CLAUDE_REFRESH_HOLD_MAX_MS,
	type EncryptedOAuthData,
	decideRefreshHold,
	refreshSlotSingleFlight,
	resetClaudeSlotLifetimes,
} from '../../lib/claude-oauth'
import type { OAuthSlotStorage } from '../../lib/claude-oauth-slots'
import { Sentry } from '../../lib/sentry'

const HOUR = 60 * 60 * 1000
const WORKSPACE_ID = 'workspace-drain'
const MINUTE = 60 * 1000
const LAUNCH_3H = { launchMs: 3 * HOUR }
// slot() defaults to 1 h left: below the 2 h 15 min line, so a launch has to refresh.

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

describe('decideRefreshHold', () => {
	it('holds a launch that must refresh while sessions are running', async () => {
		const { db } = createMockDb({ settings: settingsWith(slot()) }, [2])
		const before = Date.now()

		const result = await decideRefreshHold(db, WORKSPACE_ID, LAUNCH_3H, null)

		expect(result).toMatchObject({ action: 'hold', runningSessions: 2 })
		expect(result.action === 'hold' && result.heldSince).toBeGreaterThanOrEqual(before)
	})

	it('goes ahead once the sessions have drained', async () => {
		const { db } = createMockDb({ settings: settingsWith(slot()) }, [0])

		const result = await decideRefreshHold(db, WORKSPACE_ID, LAUNCH_3H, Date.now() - MINUTE)

		expect(result).toEqual({ action: 'go', timedOut: false, runningSessions: 0 })
	})

	it.each([
		['2 h 30 min', 2.5 * HOUR],
		['3 h', 3 * HOUR - MINUTE],
	])(
		'goes ahead without counting when the token has %s left, even with sessions running',
		async (_label, left) => {
			const { db, countReads } = createMockDb(
				{ settings: settingsWith(slot({ expiresAt: Date.now() + left })) },
				[3],
			)

			const result = await decideRefreshHold(db, WORKSPACE_ID, LAUNCH_3H, null)

			expect(countReads).not.toHaveBeenCalled()
			expect(result).toEqual({ action: 'go', timedOut: false, runningSessions: 0 })
		},
	)

	it('holds just below 2 h 15 min left', async () => {
		const { db } = createMockDb(
			{ settings: settingsWith(slot({ expiresAt: Date.now() + 2 * HOUR + 14 * MINUTE })) },
			[1],
		)

		const result = await decideRefreshHold(db, WORKSPACE_ID, LAUNCH_3H, null)

		expect(result).toMatchObject({ action: 'hold', runningSessions: 1 })
	})

	it('runs the refresh anyway when the hold runs out, and records the sessions it hits', async () => {
		// Due (2 h left) with plenty of token life, held for longer than the maximum.
		const { db } = createMockDb(
			{ settings: settingsWith(slot({ expiresAt: Date.now() + 2 * HOUR })) },
			[2],
		)
		const heldSince = Date.now() - CLAUDE_REFRESH_HOLD_MAX_MS - MINUTE

		const result = await decideRefreshHold(db, WORKSPACE_ID, LAUNCH_3H, heldSince)

		expect(result).toEqual({ action: 'go', timedOut: true, runningSessions: 2 })
		expect(Sentry.captureMessage).toHaveBeenCalledWith(
			'Claude OAuth refresh hold timed out',
			expect.objectContaining({ extra: expect.objectContaining({ runningSessions: 2 }) }),
		)
	})

	it('does not hold a launch past the last minutes of the token', async () => {
		const { db } = createMockDb(
			{ settings: settingsWith(slot({ expiresAt: Date.now() + 3 * MINUTE })) },
			[2],
		)

		const result = await decideRefreshHold(db, WORKSPACE_ID, LAUNCH_3H, Date.now())

		expect(result).toEqual({ action: 'go', timedOut: true, runningSessions: 2 })
	})

	it('goes ahead when the count or the workspace cannot be read', async () => {
		const db = {
			select: vi.fn(() => {
				throw new Error('db down')
			}),
		} as unknown as Database

		const result = await decideRefreshHold(db, WORKSPACE_ID, LAUNCH_3H, null)

		expect(result).toEqual({ action: 'go', timedOut: false, runningSessions: 0 })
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
