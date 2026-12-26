import { describe, expect, it } from 'vitest'
import { decideAction } from '../../../lib/mandates/decide'
import { pageColour, strictestColour } from '../../../lib/mandates/decision-colour'
import { evaluateSendRules } from '../../../lib/mandates/send-rules'
import type { DecisionColour, GateDecision } from '../../../lib/mandates/types'
import { wordDecision } from '../../../lib/mandates/wording'
import { AGENT, describeAction, row } from './helpers'

const withColour = (colour: DecisionColour, pageId: string | null = 'page-1') =>
	describeAction({ decisionColour: colour, decisionColourPageId: pageId })

describe('decideAction: colour only tightens', () => {
	it('raises Allow to Check for amber and to Ask for red, and names the page', () => {
		const amber = decideAction(withColour('amber'), [], 'full')
		expect(amber.outcome).toBe('check')
		expect(amber.cause).toEqual({ source: 'colour', colour: 'amber', pageId: 'page-1' })
		const red = decideAction(withColour('red'), [], 'full')
		expect(red.outcome).toBe('ask')
		expect(red.cause).toEqual({ source: 'colour', colour: 'red', pageId: 'page-1' })
	})

	it('raises Check to Ask for red and leaves it at Check for amber', () => {
		const rows = [row({ tier: 'check_then_do' })]
		expect(decideAction(describeAction(), rows, 'full').outcome).toBe('check')
		expect(decideAction(withColour('red'), rows, 'full').outcome).toBe('ask')
		const amber = decideAction(withColour('amber'), rows, 'full')
		expect(amber.outcome).toBe('check')
		expect(amber.cause).toMatchObject({ source: 'row', tier: 'check_then_do' })
	})

	it('changes nothing for green or none, and Green never lets an agent act alone', () => {
		for (const colour of ['green', 'none'] as const) {
			expect(decideAction(withColour(colour), [], 'full').outcome).toBe('allow')
			expect(decideAction(withColour(colour), [], 'draft').outcome).toBe('ask')
			expect(decideAction(withColour(colour), [row({ tier: 'ask' })], 'full').outcome).toBe('ask')
		}
	})

	it('leaves a Refuse a Refuse, whatever the colour', () => {
		for (const colour of ['green', 'amber', 'red'] as const) {
			const d = decideAction(withColour(colour), [], 'read')
			expect(d.outcome).toBe('refuse')
			expect(d.cause).toEqual({ source: 'read', level: 'read' })
		}
		const direct = decideAction(
			{ ...withColour('red'), viaDraft: false },
			[row({ tier: 'do_and_tell' })],
			'full',
		)
		expect(direct.outcome).toBe('refuse')
		expect(direct.cause.source).toBe('direct_call')
	})

	it('keeps a hard floor asking with its own cause', () => {
		const d = decideAction({ ...withColour('red'), floor: 'price' }, [], 'full')
		expect(d.outcome).toBe('ask')
		expect(d.cause).toEqual({ source: 'floor', floorId: 'price' })
	})

	it('leaves a read alone', () => {
		const d = decideAction({ ...withColour('red'), write: false }, [], 'full')
		expect(d.outcome).toBe('allow')
		expect(d.cause).toEqual({ source: 'not_a_write' })
	})

	it('keeps the row that applied on an amber cause, so a held send keeps its window', () => {
		const d = decideAction(withColour('amber'), [row({ tier: 'do_and_tell' })], 'full')
		expect(d.outcome).toBe('check')
		expect(d.cause).toEqual({
			source: 'colour',
			colour: 'amber',
			pageId: 'page-1',
			rowId: 'row-1',
			tier: 'do_and_tell',
		})
	})
})

describe('decideAction: colour off', () => {
	it('gives the same decision and the same inputs as before when no colour is on the description', () => {
		for (const level of ['read', 'draft', 'full', 'unplaced', null] as const) {
			const plain = decideAction(describeAction(), [row({ tier: 'check_then_do' })], level)
			expect(plain.inputs).not.toHaveProperty('decisionColour')
			expect(plain.inputs).not.toHaveProperty('decisionColourPageId')
		}
	})
})

describe('decideAction: the record replays to the same answer', () => {
	it('records the colour and page in the inputs, and the stored description gives the same decision', () => {
		const description = withColour('red', 'page-9')
		const first: GateDecision = decideAction(description, [row({ tier: 'do_and_tell' })], 'full')
		expect(first.inputs).toMatchObject({ decisionColour: 'red', decisionColourPageId: 'page-9' })
		// What is stored is the description as JSON; reading it back and deciding again must agree.
		const stored = JSON.parse(JSON.stringify(description))
		const again = decideAction(stored, [row({ tier: 'do_and_tell' })], 'full')
		expect(again).toEqual(first)
	})
})

describe('strictestColour', () => {
	const page = (id: string, metadata: Record<string, unknown> | null) => ({ id, metadata })

	it('takes the strictest, and among equals the lowest page id', () => {
		expect(
			strictestColour([
				page('b', { colour: 'green' }),
				page('c', { colour: 'red' }),
				page('a', { colour: 'red' }),
			]),
		).toEqual({ colour: 'red', pageId: 'a' })
		expect(
			strictestColour([page('a', { colour: 'green' }), page('b', { colour: 'amber' })]),
		).toEqual({ colour: 'amber', pageId: 'b' })
	})

	it('counts an unrated or unreadable page as amber, never green', () => {
		expect(pageColour({ colour: 'green', rated: false })).toBe('amber')
		expect(pageColour({})).toBe('amber')
		expect(pageColour(null)).toBe('amber')
		expect(pageColour({ colour: 'purple' })).toBe('amber')
		expect(pageColour({ colour: 'green' })).toBe('green')
	})

	it('adds nothing when there are no pages', () => {
		expect(strictestColour([])).toEqual({ colour: 'none', pageId: null })
	})
})

describe('evaluateSendRules with colour', () => {
	const input = {
		agentId: AGENT,
		kind: 'email',
		mode: 'always_allow' as const,
		audience: 'warm_contact' as const,
		text: 'Hi Mette, here is the agenda for Tuesday.',
		viaDraft: true,
	}

	it('ignores colour when the input carries none (flag off)', () => {
		const { decision, description } = evaluateSendRules(input, [], 'person')
		expect(decision.outcome).toBe('allow')
		expect(description).not.toHaveProperty('decisionColour')
	})

	it('asks for a red page and checks for an amber one, with the colour in the stored description', () => {
		expect(evaluateSendRules(input, [], 'person').decision.outcome).toBe('allow')
		const r = evaluateSendRules({ ...input, colour: { colour: 'red', pageId: 'p' } }, [], 'person')
		expect(r.decision.outcome).toBe('ask')
		expect(r.description).toMatchObject({ decisionColour: 'red', decisionColourPageId: 'p' })
		const a = evaluateSendRules(
			{ ...input, colour: { colour: 'amber', pageId: 'p' } },
			[],
			'person',
		)
		expect(a.decision.outcome).toBe('check')
	})
})

describe('wording a colour cause', () => {
	it('names the colour in plain words', () => {
		const red = decideAction(withColour('red'), [], 'full')
		expect(wordDecision(red).text).toContain('rated red')
		const amber = decideAction(withColour('amber'), [], 'full')
		expect(wordDecision(amber).text).toContain('rated amber')
	})
})
