import { INTEGRATION_SKILLS } from '@maskin/shared'
import type { ActorIntegrationAccess } from './agent-access'

/**
 * The skill each integration brings, by provider key, for the integrations this agent may use
 * (read or read and write). Only connected, ordinary integrations count: the same rows the
 * Integration access block lists. Nothing is stored on the agent, so taking the access away takes
 * the skill away. Pure: whether the workspace really has a skill of that name is checked by the caller.
 */
export function integrationSkillsFor(rows: ActorIntegrationAccess[]): Map<string, string> {
	const byProvider = new Map<string, string>()
	for (const skill of INTEGRATION_SKILLS) {
		if (skill.integration) byProvider.set(skill.integration, skill.name)
	}
	const result = new Map<string, string>()
	for (const row of rows) {
		if (row.providerMode !== 'registered' || row.access === 'none') continue
		const name = byProvider.get(row.provider)
		if (name) result.set(row.provider, name)
	}
	return result
}
