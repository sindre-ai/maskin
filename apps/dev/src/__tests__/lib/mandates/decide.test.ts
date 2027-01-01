import { describe, expect, it } from 'vitest'
import { decideAction, pickRow } from '../../../lib/mandates/decide'
import type { GroupLevel } from '../../../lib/mandates/types'
import { AGENT, describeAction, row } from './helpers'

describe('decideAction: no rows keeps the level', () => {
	const cases: Array<[GroupLevel, string]> = [
		['read', 'refuse'],
		['draft', 'ask'],
		['full', 'allow'],
		['unplaced', 'ask'],
	]
	for (const [level, outcome] of cases) {
		it(`returns ${outcome} at level ${level} with no rows`, () => {
			expect(decideAction(describeAction(), [], level).outcome).toBe(outcome)
		})
	}

	it('asks where a person can approve the text and refuses where not, when no rule permits', () => {
		expect(decideAction(describeAction({ approvalPath: true }), [], null).outcome).toBe('ask')
		expect(decideAction(describeAction({ approvalPath: false }), [], null).outcome).toBe('refuse')
		expect(decideAction(describeAction(), [], null).cause).toEqual({ source: 'no_rule' })
	})

	it('allows a read without looking at rows or level', () => {
		expect(decideAction(describeAction({ write: false }), [row()], 'read').outcome).toBe('allow')
	})
})

describe('decideAction: the strictest of level and row', () => {
	it('lets an Ask row tighten a Full group', () => {
		const d = decideAction(describeAction(), [row({ tier: 'ask' })], 'full')
		expect(d.outcome).toBe('ask')
		expect(d.cause).toMatchObject({ source: 'row', rowId: 'row-1' })
	})

	it('says whose row decided: a rule for every agent or the setting of one agent', () => {
		const everyone = decideAction(describeAction(), [row({ agentId: null, tier: 'ask' })], 'full')
		expect(everyone.cause).toMatchObject({ source: 'row', scope: 'all_agents' })
		const one = decideAction(describeAction(), [row({ agentId: AGENT, tier: 'ask' })], 'full')
		expect(one.cause).toMatchObject({ source: 'row', scope: 'agent' })
	})

	it('never lifts Read, whatever the row says', () => {
		for (const tier of ['ask', 'check_then_do', 'do_and_tell'] as const) {
			expect(decideAction(describeAction(), [row({ tier })], 'read').outcome).toBe('refuse')
		}
	})

	it('treats a Check then do row on a Draft group as the standing approval', () => {
		const d = decideAction(describeAction(), [row({ tier: 'check_then_do' })], 'draft')
		expect(d.outcome).toBe('check')
		expect(d.cause).toMatchObject({ source: 'row', tier: 'check_then_do' })
	})

	it('keeps a Do and tell row on a Draft group at Ask', () => {
		const d = decideAction(describeAction(), [row({ tier: 'do_and_tell' })], 'draft')
		expect(d.outcome).toBe('ask')
		expect(d.cause).toEqual({ source: 'level', level: 'draft' })
	})

	it('lets a Check then do row hold a Full group for the check', () => {
		expect(decideAction(describeAction(), [row({ tier: 'check_then_do' })], 'full').outcome).toBe(
			'check',
		)
	})

	it('never lets a row widen a tool in no group', () => {
		expect(decideAction(describeAction(), [row({ tier: 'do_and_tell' })], 'unplaced').outcome).toBe(
			'ask',
		)
	})

	it('asks when an amount or volume limit is passed', () => {
		const limited = row({ tier: 'do_and_tell', maxAmount: 100, maxPerDay: 3 })
		expect(decideAction(describeAction({ amount: 50 }), [limited], 'full').outcome).toBe('allow')
		expect(decideAction(describeAction({ amount: 150 }), [limited], 'full')).toMatchObject({
			outcome: 'ask',
			cause: { limit: 'amount' },
		})
		expect(decideAction(describeAction({ volumeToday: 3 }), [limited], 'full')).toMatchObject({
			outcome: 'ask',
			cause: { limit: 'volume' },
		})
	})
})

describe('decideAction: the three limits of a row', () => {
	const full = 'full' as const

	it('asks over the amount and names the amount limit, and allows at or under it', () => {
		const r = row({ tier: 'do_and_tell', maxAmount: 100 })
		expect(decideAction(describeAction({ amount: 100 }), [r], full).outcome).toBe('allow')
		expect(decideAction(describeAction({ amount: 100.01 }), [r], full)).toMatchObject({
			outcome: 'ask',
			cause: { source: 'row', rowId: 'row-1', limit: 'amount' },
		})
	})

	it('asks from the count that is the limit, and allows one below it', () => {
		const r = row({ tier: 'do_and_tell', maxPerDay: 3 })
		expect(decideAction(describeAction({ volumeToday: 2 }), [r], full).outcome).toBe('allow')
		expect(decideAction(describeAction({ volumeToday: 3 }), [r], full)).toMatchObject({
			outcome: 'ask',
			cause: { source: 'row', limit: 'volume' },
		})
	})

	it('asks for an action type the row does not list, and names the action type limit', () => {
		const r = row({ tier: 'do_and_tell', actionTypes: ['create', 'update'] })
		expect(decideAction(describeAction({ actionType: 'create' }), [r], full).outcome).toBe('allow')
		expect(decideAction(describeAction({ actionType: 'delete' }), [r], full)).toMatchObject({
			outcome: 'ask',
			cause: { source: 'row', rowId: 'row-1', limit: 'action_type' },
		})
	})

	it('never raises a level: an action inside every limit is still only what the row says', () => {
		const r = row({ tier: 'ask', maxAmount: 100, maxPerDay: 3, actionTypes: ['create'] })
		const d = describeAction({ amount: 1, volumeToday: 0, actionType: 'create' })
		expect(decideAction(d, [r], full).outcome).toBe('ask')
		expect(decideAction(d, [r], 'draft').outcome).toBe('ask')
		expect(decideAction(d, [r], 'read').outcome).toBe('refuse')
	})

	it('does not let a limit lift a floor, and a floor still asks inside every limit', () => {
		const r = row({ tier: 'do_and_tell', maxAmount: 100, actionTypes: ['send'] })
		const d = describeAction({ amount: 1, actionType: 'send', floor: 'price' })
		expect(decideAction(d, [r], full)).toMatchObject({ outcome: 'ask', cause: { source: 'floor' } })
	})

	it('behaves as before for a row with no limits, and for an action the door could not read', () => {
		const plain = row({ tier: 'do_and_tell' })
		expect(
			decideAction(
				describeAction({ amount: 1e9, volumeToday: 999, actionType: 'delete' }),
				[plain],
				full,
			).outcome,
		).toBe('allow')
		const limited = row({ tier: 'do_and_tell', maxAmount: 1, actionTypes: ['create'] })
		expect(decideAction(describeAction(), [limited], full).outcome).toBe('allow')
	})

	it('treats an empty list of action types as a list that covers nothing, so the route never stores one', () => {
		const r = row({ tier: 'do_and_tell', actionTypes: [] })
		expect(decideAction(describeAction({ actionType: 'create' }), [r], full).outcome).toBe('ask')
	})
})

describe('decideAction: a direct call with text', () => {
	it('is refused for Do and tell and Check then do rows', () => {
		for (const tier of ['do_and_tell', 'check_then_do'] as const) {
			const d = decideAction(describeAction({ viaDraft: false }), [row({ tier })], 'full')
			expect(d.outcome).toBe('refuse')
			expect(d.cause).toMatchObject({ source: 'direct_call', tier })
		}
		const onDraft = decideAction(
			describeAction({ viaDraft: false }),
			[row({ tier: 'check_then_do' })],
			'draft',
		)
		expect(onDraft.outcome).toBe('refuse')
	})

	it('changes nothing for a call that matches no row', () => {
		expect(decideAction(describeAction({ viaDraft: false }), [], 'full').outcome).toBe('allow')
		expect(
			decideAction(describeAction({ viaDraft: false }), [row({ tier: 'ask' })], 'full').outcome,
		).toBe('ask')
	})
})

describe('decideAction: floors', () => {
	const floored = describeAction({ floor: 'price' })

	it('asks at every level and under every row, Full and Do and tell included', () => {
		for (const level of ['draft', 'full', 'unplaced'] as const) {
			for (const tier of ['ask', 'check_then_do', 'do_and_tell'] as const) {
				const d = decideAction(floored, [row({ tier })], level)
				expect(d.outcome).toBe('ask')
				expect(d.cause).toEqual({ source: 'floor', floorId: 'price' })
			}
		}
	})

	it('is not lifted by own work', () => {
		const d = decideAction({ ...floored, ownWork: true, audience: 'internal' }, [], 'full')
		expect(d.outcome).toBe('ask')
	})

	it('is refused, not asked, at level Read', () => {
		expect(decideAction(floored, [], 'read').outcome).toBe('refuse')
	})
})

describe('decideAction: own work', () => {
	it('needs no new ask for an internal edit or delete', () => {
		const d = decideAction(describeAction({ ownWork: true, audience: 'internal' }), [], 'draft')
		expect(d.outcome).toBe('allow')
		expect(d.cause).toEqual({ source: 'own_work' })
	})

	it('does not cover an action that reaches someone outside the workspace', () => {
		expect(
			decideAction(describeAction({ ownWork: true, audience: 'warm_contact' }), [], 'draft')
				.outcome,
		).toBe('ask')
	})

	it('never lifts Read', () => {
		expect(
			decideAction(describeAction({ ownWork: true, audience: 'internal' }), [], 'read').outcome,
		).toBe('refuse')
	})

	it('changes nothing for an object that is not own work', () => {
		expect(
			decideAction(describeAction({ ownWork: false, audience: 'internal' }), [], 'draft').outcome,
		).toBe('ask')
	})
})

describe('decideAction: initiator', () => {
	const personOnly = row({ tier: 'do_and_tell', initiator: 'person' })

	it('applies a row naming a person only to runs a person started', () => {
		expect(
			decideAction(describeAction({ initiator: 'person' }), [personOnly], 'full').outcome,
		).toBe('allow')
		for (const other of ['routine', 'agent', 'unknown'] as const) {
			const d = decideAction(describeAction({ initiator: other }), [personOnly], 'full')
			// The row does not match, so the level alone decides.
			expect(d.inputs.rowId).toBeNull()
		}
	})

	it('never reads unknown as a person', () => {
		const d = decideAction(
			describeAction({ initiator: 'unknown' }),
			[
				row({ id: 'allow-person', tier: 'do_and_tell', initiator: 'person' }),
				row({ id: 'ask-any', tier: 'ask' }),
			],
			'full',
		)
		expect(d.outcome).toBe('ask')
		expect(d.inputs.rowId).toBe('ask-any')
	})

	it('leaves every decision unchanged for rules that do not use the initiator', () => {
		const rules = [
			row({ tier: 'ask' }),
			row({ id: 'r2', kind: 'slack_message', tier: 'check_then_do' }),
		]
		for (const initiator of ['person', 'routine', 'agent', 'unknown'] as const) {
			expect(decideAction(describeAction({ initiator }), rules, 'full').outcome).toBe('ask')
		}
	})
})

describe('pickRow', () => {
	it('prefers the more specific row, and the strictest among equals, in any order', () => {
		const any = row({ id: 'a', tier: 'do_and_tell' })
		const mine = row({ id: 'b', agentId: AGENT, tier: 'ask' })
		const d = describeAction()
		expect(pickRow([any, mine], d)?.id).toBe('b')
		expect(pickRow([mine, any], d)?.id).toBe('b')
		const x = row({ id: 'x', tier: 'do_and_tell' })
		const y = row({ id: 'y', tier: 'ask' })
		expect(pickRow([x, y], d)?.id).toBe('y')
		expect(pickRow([y, x], d)?.id).toBe('y')
	})

	it('ignores rows for another agent, kind or audience', () => {
		const d = describeAction({ audience: 'internal' })
		expect(pickRow([row({ agentId: 'someone-else' })], d)).toBeNull()
		expect(pickRow([row({ kind: 'slack_message' })], d)).toBeNull()
		expect(pickRow([row({ audience: 'first_contact' })], d)).toBeNull()
	})
})

describe('decideAction: shared by the gate and the replay', () => {
	it('returns the inputs it used, so a replay never guesses', () => {
		const d = decideAction(
			describeAction({ initiator: 'routine', ownWork: false }),
			[row({ id: 'r9', tier: 'ask' })],
			'full',
		)
		expect(d.inputs).toEqual({
			rowId: 'r9',
			level: 'full',
			floorId: null,
			ownWork: false,
			initiator: 'routine',
		})
	})

	it('gives the same answer when run again on the same inputs (drift test)', () => {
		const description = describeAction({ audience: 'warm_contact' })
		const rows = [row({ tier: 'check_then_do' })]
		const first = decideAction(description, rows, 'draft')
		const again = decideAction(description, [...rows], 'draft')
		expect(again).toEqual(first)
	})
})
