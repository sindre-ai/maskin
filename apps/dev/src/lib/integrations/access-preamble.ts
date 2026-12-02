import {
	AGENT_ACCESS_EFFECT,
	AGENT_ACCESS_LABELS,
	SEND_PERMISSION_KINDS,
	SEND_PERMISSION_KIND_LABELS,
	type SendPermissionKind,
	type SendPermissionMode,
} from '@maskin/shared'
import type { ActorIntegrationAccess, AgentAccess } from './agent-access'
import { CUSTOM_MCP_PROVIDER } from './custom-mcp'
import { getProvider } from './registry'

const LEVEL_TEXT: Record<AgentAccess, string> = {
	read_write: `${AGENT_ACCESS_LABELS.read_write} (${AGENT_ACCESS_EFFECT.read_write})`,
	read: `${AGENT_ACCESS_LABELS.read} (${AGENT_ACCESS_EFFECT.read})`,
	none: AGENT_ACCESS_LABELS.none,
}

// Strongest first, so a mixed provider lists its best level first.
const LEVEL_ORDER: AgentAccess[] = ['read_write', 'read', 'none']

/** A saved Gmail draft has not gone anywhere, and agents have reported one as sent. */
const DRAFT_IS_NOT_SENT =
	' A saved draft is not a sent email: report "drafted" for a draft, and "sent" only after gmail_send_email returns a message id.'

const kindList = (kinds: SendPermissionKind[]): string =>
	kinds.map((k) => SEND_PERMISSION_KIND_LABELS[k]).join(', ')

/**
 * Tells the agent which of its sends wait for a person and which are off. With Read & write an
 * agent sends directly, so nothing is said about the kinds that are set to always allow. Empty
 * when every kind sends directly.
 */
export function buildSendModeNote(
	modes: Partial<Record<SendPermissionKind, SendPermissionMode>>,
): string {
	const of = (mode: SendPermissionMode) => SEND_PERMISSION_KINDS.filter((k) => modes[k] === mode)
	const askFirst = of('ask_first')
	const denied = of('deny')
	if (askFirst.length === 0 && denied.length === 0) return ''
	const lines = ['## Sending']
	if (askFirst.length > 0) {
		lines.push(
			`With Read & write you send directly, with no draft or card. These are set to ask first for you: ${kindList(askFirst)}. For those, save the exact text as a task or object with the right metadata.kind, show it to the person (link it in the chat or put it on a decision card), and ask. They can edit the text on the card before approving, or just say yes in the chat (then call approve_draft_from_chat with the draft and their message id). Once it is approved, call the send tool with only object_id.`,
		)
	}
	if (denied.length > 0) {
		lines.push(
			`Turned off for you: ${kindList(denied)}. Do not look for another way to send these; ask a person to change the setting if one is needed.`,
		)
	}
	return `${lines.join('\n')}\n\n`
}

export function providerLabel(provider: string): string {
	try {
		return getProvider(provider)?.config.displayName ?? provider
	} catch {
		return provider
	}
}

/**
 * The block of the system prompt that tells an agent what it may do with each connected
 * integration, so it does not have to find out by failing. Saved keys and logins are left
 * out: they are either in the environment or they are not. Empty when nothing is
 * connected, so a workspace with no integrations adds no text.
 */
export function buildAccessPreamble(
	rows: ActorIntegrationAccess[],
	{
		personReachable = false,
		sendModes,
		integrationSkills,
	}: {
		personReachable?: boolean
		/** Skill name per provider key, for the integrations whose skill is staged in this session. */
		integrationSkills?: ReadonlyMap<string, string>
		/** The agent's resolved send setting per kind; leaves the sending note out when absent. */
		sendModes?: Partial<Record<SendPermissionKind, SendPermissionMode>>
	} = {},
): string {
	const byProvider = new Map<string, Set<AgentAccess>>()
	for (const row of rows) {
		if (row.providerMode !== 'registered') continue
		// A custom tool server is simply there or not; it has no levels to explain.
		if (row.provider === CUSTOM_MCP_PROVIDER) continue
		const levels = byProvider.get(row.provider) ?? new Set<AgentAccess>()
		levels.add(row.access)
		byProvider.set(row.provider, levels)
	}
	if (byProvider.size === 0) return ''

	const lines = [...byProvider.entries()]
		.map(([provider, levels]) => ({ provider, label: providerLabel(provider), levels }))
		.sort((a, b) => a.label.localeCompare(b.label))
		.map(({ provider, label, levels }) => {
			const ordered = LEVEL_ORDER.filter((l) => levels.has(l)).map((l) => LEVEL_TEXT[l])
			const text =
				ordered.length === 1
					? ordered[0]
					: `${ordered.slice(0, -1).join(', ')} on some accounts and ${ordered[ordered.length - 1]} on others`
			const draftNote = provider === 'gmail' && levels.has('read_write') ? DRAFT_IS_NOT_SENT : ''
			const skill = integrationSkills?.get(provider)
			const skillNote = skill ? ` Load the skill named ${skill} before using these tools.` : ''
			return `- ${label}: ${text}${draftNote}${skillNote}`
		})

	const sending = sendModes ? buildSendModeNote(sendModes) : ''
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
