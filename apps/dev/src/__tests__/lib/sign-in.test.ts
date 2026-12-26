import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
	issueLoginKey: vi.fn(),
	capturePosthogEvent: vi.fn(),
}))
vi.mock('@maskin/auth', async (importOriginal) => ({
	...(await importOriginal<typeof import('@maskin/auth')>()),
	issueLoginKey: mocks.issueLoginKey,
}))
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: mocks.capturePosthogEvent,
}))

const { completeLogin, issueSignInKey, trackAuthCompleted } = await import('../../lib/sign-in')
const { createTestContext } = await import('../setup')

describe('sign-in helpers', () => {
	beforeEach(() => {
		mocks.issueLoginKey.mockReset()
		mocks.capturePosthogEvent.mockReset()
		mocks.issueLoginKey.mockResolvedValue('ank_new')
	})

	it('issueSignInKey mints through the capped login key path with the kind it is given', async () => {
		const { db } = createTestContext()
		expect(await issueSignInKey(db, 'actor-1', 'login_ios')).toBe('ank_new')
		expect(mocks.issueLoginKey.mock.calls[0]?.slice(1)).toEqual(['actor-1', 'login_ios'])
	})

	it('completeLogin mints the key and counts a login by method with no text in the event', async () => {
		const { db } = createTestContext()
		const key = await completeLogin(db, 'actor-1', { method: 'password', keyKind: 'login' })
		expect(key).toBe('ank_new')
		expect(mocks.capturePosthogEvent).toHaveBeenCalledWith('auth_completed', 'actor-1', {
			kind: 'login',
			method: 'password',
		})
	})

	it('completeLogin counts nothing when minting the key fails', async () => {
		const { db } = createTestContext()
		mocks.issueLoginKey.mockRejectedValue(new Error('boom'))
		await expect(
			completeLogin(db, 'actor-1', { method: 'password', keyKind: 'login' }),
		).rejects.toThrow('boom')
		expect(mocks.capturePosthogEvent).not.toHaveBeenCalled()
	})

	it('trackAuthCompleted sends a signup with its method', () => {
		trackAuthCompleted('actor-2', { kind: 'signup', method: 'google' })
		expect(mocks.capturePosthogEvent).toHaveBeenCalledWith('auth_completed', 'actor-2', {
			kind: 'signup',
			method: 'google',
		})
	})
})
