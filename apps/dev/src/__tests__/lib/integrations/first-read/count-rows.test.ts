import { describe, expect, it } from 'vitest'
import { countRows, countToolResultRows } from '../../../../lib/integrations/first-read/count-rows'

describe('countRows', () => {
	it('counts a list, a results list and the only list in an object', () => {
		expect(countRows([1, 2, 3])).toBe(3)
		expect(countRows({ results: [{}, {}] })).toBe(2)
		expect(countRows({ total: 9, boards: [{}, {}, {}, {}] })).toBe(4)
		expect(countRows({ data: { items: [{}] } })).toBe(1)
	})

	it('counts an empty list as zero and an empty text as zero', () => {
		expect(countRows([])).toBe(0)
		expect(countRows({ items: [] })).toBe(0)
		expect(countRows('  ')).toBe(0)
	})

	it('returns null when the answer cannot be counted, never zero', () => {
		expect(countRows('Here are your boards: a, b')).toBeNull()
		expect(countRows({ a: [1], b: [2] })).toBeNull()
		expect(countRows({ name: 'x' })).toBeNull()
		expect(countRows(42)).toBeNull()
	})
})

describe('countToolResultRows', () => {
	it('prefers the structured answer', () => {
		expect(
			countToolResultRows({
				structuredContent: { items: [{}, {}] },
				content: [{ type: 'text', text: '[]' }],
			}),
		).toBe(2)
	})

	it('reads JSON text, and counts several text parts as one row each', () => {
		expect(countToolResultRows({ content: [{ type: 'text', text: '{"results":[1,2,3]}' }] })).toBe(
			3,
		)
		expect(
			countToolResultRows({
				content: [
					{ type: 'text', text: '{"id":1}' },
					{ type: 'text', text: '{"id":2}' },
				],
			}),
		).toBe(2)
	})

	it('treats no content as empty and prose as not countable', () => {
		expect(countToolResultRows({ content: [] })).toBe(0)
		expect(
			countToolResultRows({ content: [{ type: 'text', text: 'No boards found.' }] }),
		).toBeNull()
	})
})
