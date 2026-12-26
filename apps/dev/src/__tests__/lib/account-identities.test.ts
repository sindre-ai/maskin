import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildActor } from '../factories'

const mocks = vi.hoisted(() => ({
	revokeActorKeys: vi.fn(),
	evictApiKeyHash: vi.fn(),
}))
vi.mock('@maskin/auth', async (importOriginal) => ({
	...(await importOriginal<typeof import('@maskin/auth')>()),
	revokeActorKeys: mocks.revokeActorKeys,
	evictApiKeyHash: mocks.evictApiKeyHash,
}))

const { canRequestPasswordReset, linkIdentity, resolveProviderIdentity } = await import(
	'../../lib/account-identities'
)
const { createTestContext } = await import('../setup')

const google = {
	provider: 'google' as const,
	providerUserId: 'g-123',
	email: 'Ann@Test.com',
	emailVerified: true,
}

describe('resolveProviderIdentity', () => {
	beforeEach(() => {
		mocks.revokeActorKeys.mockReset()
		mocks.evictApiKeyHash.mockReset()
		mocks.revokeActorKeys.mockResolvedValue(['h1', 'h2'])
	})

	it('signs in the account that already holds the identity, without looking at the email', async () => {
		const { db, mockResults, calls } = createTestContext()
		mockResults.selectQueue = [[{ actorId: 'actor-1' }]]
		expect(await resolveProviderIdentity(db, { ...google, email: 'changed@else.com' })).toEqual({
			outcome: 'existing',
			actorId: 'actor-1',
		})
		expect(calls.updates).toEqual([])
		expect(mocks.revokeActorKeys).not.toHaveBeenCalled()
	})

	it('asks the caller to create an account when nothing matches', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [[], []]
		expect(await resolveProviderIdentity(db, google)).toEqual({ outcome: 'new_account' })
	})

	it('asks the caller to create an account when the provider sent no email', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [[]]
		expect(await resolveProviderIdentity(db, { ...google, email: null })).toEqual({
			outcome: 'new_account',
		})
	})

	it('refuses to join by an email the provider does not vouch for', async () => {
		const { db, mockResults, calls } = createTestContext()
		const actor = buildActor({ email: 'ann@test.com' })
		mockResults.selectQueue = [[], [actor]]
		expect(await resolveProviderIdentity(db, { ...google, emailVerified: false })).toEqual({
			outcome: 'refused',
			reason: 'email_unverified',
		})
		expect(calls.inserts).toHaveLength(0)
		expect(mocks.revokeActorKeys).not.toHaveBeenCalled()
	})

	it('refuses when two accounts differ only by case and none is the address as typed', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [
			[],
			[buildActor({ email: 'ANN@test.com' }), buildActor({ email: 'Ann@TEST.com' })],
		]
		expect(await resolveProviderIdentity(db, { ...google, email: 'ann@test.com' })).toEqual({
			outcome: 'refused',
			reason: 'ambiguous_email',
		})
	})

	it('refuses to join an agent or other non-person account', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [[], [buildActor({ type: 'agent', email: 'ann@test.com' })]]
		expect(await resolveProviderIdentity(db, google)).toEqual({
			outcome: 'refused',
			reason: 'not_a_person',
		})
	})

	it('refuses when the account already has an identity of this provider', async () => {
		const { db, mockResults } = createTestContext()
		const actor = buildActor({ email: 'ann@test.com' })
		mockResults.selectQueue = [[], [actor], [{ provider: 'google', emailVerified: true }]]
		expect(await resolveProviderIdentity(db, google)).toEqual({
			outcome: 'refused',
			reason: 'provider_already_linked',
		})
		expect(mocks.revokeActorKeys).not.toHaveBeenCalled()
	})

	it('refuses to join an account whose email is not proven yet', async () => {
		const { db, mockResults, calls } = createTestContext()
		const actor = buildActor({ email: 'ann@test.com' })
		mockResults.selectQueue = [[], [actor], []]
		expect(await resolveProviderIdentity(db, google)).toEqual({
			outcome: 'refused',
			reason: 'email_not_proven',
		})
		expect(calls.inserts).toEqual([])
		expect(calls.updates).toEqual([])
		expect(mocks.revokeActorKeys).not.toHaveBeenCalled()
	})

	it('does not count an identity whose email the provider never verified as proof', async () => {
		const { db, mockResults } = createTestContext()
		const actor = buildActor({ email: 'ann@test.com' })
		mockResults.selectQueue = [[], [actor], [{ provider: 'apple', emailVerified: false }]]
		expect(await resolveProviderIdentity(db, google)).toEqual({
			outcome: 'refused',
			reason: 'email_not_proven',
		})
	})

	it('lets the emailed link join an account whose email is not proven yet', async () => {
		const { db, mockResults, calls } = createTestContext()
		const actor = buildActor({ email: 'ann@test.com' })
		mockResults.selectQueue = [[], [actor], []]
		expect(
			await resolveProviderIdentity(db, {
				provider: 'link',
				providerUserId: 'ann@test.com',
				email: 'ann@test.com',
				emailVerified: true,
			}),
		).toEqual({ outcome: 'joined', actorId: actor.id })
		expect(calls.updates).toEqual([{ passwordHash: null }])
	})

	it('joins a verified email, stores the identity and revokes the account primary and login keys', async () => {
		const { db, mockResults, calls } = createTestContext()
		const actor = buildActor({ email: 'ann@test.com' })
		mockResults.selectQueue = [[], [actor], [{ provider: 'link', emailVerified: true }]]
		expect(await resolveProviderIdentity(db, google)).toEqual({
			outcome: 'joined',
			actorId: actor.id,
		})
		expect(calls.inserts[0]).toMatchObject({
			actorId: actor.id,
			provider: 'google',
			providerUserId: 'g-123',
			email: 'ann@test.com',
			emailVerified: true,
		})
		expect(calls.updates).toEqual([{ passwordHash: null }])
		expect(mocks.revokeActorKeys).toHaveBeenCalledWith(expect.anything(), actor.id, [
			'primary',
			'login',
			'login_ios',
		])
		expect(mocks.evictApiKeyHash).toHaveBeenCalledWith('h1')
		expect(mocks.evictApiKeyHash).toHaveBeenCalledWith('h2')
	})

	it('does not revoke keys when the insert loses a race for the same identity', async () => {
		const { db, mockResults, calls } = createTestContext()
		const actor = buildActor({ email: 'ann@test.com' })
		mockResults.selectQueue = [
			[],
			[actor],
			[{ provider: 'link', emailVerified: true }],
			[{ actorId: actor.id }],
		]
		mockResults.insertErrorQueue = [Object.assign(new Error('dup'), { code: '23505' })]
		expect(await resolveProviderIdentity(db, google)).toEqual({
			outcome: 'existing',
			actorId: actor.id,
		})
		expect(calls.updates).toEqual([])
		expect(mocks.evictApiKeyHash).not.toHaveBeenCalled()
	})
})

describe('linkIdentity', () => {
	it('stores the identity with a normalised email', async () => {
		const { db, mockResults, calls } = createTestContext()
		mockResults.insert = [{ id: 'row-1' }]
		expect(await linkIdentity(db, 'actor-1', google)).toBe(true)
		expect(calls.inserts[0]).toMatchObject({ actorId: 'actor-1', email: 'ann@test.com' })
	})

	it('returns false when the identity is already taken', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.insert = []
		expect(await linkIdentity(db, 'actor-1', google)).toBe(false)
	})
})

describe('canRequestPasswordReset', () => {
	it('allows an account that has a password, without a lookup', async () => {
		const { db } = createTestContext()
		expect(await canRequestPasswordReset(db, { id: 'a1', passwordHash: 'hash' })).toBe(true)
	})

	it('allows an account that lost its password to a joined sign-in method', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [[{ id: 'identity-1' }]]
		expect(await canRequestPasswordReset(db, { id: 'a1', passwordHash: null })).toBe(true)
	})

	it('refuses an account with no password and no identity', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.selectQueue = [[]]
		expect(await canRequestPasswordReset(db, { id: 'a1', passwordHash: null })).toBe(false)
	})
})
