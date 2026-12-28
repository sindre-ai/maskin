import { readFileSync } from 'node:fs'
import type { GateOutcome } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { decideAction } from '../../../lib/mandates/decide'
import {
	type GrantSeed,
	type LegacyCapability,
	type LegacyLevel,
	type LegacyLevelCell,
	planGrantSeeds,
} from '../../../lib/mandates/grant-migration'
import { plannedAsGrants } from '../../../lib/mandates/grant-move-report'
import {
	FLAG_ROW_SEED_OFF,
	FLAG_SHARED_CAPABILITY,
	type LiftInput,
	buildGrantRows,
} from '../../../lib/mandates/grant-move-rows'
import { decideByGrants } from '../../../lib/mandates/grants-parity'
import type { GroupLevel, MandateRowInput } from '../../../lib/mandates/types'
import { describeAction, row } from './helpers'

const NOW = new Date('2026-12-24T10:00:00Z')
const FUTURE = new Date('2026-12-25T10:00:00Z')

const send: LegacyCapability = {
	integrationId: 'int-gmail',
	provider: 'gmail',
	groupKey: 'send',
	kinds: ['email'],
	draftPath: true,
}
const github = (groupKey: string): LegacyCapability => ({
	integrationId: 'int-gh',
	provider: 'github',
	groupKey,
	kinds: ['tool:github'],
	draftPath: false,
})
const cell = (
	level: LegacyLevel,
	capability: LegacyCapability,
	agentId: string | null = 'agent-1',
): LegacyLevelCell => ({ agentId, capability, level, sourceIds: [`agent_grants:${agentId}`] })

const build = (p: {
	cells: LegacyLevelCell[]
	rows?: MandateRowInput[]
	lifts?: LiftInput[]
}) => {
	const rows = p.rows ?? []
	const plan = planGrantSeeds({ cells: p.cells, rows })
	const kinds = new Map(
		p.cells.map((c) => [
			`${c.capability.integrationId}|${c.capability.groupKey}`,
			c.capability.kinds,
		]),
	)
	return buildGrantRows({
		plan,
		rows,
		lifts: p.lifts ?? [],
		kindsOf: (cap) => kinds.get(`${cap.integrationId}|${cap.groupKey}`) ?? [],
		now: NOW,
	})
}

// Two rows that land on one scope (same agent, kind and scope) come out of the planner when two
// groups share a kind, so the merge is tested on a plan written by hand, in both orders.
const rowSeed = (rowId: string, agentId: string | null = 'agent-1'): GrantSeed => ({
	agentId,
	capability: { integrationId: 'int-gmail', provider: 'gmail', groupKey: 'send' },
	rung: 'do_and_tell',
	scope: {},
	maxAmount: null,
	maxPerDay: null,
	origin: { levelSources: [], rowIds: [rowId] },
	flags: [],
})
const mergeTwo = (a: MandateRowInput, b: MandateRowInput) => {
	const merged = (rows: MandateRowInput[]) => {
		const levels = planGrantSeeds({ cells: [cell('draft', send)], rows: [] })
		const plan = {
			seeds: [...levels.seeds, ...rows.map((r) => rowSeed(r.id))],
			rows: [],
		}
		const { grants } = buildGrantRows({
			plan,
			rows,
			lifts: [],
			kindsOf: () => ['email'],
			now: NOW,
		})
		return grants.filter((g) => g.narrows)
	}
	return [merged([a, b]), merged([b, a])]
}

describe('own grants', () => {
	it('writes one own grant per agent and kind, and a default row for agents added later', () => {
		const { grants } = build({
			cells: [cell('draft', send), cell('read_write', send, null)],
		})
		const own = grants.filter((g) => g.capability === 'email' && !g.narrows)
		expect(own.map((g) => [g.agentId, g.rung])).toEqual([
			['agent-1', 'ask'],
			[null, 'do'],
		])
	})

	it('puts object writes and status changes at Do for every agent, as today', () => {
		const { grants } = build({ cells: [cell('read', send)] })
		const objects = grants.filter((g) => ['object_write', 'status_change'].includes(g.capability))
		expect(objects.map((g) => [g.agentId, g.rung, g.narrows])).toEqual([
			[null, 'do', false],
			[null, 'do', false],
		])
	})

	it('keeps the stricter rung when two groups share a capability, and says so', () => {
		const { grants } = build({
			cells: [cell('read_write', github('issues')), cell('read', github('admin'))],
		})
		const g = grants.find((x) => x.capability === 'tool:github' && x.agentId === 'agent-1')
		expect(g?.rung).toBe('read')
		expect(g?.flags).toContain(FLAG_SHARED_CAPABILITY)
	})
})

describe('rows', () => {
	it('keeps the old id on an exception for the row it stands in for', () => {
		const r = row({ id: 'row-a', agentId: 'agent-1', tier: 'check_then_do' })
		const { grants } = build({ cells: [cell('draft', send)], rows: [r] })
		const ex = grants.find((g) => g.narrows)
		expect(ex?.id).toBe('row-a')
		expect(ex?.rung).toBe('check_then_do')
	})

	it('keeps a workspace-wide row as one exception for every agent', () => {
		const r = row({ id: 'row-w', agentId: null, tier: 'ask' })
		const { grants } = build({
			cells: [cell('read_write', send, null), cell('read_write', send)],
			rows: [r],
		})
		const ex = grants.filter((g) => g.narrows)
		expect(ex).toHaveLength(1)
		expect(ex[0]).toMatchObject({ id: 'row-w', agentId: null, rung: 'ask' })
	})

	it('keeps a stricter copy for an agent whose level is Draft', () => {
		const r = row({ id: 'row-w', agentId: null, tier: 'do_and_tell' })
		const { grants } = build({
			cells: [cell('read_write', send, null), cell('draft', send)],
			rows: [r],
		})
		const ex = grants.filter((g) => g.narrows)
		expect(ex.map((g) => [g.agentId, g.rung])).toEqual([
			[null, 'do_and_tell'],
			['agent-1', 'ask'],
		])
	})

	it('lowers the own grant to Off for a row that refused direct calls, never to Ask', () => {
		const r = row({ id: 'row-t', agentId: 'agent-1', kind: 'tool:github', tier: 'check_then_do' })
		const { grants } = build({ cells: [cell('read_write', github('issues'))], rows: [r] })
		const own = grants.find(
			(g) => !g.narrows && g.agentId === 'agent-1' && g.capability === 'tool:github',
		)
		expect(own?.rung).toBe('off')
		expect(own?.flags).toContain(FLAG_ROW_SEED_OFF)
		expect(grants.some((g) => g.narrows)).toBe(false)
	})

	it('keeps the scope and the caps of a row', () => {
		const r = row({
			id: 'row-s',
			agentId: 'agent-1',
			tier: 'do_and_tell',
			audience: 'warm_contact',
			maxAmount: 250,
			maxPerDay: 3,
		})
		const { grants } = build({ cells: [cell('read_write', send)], rows: [r] })
		expect(grants.find((g) => g.narrows)).toMatchObject({
			audience: 'warm_contact',
			maxAmount: 250,
			maxPerDay: 3,
			source: 'person',
		})
	})
})

describe('hold until the digest', () => {
	it('carries the choice from a row to its grant, and leaves levels and object writes off', () => {
		const held = row({
			id: 'row-h',
			agentId: 'agent-1',
			tier: 'do_and_tell',
			holdUntilDigest: true,
		})
		const { grants } = build({ cells: [cell('read_write', send)], rows: [held] })
		expect(grants.find((g) => g.narrows)?.holdUntilDigest).toBe(true)
		expect(grants.filter((g) => !g.narrows).every((g) => g.holdUntilDigest === false)).toBe(true)
	})

	it('keeps a row that does not hold at the 15 minute window', () => {
		const plain = row({ id: 'row-p', agentId: 'agent-1', tier: 'do_and_tell' })
		const { grants } = build({ cells: [cell('read_write', send)], rows: [plain] })
		expect(grants.find((g) => g.narrows)?.holdUntilDigest).toBe(false)
	})

	it('keeps the hold on a workspace-wide row and on the stricter copy for a Draft agent', () => {
		const wide = row({ id: 'row-w', agentId: null, tier: 'do_and_tell', holdUntilDigest: true })
		const { grants } = build({
			cells: [cell('read_write', send, null), cell('draft', send)],
			rows: [wide],
		})
		const ex = grants.filter((g) => g.narrows)
		expect(ex).toHaveLength(2)
		expect(ex.every((g) => g.holdUntilDigest)).toBe(true)
	})

	it('holds when either of two rows on one scope holds, whichever row loads first', () => {
		const holding = row({
			id: 'row-w',
			agentId: 'agent-1',
			tier: 'do_and_tell',
			holdUntilDigest: true,
		})
		const plain = row({ id: 'row-x', agentId: 'agent-1', tier: 'do_and_tell' })
		for (const ex of mergeTwo(holding, plain)) {
			expect(ex).toHaveLength(1)
			expect(ex[0]?.holdUntilDigest).toBe(true)
		}
	})
})

describe('action types', () => {
	it('carries the list from a row to its grant, and leaves levels, lifts and object writes empty', () => {
		const listed = row({
			id: 'row-l',
			agentId: 'agent-1',
			tier: 'do_and_tell',
			actionTypes: ['create', 'update'],
		})
		const { grants } = build({ cells: [cell('read_write', send)], rows: [listed] })
		expect(grants.find((g) => g.narrows)?.actionTypes).toEqual(['create', 'update'])
		expect(grants.filter((g) => !g.narrows).every((g) => g.actionTypes === null)).toBe(true)
	})

	it('keeps a row with no list at null, so it still covers every type', () => {
		const plain = row({ id: 'row-p', agentId: 'agent-1', tier: 'do_and_tell' })
		const { grants } = build({ cells: [cell('read_write', send)], rows: [plain] })
		expect(grants.find((g) => g.narrows)?.actionTypes).toBeNull()
	})

	it('keeps an empty list as it is: every type asks, never every type covered', () => {
		const none = row({ id: 'row-n', agentId: 'agent-1', tier: 'do_and_tell', actionTypes: [] })
		const { grants } = build({ cells: [cell('read_write', send)], rows: [none] })
		expect(grants.find((g) => g.narrows)?.actionTypes).toEqual([])
	})

	it('puts a list on the stricter copy of a workspace-wide row for a Draft agent', () => {
		const wide = row({
			id: 'row-w',
			agentId: null,
			tier: 'do_and_tell',
			actionTypes: ['send'],
		})
		const { grants } = build({
			cells: [cell('read_write', send, null), cell('draft', send)],
			rows: [wide],
		})
		const ex = grants.filter((g) => g.narrows)
		expect(ex).toHaveLength(2)
		expect(ex.every((g) => g.actionTypes?.join() === 'send')).toBe(true)
	})

	const typed = (id: string, actionTypes?: string[]) =>
		row({ id, agentId: 'agent-1', tier: 'do_and_tell', actionTypes })

	it('lets a list beat no list when two rows land on one scope, in either order', () => {
		for (const ex of mergeTwo(typed('row-a'), typed('row-b', ['delete']))) {
			expect(ex).toHaveLength(1)
			expect(ex[0]?.actionTypes).toEqual(['delete'])
		}
	})

	it('keeps only the types both rows list when two rows land on one scope, in either order', () => {
		const a = typed('row-a', ['create', 'send', 'delete'])
		const b = typed('row-b', ['delete', 'update', 'send'])
		for (const ex of mergeTwo(a, b)) {
			expect(ex).toHaveLength(1)
			expect(ex[0]?.actionTypes).toEqual(['delete', 'send'])
		}
	})

	it('keeps an empty list when two rows list no type in common', () => {
		for (const ex of mergeTwo(typed('row-a', ['create']), typed('row-b', ['send']))) {
			expect(ex).toHaveLength(1)
			expect(ex[0]?.actionTypes).toEqual([])
		}
	})
})

describe('chat lifts', () => {
	const lift = (p: Partial<LiftInput> = {}): LiftInput => ({
		sourceId: 'agent_chat_grants:1',
		agentId: 'agent-1',
		conversationId: 'chat-1',
		expiresAt: FUTURE,
		targets: [{ capability: 'email', rung: 'ask' }],
		...p,
	})

	it('stores a lift with an end as a grant for that chat', () => {
		const { grants, skippedLifts } = build({ cells: [cell('none', send)], lifts: [lift()] })
		expect(skippedLifts).toEqual([])
		expect(grants.find((g) => g.conversationId === 'chat-1')).toMatchObject({
			rung: 'ask',
			narrows: false,
			expiresAt: FUTURE,
		})
	})

	it('does not carry a lift with no end date, one already over, or one over Read', () => {
		const a = build({ cells: [cell('none', send)], lifts: [lift({ expiresAt: null })] })
		expect(a.skippedLifts[0]?.because).toBe('no_end_date')
		const b = build({
			cells: [cell('none', send)],
			lifts: [lift({ expiresAt: new Date('2026-12-01T00:00:00Z') })],
		})
		expect(b.skippedLifts[0]?.because).toBe('expired')
		const c = build({ cells: [cell('read', send)], lifts: [lift()] })
		expect(c.skippedLifts[0]?.because).toBe('read_not_lifted')
		for (const r of [a, b, c]) expect(r.grants.some((g) => g.conversationId)).toBe(false)
	})

	it('does not lift an own grant that a rule lowered to Off, so one chat gets no more than before', () => {
		// Old gate in the chat: Full plus the row. After the move: Off from the rule, so a lift above
		// it would allow everything. The lift is not carried and the decision stays refused.
		const r = row({ id: 'row-t', agentId: 'agent-1', kind: 'tool:github', tier: 'check_then_do' })
		const withRow = build({
			cells: [cell('read_write', github('issues'))],
			rows: [r],
			lifts: [lift({ targets: [{ capability: 'tool:github', rung: 'do' }] })],
		})
		expect(withRow.skippedLifts.map((s) => s.because)).toEqual(['lowered_by_rule'])
		expect(withRow.grants.some((g) => g.conversationId)).toBe(false)
		// A direct call has no approval path: a level of Off refuses it at the door (recordLevelRefusal
		// describes it the same way), where decideAction on its own would ask.
		const description = describeAction({
			kind: 'tool:github',
			viaDraft: false,
			approvalPath: false,
		})
		const after = decideByGrants(description, [r], 'full', plannedAsGrants(withRow), {
			conversationId: 'chat-1',
			now: NOW,
		})
		expect(after.outcome).toBe('refuse')
	})

	it('does not store a lift on a kind that another group shares and the Allow did not lift', () => {
		const { grants, skippedLifts } = build({
			cells: [cell('draft', github('issues'))],
			lifts: [
				lift({
					targets: [{ capability: 'tool:github', rung: 'do', sharedWithUnlifted: true }],
				}),
			],
		})
		expect(skippedLifts.map((s) => s.because)).toEqual(['kind_shared_with_unlifted_group'])
		expect(grants.some((g) => g.conversationId)).toBe(false)
	})

	it('does not store a lift that raises nothing', () => {
		const { skippedLifts } = build({ cells: [cell('read_write', send)], lifts: [lift()] })
		expect(skippedLifts[0]?.because).toBe('no_effect')
	})
})

describe('two rows on one scope', () => {
	it('keeps the lower cap when the rungs tie, whichever row loads first', () => {
		const wide = row({ id: 'row-w', agentId: null, tier: 'do_and_tell', maxAmount: null })
		const named = row({ id: 'row-x', agentId: 'agent-1', tier: 'do_and_tell', maxAmount: 100 })
		const cells = [cell('read_write', send)]
		for (const rows of [
			[wide, named],
			[named, wide],
		]) {
			const { grants } = build({ cells, rows })
			const ex = grants.filter((g) => g.narrows && g.agentId === 'agent-1')
			expect(ex).toHaveLength(1)
			expect(ex[0]?.maxAmount).toBe(100)
			// The real decision: 500 is over the cap of the more specific row, so it asks, as today.
			const description = describeAction({ amount: 500 })
			const old = decideAction(description, rows, 'full')
			const after = decideByGrants(description, rows, 'full', plannedAsGrants({ grants }))
			expect(old.outcome).toBe('ask')
			expect(after.outcome).toBe('ask')
		}
	})
})

describe('deletes and floors', () => {
	const slackDelete: LegacyCapability = {
		integrationId: 'int-slack',
		provider: 'slack',
		groupKey: 'deletes',
		kinds: ['tool:slack'],
		draftPath: false,
	}

	it('keeps Draft on a delete as Ask, as the old gate asks', () => {
		const { grants } = build({ cells: [cell('draft', slackDelete)] })
		const own = grants.find((g) => g.capability === 'tool:slack' && g.agentId === 'agent-1')
		expect(own?.rung).toBe('ask')
		expect(own?.flags).toEqual([])
		const description = describeAction({ kind: 'tool:slack', viaDraft: false })
		expect(decideAction(description, [], 'draft').outcome).toBe('ask')
		expect(decideByGrants(description, [], 'draft', plannedAsGrants({ grants })).outcome).toBe(
			'ask',
		)
	})

	it('never lifts a floor or Read, whatever the moved grants say', () => {
		const { grants } = build({ cells: [cell('read_write', send), cell('read', github('admin'))] })
		const floor = describeAction({ floor: 'first_contact' })
		expect(decideAction(floor, [], 'full').outcome).toBe('ask')
		expect(decideByGrants(floor, [], 'full', plannedAsGrants({ grants })).outcome).toBe('ask')
		const read = describeAction({ kind: 'tool:github', viaDraft: false })
		expect(decideByGrants(read, [], 'read', plannedAsGrants({ grants })).outcome).toBe('refuse')
	})
})

// The whole point: through the real decision, the moved grants never answer looser than today.
interface OldGateCase {
	level: Exclude<LegacyLevel, 'none'>
	tier: 'ask' | 'check_then_do' | 'do_and_tell' | null
	maxAmount: number | null
	maxPerDay: number | null
	viaDraft: boolean
	amount: number | null
	volumeToday: number
	before: GateOutcome
}
const fixture = JSON.parse(
	readFileSync(new URL('../../fixtures/old-gate-answers.json', import.meta.url), 'utf8'),
) as { count: number; cases: OldGateCase[] }
const RANK: Record<GateOutcome, number> = { allow: 0, check: 1, ask: 2, refuse: 3 }
const LEVEL: Record<Exclude<LegacyLevel, 'none'>, GroupLevel> = {
	read: 'read',
	draft: 'draft',
	read_write: 'full',
}

describe('the moved grants through the real decision', () => {
	it('never answer looser than the old gate, for every case of the frozen matrix', () => {
		const looser: string[] = []
		for (const c of fixture.cases) {
			const capability: LegacyCapability = { ...send, draftPath: c.viaDraft }
			const rows = c.tier
				? [
						row({
							id: 'r',
							agentId: 'agent-1',
							tier: c.tier,
							maxAmount: c.maxAmount,
							maxPerDay: c.maxPerDay,
						}),
					]
				: []
			const { grants } = build({ cells: [cell(c.level, capability)], rows })
			// A direct call has no approval path: Off refuses it at the door, as the old gate did.
			const description = describeAction({
				viaDraft: c.viaDraft,
				approvalPath: c.viaDraft,
				amount: c.amount,
				volumeToday: c.volumeToday,
			})
			const after = decideByGrants(
				description,
				rows,
				LEVEL[c.level],
				plannedAsGrants({ grants }),
			).outcome
			if (RANK[after] < RANK[c.before]) looser.push(`${JSON.stringify(c)} -> ${after}`)
		}
		expect(looser).toEqual([])
	})

	it('give the same answer as the old gate wherever the old gate could be written as a rung', () => {
		// The cases that may differ are the flagged ones (a row that refused direct calls lands on Off).
		for (const c of fixture.cases.filter((x) => x.viaDraft)) {
			const capability: LegacyCapability = { ...send, draftPath: true }
			const rows = c.tier
				? [
						row({
							id: 'r',
							agentId: 'agent-1',
							tier: c.tier,
							maxAmount: c.maxAmount,
							maxPerDay: c.maxPerDay,
						}),
					]
				: []
			const { grants } = build({ cells: [cell(c.level, capability)], rows })
			const description = describeAction({
				viaDraft: true,
				amount: c.amount,
				volumeToday: c.volumeToday,
			})
			const old = decideAction(description, rows, LEVEL[c.level]).outcome
			const after = decideByGrants(
				description,
				rows,
				LEVEL[c.level],
				plannedAsGrants({ grants }),
			).outcome
			expect(after).toBe(old)
		}
	})
})
