import { describe, expect, it } from 'vitest'
import type { ActorIntegrationAccess } from '../../../lib/integrations/agent-access'
import { pickLadderRow } from '../../../lib/mandates/decide'
import {
	buildLadder,
	integrationShapes,
	kindLabel,
	ladderRung,
	levelForKind,
} from '../../../lib/mandates/overview'
import type { MandateRowInput } from '../../../lib/mandates/types'

const access = (over: Partial<ActorIntegrationAccess>): ActorIntegrationAccess => ({
	integrationId: 'integration-1',
	provider: 'gmail',
	providerMode: 'registered',
	displayName: null,
	access: 'read',
	groups: {},
	source: 'grant',
	chatCount: 0,
	defaultAgentAccess: 'read',
	status: 'active',
	createdBy: 'person-1',
	exposed: true,
	gated: false,
	...over,
})

describe('levelForKind', () => {
	it('reads a send kind through the level of its group', () => {
		expect(levelForKind([access({ access: 'draft' })], 'email')).toBe('draft')
		expect(levelForKind([access({ access: 'draft', groups: { send: 'read' } })], 'email')).toBe(
			'read',
		)
	})

	it('is none when the agent has no integration of that provider', () => {
		expect(levelForKind([], 'email')).toBe('none')
		expect(levelForKind([access({ provider: 'slack' })], 'tool:github')).toBe('none')
	})

	it('reads a tool kind through the integration level', () => {
		expect(
			levelForKind([access({ provider: 'github', access: 'read_write' })], 'tool:github'),
		).toBe('read_write')
	})

	it('takes the loosest of two connected accounts, so the page never implies a tighter answer', () => {
		expect(
			levelForKind(
				[
					access({ integrationId: 'a', provider: 'github', access: 'read' }),
					access({ integrationId: 'b', provider: 'github', access: 'read_write' }),
				],
				'tool:github',
			),
		).toBe('read_write')
	})

	it('returns null for a kind that names no known target', () => {
		expect(levelForKind([access({})], 'not-a-kind')).toBe(null)
	})

	it('applies the built-in Draft cap on Resend own-address email', () => {
		const resend = access({ provider: 'resend', access: 'read_write', groups: {} })
		expect(levelForKind([resend], 'agent_email')).toBe('draft')
		// A saved Full on the group is the one thing that lifts the cap.
		expect(
			levelForKind([{ ...resend, groups: { own_address_email: 'read_write' } }], 'agent_email'),
		).toBe('read_write')
	})
})

describe('pickLadderRow: the row the gate would pick', () => {
	const row = (over: Partial<MandateRowInput>): MandateRowInput => ({
		id: 'row-1',
		agentId: null,
		kind: 'email',
		audience: null,
		initiator: null,
		tier: 'ask',
		source: 'person',
		...over,
	})

	it('lets a row scoped to one agent beat a stricter row that covers everyone', () => {
		const globalAsk = row({ id: 'global', tier: 'ask' })
		const agentDo = row({ id: 'agent', agentId: 'agent-1', tier: 'do_and_tell' })
		expect(pickLadderRow([globalAsk, agentDo], ['email'], 'agent-1')?.id).toBe('agent')
		// The other agent still gets the global row.
		expect(pickLadderRow([globalAsk, agentDo], ['email'], 'agent-2')?.id).toBe('global')
	})

	it('takes the strictest of two rows at the same specificity', () => {
		const agentCheck = row({ id: 'a', agentId: 'agent-1', tier: 'check_then_do' })
		const agentAsk = row({ id: 'b', agentId: 'agent-1', tier: 'ask' })
		expect(pickLadderRow([agentCheck, agentAsk], ['email'], 'agent-1')?.tier).toBe('ask')
	})

	it('ignores a row scoped to one audience or initiator', () => {
		const scoped = row({ id: 'scoped', audience: 'warm_contact', tier: 'ask' })
		expect(pickLadderRow([scoped], ['email'], 'agent-1')).toBe(null)
	})
})

describe('ladderRung: the strictest of level and row', () => {
	it('never lifts Read, whatever the row says', () => {
		for (const tier of ['ask', 'check_then_do', 'do_and_tell'] as const) {
			expect(ladderRung('read', tier, true)).toEqual({ rung: 'read', cause: 'read' })
		}
	})

	it('shows Off when there is no access', () => {
		expect(ladderRung('none', 'do_and_tell', true)).toEqual({ rung: 'off', cause: 'off' })
	})

	it('reckons a Check then do row on a Draft group as the standing approval', () => {
		expect(ladderRung('draft', 'check_then_do', true)).toEqual({ rung: 'check', cause: 'row' })
	})

	it('keeps a Check then do row on a Draft group at Ask when nothing can wait', () => {
		expect(ladderRung('draft', 'check_then_do', false)).toEqual({ rung: 'ask', cause: 'row' })
	})

	it('keeps a Do and tell row on a Draft group at Ask', () => {
		expect(ladderRung('draft', 'do_and_tell', true)).toEqual({ rung: 'ask', cause: 'row' })
	})

	it('lets an Ask row tighten a Full group', () => {
		expect(ladderRung('full', 'ask', true)).toEqual({ rung: 'ask', cause: 'row' })
	})

	it('lets a Check then do row hold a Full group for the check', () => {
		expect(ladderRung('full', 'check_then_do', true)).toEqual({ rung: 'check', cause: 'row' })
	})

	it('refuses a row that needs a saved draft on a direct call', () => {
		expect(ladderRung('full', 'check_then_do', false)).toEqual({ rung: 'refuse', cause: 'refuse' })
		expect(ladderRung('full', 'do_and_tell', false)).toEqual({ rung: 'refuse', cause: 'refuse' })
	})

	it('shows Do and tell on a Full group with no row', () => {
		expect(ladderRung('full', null, true)).toEqual({ rung: 'do', cause: 'level' })
	})
})

describe('kindLabel', () => {
	it('names a send kind and a provider', () => {
		expect(kindLabel('linkedin_message')).toBe('LinkedIn message')
		expect(kindLabel('tool:github')).toBe('All writes on GitHub')
	})

	it('leaves an unknown kind as it is', () => {
		expect(kindLabel('something_else')).toBe('something_else')
	})
})

describe('buildLadder: a group with no draft path', () => {
	const ladderFor = (provider: string, level: ActorIntegrationAccess['access']) => {
		const own = access({ provider, access: level })
		const agent = { id: 'agent-1', name: 'Agent' }
		return buildLadder(integrationShapes([[own]]), [agent], new Map([[agent.id, [own]]]), [])[0]
	}
	const cellOf = (provider: string, groupKey: string, level: ActorIntegrationAccess['access']) =>
		ladderFor(provider, level).groups.find((g) => g.key === groupKey)?.cells[0]

	it('reads Refused, needs Full for LinkedIn withdraw and delete at Draft', () => {
		const cell = cellOf('linkedin-unipile', 'withdraw_delete', 'draft')
		expect(cell?.level).toBe('draft')
		expect(cell?.rungLabel).toBe('Refused, needs Full')
		expect(cell?.rung).toBe('refuse')
		expect(cell?.cause).toBe('needs_full')
	})

	it('reads Refused, needs Full for Slack deletes at Draft', () => {
		expect(cellOf('slack', 'deletes', 'draft')?.rungLabel).toBe('Refused, needs Full')
	})

	it('still shows Ask for a group that has a draft path', () => {
		const cell = cellOf('linkedin-unipile', 'posts', 'draft')
		expect(cell?.rungLabel).toBe('Ask')
		expect(cell?.rung).toBe('ask')
	})

	it('leaves a no-draft group at Read and at Full as it was', () => {
		expect(cellOf('linkedin-unipile', 'withdraw_delete', 'read')?.rungLabel).toBe('Read')
		expect(cellOf('linkedin-unipile', 'withdraw_delete', 'read_write')?.rungLabel).toBe(
			'Do and tell',
		)
	})
})
