import { describe, expect, it } from 'vitest'
import { TERMINAL_STATUSES_BY_TYPE, defaultClosedStatuses } from '../schemas/objects'

describe('defaultClosedStatuses', () => {
	it('uses the built-in terminal list for a type that has one', () => {
		expect(defaultClosedStatuses('task')).toEqual(TERMINAL_STATUSES_BY_TYPE.task)
	})

	it('keeps only statuses the workspace type has', () => {
		expect(defaultClosedStatuses('task', ['todo', 'done'])).toEqual(['done'])
	})

	it('derives a default for a custom type from the generic closing names', () => {
		expect(defaultClosedStatuses('ticket', ['open', 'resolved', 'closed'])).toEqual([
			'resolved',
			'closed',
		])
	})

	it('returns nothing when a custom type has no closing name, so the caller must ask', () => {
		expect(defaultClosedStatuses('lead', ['new', 'qualified'])).toEqual([])
	})
})
