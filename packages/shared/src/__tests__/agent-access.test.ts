import { describe, expect, it } from 'vitest'
import {
	AGENT_ACCESS_LABELS,
	agentAccessChoices,
	agentAccessEffectLine,
	agentGroupEffectLine,
	agentGroupLevelChoices,
	providerOffersDraft,
} from '../agent-access'

describe('access level words', () => {
	it('names the levels Read, Draft and Full access', () => {
		expect(AGENT_ACCESS_LABELS).toEqual({
			none: 'No access',
			read: 'Read',
			draft: 'Draft',
			read_write: 'Full access',
		})
	})

	it('offers Draft only on providers that have something to prepare for a person to check', () => {
		for (const p of ['dinero', 'gmail', 'numina', 'resend', 'slack', 'linkedin-unipile']) {
			expect(providerOffersDraft(p)).toBe(true)
			expect(agentAccessChoices(p)).toEqual(['none', 'read', 'draft', 'read_write'])
		}
		for (const p of ['github', 'google-calendar', 'posthog', 'custom-mcp', null, undefined]) {
			expect(providerOffersDraft(p)).toBe(false)
			expect(agentAccessChoices(p)).toEqual(['none', 'read', 'read_write'])
		}
	})

	it('gives every level a one-line effect', () => {
		expect(agentAccessEffectLine('draft', 'dinero')).toBe(
			'Prepares, a person checks it in the product',
		)
		expect(agentAccessEffectLine('draft', 'gmail')).toBe(
			'Prepares, a person approves it, then it goes out',
		)
		expect(agentAccessEffectLine('read_write', 'github')).toBe(
			'Also sends, posts, books and deletes',
		)
	})

	it('says Full access on Resend opens sending from the agent’s own address', () => {
		expect(agentAccessEffectLine('read_write', 'resend')).toContain('own address')
	})
})

describe('action group levels', () => {
	it('offers Draft only on a group that has a draft path', () => {
		expect(agentGroupLevelChoices(true)).toEqual(['read', 'draft', 'read_write'])
		expect(agentGroupLevelChoices(false)).toEqual(['read', 'read_write'])
	})

	it('gives every group level a one-line effect', () => {
		expect(agentGroupEffectLine('read')).toBe('Looks only. These actions are refused')
		expect(agentGroupEffectLine('draft')).toBe('Prepares, a person approves it, then it goes out')
		expect(agentGroupEffectLine('read_write')).toBe('Does it directly, with no approval')
	})
})
