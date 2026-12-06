import { describe, expect, it } from 'vitest'
import { decideAction } from '../../../lib/mandates/decide'
import type { GroupLevel } from '../../../lib/mandates/types'
import { wordDecision } from '../../../lib/mandates/wording'
import { describeAction, row } from './helpers'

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
