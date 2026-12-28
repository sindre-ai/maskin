import { INTEGRATION_SKILLS, LINKED_INTEGRATION_SKILLS } from '@maskin/shared'
import type { ActorIntegrationAccess } from './agent-access'
import { CUSTOM_MCP_PROVIDER } from './custom-mcp'

/** Saved keys and logins have no service of their own, so they are told apart by name. */
const SAVED_MODES: ReadonlySet<string> = new Set(['byo_apikey', 'byo_login'])

/** "Apollo.io (Magnus)" and "apollo-io" both become "apolloio". */
export function normalizeCredentialName(name: string): string {
	return name
		.replace(/\([^)]*\)/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]/g, '')
}

type SkillNames = Map<string, { skill: string; names: Set<string> }>

function addSkillNames(
	byKey: SkillNames,
	skills: readonly { name: string; integration?: string; credentialNames?: string[] }[],
) {
	for (const skill of skills) {
		if (!skill.integration) continue
		const names = new Set(
			[skill.integration, ...(skill.credentialNames ?? [])].map(normalizeCredentialName),
		)
		byKey.set(skill.integration, { skill: skill.name, names })
	}
}

/** The seeded skills, which a connected integration, saved key or saved login can bring. */
function skillNamesByKey(): SkillNames {
	const byKey: SkillNames = new Map()
	addSkillNames(byKey, INTEGRATION_SKILLS)
	return byKey
}

/** The hand-made skills tied to a custom tool server (see LINKED_INTEGRATION_SKILLS). */
function linkedSkillNamesByKey(): SkillNames {
	const byKey: SkillNames = new Map()
	addSkillNames(byKey, LINKED_INTEGRATION_SKILLS)
	return byKey
}

/**
 * The integration key whose skill this row brings, or null. A connected, ordinary integration
 * matches on its provider key. A saved key or a saved login has no provider
 * key of its own, so it matches when its name is the integration's key or one of the skill's
 * credential names. A custom tool server matches the same way, but only a linked hand-made skill.
 */
export function integrationKeyFor(row: ActorIntegrationAccess): string | null {
	if (row.providerMode === 'registered' && row.provider !== CUSTOM_MCP_PROVIDER) {
		return skillNamesByKey().has(row.provider) ? row.provider : null
	}
	const isCustomServer = row.providerMode === 'registered'
	if (!isCustomServer && !SAVED_MODES.has(row.providerMode)) return null
	if (!row.displayName?.trim()) return null
	const name = normalizeCredentialName(row.displayName)
	if (!name) return null
	const byName = (byKey: SkillNames): string | null => {
		for (const [key, { names }] of byKey) {
			if (names.has(name)) return key
		}
		return null
	}
	// A custom tool server matches only a hand-made skill that names it: its tools are its own.
	if (isCustomServer) return byName(linkedSkillNamesByKey())
	return byName(skillNamesByKey()) ?? byName(linkedSkillNamesByKey())
}

/**
 * The skill each integration brings, by integration key, for the integrations this agent may use
 * (read or read and write). The same rows the Integration access block lists: connected ordinary
 * integrations, plus saved keys and logins that are switched on for agents. Nothing is stored on
 * the agent, so taking the access away takes the skill away. Pure: whether the workspace really
 * has a skill of that name is checked by the caller.
 */
export function integrationSkillsFor(rows: ActorIntegrationAccess[]): Map<string, string> {
	const skillByKey = new Map([...skillNamesByKey(), ...linkedSkillNamesByKey()])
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
