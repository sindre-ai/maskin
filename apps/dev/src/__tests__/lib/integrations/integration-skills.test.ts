import { INTEGRATION_SKILLS, parseSkillMd, skillNameSchema } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { buildAccessPreamble } from '../../../lib/integrations/access-preamble'
import type { ActorIntegrationAccess } from '../../../lib/integrations/agent-access'
import { integrationSkillsFor } from '../../../lib/integrations/integration-skills'

function row(
	provider: string,
	access: ActorIntegrationAccess['access'],
	providerMode: ActorIntegrationAccess['providerMode'] = 'registered',
): ActorIntegrationAccess {
	return {
		integrationId: `${provider}-id`,
		provider,
		providerMode,
		displayName: null,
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
	it('ships gmail-mail, hubspot-crm, microsoft-365, wordpress-site and meta-accounts, each naming one provider', () => {
		expect(INTEGRATION_SKILLS.map((s) => [s.name, s.integration])).toEqual([
			['gmail-mail', 'gmail'],
			['hubspot-crm', 'hubspot'],
			['microsoft-365', 'microsoft'],
			['wordpress-site', 'wordpress-self-hosted'],
			['meta-accounts', 'meta'],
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

	it('ignores saved keys and logins, which the access block leaves out as well', () => {
		expect(integrationSkillsFor([row('hubspot', 'read_write', 'byo_login')]).size).toBe(0)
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
