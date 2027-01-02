import { describe, expect, it } from 'vitest'
import { decideAction } from '../../../lib/mandates/decide'
import type { GroupLevel } from '../../../lib/mandates/types'
import { wordDecision } from '../../../lib/mandates/wording'
import { AGENT, describeAction, row } from './helpers'

describe('wordDecision', () => {
	it('names the cause and who can change it for every kind of cause', () => {
		const decisions = [
			decideAction(describeAction(), [], 'read'),
			decideAction(describeAction({ floor: 'price' }), [], 'full'),
			decideAction(describeAction(), [], 'draft'),
			decideAction(describeAction(), [row({ tier: 'ask' })], 'full'),
			decideAction(describeAction(), [], 'unplaced'),
			decideAction(describeAction(), [], null),
			decideAction(describeAction({ ownWork: true, audience: 'internal' }), [], 'draft'),
			decideAction(describeAction({ viaDraft: false }), [row({ tier: 'do_and_tell' })], 'full'),
		]
		for (const decision of decisions) {
			const w = wordDecision(decision, 'LinkedIn message')
			expect(w.cause.length).toBeGreaterThan(10)
			expect(w.changedBy.length).toBeGreaterThan(10)
			expect(w.text).toContain(w.cause)
			expect(w.text).toContain(w.changedBy)
		}
	})

	it('names which limit of the rule held the action', () => {
		const wording = (d: Parameters<typeof describeAction>[0], r: Parameters<typeof row>[0]) =>
			wordDecision(decideAction(describeAction(d), [row(r)], 'full'), 'Email').cause
		expect(wording({ amount: 9 }, { tier: 'do_and_tell', maxAmount: 1 })).toContain('amount limit')
		expect(wording({ volumeToday: 5 }, { tier: 'do_and_tell', maxPerDay: 5 })).toContain(
			'daily volume limit',
		)
		expect(
			wording({ actionType: 'delete' }, { tier: 'do_and_tell', actionTypes: ['create'] }),
		).toContain('type of action is not one the rule covers')
	})

	it("says whether the rule is for every agent or this agent's own setting", () => {
		const text = (agentId: string | null) =>
			wordDecision(decideAction(describeAction(), [row({ agentId, tier: 'ask' })], 'full'), 'Email')
				.cause
		expect(text(null)).toBe('The rule for Email is Ask.')
		expect(text(AGENT)).toBe("This agent's own setting for Email is Ask.")
	})

	it('says a floor cannot be changed by a setting', () => {
		const w = wordDecision(decideAction(describeAction({ floor: 'first_contact' }), [], 'full'))
		expect(w.cause).toContain('First contact')
		expect(w.changedBy).toContain('No setting changes it')
	})

	it('uses no em dash and no backtick', () => {
		const w = wordDecision(decideAction(describeAction(), [row()], 'full'), 'Email')
		expect(w.text).not.toMatch(/[—–`]/)
	})
})

describe('the wording changes the words only, never the decision', () => {
	it('gives the same outcome whether or not the wording is asked for', () => {
		const levels: GroupLevel[] = ['read', 'draft', 'full', 'unplaced', null]
		for (const level of levels) {
			const before = decideAction(describeAction(), [row()], level)
			wordDecision(before)
			const after = decideAction(describeAction(), [row()], level)
			expect(after.outcome).toBe(before.outcome)
		}
	})
})
