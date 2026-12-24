import { BATCH_HELD_OVER } from '@mandat/api'
import { describe, expect, it } from 'vitest'
import { batchItemCount } from '../../../lib/mandates/batch-items'

describe('batchItemCount', () => {
	it('is 1 for a single call', () => {
		expect(batchItemCount({ title: 'x' })).toBe(1)
		expect(batchItemCount(undefined)).toBe(1)
		expect(batchItemCount([1, 2, 3])).toBe(1)
	})

	it('counts the largest list among the arguments', () => {
		expect(batchItemCount({ thread_ids: Array(12).fill('t'), note: 'x' })).toBe(12)
		expect(batchItemCount({ emails: Array(3).fill({}), ids: Array(40).fill('i') })).toBe(40)
	})

	it('leaves out lists that describe one item', () => {
		expect(batchItemCount({ to: Array(30).fill('a@b.c'), labels: ['a', 'b'] })).toBe(1)
	})

	it('puts a batch of 11 over the hold line', () => {
		expect(batchItemCount({ ids: Array(BATCH_HELD_OVER + 1).fill('i') })).toBeGreaterThan(
			BATCH_HELD_OVER,
		)
	})
})
