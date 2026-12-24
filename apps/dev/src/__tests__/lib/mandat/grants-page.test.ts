import type { Grant } from '@mandat/api'
import { describe, expect, it } from 'vitest'
import type { ActorIntegrationAccess, AgentAccess } from '../../../lib/integrations/agent-access'
import { composeGrantsPage } from '../../../lib/mandates/grants-page'
import { row } from '../mandates/helpers'

const AGENT_A = '00000000-0000-4000-8000-00000000000a'
const AGENT_B = '00000000-0000-4000-8000-00000000000b'
const GMAIL = '00000000-0000-4000-8000-0000000000c1'
const SLACK = '00000000-0000-4000-8000-0000000000c2'

function access(
	integrationId: string,
	provider: string,
	level: AgentAccess,
	overrides: Partial<ActorIntegrationAccess> = {},
): ActorIntegrationAccess {
	return {
		integrationId,
		provider,
		providerMode: 'registered',
		displayName: null,
		access: level,
		groups: {},
		source: 'grant',
		chatCount: 0,
		defaultAgentAccess: 'none',
		status: 'active',
		createdBy: AGENT_A,
		exposed: true,
		gated: false,
		...overrides,
	} as ActorIntegrationAccess
}

const agents = [
	{ id: AGENT_A, name: 'Alma' },
	{ id: AGENT_B, name: 'Bo' },
]

function page(grants: Grant[] = [], rows = [] as ReturnType<typeof row>[]) {
	return composeGrantsPage({
		canEdit: true,
		agents,
		accessByAgent: new Map([
			[AGENT_A, [access(GMAIL, 'gmail', 'draft'), access(SLACK, 'slack', 'none')]],
			[AGENT_B, [access(GMAIL, 'gmail', 'read_write'), access(SLACK, 'slack', 'read')]],
		]),
		grants,
		rows,
	})
}

describe('composeGrantsPage', () => {
	it('reads today’s level as a rung when the grants table is empty', () => {
		const p = page()
		const rungOf = (agent: string, thing: string) =>
			p.grants.find((g) => g.agent === agent && g.thing === thing)?.rung
		expect(rungOf(AGENT_A, GMAIL)).toBe('ask')
		expect(rungOf(AGENT_A, SLACK)).toBe('off')
		expect(rungOf(AGENT_B, GMAIL)).toBe('do')
		expect(rungOf(AGENT_B, SLACK)).toBe('read')
		expect(p.grants.every((g) => g.store === 'level')).toBe(true)
	})

	it('shows the agent’s own grant over today’s level, and says where it is stored', () => {
		const own: Grant = {
			id: 'g1',
			agentId: AGENT_A,
			capability: 'tool:gmail',
			rung: 'read',
			narrows: false,
			audience: null,
			initiator: null,
			source: 'person',
		}
		const p = page([own])
		const mine = p.grants.find((g) => g.agent === AGENT_A && g.thing === GMAIL)
		expect(mine).toMatchObject({ rung: 'read', store: 'grants' })
		// Another agent has no grant for it, so it keeps today's answer.
		expect(p.grants.find((g) => g.agent === AGENT_B && g.thing === GMAIL)).toMatchObject({
			rung: 'do',
			store: 'level',
		})
	})

	it('counts the rules that narrow a grant', () => {
		const p = page([], [row({ agentId: AGENT_A, kind: 'tool:gmail', tier: 'ask' })])
		expect(p.grants.find((g) => g.agent === AGENT_A && g.thing === GMAIL)?.narrowedBy).toBe(1)
		expect(p.grants.find((g) => g.agent === AGENT_B && g.thing === GMAIL)?.narrowedBy).toBe(0)
	})

	it('offers no Check then do or Do and tell on a tool call, and no Ask where nothing can wait', () => {
		const p = page()
		for (const thing of p.things) {
			expect(thing.only).not.toContain('check')
			expect(thing.only).not.toContain('tell')
		}
		const gmail = p.things.find((t) => t.id === GMAIL)
		const slack = p.things.find((t) => t.id === SLACK)
		expect(gmail?.only).toEqual(['off', 'read', 'ask', 'do'])
		expect(slack?.only).toContain('ask')
	})

	it('lists the things A to Z and always lists the floors', () => {
		const p = page()
		const names = p.things.map((t) => t.name)
		expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)))
		expect(p.floors.map((f) => f.id)).toContain('finance_write')
	})

	it('carries the live stops, the workspace one with no agent', () => {
		const stops = [
			{ agent: null, by: 'Sam', at: '2026-12-24T08:00:00.000Z' },
			{ agent: AGENT_A, by: null, at: '2026-12-24T09:00:00.000Z' },
		]
		const p = composeGrantsPage({
			canEdit: true,
			agents,
			accessByAgent: new Map(),
			grants: [],
			rows: [],
			stops,
		})
		expect(p.stops).toEqual(stops)
		expect(page().stops).toEqual([])
	})
})
