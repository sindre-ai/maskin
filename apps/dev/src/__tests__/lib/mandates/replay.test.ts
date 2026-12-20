import { describe, expect, it } from 'vitest'
import { decideAction } from '../../../lib/mandates/decide'
import type { GateDecisionData } from '../../../lib/mandates/record'
import { replayRecord } from '../../../lib/mandates/replay'
import type { ActionDescription, GroupLevel, MandateRowInput } from '../../../lib/mandates/types'
import { wordDecision } from '../../../lib/mandates/wording'
import { describeAction, row } from './helpers'

/** The record the gate would have written for this decision. */
function recordOf(
	rows: MandateRowInput[],
	level: GroupLevel,
	overrides: Partial<ActionDescription> = {},
): Partial<GateDecisionData> {
	const description = describeAction(overrides)
	const decision = decideAction(description, rows, level)
	const picked = rows.find((r) => r.id === decision.inputs.rowId)
	return {
		v: 1,
		description,
		inputs: decision.inputs,
		outcome: decision.outcome,
		cause: decision.cause,
		wording: wordDecision(decision),
		policy: {
			rowId: decision.inputs.rowId,
			rule: decision.cause.source,
			tier: picked?.tier ?? null,
		},
		check: null,
	}
}

const today = (rows: MandateRowInput[], level: GroupLevel) => ({
	rows,
	level,
	levelSource: 'now' as const,
})

describe('replayRecord', () => {
	it('gives the same outcome when the rules have not changed (the drift test)', () => {
		const cases: Array<[MandateRowInput[], GroupLevel]> = [
			[[], 'full'],
			[[], 'draft'],
			[[], 'read'],
			[[row({ tier: 'ask' })], 'full'],
			[[row({ tier: 'check_then_do' })], 'draft'],
			[[row({ tier: 'do_and_tell' })], 'full'],
			[[], null],
		]
		for (const [rows, level] of cases) {
			const record = recordOf(rows, level)
			const result = replayRecord(record, today(rows, level))
			if (result.status !== 'ok') throw new Error('expected a replay')
			expect(result.nowOutcome).toBe(record.outcome)
			expect(result.changed).toBe(false)
			expect(result.rows.every((r) => !r.differs)).toBe(true)
		}
	})

	it('marks the row that changed and says the outcome would differ', () => {
		const then = [row({ tier: 'check_then_do' })]
		const record = recordOf(then, 'full')
		expect(record.outcome).toBe('check')
		// The owner dropped the row to Ask on Tuesday.
		const result = replayRecord(record, today([row({ tier: 'ask' })], 'full'))
		if (result.status !== 'ok') throw new Error('expected a replay')
		expect(result.changed).toBe(true)
		expect(result.thenOutcome).toBe('check')
		expect(result.nowOutcome).toBe('ask')
		expect(result.summary).toBe('Then it went ahead after the check. Today it asked a person.')
		const rowControl = result.rows.find((r) => r.control === 'row')
		expect(rowControl).toMatchObject({ before: 'Check then do', now: 'Ask', differs: true })
		expect(result.rows.filter((r) => r.differs).map((r) => r.control)).toEqual(['row'])
	})

	it('has one row per control, in the order the page shows them', () => {
		const result = replayRecord(recordOf([], 'full'), today([], 'full'))
		if (result.status !== 'ok') throw new Error('expected a replay')
		expect(result.rows.map((r) => r.control)).toEqual([
			'level',
			'row',
			'floor',
			'own_work',
			'initiator',
			'checker',
			'window',
		])
	})

	it('still shows a floor as a floor, whatever the rows say today', () => {
		const record = recordOf([row({ tier: 'do_and_tell' })], 'full', { floor: 'price' })
		const result = replayRecord(record, today([row({ tier: 'do_and_tell' })], 'full'))
		if (result.status !== 'ok') throw new Error('expected a replay')
		expect(result.nowOutcome).toBe('ask')
		expect(result.rows.find((r) => r.control === 'floor')).toMatchObject({
			before: 'price',
			now: 'price',
			differs: false,
		})
	})

	it('shows the checker as then and labels it, and does not read a shadow verdict', () => {
		const record = { ...recordOf([], 'full'), check: { result: 'passed' as const } }
		const result = replayRecord(record, today([], 'full'))
		if (result.status !== 'ok') throw new Error('expected a replay')
		const checker = result.rows.find((r) => r.control === 'checker')
		expect(checker).toMatchObject({ before: 'passed', now: 'passed', differs: false })
		expect(checker?.note).toMatch(/shown as then/)
	})

	it('labels a level it could not read again', () => {
		const record = recordOf([], 'full')
		const result = replayRecord(record, { rows: [], level: 'full', levelSource: 'as_then' })
		if (result.status !== 'ok') throw new Error('expected a replay')
		expect(result.rows.find((r) => r.control === 'level')?.note).toMatch(/shown as then/)
	})

	it('says inputs not recorded for a record without stored inputs, and does not replay it', () => {
		for (const record of [null, {}, { outcome: 'allow' as const }]) {
			const result = replayRecord(record, today([], 'full'))
			expect(result.status).toBe('inputs_not_recorded')
			if (result.status === 'inputs_not_recorded') {
				expect(result.message).toMatch(/Inputs not recorded/)
			}
		}
	})
})
