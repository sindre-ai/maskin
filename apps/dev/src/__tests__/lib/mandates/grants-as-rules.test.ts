import type { Grant } from '@mandat/api'
import { describe, expect, it } from 'vitest'
import { effectiveLevel } from '../../../lib/integrations/agent-access'
import { credentialCapability } from '../../../lib/mandates/credential-grants'
import {
	capabilitiesOfTool,
	levelFromGrants,
	rowsFromGrants,
	rungOfCapability,
} from '../../../lib/mandates/grants-as-rules'
import { AGENT } from './helpers'

const NOW = new Date('2026-12-28T10:00:00Z')
const CHAT = 'chat-1'

const own = (capability: string, rung: Grant['rung'], extra: Partial<Grant> = {}): Grant => ({
	id: `own-${capability}-${rung}`,
	agentId: AGENT,
	capability,
	rung,
	narrows: false,
	audience: null,
	initiator: null,
	source: 'person',
	...extra,
})

const lift = (capability: string, rung: Grant['rung'], end: Date): Grant =>
	own(capability, rung, { id: `lift-${capability}`, conversationId: CHAT, expiresAt: end })

const level = (
	grants: Grant[],
	p: { provider?: string; tool?: string | null; keychain?: boolean; chat?: string | null } = {},
) =>
	levelFromGrants({
		provider: p.provider ?? 'slack',
		tool: p.tool ?? null,
		agentId: AGENT,
		keychain: p.keychain ?? false,
		integrationId: 'int-1',
		grants,
		context: { conversationId: p.chat ?? null, now: NOW },
	})

describe('the capability a tool is granted under', () => {
	it('is the send kind of its group, else tool:<provider>', () => {
		expect(capabilitiesOfTool('slack', 'slack_send_message')).toEqual(['slack_message'])
		expect(capabilitiesOfTool('gmail', 'gmail_send_email')).toEqual(['email'])
		expect(capabilitiesOfTool('linkedin-unipile', 'send_message')).toEqual([
			'linkedin_message',
			'linkedin_inmail',
		])
		expect(capabilitiesOfTool('slack', null)).toEqual(['tool:slack'])
		expect(capabilitiesOfTool('slack', 'slack_join_channel')).toEqual(['tool:slack'])
	})

	it('is the credential itself for a saved key or login', () => {
		expect(capabilitiesOfTool('custom', null, 'int-1')).toEqual([credentialCapability('int-1')])
	})
})

describe('the level of an agent, read from grants', () => {
	it('follows the own grant, rung by rung, with today’s level mapping', () => {
		const at = (rung: Grant['rung']) => level([own('tool:slack', rung)])
		expect(at('off')).toBe('none')
		expect(at('read')).toBe('read')
		expect(at('ask')).toBe('draft')
		expect(at('check_then_do')).toBe('draft')
		expect(at('do_and_tell')).toBe('read_write')
		expect(at('do')).toBe('read_write')
	})

	it('matches effectiveLevel for every level, so the move changes no answer', () => {
		for (const saved of ['none', 'read', 'draft', 'read_write'] as const) {
			const rung = { none: 'off', read: 'read', draft: 'ask', read_write: 'do' }[
				saved
			] as Grant['rung']
			const old = effectiveLevel(
				{
					provider: 'slack',
					keychain: false,
					saved,
					groups: {},
					chatAllowed: false,
					inPilot: false,
				},
				null,
			)
			expect(level([own('tool:slack', rung)])).toBe(old)
		}
	})

	it('reads the group’s own capability, so a group set lower stays lower', () => {
		const grants = [own('tool:slack', 'do'), own('slack_message', 'read')]
		expect(level(grants, { tool: 'slack_send_message' })).toBe('read')
		expect(level(grants, { tool: 'slack_join_channel' })).toBe('read_write')
	})

	it('takes the strictest of the kinds a group holds', () => {
		const grants = [own('linkedin_message', 'do'), own('linkedin_inmail', 'ask')]
		expect(level(grants, { provider: 'linkedin-unipile', tool: 'send_message' })).toBe('draft')
	})

	it('has no grant: the default row answers for an agent added later, else Off', () => {
		expect(level([])).toBe('none')
		const fallback: Grant = {
			...own('tool:slack', 'read'),
			id: 'default-slack',
			agentId: null,
		}
		expect(level([fallback])).toBe('read')
		// An agent that has its own grant never reads the default row.
		expect(level([fallback, own('tool:slack', 'do')])).toBe('read_write')
	})

	it('a chat lift counts in its own chat, before its end, and never over Read', () => {
		const end = new Date('2026-12-28T18:00:00Z')
		const grants = [own('tool:slack', 'ask'), lift('tool:slack', 'do', end)]
		expect(level(grants, { chat: CHAT })).toBe('read_write')
		expect(level(grants, { chat: 'other' })).toBe('draft')
		expect(level(grants, { chat: null })).toBe('draft')
		const past = [
			own('tool:slack', 'ask'),
			lift('tool:slack', 'do', new Date('2026-12-28T09:00:00Z')),
		]
		expect(level(past, { chat: CHAT })).toBe('draft')
		const read = [own('tool:slack', 'read'), lift('tool:slack', 'do', end)]
		expect(level(read, { chat: CHAT })).toBe('read')
	})

	it('a saved key or login is on or off for its own credential only', () => {
		const cap = credentialCapability('int-1')
		expect(level([own(cap, 'do')], { provider: 'custom', keychain: true })).toBe('read_write')
		expect(level([own(cap, 'off')], { provider: 'custom', keychain: true })).toBe('none')
		// Another key's grant does not open this one.
		expect(
			level([own(credentialCapability('int-2'), 'do')], { provider: 'custom', keychain: true }),
		).toBe('none')
		// Off plus a lift in this chat is on, and only in this chat.
		const grants = [own(cap, 'off'), lift(cap, 'do', new Date('2026-12-28T18:00:00Z'))]
		expect(level(grants, { provider: 'custom', keychain: true, chat: CHAT })).toBe('read_write')
		expect(level(grants, { provider: 'custom', keychain: true, chat: 'other' })).toBe('none')
	})

	it('changing one rung changes the next answer', () => {
		const grants = [own('tool:slack', 'do')]
		expect(level(grants)).toBe('read_write')
		expect(level([{ ...grants[0], rung: 'ask' } as Grant])).toBe('draft')
		expect(rungOfCapability(AGENT, 'tool:slack', [{ ...grants[0], rung: 'off' } as Grant])).toBe(
			'off',
		)
	})
})

describe('the rows of a moved workspace', () => {
	it('an exception is a row that keeps its id; the default row, a lift and an Ask level are not rows', () => {
		const exception: Grant = {
			id: 'old-row-id',
			agentId: null,
			capability: 'email',
			rung: 'check_then_do',
			narrows: true,
			audience: 'first_contact',
			initiator: null,
			maxAmount: 100,
			maxPerDay: 5,
			actionTypes: ['send'],
			holdUntilDigest: true,
			source: 'person',
		}
		const rows = rowsFromGrants([
			exception,
			own('email', 'ask'),
			{ ...own('email', 'do'), id: 'default', agentId: null },
			lift('email', 'do', new Date('2026-12-29T00:00:00Z')),
		])
		expect(rows).toEqual([
			{
				id: 'old-row-id',
				agentId: null,
				kind: 'email',
				audience: 'first_contact',
				initiator: null,
				tier: 'check_then_do',
				maxAmount: 100,
				maxPerDay: 5,
				actionTypes: ['send'],
				holdUntilDigest: true,
				source: 'person',
			},
		])
	})

	it('an own grant at Check then do or Do and tell is the row that gives the level its meaning', () => {
		const rows = rowsFromGrants([
			own('email', 'check_then_do'),
			own('slack_message', 'do_and_tell'),
		])
		expect(rows.map((r) => [r.kind, r.tier, r.agentId])).toEqual([
			['email', 'check_then_do', AGENT],
			['slack_message', 'do_and_tell', AGENT],
		])
	})
})
