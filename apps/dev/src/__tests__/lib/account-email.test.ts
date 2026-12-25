import { describe, expect, it } from 'vitest'
import {
	findActorByEmail,
	isEmailTaken,
	lookupActorByEmail,
	normalizeEmail,
} from '../../lib/account-email'
import { buildActor } from '../factories'
import { createTestContext } from '../setup'

describe('normalizeEmail', () => {
	it('trims and lower-cases', () => {
		expect(normalizeEmail('  Alice@Example.COM ')).toBe('alice@example.com')
	})
})

describe('lookupActorByEmail', () => {
	it('returns none when no account matches', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.select = []
		expect(await lookupActorByEmail(db, 'a@test.com')).toEqual({ kind: 'none' })
	})

	it('returns the one account that matches in any case', async () => {
		const { db, mockResults } = createTestContext()
		const actor = buildActor({ email: 'Alice@Test.com' })
		mockResults.select = [actor]
		expect(await lookupActorByEmail(db, 'alice@test.com')).toEqual({ kind: 'found', actor })
	})

	it('prefers the account stored exactly as typed when two differ only by case', async () => {
		const { db, mockResults } = createTestContext()
		const lower = buildActor({ email: 'bob@test.com' })
		const mixed = buildActor({ email: 'Bob@test.com' })
		mockResults.select = [mixed, lower]
		expect(await lookupActorByEmail(db, ' bob@test.com ')).toEqual({ kind: 'found', actor: lower })
		expect(await lookupActorByEmail(db, 'Bob@test.com')).toEqual({ kind: 'found', actor: mixed })
	})

	it('is ambiguous when two accounts differ only by case and none is the address as typed', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.select = [
			buildActor({ email: 'Bob@test.com' }),
			buildActor({ email: 'BOB@test.com' }),
		]
		expect(await lookupActorByEmail(db, 'bob@test.com')).toEqual({ kind: 'ambiguous' })
		expect(await findActorByEmail(db, 'bob@test.com')).toBeUndefined()
	})
})

describe('isEmailTaken', () => {
	it('is true when any account holds the email in any case', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.select = [{ id: 'x' }]
		expect(await isEmailTaken(db, 'A@test.com')).toBe(true)
	})

	it('is false when none does', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.select = []
		expect(await isEmailTaken(db, 'a@test.com')).toBe(false)
	})
})
