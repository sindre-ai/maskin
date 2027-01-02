import { describe, expect, it } from 'vitest'
import { FIRST_READ_DATA_FOUND, firstReadLine } from './first-read-line'

describe('firstReadLine', () => {
	it('says data found when the first read came back with rows', () => {
		expect(firstReadLine({ first_read: { result: 'rows', rows: 3, message: null } })).toBe(
			FIRST_READ_DATA_FOUND,
		)
	})

	it.each(['empty', 'error', 'not_checked'])('shows the saved sentence for %s', (result) => {
		expect(
			firstReadLine({ first_read: { result, rows: null, message: 'A plain sentence.' } }),
		).toBe('A plain sentence.')
	})

	it('shows nothing when there is no saved result, a blank sentence or an unknown result', () => {
		expect(firstReadLine({})).toBeNull()
		expect(firstReadLine(null)).toBeNull()
		expect(firstReadLine({ first_read: { result: 'empty', message: '  ' } })).toBeNull()
		expect(firstReadLine({ first_read: { result: 'weird', message: 'x' } })).toBeNull()
	})
})
