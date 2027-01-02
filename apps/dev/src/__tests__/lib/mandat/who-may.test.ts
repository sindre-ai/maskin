import { type Grant, ruleSentence } from '@mandat/api'
import { describe, expect, it } from 'vitest'
import { capabilitiesOfProvider, composeWhoMay } from '../../../lib/mandates/who-may'
import { row } from '../mandates/helpers'

const AGENT_A = '00000000-0000-4000-8000-00000000000a'
const AGENT_B = '00000000-0000-4000-8000-00000000000b'
const thing = { id: 'int-gmail', name: 'Gmail', provider: 'gmail' }
const agents = [
	{ id: AGENT_A, name: 'Alma' },
	{ id: AGENT_B, name: 'Bo' },
]

function sheet(rows = [] as ReturnType<typeof row>[], grants: Grant[] = [], canEdit = true) {
	return composeWhoMay({ canEdit, thing, agents, rows, grants })
}

describe('ruleSentence', () => {
	it('names the agent, the step, the capability, the scope and the caps in plain words', () => {
		expect(
			ruleSentence({
				agentName: 'Alma',
				kindLabel: 'Email',
				tier: 'ask',
				audience: 'first_contact',
				initiator: 'agent',
				maxPerDay: 5,
			}),
		).toBe(
			'Alma asks a person first on Email, to someone new, when another agent started the run, up to 5 a day.',
		)
	})

	it('names the action types a rule covers, and that anything else asks', () => {
		expect(
			ruleSentence({
				agentName: 'Alma',
				kindLabel: 'Notion',
				tier: 'do_and_tell',
				audience: null,
				initiator: null,
				actionTypes: ['create', 'update'],
			}),
		).toBe(
			'Alma does it and tells a person afterwards on Notion, only for create and update, anything else asks a person.',
		)
		expect(
			ruleSentence({
				agentName: null,
				kindLabel: 'Email',
				tier: 'ask',
				audience: null,
				initiator: null,
				actionTypes: ['send'],
			}),
		).toBe('Every agent asks a person first on Email, only for send, anything else asks a person.')
	})

	it('says every agent for a rule with no agent, and leaves out a scope that is not set', () => {
		expect(
			ruleSentence({
				agentName: null,
				kindLabel: 'Slack message',
				tier: 'do_and_tell',
				audience: null,
				initiator: null,
			}),
		).toBe('Every agent does it and tells a person afterwards on Slack message.')
	})
})

describe('composeWhoMay', () => {
	it('covers the tool calls of the provider and its sends, and invents no rule', () => {
		const s = sheet()
		expect(s.capabilities.map((c) => c.kind)).toEqual(['tool:gmail', 'email'])
		expect(s.capabilities.every((c) => c.rules.length === 0)).toBe(true)
		expect(capabilitiesOfProvider('linkedin-unipile')).toContain('linkedin_post')
	})

	it('reads each rule’s scope and caps from the row, with the card’s sentence', () => {
		const s = sheet([
			row({
				id: 'r1',
				agentId: AGENT_A,
				kind: 'email',
				audience: 'first_contact',
				initiator: 'agent',
				tier: 'check_then_do',
				maxPerDay: 5,
			}),
			row({ id: 'r2', agentId: null, kind: 'tool:gmail', tier: 'ask', maxAmount: 100 }),
			row({ id: 'r3', agentId: AGENT_A, kind: 'slack_message' }),
		])
		const email = s.capabilities.find((c) => c.kind === 'email')?.rules[0]
		expect(email).toMatchObject({
			id: 'r1',
			agentId: AGENT_A,
			agentName: 'Alma',
			audience: 'first_contact',
			initiator: 'agent',
			tier: 'check_then_do',
			maxPerDay: 5,
		})
		expect(email?.sentence).toBe(
			'Alma does it once a check passes on Email, to someone new, when another agent started the run, up to 5 a day.',
		)
		const tool = s.capabilities.find((c) => c.kind === 'tool:gmail')?.rules[0]
		expect(tool?.agentName).toBeNull()
		expect(tool?.sentence).toBe(
			'Every agent asks a person first on all writes on Gmail, up to 100 each.',
		)
		// A rule for another provider's capability never shows on this thing.
		expect(s.capabilities.flatMap((c) => c.rules).some((r) => r.id === 'r3')).toBe(false)
	})

	it('offers Ask and no audience or starter on a tool call, all three steps and both on a send', () => {
		const s = sheet()
		const tool = s.capabilities[0]
		const send = s.capabilities[1]
		expect(tool?.tiers).toEqual(['ask'])
		expect(tool?.scopes).toEqual({ audience: false, initiator: false })
		expect(send?.tiers).toEqual(['ask', 'check_then_do', 'do_and_tell'])
		expect(send?.scopes).toEqual({ audience: true, initiator: true })
	})

	it('shows a capability the grants table holds from the grants, read only', () => {
		const grants: Grant[] = [
			{
				id: 'g1',
				agentId: AGENT_B,
				capability: 'email',
				rung: 'check_then_do',
				narrows: true,
				audience: 'warm_contact',
				initiator: null,
				maxPerDay: 3,
				source: 'person',
			},
		]
		const s = sheet([row({ id: 'old', agentId: AGENT_A, kind: 'email' })], grants)
		const email = s.capabilities.find((c) => c.kind === 'email')
		expect(email?.editable).toBe(false)
		expect(email?.rules.map((r) => r.id)).toEqual(['g1'])
		expect(email?.rules[0]?.sentence).toContain('Bo does it once a check passes on Email')
		// The tool capability has no grant, so it still reads the rows and stays editable.
		expect(s.capabilities.find((c) => c.kind === 'tool:gmail')?.editable).toBe(true)
	})

	it('is read only for someone who is not an admin or owner', () => {
		const s = sheet([row({ kind: 'email' })], [], false)
		expect(s.canEdit).toBe(false)
		expect(s.capabilities.every((c) => !c.editable)).toBe(true)
		expect(s.capabilities[1]?.rules).toHaveLength(1)
	})
})
