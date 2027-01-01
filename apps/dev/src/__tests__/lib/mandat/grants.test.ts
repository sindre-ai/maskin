import {
	GRANT_RUNGS,
	type Grant,
	OBJECT_WRITE_CAPABILITY,
	STATUS_CHANGE_CAPABILITY,
	accessFromView,
	grantsFromToday,
	objectWriteRung,
	rungOfAccess,
	rungOfLevel,
	viewGrants,
} from '@mandat/api'
import { describe, expect, it } from 'vitest'
import type { AgentAccess } from '../../../lib/integrations/agent-access'
import { decideAction } from '../../../lib/mandates/decide'
import { decideByGrants, grantsAgreeWithToday } from '../../../lib/mandates/grants-parity'
import { decideToolCallByRules, toolRowKind } from '../../../lib/mandates/tool-call'
import type { GroupLevel, MandateRowInput } from '../../../lib/mandates/types'
import { AGENT, describeAction, row } from '../mandates/helpers'

const KIND = 'email'

function grant(overrides: Partial<Grant> = {}): Grant {
	return {
		id: 'grant-1',
		agentId: AGENT,
		capability: KIND,
		rung: 'do',
		narrows: false,
		audience: null,
		initiator: null,
		source: 'person',
		...overrides,
	}
}

describe('the ladder', () => {
	it('has six rungs, lowest first', () => {
		expect(GRANT_RUNGS).toEqual(['off', 'read', 'ask', 'check_then_do', 'do_and_tell', 'do'])
	})

	it('maps today: Read to Read, Draft to Ask, Full to Do, no access to Off', () => {
		expect(rungOfAccess('read')).toBe('read')
		expect(rungOfAccess('draft')).toBe('ask')
		expect(rungOfAccess('read_write')).toBe('do')
		expect(rungOfAccess('none')).toBe('off')
		expect(rungOfLevel('read')).toBe('read')
		expect(rungOfLevel('draft')).toBe('ask')
		expect(rungOfLevel('full')).toBe('do')
		expect(rungOfLevel(null)).toBe('off')
		// A tool in no group is a placement, not a rung.
		expect(rungOfLevel('unplaced')).toBeNull()
	})
})

describe('viewGrants', () => {
	it('with no grant for the capability keeps today untouched', () => {
		const rows = [row({ kind: KIND, tier: 'ask' })]
		const view = viewGrants(AGENT, KIND, [], rows)
		expect(view).toEqual({ own: null, rows, fromGrants: false })
		// Another agent's or another capability's grant does not speak for this one.
		const others = [grant({ agentId: 'someone-else' }), grant({ capability: 'slack_message' })]
		expect(viewGrants(AGENT, KIND, others, rows).fromGrants).toBe(false)
	})

	it('lets the grants speak once one exists, and stops reading the old rows of that capability', () => {
		const old = [row({ id: 'old', kind: KIND }), row({ id: 'other', kind: 'slack_message' })]
		const view = viewGrants(AGENT, KIND, [grant({ rung: 'ask' })], old)
		expect(view.own).toBe('ask')
		expect(view.rows.map((r) => r.id)).toEqual(['other'])
		expect(view.fromGrants).toBe(true)
	})

	it('turns an own Check then do or Do and tell into the row that gives it that meaning', () => {
		const view = viewGrants(AGENT, KIND, [grant({ id: 'g', rung: 'do_and_tell' })], [])
		expect(view.rows).toEqual([
			expect.objectContaining({ id: 'g', agentId: AGENT, tier: 'do_and_tell', audience: null }),
		])
		expect(viewGrants(AGENT, KIND, [grant({ rung: 'do' })], []).rows).toEqual([])
		expect(viewGrants(AGENT, KIND, [grant({ rung: 'ask' })], []).rows).toEqual([])
	})

	it('reads an exception for every agent, with its scope and caps', () => {
		const exception = grant({
			id: 'x',
			agentId: null,
			narrows: true,
			rung: 'ask',
			audience: 'first_contact',
			maxAmount: 250,
			maxPerDay: 3,
		})
		const view = viewGrants(AGENT, KIND, [exception], [])
		expect(view.own).toBeNull()
		expect(view.rows).toEqual([
			expect.objectContaining({
				id: 'x',
				agentId: null,
				tier: 'ask',
				audience: 'first_contact',
				maxAmount: 250,
				maxPerDay: 3,
			}),
		])
	})

	it("never reads another agent's own grant as this agent's", () => {
		const view = viewGrants(AGENT, KIND, [grant({ agentId: 'other', rung: 'do' })], [])
		expect(view.own).toBeNull()
	})

	it('follows a changed rung at once: no cache, the next call reads the new grants', () => {
		// A call with no card path: Off refuses it, where a person could approve it Off would ask.
		const description = describeAction({ kind: KIND, viaDraft: false, approvalPath: false })
		const asked = decideByGrants(description, [], 'full', [grant({ rung: 'ask' })])
		const done = decideByGrants(description, [], 'full', [grant({ rung: 'do' })])
		const off = decideByGrants(description, [], 'full', [grant({ rung: 'off' })])
		expect([asked.outcome, done.outcome, off.outcome]).toEqual(['ask', 'allow', 'refuse'])
	})
})

describe("the lookup gives today's answer", () => {
	const levels: GroupLevel[] = [null, 'read', 'draft', 'full', 'unplaced']
	const rowSets: MandateRowInput[][] = [
		[],
		[row({ id: 'a', tier: 'ask' })],
		[row({ id: 'a', tier: 'check_then_do' })],
		[row({ id: 'a', tier: 'do_and_tell' })],
		[row({ id: 'a', agentId: AGENT, tier: 'do_and_tell' }), row({ id: 'b', tier: 'ask' })],
		[
			row({ id: 'a', tier: 'ask' }),
			row({ id: 'b', audience: 'warm_contact', tier: 'do_and_tell' }),
			row({ id: 'c', agentId: AGENT, audience: 'first_contact', tier: 'check_then_do' }),
		],
		[row({ id: 'a', tier: 'do_and_tell', maxAmount: 100, maxPerDay: 2 })],
		[row({ id: 'a', agentId: 'someone-else', tier: 'ask' })],
		[row({ id: 'a', kind: 'slack_message', tier: 'ask' })],
		[row({ id: 'a', initiator: 'routine', tier: 'check_then_do' })],
	]
	const descriptions = [
		describeAction(),
		describeAction({ viaDraft: false }),
		describeAction({ write: false }),
		describeAction({ audience: 'first_contact' }),
		describeAction({ audience: 'warm_contact' }),
		describeAction({ audience: 'internal', ownWork: true }),
		describeAction({ floor: 'price' }),
		describeAction({ approvalPath: false }),
		describeAction({ amount: 500, volumeToday: 5 }),
		describeAction({ initiator: 'routine', viaDraft: false }),
	]

	it('for every level, row set and action in the grid, writes them as grants and decides the same', () => {
		let cases = 0
		for (const level of levels) {
			for (const rows of rowSets) {
				for (const description of descriptions) {
					expect(
						grantsAgreeWithToday(description, rows, level),
						JSON.stringify({ level, rows, description }),
					).toBe(true)
					cases += 1
				}
			}
		}
		expect(cases).toBe(levels.length * rowSets.length * descriptions.length)
	})

	it('names the same row in the decision, so a record reads the same either way', () => {
		const rows = [row({ id: 'only', tier: 'ask' })]
		const description = describeAction()
		const grants = grantsFromToday({
			agentId: AGENT,
			capability: KIND,
			own: rungOfLevel('full'),
			rows,
			ownId: 'own',
		})
		expect(decideByGrants(description, rows, 'full', grants).inputs.rowId).toBe(
			decideAction(description, rows, 'full').inputs.rowId,
		)
	})

	it('with no grants is decideAction itself', () => {
		for (const level of levels) {
			for (const rows of rowSets) {
				for (const description of descriptions) {
					expect(decideByGrants(description, rows, level, [])).toEqual(
						decideAction(description, rows, level),
					)
				}
			}
		}
	})
})

describe('hard floors run last and win', () => {
	it('a grant at Do does not lift a floor: an access change still asks', () => {
		const grants = [grant({ capability: toolRowKind('acme'), rung: 'do' })]
		const decision = decideToolCallByRules({
			provider: 'acme',
			toolName: 'update_integration_access',
			access: 'read',
			agentId: AGENT,
			rows: [],
			approvalPath: true,
			grants,
		})
		expect(decision.outcome).toBe('ask')
		expect(decision.cause).toEqual({ source: 'floor', floorId: 'access_change' })
	})

	it('a grant at Do does lift an agent that only had Read, for a tool with no floor', () => {
		const facts = {
			provider: 'acme',
			toolName: 'create_issue',
			access: 'read' as AgentAccess,
			agentId: AGENT,
			rows: [],
			approvalPath: true,
		}
		expect(decideToolCallByRules(facts).outcome).toBe('refuse')
		expect(
			decideToolCallByRules({
				...facts,
				grants: [grant({ capability: toolRowKind('acme'), rung: 'do' })],
			}).outcome,
		).toBe('allow')
	})
})

describe('tool calls with grants', () => {
	const accesses: AgentAccess[] = ['none', 'read', 'draft', 'read_write']
	const tools = ['create_issue', 'list_issues', 'update_integration_access']
	const base = { provider: 'acme', agentId: AGENT, approvalPath: true }

	it('with an empty grants list answers exactly as before, for every access and tool', () => {
		for (const access of accesses) {
			for (const toolName of tools) {
				const rows = [row({ kind: toolRowKind('acme'), tier: 'ask' })]
				expect(decideToolCallByRules({ ...base, toolName, access, rows, grants: [] })).toEqual(
					decideToolCallByRules({ ...base, toolName, access, rows }),
				)
			}
		}
	})

	it('writes today as grants and answers the same, for every access, tool and row set', () => {
		for (const access of accesses) {
			for (const toolName of tools) {
				for (const tier of [null, 'ask', 'check_then_do', 'do_and_tell'] as const) {
					const rows = tier ? [row({ id: 'r', kind: toolRowKind('acme'), tier })] : []
					const grants = grantsFromToday({
						agentId: AGENT,
						capability: toolRowKind('acme'),
						own: rungOfAccess(access),
						rows,
						ownId: 'own',
					})
					expect(
						decideToolCallByRules({ ...base, toolName, access, rows, grants }),
						`${access} ${toolName} ${tier}`,
					).toEqual(decideToolCallByRules({ ...base, toolName, access, rows }))
				}
			}
		}
	})

	it('reads the access from the own rung, not from the old level', () => {
		const view = viewGrants(
			AGENT,
			toolRowKind('acme'),
			[grant({ capability: toolRowKind('acme'), rung: 'ask' })],
			[],
		)
		expect(accessFromView(view, 'read_write')).toBe('draft')
		expect(accessFromView(viewGrants(AGENT, 'x', [], []), 'read')).toBe('read')
	})
})

describe('objectWriteRung', () => {
	const status = grant({ id: 's', capability: STATUS_CHANGE_CAPABILITY, rung: 'ask' })
	const write = grant({ id: 'w', capability: OBJECT_WRITE_CAPABILITY, rung: 'off' })

	it('is Do for an agent with no grant, so nothing opens or closes at the move', () => {
		expect(objectWriteRung(AGENT, ['status_change'], [])).toBe('do')
		expect(objectWriteRung(AGENT, ['delete', 'archive'], [])).toBe('do')
		expect(objectWriteRung(AGENT, [], [status, write])).toBe('do')
	})

	it('reads status changes and the other writes under their own capability', () => {
		expect(objectWriteRung(AGENT, ['status_change'], [status, write])).toBe('ask')
		expect(objectWriteRung(AGENT, ['delete'], [status, write])).toBe('off')
		expect(objectWriteRung(AGENT, ['archive'], [status])).toBe('do')
	})

	it('takes the lowest rung when one write is several kinds', () => {
		expect(objectWriteRung(AGENT, ['status_change', 'edit_others_work'], [status, write])).toBe(
			'off',
		)
	})

	it("reads only this agent's own grant, never another agent's or an exception", () => {
		const other = grant({ capability: STATUS_CHANGE_CAPABILITY, agentId: 'other', rung: 'off' })
		const exception = grant({
			capability: STATUS_CHANGE_CAPABILITY,
			agentId: null,
			narrows: true,
			rung: 'ask',
		})
		expect(objectWriteRung(AGENT, ['status_change'], [other, exception])).toBe('do')
	})

	it('follows a changed rung on the next call', () => {
		const at = (rung: Grant['rung']) =>
			objectWriteRung(
				AGENT,
				['status_change'],
				[grant({ capability: STATUS_CHANGE_CAPABILITY, rung })],
			)
		expect([at('do'), at('ask'), at('off'), at('do')]).toEqual(['do', 'ask', 'off', 'do'])
	})
})

describe('the default row and the chat lift', () => {
	const rows = [row({ kind: KIND, tier: 'ask' })]
	const NOW = new Date('2026-12-24T12:00:00Z')
	const CHAT = 'chat-1'
	const lift = (overrides: Partial<Grant> = {}) =>
		grant({
			id: 'lift-1',
			rung: 'do',
			conversationId: CHAT,
			expiresAt: new Date('2026-12-24T13:00:00Z'),
			...overrides,
		})

	it('never answers for an agent that exists: with only a default row, today stands', () => {
		const dflt = grant({ id: 'default', agentId: null, rung: 'do' })
		expect(viewGrants(AGENT, KIND, [dflt], rows)).toEqual({ own: null, rows, fromGrants: false })
	})

	it('does not change the answer of an agent that has its own grant, whatever the default says', () => {
		const dflt = grant({ id: 'default', agentId: null, rung: 'do' })
		const mine = grant({ rung: 'ask' })
		const view = viewGrants(AGENT, KIND, [dflt, mine], [])
		expect(view.own).toBe('ask')
		expect(accessFromView(view, 'read_write')).toBe('draft')
	})

	it('lifts an own grant in its own chat while the lift has not expired', () => {
		const grants = [grant({ rung: 'ask' }), lift()]
		expect(viewGrants(AGENT, KIND, grants, [], { conversationId: CHAT, now: NOW }).own).toBe('do')
	})

	it('ignores a lift in any other chat, with no chat, and with no clock', () => {
		const grants = [grant({ rung: 'ask' }), lift()]
		expect(viewGrants(AGENT, KIND, grants, [], { conversationId: 'chat-2', now: NOW }).own).toBe(
			'ask',
		)
		expect(viewGrants(AGENT, KIND, grants, [], { now: NOW }).own).toBe('ask')
		expect(viewGrants(AGENT, KIND, grants, [], { conversationId: CHAT }).own).toBe('ask')
		expect(viewGrants(AGENT, KIND, grants, []).own).toBe('ask')
	})

	it('ignores a lift whose expiry has passed, also at the exact expiry time', () => {
		const grants = [grant({ rung: 'ask' }), lift({ expiresAt: new Date('2026-12-24T11:59:59Z') })]
		expect(viewGrants(AGENT, KIND, grants, [], { conversationId: CHAT, now: NOW }).own).toBe('ask')
		const atExpiry = [grant({ rung: 'ask' }), lift({ expiresAt: NOW })]
		expect(viewGrants(AGENT, KIND, atExpiry, [], { conversationId: CHAT, now: NOW }).own).toBe(
			'ask',
		)
	})

	it('never lifts Read, and a lift alone does nothing', () => {
		const ctx = { conversationId: CHAT, now: NOW }
		expect(viewGrants(AGENT, KIND, [grant({ rung: 'read' }), lift()], [], ctx).own).toBe('read')
		const alone = viewGrants(AGENT, KIND, [lift()], rows, ctx)
		expect(alone).toEqual({ own: null, rows, fromGrants: false })
		expect(viewGrants(AGENT, KIND, [lift()], rows, { conversationId: 'chat-2', now: NOW })).toEqual(
			{ own: null, rows, fromGrants: false },
		)
	})

	it('never lowers: a lift below the own grant leaves the own grant', () => {
		const grants = [grant({ rung: 'do' }), lift({ rung: 'ask' })]
		expect(viewGrants(AGENT, KIND, grants, [], { conversationId: CHAT, now: NOW }).own).toBe('do')
	})
})

describe("a person's setting for one agent beats Ask for every agent", () => {
	const capability = toolRowKind('acme')
	const everyone = grant({
		id: 'ask-everyone',
		agentId: null,
		capability,
		rung: 'ask',
		narrows: true,
		source: 'person',
	})
	const mineDo = (overrides: Partial<Grant> = {}) =>
		grant({ id: 'mine', capability, rung: 'do', source: 'person', ...overrides })
	const facts = {
		provider: 'acme',
		toolName: 'create_issue',
		access: 'read' as AgentAccess,
		agentId: AGENT,
		rows: [],
		approvalPath: true,
	}

	it('lets the agent act alone while the rule for every agent still says Ask', () => {
		const d = decideToolCallByRules({ ...facts, grants: [everyone, mineDo()] })
		expect(d.outcome).toBe('allow')
	})

	it('leaves every other agent on Ask', () => {
		const grants = [everyone, mineDo()]
		// No setting of its own: the rule for every agent reads as before.
		const bare = decideToolCallByRules({ ...facts, agentId: 'other', access: 'read_write', grants })
		expect(bare.outcome).toBe('ask')
		expect(bare.cause).toMatchObject({ source: 'row', rowId: 'ask-everyone', scope: 'all_agents' })
		// A setting of its own that a person did not make does not beat it either.
		const ownNotFromPerson = decideToolCallByRules({
			...facts,
			agentId: 'other',
			grants: [everyone, mineDo({ id: 'theirs', agentId: 'other', source: 'starting' })],
		})
		expect(ownNotFromPerson.outcome).toBe('ask')
	})

	it.each(['starting', 'earned', 'system'] as const)(
		'ignores an own Do whose source is %s: only a person sets it',
		(source) => {
			const d = decideToolCallByRules({ ...facts, grants: [everyone, mineDo({ source })] })
			expect(d.outcome).toBe('ask')
			expect(d.cause).toMatchObject({ source: 'row', rowId: 'ask-everyone', scope: 'all_agents' })
		},
	)

	it('never lifts a floor', () => {
		const d = decideToolCallByRules({
			...facts,
			toolName: 'update_integration_access',
			grants: [everyone, mineDo()],
		})
		expect(d.outcome).toBe('ask')
		expect(d.cause).toEqual({ source: 'floor', floorId: 'access_change' })
	})

	it('keeps a delete on the permanent delete floor, at every rung', () => {
		for (const toolName of ['delete_event', 'remove_member', 'google-calendar__delete_event']) {
			const d = decideToolCallByRules({ ...facts, toolName, grants: [everyone, mineDo()] })
			expect(d.outcome, toolName).toBe('ask')
			expect(d.cause, toolName).toEqual({ source: 'floor', floorId: 'permanent_delete' })
		}
	})

	it('cannot go above the access level of the setting itself', () => {
		// Read stays Read: a write is refused, whatever the rule for every agent says.
		const read = decideToolCallByRules({
			...facts,
			grants: [everyone, mineDo({ rung: 'read' })],
		})
		expect(read.outcome).toBe('refuse')
		// Ask stays Ask: a person approves the exact text.
		const ask = decideToolCallByRules({ ...facts, grants: [everyone, mineDo({ rung: 'ask' })] })
		expect(ask.outcome).toBe('ask')
	})

	it('does not reach a scoped rule for every agent, or a rule pinned to this agent', () => {
		const scoped = grant({
			id: 'scoped',
			agentId: null,
			capability,
			rung: 'ask',
			narrows: true,
			audience: 'first_contact',
		})
		const view = viewGrants(AGENT, capability, [scoped, mineDo()], [])
		expect(view.rows.map((r) => r.id)).toEqual(['scoped'])
		const pinned = grant({
			id: 'pinned',
			agentId: AGENT,
			capability,
			rung: 'ask',
			narrows: true,
		})
		expect(viewGrants(AGENT, capability, [pinned, mineDo()], []).rows.map((r) => r.id)).toEqual([
			'pinned',
		])
	})

	it('does not drop a rule of another capability', () => {
		const other = row({ id: 'other-kind', kind: toolRowKind('elsewhere'), tier: 'ask' })
		const view = viewGrants(AGENT, capability, [everyone, mineDo()], [other])
		expect(view.rows.map((r) => r.id)).toEqual(['other-kind'])
	})

	it('is not opened by a chat lift on a setting a person left at Ask', () => {
		const lift = grant({
			id: 'lift',
			capability,
			rung: 'do',
			conversationId: 'chat-1',
			expiresAt: new Date('2026-12-24T13:00:00Z'),
		})
		const view = viewGrants(AGENT, capability, [everyone, mineDo({ rung: 'ask' }), lift], [], {
			conversationId: 'chat-1',
			now: new Date('2026-12-24T12:00:00Z'),
		})
		expect(view.rows.map((r) => r.id)).toEqual(['ask-everyone'])
	})

	it('names whose rule decided: this agent or every agent', () => {
		const pinned = grant({
			id: 'pinned',
			agentId: AGENT,
			capability,
			rung: 'ask',
			narrows: true,
		})
		const byAgent = decideToolCallByRules({ ...facts, grants: [pinned, mineDo()] })
		expect(byAgent.cause).toMatchObject({ source: 'row', rowId: 'pinned', scope: 'agent' })
	})
})
