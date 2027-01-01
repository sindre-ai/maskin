import {
	INTEGRATION_SKILLS,
	LINKED_INTEGRATION_SKILLS,
	parseSkillMd,
	skillNameSchema,
} from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { buildAccessPreamble } from '../../../lib/integrations/access-preamble'
import type { ActorIntegrationAccess } from '../../../lib/integrations/agent-access'
import { integrationSkillsFor } from '../../../lib/integrations/integration-skills'

function row(
	provider: string,
	access: ActorIntegrationAccess['access'],
	providerMode: ActorIntegrationAccess['providerMode'] = 'registered',
	displayName: string | null = null,
): ActorIntegrationAccess {
	return {
		integrationId: `${provider}-id`,
		provider,
		providerMode,
		displayName,
		access,
		groups: {},
		source: 'default',
		chatCount: 0,
		defaultAgentAccess: 'read',
		status: 'active',
		createdBy: 'person',
		exposed: true,
		gated: false,
	}
}

describe('integration skills', () => {
	it('ships gmail-mail, hubspot-crm, icloud-mail, microsoft-365 and wordpress-site, each naming one provider', () => {
		expect(INTEGRATION_SKILLS.map((s) => [s.name, s.integration])).toEqual([
			['gmail-mail', 'gmail'],
			['hubspot-crm', 'hubspot'],
			['icloud-mail', 'icloud'],
			['microsoft-365', 'microsoft'],
			['wordpress-site', 'wordpress-self-hosted'],
		])
		for (const skill of INTEGRATION_SKILLS) {
			const parsed = parseSkillMd(skill.content)
			expect(parsed.name).toBe(skill.name)
			expect(skillNameSchema.safeParse(parsed.name).success).toBe(true)
		}
	})

	it('has no company, people, date or vendor-library text in any of them', () => {
		for (const skill of INTEGRATION_SKILLS) {
			expect(skill.content).not.toMatch(
				/maskin|sebastian|magnus|honore|sindre|vendor skill|20\d\d|\d{1,2} (nov|dec)/i,
			)
		}
	})

	it('names the skill for an agent with Gmail access, at read and at read and write', () => {
		expect(integrationSkillsFor([row('gmail', 'read')])).toEqual(new Map([['gmail', 'gmail-mail']]))
		expect(integrationSkillsFor([row('gmail', 'read_write')])).toEqual(
			new Map([['gmail', 'gmail-mail']]),
		)
	})

	it('names the skill for an agent with Microsoft access, at read and at read and write', () => {
		expect(integrationSkillsFor([row('microsoft', 'read')])).toEqual(
			new Map([['microsoft', 'microsoft-365']]),
		)
		expect(integrationSkillsFor([row('microsoft', 'read_write')])).toEqual(
			new Map([['microsoft', 'microsoft-365']]),
		)
	})

	it('names nothing for an agent with no Gmail access', () => {
		expect(integrationSkillsFor([row('gmail', 'none')]).size).toBe(0)
		expect(integrationSkillsFor([row('slack', 'read_write')]).size).toBe(0)
		expect(integrationSkillsFor([]).size).toBe(0)
	})

	it('names the skill for a saved login or key whose name is the integration, ignoring case and a trailing part', () => {
		const expected = new Map([['hubspot', 'hubspot-crm']])
		expect(integrationSkillsFor([row('login', 'read', 'byo_login', 'Hubspot')])).toEqual(expected)
		expect(
			integrationSkillsFor([row('custom', 'read_write', 'byo_apikey', 'HubSpot (Sales)')]),
		).toEqual(expected)
	})

	it('names nothing for a saved login or key with another name, no name, no access or switched off', () => {
		expect(
			integrationSkillsFor([row('login', 'read', 'byo_login', 'Microsoft BC test tenant')]).size,
		).toBe(0)
		expect(integrationSkillsFor([row('login', 'read', 'byo_login', null)]).size).toBe(0)
		expect(integrationSkillsFor([row('login', 'none', 'byo_login', 'Hubspot')]).size).toBe(0)
		expect(
			integrationSkillsFor([{ ...row('login', 'read', 'byo_login', 'Hubspot'), exposed: false }])
				.size,
		).toBe(0)
	})

	it('does not match a custom tool server to a seeded skill by its name', () => {
		expect(integrationSkillsFor([row('custom-mcp', 'read', 'registered', 'Hubspot')]).size).toBe(0)
	})

	it('names the linked skill for a custom tool server, ignoring case and a trailing part', () => {
		const expected = new Map([['lemlist', 'lemlist-connection']])
		expect(
			integrationSkillsFor([row('custom-mcp', 'read_write', 'registered', 'Lemlist')]),
		).toEqual(expected)
		expect(
			integrationSkillsFor([row('custom-mcp', 'read', 'registered', 'lemlist (sales)')]),
		).toEqual(expected)
	})

	it('names nothing for a custom tool server with another name, no name or no access', () => {
		expect(integrationSkillsFor([row('custom-mcp', 'read', 'registered', 'Higgsfield')]).size).toBe(
			0,
		)
		expect(integrationSkillsFor([row('custom-mcp', 'read', 'registered', null)]).size).toBe(0)
		expect(integrationSkillsFor([row('custom-mcp', 'none', 'registered', 'Lemlist')]).size).toBe(0)
	})

	it('puts the load-the-skill line on a custom tool server that has a skill, and adds no line for one that has none', () => {
		const rows = [
			row('custom-mcp', 'read_write', 'registered', 'Lemlist'),
			row('custom-mcp', 'read_write', 'registered', 'Higgsfield'),
		]
		const block = buildAccessPreamble(rows, { integrationSkills: integrationSkillsFor(rows) })
		expect(block).toContain(
			'- Lemlist: a custom tool server. Load the skill named lemlist-connection before using its tools.',
		)
		expect(block).not.toContain('Higgsfield')
		// Without staged skills nothing about a custom server is said, as before.
		expect(buildAccessPreamble(rows)).toBe('')
	})

	it('keeps every linked skill name valid and apart from the seeded ones', () => {
		for (const linked of LINKED_INTEGRATION_SKILLS) {
			expect(skillNameSchema.safeParse(linked.name).success).toBe(true)
			expect(INTEGRATION_SKILLS.map((s) => s.name)).not.toContain(linked.name)
			expect(INTEGRATION_SKILLS.map((s) => s.integration)).not.toContain(linked.integration)
		}
	})

	it('puts the load-the-skill line on the line of a saved login', () => {
		const rows = [row('login', 'read', 'byo_login', 'Hubspot')]
		const block = buildAccessPreamble(rows, { integrationSkills: integrationSkillsFor(rows) })
		expect(block).toContain('Load the skill named hubspot-crm before using it.')
		expect(buildAccessPreamble(rows)).not.toContain('hubspot-crm')
	})

	it('puts the load-the-skill line in the access block for Gmail and not for an agent without it', () => {
		const withGmail = buildAccessPreamble([row('gmail', 'read')], {
			integrationSkills: integrationSkillsFor([row('gmail', 'read')]),
		})
		expect(withGmail).toContain('Load the skill named gmail-mail before using these tools.')

		const noGmail = buildAccessPreamble([row('slack', 'read')], {
			integrationSkills: integrationSkillsFor([row('slack', 'read')]),
		})
		expect(noGmail).not.toContain('gmail-mail')
		expect(noGmail).not.toContain('Load the skill named')
	})
})
