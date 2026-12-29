import { INTEGRATION_SKILLS } from '@maskin/shared'
import type { ActorIntegrationAccess } from './agent-access'

/** Saved keys and logins have no service of their own, so they are told apart by name. */
const SAVED_MODES: ReadonlySet<string> = new Set(['byo_apikey', 'byo_login'])

/** "Apollo.io (Magnus)" and "apollo-io" both become "apolloio". */
export function normalizeCredentialName(name: string): string {
	return name
		.replace(/\([^)]*\)/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]/g, '')
}

function skillNamesByKey(): Map<string, { skill: string; names: Set<string> }> {
	const byKey = new Map<string, { skill: string; names: Set<string> }>()
	for (const skill of INTEGRATION_SKILLS) {
		if (!skill.integration) continue
		const names = new Set(
			[skill.integration, ...(skill.credentialNames ?? [])].map(normalizeCredentialName),
		)
		byKey.set(skill.integration, { skill: skill.name, names })
	}
	return byKey
}

/**
 * The integration key whose skill this row brings, or null. A connected, ordinary integration
 * matches on its provider key. A saved key or a saved login has no provider
 * key of its own, so it matches when its name is the integration's key or one of the skill's
 * credential names.
 */
export function integrationKeyFor(row: ActorIntegrationAccess): string | null {
	const byKey = skillNamesByKey()
	if (row.providerMode === 'registered') return byKey.has(row.provider) ? row.provider : null
	if (!SAVED_MODES.has(row.providerMode) || !row.displayName?.trim()) return null
	const name = normalizeCredentialName(row.displayName)
	if (!name) return null
	for (const [key, { names }] of byKey) {
		if (names.has(name)) return key
	}
	return null
}

/**
 * The skill each integration brings, by integration key, for the integrations this agent may use
 * (read or read and write). The same rows the Integration access block lists: connected ordinary
 * integrations, plus saved keys and logins that are switched on for agents. Nothing is stored on
 * the agent, so taking the access away takes the skill away. Pure: whether the workspace really
 * has a skill of that name is checked by the caller.
 */
export function integrationSkillsFor(rows: ActorIntegrationAccess[]): Map<string, string> {
	const skillByKey = skillNamesByKey()
	const result = new Map<string, string>()
	for (const row of rows) {
		if (row.access === 'none') continue
		// Switched off for agent sessions: the access block leaves a saved key or login out.
		if (SAVED_MODES.has(row.providerMode) && !row.exposed) continue
		const key = integrationKeyFor(row)
		const entry = key ? skillByKey.get(key) : undefined
		if (key && entry) result.set(key, entry.skill)
	}
	return result
}
