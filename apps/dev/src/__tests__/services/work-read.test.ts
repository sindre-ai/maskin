import { describe, expect, it } from 'vitest'
import { toWorkRow } from '../../services/work-read'

describe('toWorkRow', () => {
	const base = {
		id: '11111111-1111-4111-8111-111111111111',
		objectId: '22222222-2222-4222-8222-222222222222',
		assigneeActorId: '33333333-3333-4333-8333-333333333333',
		state: 'running',
		cause: 'human_comment',
		attemptCount: 1,
		coalescedInto: null,
		updatedAt: new Date('2026-12-23T10:00:00.000Z'),
		latestSessionId: '44444444-4444-4444-8444-444444444444',
	}

	it('keeps a row about 300 bytes', () => {
		const size = JSON.stringify(toWorkRow(base)).length
		expect(size).toBeLessThan(400)
	})

	it('leaves out fields that are null', () => {
		const row = toWorkRow({ ...base, objectId: null, latestSessionId: null })
		expect(row).not.toHaveProperty('object_id')
		expect(row).not.toHaveProperty('session_id')
		expect(row).not.toHaveProperty('coalesced_into')
	})

	it('names what a coalesced start was queued behind', () => {
		const into = '55555555-5555-4555-8555-555555555555'
		const row = toWorkRow({
			...base,
			state: 'coalesced',
			coalescedInto: into,
			latestSessionId: null,
		})
		expect(row).toMatchObject({ state: 'coalesced', coalesced_into: into })
	})
})
