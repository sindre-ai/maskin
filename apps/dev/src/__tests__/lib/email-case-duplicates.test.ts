import { describe, expect, it } from 'vitest'
import { listEmailCaseDuplicates, maskEmail } from '../../lib/email-case-duplicates'
import { createTestContext } from '../setup'

describe('maskEmail', () => {
	it('keeps the first letters and the top-level part only', () => {
		expect(maskEmail('alice@example.com')).toBe('a***@e***.com')
		expect(maskEmail('bob@mail.example.co.uk')).toBe('b***@m***.uk')
	})

	it('hides anything that is not an address', () => {
		expect(maskEmail('nope')).toBe('***')
	})
})

describe('listEmailCaseDuplicates', () => {
	it('numbers the groups and never returns a full address', async () => {
		const { db, mockResults } = createTestContext()
		mockResults.select = [
			{
				id: 'a1',
				type: 'human',
				email: 'Ann@test.com',
				createdAt: new Date('2026-01-02T00:00:00Z'),
				hasPassword: true,
				key: 'ann@test.com',
			},
			{
				id: 'a2',
				type: 'human',
				email: 'ann@test.com',
				createdAt: new Date('2026-03-04T00:00:00Z'),
				hasPassword: false,
				key: 'ann@test.com',
			},
			{
				id: 'b1',
				type: 'human',
				email: 'Bo@test.com',
				createdAt: null,
				hasPassword: true,
				key: 'bo@test.com',
			},
		]
		const rows = await listEmailCaseDuplicates(db)
		expect(rows.map((r) => [r.group, r.actorId, r.isLowercase])).toEqual([
			[1, 'a1', false],
			[1, 'a2', true],
			[2, 'b1', false],
		])
		expect(rows[0]).toMatchObject({
			maskedEmail: 'A***@t***.com',
			createdAt: '2026-01-02T00:00:00.000Z',
		})
		expect(JSON.stringify(rows)).not.toContain('Ann@test.com')
		expect(JSON.stringify(rows)).not.toContain('ann@test.com')
	})
})
