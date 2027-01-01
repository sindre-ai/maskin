import {
	AGENT_ACCESS_EFFECT,
	AGENT_ACCESS_LABELS,
	byoApiKeyEnvName,
	byoLoginEnvNames,
} from '@maskin/shared'
import type { ActorIntegrationAccess, AgentAccess } from './agent-access'
import { CUSTOM_MCP_PROVIDER } from './custom-mcp'
import { integrationKeyFor } from './integration-skills'
import { getProvider } from './registry'
import { groupsOf } from './tool-groups'

const LEVEL_TEXT: Record<AgentAccess, string> = {
	read_write: `${AGENT_ACCESS_LABELS.read_write} (${AGENT_ACCESS_EFFECT.read_write})`,
	draft: `${AGENT_ACCESS_LABELS.draft} (${AGENT_ACCESS_EFFECT.draft})`,
	read: `${AGENT_ACCESS_LABELS.read} (${AGENT_ACCESS_EFFECT.read})`,
	none: AGENT_ACCESS_LABELS.none,
}

// Strongest first, so a mixed provider lists its best level first.
const LEVEL_ORDER: AgentAccess[] = ['read_write', 'draft', 'read', 'none']

/** A saved Gmail draft has not gone anywhere, and agents have reported one as sent. */
const DRAFT_IS_NOT_SENT =
	' A saved draft is not a sent email: report "drafted" for a draft, and "sent" only after gmail_send_email returns a message id.'

/** What Draft means where the integration sends something: the send tools work, but a person approves each one. */
const SEND_DRAFT_TEXT = `${AGENT_ACCESS_LABELS.draft} (read tools, drafts, and sends that wait for a person to approve the exact text; anything else that changes or deletes is refused)`

/** The providers whose sends go through the send gate: Draft there means a person approves each send. */
const SEND_PROVIDERS: ReadonlySet<string> = new Set([
	'gmail',
	'resend',
	'linkedin-unipile',
	'slack',
])

/**
 * Tells the agent which of its integrations wait for a person before anything goes out: the ones
 * on Draft where something is sent, posted or messaged. With Full an agent sends directly, so
 * nothing is said about those. Empty when no send provider is on Draft.
 */
export function buildSendLevelNote(rows: ActorIntegrationAccess[]): string {
	const labels = new Set<string>()
	for (const row of rows) {
		if (row.providerMode !== 'registered') continue
		if (!SEND_PROVIDERS.has(row.provider)) continue
		if (row.access === 'draft') {
			labels.add(providerLabel(row.provider))
			continue
		}
		// A group a person set to Draft inside a Read or Full row: only that part waits for approval.
		for (const group of groupsOf(row.provider)) {
			if (row.groups?.[group.key] === 'draft') {
				labels.add(`${providerLabel(row.provider)} ${group.label.toLowerCase()}`)
			}
		}
	}
	if (labels.size === 0) return ''
	return `## Sending
With Full access you send directly, with no draft or card. On Draft access nothing goes out until a person approves the exact text. You are on Draft for: ${[...labels].sort().join(', ')}. For those, save the exact text as a task or object with the right metadata.kind, show it to the person (link it in the chat or put it on a decision card), and ask. They can edit the text on the card before approving, or just say yes in the chat (then call approve_draft_from_chat with the draft and their message id). Once it is approved, call the send tool with only object_id.

`
}

/**
 * The groups of actions a person set to something other than the integration level, in the words
 * of a level: "Posts: Full access; Messages: Draft". Empty when every group follows the level.
 */
function groupNote(rows: ActorIntegrationAccess[]): string {
	const items = new Set<string>()
	for (const row of rows) {
		for (const group of groupsOf(row.provider)) {
			const level = row.groups?.[group.key]
			if (level && level !== row.access) {
				items.add(`${group.label}: ${AGENT_ACCESS_LABELS[level]}`)
			}
		}
	}
	return [...items].join('; ')
}

export function providerLabel(provider: string): string {
	try {
		return getProvider(provider)?.config.displayName ?? provider
	} catch {
		return provider
	}
}

/**
 * One line for a saved API key: the env var it arrives as, and the fact that there are no
 * tools to call, so the agent has to use the service's own API.
 */
export function savedApiKeyText(label: string, envName: string): string {
	return `${label}: a saved API key, in your environment as ${envName}. There are no tools for it: call the service's own API with the key.`
}

/**
 * One line for a saved login: it is never in the environment. The agent types it on its computer
 * through a reference Maskin swaps for the saved value, so it never sees the secret.
 */
export function savedLoginText(label: string): string {
	return `${label}: a saved login, so it is never in your environment. When the service asks you to sign in, call desktop_type with exactly {{keychain:${label}.username}} and then with {{keychain:${label}.password}} as the whole text: Maskin swaps in the saved values.`
}

/**
 * The block of the system prompt that tells an agent what it may do with each connected
 * integration, so it does not have to find out by failing. A saved key or login gets one
 * line: a key is named by the env var it arrives as, a login by how to type it on the
 * agent's computer. Empty when nothing is connected, so a workspace with no integrations
 * adds no text.
 */
export function buildAccessPreamble(
	rows: ActorIntegrationAccess[],
	{
		personReachable = false,
		integrationSkills,
	}: {
		personReachable?: boolean
		/** Skill name per provider key, for the integrations whose skill is staged in this session. */
		integrationSkills?: ReadonlyMap<string, string>
	} = {},
): string {
	const byProvider = new Map<string, Set<AgentAccess>>()
	const saved: Array<{ label: string; line: string }> = []
	const takenEnvNames = new Set<string>()
	for (const row of rows) {
		// A saved key or login is not a tool list: it is a credential the agent uses itself.
		if (row.providerMode === 'byo_apikey' || row.providerMode === 'byo_login') {
			if (row.access === 'none') continue
			// Switched off for agent sessions: the key is not injected and a login cannot be typed.
			if (!row.exposed) continue
			const label = row.displayName?.trim() || row.provider
			const key = integrationKeyFor(row)
			const skill = key ? integrationSkills?.get(key) : undefined
			const skillNote = skill ? ` Load the skill named ${skill} before using it.` : ''
			if (row.providerMode === 'byo_login') {
				// A name with no usable characters cannot be referenced, so it is not claimed here.
				if (!row.displayName?.trim() || !byoLoginEnvNames(row.displayName)) continue
				saved.push({ label, line: `${savedLoginText(label)}${skillNote}` })
				continue
			}
			const envName = row.displayName?.trim() ? byoApiKeyEnvName(row.displayName) : null
			// A name with no usable characters is not injected, and a later key that repeats an
			// earlier env name is skipped at launch, so neither is claimed here.
			if (!envName || takenEnvNames.has(envName)) continue
			takenEnvNames.add(envName)
			saved.push({ label, line: `${savedApiKeyText(label, envName)}${skillNote}` })
			continue
		}
		if (row.providerMode !== 'registered') continue
		// A custom tool server is simply there or not; it has no levels to explain. It is named only
		// when a skill comes with it, so the agent loads that skill before using its tools.
		if (row.provider === CUSTOM_MCP_PROVIDER) {
			const key = integrationKeyFor(row)
			const skill = key ? integrationSkills?.get(key) : undefined
			const label = row.displayName?.trim()
			if (skill && label) {
				saved.push({
					label,
					line: `${label}: a custom tool server. Load the skill named ${skill} before using its tools.`,
				})
			}
			continue
		}
		const levels = byProvider.get(row.provider) ?? new Set<AgentAccess>()
		levels.add(row.access)
		byProvider.set(row.provider, levels)
	}
	if (byProvider.size === 0 && saved.length === 0) return ''

	const lines = [
		...[...byProvider.entries()].map(([provider, levels]) => {
			const label = providerLabel(provider)
			const ordered = LEVEL_ORDER.filter((l) => levels.has(l)).map((l) =>
				l === 'draft' && SEND_PROVIDERS.has(provider) ? SEND_DRAFT_TEXT : LEVEL_TEXT[l],
			)
			const text =
				ordered.length === 1
					? ordered[0]
					: `${ordered.slice(0, -1).join(', ')} on some accounts and ${ordered[ordered.length - 1]} on others`
			const draftNote =
				provider === 'gmail' && (levels.has('read_write') || levels.has('draft'))
					? DRAFT_IS_NOT_SENT
					: ''
			const differing = groupNote(rows.filter((r) => r.provider === provider))
			const groups = differing ? ` Per action: ${differing}.` : ''
			const skill = integrationSkills?.get(provider)
			const skillNote = skill ? ` Load the skill named ${skill} before using these tools.` : ''
			return { label, line: `- ${label}: ${text}${groups}${draftNote}${skillNote}` }
		}),
		...saved.map((s) => ({ label: s.label, line: `- ${s.line}` })),
	]
		.sort((a, b) => a.label.localeCompare(b.label))
		.map((entry) => entry.line)

	const sending = buildSendLevelNote(rows)
	return [
		'## Integration access',
		'A person sets what you may do with each connected integration. This is background for you: do not bring it up, and do not describe your access in an answer, unless it stops you doing something you were asked to do or someone asks about it. What you have:',
		...lines,
		personReachable
			? 'If a tool is refused because of access, do not retry the same call, and do not stop at the refusal either: follow "When a tool, integration, login or permission is missing" below to get the access you need.'
			: 'If a tool is refused because of access, do not retry the same call. Say in your reply which integration and what level you need; a workspace admin can change it under Settings → Integrations.',
	]
		.join('\n')
		.concat('\n\n', sending)
}

/**
 * What an agent does when it lacks a tool, an integration or a login, so it works down the
 * ways to get one instead of stopping at "I don't have X". Only for sessions with a person
 * reachable (a chat, or a helper started from one): the steps end in a card the person answers.
 */
export const MISSING_TOOL_BLOCK = `## When a tool, integration, login or permission is missing
Never answer "I can't", "I don't have access" or "it's read-only for me" and stop. A missing tool, integration, login or permission is something you go and get, not a verdict, and making it easy for the person to give it to you is part of the job. A reply that only says you cannot do something is a failure unless you have worked down this whole list first. Stop at the first step that gets you through:
1. Look first: list_integrations, list_keychain_credentials, list_integration_providers.
2. Needed once, and another agent already has the tool: ask that agent (create_sub_chat, or an @mention). Do not ask the person first.
3. Ask the person with a card, the one that fits: a saved credential you cannot use (including one saved for another agent): request_keychain_access. No credential yet: request_keychain_credential. An integration not connected: connect_integration. Connected but read-only or not allowed for you: request_integration_access. A tool (MCP) server you know how to run or reach: add_mcp_server.
4. No integration exists for the service, or it cannot do this action: do it on your computer. Open the site or app with desktop_run, desktop_screenshot, desktop_click and desktop_type. If it needs a login, use the saved one (step 3 cards), or call show_computer so the person can sign in on your computer and press Done.
5. Only when all of that is impossible, say what you tried and exactly what is still needed and where it is set.
Do not tell the person to do it by hand unless you have no card and no computer. Ask for the smallest thing that unblocks you, with a card, then do the work yourself. After a card, end your turn; you are restarted when it is answered.

`
