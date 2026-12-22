import { ApiError } from '@/lib/api'
import {
	type BatchDraft,
	DRAFT_BATCH_SIZE,
	approveDraftBatch,
	batchApprovedMessage,
	chunk,
} from '@/lib/draft-batch'
import type { ObjectPreview } from '@maskin/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const approve = vi.fn()
vi.mock('@/lib/api', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/api')>()),
	api: { objects: { approve: (...args: unknown[]) => approve(...args) } },
}))

const draft = (n: number): BatchDraft => ({
	objectId: `object-${n}`,
	type: 'task',
	title: `Draft ${n}`,
	preview: { content_hash: `hash-${n}` } as ObjectPreview,
})

// Braces: a returned mock would run as the test's cleanup and call it again.
beforeEach(() => {
	approve.mockReset()
})

describe('chunk', () => {
	it('puts 17 drafts on two cards of 10 and 7, in order', () => {
		const ids = Array.from({ length: 17 }, (_, i) => `d${i}`)
		const cards = chunk(ids, DRAFT_BATCH_SIZE)
		expect(cards.map((c) => c.length)).toEqual([10, 7])
		expect(cards.flat()).toEqual(ids)
	})

	it('gives one card for ten or fewer and none for nothing', () => {
		expect(chunk(['a', 'b'])).toEqual([['a', 'b']])
		expect(chunk([])).toEqual([])
	})
})

describe('approveDraftBatch', () => {
	it('approves every draft at the fingerprint it showed, without naming the chat', async () => {
		approve.mockResolvedValue({ approval_id: 1 })
		const drafts = [draft(1), draft(2)]
		const result = await approveDraftBatch(drafts)
		expect(approve.mock.calls).toEqual([
			['object-1', 'hash-1'],
			['object-2', 'hash-2'],
		])
		expect(result.approved).toEqual(drafts)
		expect(result.changed).toEqual([])
		expect(result.failed).toEqual([])
	})

	it('leaves out a draft the server says changed and still approves the others', async () => {
		approve.mockImplementation(async (id: string) => {
			if (id === 'object-2') throw new ApiError(409, 'The draft changed after you opened it.')
			return { approval_id: 1 }
		})
		const result = await approveDraftBatch([draft(1), draft(2), draft(3)])
		expect(result.approved.map((d) => d.objectId)).toEqual(['object-1', 'object-3'])
		expect(result.changed.map((d) => d.objectId)).toEqual(['object-2'])
		expect(result.failed).toEqual([])
	})

	it('counts any other failure as failed, not changed', async () => {
		approve.mockRejectedValue(new ApiError(500, 'boom'))
		const result = await approveDraftBatch([draft(1)])
		expect(result.failed.map((d) => d.objectId)).toEqual(['object-1'])
		expect(result.approved).toEqual([])
	})
})

describe('batchApprovedMessage', () => {
	it('tells the agent once, naming approved drafts and those left out', () => {
		const text = batchApprovedMessage({
			approved: [draft(1), draft(3)],
			changed: [draft(2)],
			failed: [draft(4)],
		})
		expect(text).toContain('Approved 2 drafts')
		expect(text).toContain('"Draft 1" (object_id object-1)')
		expect(text).toContain('"Draft 3" (object_id object-3)')
		expect(text).toContain('changed after the card showed them')
		expect(text).toContain('"Draft 2" (object_id object-2)')
		expect(text).toContain('the approval failed')
		expect(text).toContain('"Draft 4" (object_id object-4)')
	})
})
