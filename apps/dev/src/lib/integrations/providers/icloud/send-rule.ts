import type { Database, Transaction } from '@maskin/db'
import { actors, agentChatGrants, integrations, workspaceMembers } from '@maskin/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import {
	BUILTIN_TOOL_LABEL,
	type BuiltinTool,
	builtinOffFromMetadata,
	builtinOn,
} from '../../../agent-builtin-tools'
import { isMaskinMcpEntry } from '../../../mcp-session-header'
import {
	type AgentAccess,
	canDraft,
	canRead,
	liftForChat,
	listAgentAccess,
} from '../../agent-access'
import { ICLOUD_PROVIDER } from './config'

/**
 * The rule for iCloud Read: an agent that can send things outside the workspace never holds it.
 *
 * iCloud mail is private and untrusted. A mail can carry instructions meant for the agent, and an
 * agent that can also send, post or fetch pages can be pushed into sending the private mail out. So
 * the two never meet on one agent, in either order: Read is refused to an agent that can send, and a
 * way to send is refused to an agent that holds Read. Both refusals say why in one sentence.
 *
 * What counts as a way to send (CTO call, 25 Dec 2026): anything that puts content in front of
 * anyone outside the workspace or onto the open internet. When it cannot be told, it counts.
 * - Another connected integration at Draft or Full, or with any action group at Draft or Full (send,
 *   reply, forward, post, publish, invite). A saved key or login is on or off with no read split, so
 *   any grant counts.
 * - A tool server added to the agent itself (actors.tools.mcpServers), other than Maskin's own.
 * - A custom tool server Maskin does not gate: it can only be on at Full, so it falls under the first.
 * - The built-in web fetch, web search and the agent's computer, while their switch on the agent is
 *   on (metadata builtin_tools_off, see agent-builtin-tools.ts). All three are on by default, so an
 *   agent must have all three switched off before it can hold Read.
 * Maskin's own tools (comments, objects, chats) do not count. Neither does an agent's mailbox: it
 * can only send through the Resend integration, which is counted above.
 *
 * Not covered, and the switches do not claim to be: a session's shell can still reach the web (curl,
 * for one). The switches turn off the built-in tools only.
 */

/** Thrown inside a transaction to roll it back. app.onError turns the status into a 400 with this message. */
export class IcloudSendRuleError extends Error {
	readonly status = 400
	constructor(message: string) {
		super(message)
		this.name = 'IcloudSendRuleError'
	}
}

type Reader = Database | Transaction

/** The ways an agent's own config sends: every tool server on it that is not Maskin's own. */
export function ownSendWays(tools: unknown): string[] {
	const servers = (tools as { mcpServers?: unknown } | null)?.mcpServers
	if (typeof servers !== 'object' || servers === null) return []
	return Object.entries(servers as Record<string, unknown>)
		.filter(([, entry]) => !isMaskinMcpEntry(entry))
		.map(([key]) => `its own tool server ${key}`)
}

/** The built-in tools still on, as ways to send. Each names the switch to turn off. */
export function builtinSendWays(off: readonly BuiltinTool[]): string[] {
	return builtinOn(off).map((tool) => `${BUILTIN_TOOL_LABEL[tool]} (switch it off on the agent)`)
}

const levelLabel = (level: AgentAccess): string => (level === 'draft' ? 'Draft' : 'Full')

/** One plain sentence, the same for both directions. */
export function sendRuleMessage(agentName: string, ways: string[]): string {
	return `${agentName} cannot have iCloud Read and a way to send at once: iCloud mail is private and untrusted, so a mail could carry instructions that push it out through ${ways.join(', ')}.`
}

async function workspaceHasIcloud(db: Reader, workspaceId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: integrations.id })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, ICLOUD_PROVIDER),
				inArray(integrations.status, ['active', 'pending_undo']),
			),
		)
		.limit(1)
	return !!row
}

/**
 * Whether the agent holds iCloud Read in this workspace, and every way it has to send, from its
 * integration access (own grants, defaults, and a live Allow for a chat) and its own tool servers.
 */
async function sendState(
	db: Reader,
	workspaceId: string,
	actorId: string,
	tools: unknown,
	metadata: unknown,
): Promise<{ holdsIcloud: boolean; ways: string[] }> {
	const rows = await listAgentAccess(db, workspaceId, actorId)
	const chats = await db
		.select({ integrationId: agentChatGrants.integrationId, expiresAt: agentChatGrants.expiresAt })
		.from(agentChatGrants)
		.where(and(eq(agentChatGrants.workspaceId, workspaceId), eq(agentChatGrants.actorId, actorId)))
	const now = Date.now()
	const byRow = new Map(rows.map((r) => [r.integrationId, r]))
	const chatLifted = new Set(
		chats
			.filter((g) => {
				const mode = byRow.get(g.integrationId)?.providerMode
				if (g.expiresAt === null) return mode !== undefined && mode !== 'registered'
				return g.expiresAt.getTime() > now
			})
			.map((g) => g.integrationId),
	)
	let holdsIcloud = false
	const ways: string[] = []
	for (const r of rows) {
		const level = chatLifted.has(r.integrationId) ? liftForChat(r.access, r.provider) : r.access
		if (r.provider === ICLOUD_PROVIDER) {
			if (canRead(level)) holdsIcloud = true
			continue
		}
		const name = r.displayName ?? r.provider
		const keychain = r.providerMode !== 'registered'
		if (keychain ? canRead(level) : canDraft(level)) {
			ways.push(keychain ? `${name} (saved key or login)` : `${name} at ${levelLabel(level)}`)
			continue
		}
		// An action group a person set above the integration level, such as posts at Full.
		const group = Object.entries(r.groups).find(([, l]) => l === 'draft' || l === 'read_write')
		if (group) ways.push(`${name} (${group[0]} at ${levelLabel(group[1] as AgentAccess)})`)
	}
	ways.push(...ownSendWays(tools))
	ways.push(...builtinSendWays(builtinOffFromMetadata(metadata)))
	return { holdsIcloud, ways }
}

async function workspaceAgentIds(db: Reader, workspaceId: string): Promise<string[]> {
	const rows = await db
		.select({ id: actors.id })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.type, 'agent')))
	return rows.map((r) => r.id)
}

/**
 * Call after a change to what agents may use, inside the transaction that made it: throws, which
 * rolls the change back, when any of these agents now holds iCloud Read and can send. 'all' means
 * every agent in the workspace (a default level changed). Costs one query in a workspace with no
 * iCloud connection.
 */
export async function assertIcloudSendRule(
	db: Reader,
	workspaceId: string,
	actorIds: string[] | 'all',
): Promise<void> {
	if (!(await workspaceHasIcloud(db, workspaceId))) return
	const ids = actorIds === 'all' ? await workspaceAgentIds(db, workspaceId) : [...new Set(actorIds)]
	for (const id of ids) {
		const [agent] = await db
			.select({ name: actors.name, tools: actors.tools, metadata: actors.metadata })
			.from(actors)
			.where(eq(actors.id, id))
			.limit(1)
		if (!agent) continue
		const { holdsIcloud, ways } = await sendState(db, workspaceId, id, agent.tools, agent.metadata)
		if (holdsIcloud && ways.length > 0)
			throw new IcloudSendRuleError(sendRuleMessage(agent.name, ways))
	}
}

/**
 * The agent's workspaces that have an iCloud connection and where it holds Read, with its name:
 * one read, and none is the usual answer.
 */
async function icloudReadMemberships(
	db: Reader,
	actorId: string,
): Promise<{ workspaceId: string; name: string }[]> {
	const memberships = await db
		.select({ workspaceId: workspaceMembers.workspaceId, name: actors.name })
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.innerJoin(
			integrations,
			and(
				eq(integrations.workspaceId, workspaceMembers.workspaceId),
				eq(integrations.provider, ICLOUD_PROVIDER),
				inArray(integrations.status, ['active', 'pending_undo']),
			),
		)
		.where(eq(workspaceMembers.actorId, actorId))
	const holding: { workspaceId: string; name: string }[] = []
	for (const m of memberships) {
		const { holdsIcloud } = await sendState(db, m.workspaceId, actorId, null, null)
		if (holdsIcloud) holding.push(m)
	}
	return holding
}

/**
 * Call before saving new tools on an agent: throws when the agent holds iCloud Read in any of its
 * workspaces and the tools would add a tool server of its own. The integration side is unchanged by
 * this write, so only the new tools are looked at.
 */
export async function assertIcloudSendRuleForTools(
	db: Reader,
	actorId: string,
	tools: unknown,
): Promise<void> {
	const ways = ownSendWays(tools)
	if (ways.length === 0) return
	const [holding] = await icloudReadMemberships(db, actorId)
	if (holding) throw new IcloudSendRuleError(sendRuleMessage(holding.name, ways))
}

/**
 * Call before saving the built-in tool switches of an agent (the list of tools switched OFF): throws
 * when the agent holds iCloud Read in any of its workspaces and the new list leaves one switched on.
 */
export async function assertIcloudSendRuleForBuiltins(
	db: Reader,
	actorId: string,
	off: readonly BuiltinTool[],
): Promise<void> {
	const ways = builtinSendWays(off)
	if (ways.length === 0) return
	const [holding] = await icloudReadMemberships(db, actorId)
	if (holding) throw new IcloudSendRuleError(sendRuleMessage(holding.name, ways))
}
