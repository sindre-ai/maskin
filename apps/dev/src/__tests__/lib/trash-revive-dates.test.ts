import { describe, expect, it } from 'vitest'
import { reviveDates } from '../../lib/trash'

describe('reviveDates for a trashed relationship', () => {
	it('turns the end date of a closed link back into a Date so it can be restored', () => {
		const row = {
			id: 'link-1',
			createdAt: '2026-12-01T10:00:00.000Z',
			endedAt: '2026-12-20T10:00:00.000Z',
		}
		const revived = reviveDates('relationship', row)
		expect(revived.createdAt).toBeInstanceOf(Date)
		expect(revived.endedAt).toBeInstanceOf(Date)
		expect((revived.endedAt as Date).toISOString()).toBe('2026-12-20T10:00:00.000Z')
	})

	it('leaves an open link open', () => {
		const revived = reviveDates('relationship', {
			id: 'link-2',
			createdAt: '2026-12-01T10:00:00.000Z',
			endedAt: null,
		})
		expect(revived.endedAt).toBeNull()
	})
})
