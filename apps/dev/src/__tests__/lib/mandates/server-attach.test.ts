import { describe, expect, it } from 'vitest'
import {
	UNGATED_SERVER_KIND,
	decideServerAttach,
	serverRefusedNote,
} from '../../../lib/mandates/server-attach'
import { AGENT, row } from './helpers'

const serverRow = (overrides = {}) => row({ kind: UNGATED_SERVER_KIND, ...overrides })

describe('decideServerAttach', () => {
	it('attaches with no row, as today', () => {
		expect(decideServerAttach([], AGENT)).toEqual({ attach: true, rowId: null })
	})

	it('ignores rows of other kinds', () => {
		expect(decideServerAttach([row({ kind: 'email', tier: 'ask' })], AGENT).attach).toBe(true)
	})

	it('refuses the whole server when a row for every agent says Ask', () => {
		expect(decideServerAttach([serverRow({ id: 'r1', tier: 'ask' })], AGENT)).toEqual({
			attach: false,
			rowId: 'r1',
		})
	})

	it('attaches when the row allows it', () => {
		for (const tier of ['do_and_tell', 'check_then_do'] as const) {
			expect(decideServerAttach([serverRow({ id: 'r1', tier })], AGENT)).toEqual({
				attach: true,
				rowId: 'r1',
			})
		}
	})

	it('lets a row for this agent beat a row for every agent', () => {
		const rows = [
			serverRow({ id: 'all', tier: 'ask' }),
			serverRow({ id: 'mine', agentId: AGENT, tier: 'do_and_tell' }),
		]
		expect(decideServerAttach(rows, AGENT)).toEqual({ attach: true, rowId: 'mine' })
		expect(decideServerAttach(rows, 'someone-else')).toEqual({ attach: false, rowId: 'all' })
	})

	it('does not apply a row for another agent', () => {
		expect(
			decideServerAttach([serverRow({ agentId: 'someone-else', tier: 'ask' })], AGENT).attach,
		).toBe(true)
	})
})

describe('serverRefusedNote', () => {
	it('names the server and says why it is not there', () => {
		expect(serverRefusedNote('Local files')).toContain('Local files')
		expect(serverRefusedNote(null)).toContain('A tool server')
	})
})
