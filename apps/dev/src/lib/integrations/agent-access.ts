import type { Database, Transaction } from '@maskin/db'
import {
	type AgentGrantAccess,
	type IntegrationDefaultAccess,
	type IntegrationProviderMode,
	actors,
	agentChatGrants,
	agentGrants,
	integrations,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { isSessionInPilot } from '../session-flow'
import { isGatedRow } from './custom-mcp'
import { OAUTH_APP_MODE } from './oauth-app'
import { providerHasDraft } from './tool-kinds'

/**
 * What one actor may do with one integration. The single place that answers it.
 *
 * - Keychain credentials (byo_*) are on or off: the agent's own row if it has one
 *   ('none' is off, anything else is on, read_write), else the credential's default
 *   ('read' is on for every agent without a row, 'none' is off). Every credential starts
 *   at 'none', so it is fail-closed until a person grants it. There is no read/write split
 *   for a raw key or login, because it is injected as an env var and "read" could not stop a write.
 * - Every other integration: the agent's row if it has one, else the integration's
 *   default_agent_access ('read' unless a person switched it to 'none').
 * - People are not subject to grants on ordinary integrations; a Keychain credential
 *   needs an explicit grant for anyone.
 */
export type AgentAccess = 'none' | AgentGrantAccess

export const canRead = (a: AgentAccess): boolean => a !== 'none'
/** May use the tools that only prepare something a person checks (a Gmail draft). */
export const canDraft = (a: AgentAccess): boolean => a === 'draft' || a === 'read_write'
/**
 * May use every tool: send, post, book and delete. This is the Full level, so a Draft agent is
 * refused wherever a route or tool asks canWrite.
 */
export const canWrite = (a: AgentAccess): boolean => a === 'read_write'
export const hasAnyAccess = (a: AgentAccess): boolean => a !== 'none'

/**
 * The level an Allow for one chat lifts an agent to. Draft where the provider has Draft tools
 * (Gmail), so the chat opens what a person checks but never a send; Full where it does not
 * (Calendar, Meet, Linear), as before.
 */
export const chatLiftLevel = (provider: string): AgentAccess =>
	providerHasDraft(provider) ? 'draft' : 'read_write'

const RANK: Record<AgentAccess, number> = { none: 0, read: 1, draft: 2, read_write: 3 }

/**
 * Applies an Allow for this chat to a saved level: lifts to chatLiftLevel(provider) when that is
 * above what the agent has, never lowers. Pure, so the judging path and the listing path (which
 * must agree) both call it.
 */
export function liftForChat(saved: AgentAccess, provider: string): AgentAccess {
	const lifted = chatLiftLevel(provider)
	return RANK[lifted] > RANK[saved] ? lifted : saved
}

/**
 * Caps a level for a send when the calling session runs under a flow in pilot: Full becomes Draft
 * on a provider that has Draft, so the send waits for a person. A provider with no Draft keeps its
 * level (its writes wait through the pilot hold). Never raises a level.
 */
export function capForPilot(level: AgentAccess, provider: string, inPilot: boolean): AgentAccess {
	return inPilot && level === 'read_write' && providerHasDraft(provider) ? 'draft' : level
}

export function isKeychainMode(mode: IntegrationProviderMode): boolean {
	return mode !== 'registered'
}

/** Pure: the access an agent gets given its row (or none) and the integration's settings. */
export function effectiveAccess(
	integration: {
		providerMode: IntegrationProviderMode
		defaultAgentAccess: IntegrationDefaultAccess
	},
	grant: AgentGrantAccess | null,
): AgentAccess {
	// A saved key or login is on or off: its own row decides, else the default does.
	if (isKeychainMode(integration.providerMode)) {
		if (grant) return grant === 'none' ? 'none' : 'read_write'
		return integration.defaultAgentAccess === 'read' ? 'read_write' : 'none'
	}
	return grant ?? integration.defaultAgentAccess
}

/**
 * The one function that gives an agent's effective level on an integration: its saved level,
 * lifted by an Allow for this chat, and capped at Draft for a send when the session runs under a
 * flow in pilot (opts.forSendSessionId). Every gate and screen reads this, so they cannot disagree.
 * Null when the integration is not in the workspace. A person resolves to read_write on an
 * ordinary integration.
 */
export async function resolveAgentAccess(
	db: Database | Transaction,
	workspaceId: string,
	integrationId: string,
	actorId: string,
	opts: {
		/** Where the access is used, so a chat-scoped Allow for this conversation counts. */
		conversationId?: string | null
		/**
		 * Set when the level is used to decide a send: the calling session. If it runs under a flow in
		 * pilot the level is capped at Draft. Left out when judging an ordinary tool call, where the
		 * pilot hold waits for a person on its own.
		 */
		forSendSessionId?: string | null
	} = {},
): Promise<AgentAccess | null> {
	const [row] = await db
		.select({
			provider: integrations.provider,
			providerMode: integrations.providerMode,
			defaultAgentAccess: integrations.defaultAgentAccess,
			actorType: actors.type,
			grant: agentGrants.access,
		})
		.from(integrations)
		.leftJoin(actors, eq(actors.id, actorId))
		.leftJoin(
			agentGrants,
			and(eq(agentGrants.integrationId, integrations.id), eq(agentGrants.actorId, actorId)),
		)
		.where(and(eq(integrations.id, integrationId), eq(integrations.workspaceId, workspaceId)))
		.limit(1)
	if (!row) return null
	// An actor that does not exist gets nothing, whatever the integration.
	if (row.actorType === null) return 'none'
	// A saved sign-in app is settings, not a tool: no grant, default or chat Allow can open it.
	if (row.providerMode === 'oauth_app') return 'none'
	// A saved key or login needs an explicit grant for anyone. Other integrations let people through.
	if (row.actorType !== 'agent' && !isKeychainMode(row.providerMode)) return 'read_write'
	const access = effectiveAccess(row, row.grant)
	const keychain = isKeychainMode(row.providerMode)
	// An Allow for just this chat lifts the agent for that conversation (to Draft where the provider
	// has Draft, else to read_write). A saved key or login (on or off) is lifted from 'none' and its
	// grant never ends on its own; a connected integration is lifted from anything below the lift
	// level and only while the grant has an expiry that has not passed.
	let level = access
	if (
		opts.conversationId &&
		(keychain ? access === 'none' : liftForChat(access, row.provider) !== access)
	) {
		const [chat] = await db
			.select({ id: agentChatGrants.id })
			.from(agentChatGrants)
			.where(
				and(
					eq(agentChatGrants.integrationId, integrationId),
					eq(agentChatGrants.actorId, actorId),
					eq(agentChatGrants.conversationId, opts.conversationId),
					chatGrantLive(keychain),
				),
			)
			.limit(1)
		if (chat) level = keychain ? 'read_write' : liftForChat(access, row.provider)
	}
	if (opts.forSendSessionId && level === 'read_write' && !keychain) {
		const inPilot = await isSessionInPilot(db as Database, {
			workspaceId,
			agentId: actorId,
			sessionId: opts.forSendSessionId,
		})
		return capForPilot(level, row.provider, inPilot)
	}
	return level
}

/** A chat grant that still counts. Keychain grants have no end; every other grant needs a future expiry (fail closed). */
const chatGrantLive = (keychain: boolean) =>
	keychain
		? or(isNull(agentChatGrants.expiresAt), gt(agentChatGrants.expiresAt, sql`now()`))
		: gt(agentChatGrants.expiresAt, sql`now()`)

export interface ActorIntegrationAccess {
	integrationId: string
	provider: string
	providerMode: IntegrationProviderMode
	displayName: string | null
	access: AgentAccess
	/** Where it comes from: the agent's own entry, the integration's default, or an Allow for one chat. */
	source: 'grant' | 'default' | 'chat'
	/** Saved credentials: in how many chats it is shared with this agent, apart from any grant. */
	chatCount: number
	defaultAgentAccess: IntegrationDefaultAccess
	status: string
	/** Who connected or saved it: with workspace admins, the people who may change access. */
	createdBy: string
	/** False when the integration is switched off for agent sessions. */
	exposed: boolean
	/** A custom tool server Maskin sits in front of (has Read / Read & write / No access). */
	gated: boolean
	/** Which account this is when a provider can be connected more than once (GitHub: the org). */
	accountLabel?: string | null
}

/**
 * Whether an integration's MCP server is attached to an agent's session. The one rule:
 * session launch uses it to attach, and every screen and tool that says "attached" uses it
 * to report, so they cannot disagree. `hasServer` is whether the provider has a server to
 * attach at all (a provider with only an API, like Skjald, has none).
 */
export function attachesServer(
	row: {
		providerMode: IntegrationProviderMode
		status: string
		exposed: boolean
		access: AgentAccess
	},
	hasServer: boolean,
): boolean {
	return (
		hasServer &&
		row.providerMode === 'registered' &&
		row.status === 'active' &&
		row.exposed &&
		row.access !== 'none'
	)
}

/**
 * Access for one actor across every live integration in the workspace. Used at
 * session launch to tell the agent up front what it may do. Oldest first.
 */
export async function listAgentAccess(
	db: Database | Transaction,
	workspaceId: string,
	actorId: string,
	opts: { conversationId?: string | null } = {},
): Promise<ActorIntegrationAccess[]> {
	const chatRows = await db
		.select({
			integrationId: agentChatGrants.integrationId,
			conversationId: agentChatGrants.conversationId,
			expiresAt: agentChatGrants.expiresAt,
		})
		.from(agentChatGrants)
		.where(and(eq(agentChatGrants.workspaceId, workspaceId), eq(agentChatGrants.actorId, actorId)))
	const now = Date.now()
	const chatsBy = new Map<string, Array<{ conversationId: string; expiresAt: Date | null }>>()
	for (const g of chatRows) {
		chatsBy.set(g.integrationId, [...(chatsBy.get(g.integrationId) ?? []), g])
	}
	const rows = await db
		.select({
			integrationId: integrations.id,
			provider: integrations.provider,
			providerMode: integrations.providerMode,
			displayName: integrations.displayName,
			defaultAgentAccess: integrations.defaultAgentAccess,
			status: integrations.status,
			createdBy: integrations.createdBy,
			config: integrations.config,
			grant: agentGrants.access,
		})
		.from(integrations)
		.leftJoin(
			agentGrants,
			and(eq(agentGrants.integrationId, integrations.id), eq(agentGrants.actorId, actorId)),
		)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				inArray(integrations.status, ['active', 'pending_undo']),
				// A saved sign-in app is settings: no agent may be granted it, and none is shown it.
				ne(integrations.providerMode, OAUTH_APP_MODE),
			),
		)
		.orderBy(asc(integrations.createdAt))
	return rows.map((r) => {
		const keychain = isKeychainMode(r.providerMode)
		// Same rule as resolveAgentAccess: a Keychain grant has no end, any other needs a future expiry.
		const chats = (chatsBy.get(r.integrationId) ?? []).filter((g) =>
			keychain
				? g.expiresAt === null || g.expiresAt.getTime() > now
				: (g.expiresAt?.getTime() ?? 0) > now,
		)
		const base = effectiveAccess(r, r.grant)
		const inThisChat =
			!!opts.conversationId && chats.some((g) => g.conversationId === opts.conversationId)
		const lifted = keychain ? 'read_write' : liftForChat(base, r.provider)
		const viaChat = inThisChat && (keychain ? !r.grant : lifted !== base)
		return {
			integrationId: r.integrationId,
			provider: r.provider,
			providerMode: r.providerMode,
			displayName: r.displayName,
			access: viaChat ? lifted : base,
			source: viaChat ? ('chat' as const) : r.grant ? ('grant' as const) : ('default' as const),
			chatCount: keychain ? chats.length : 0,
			defaultAgentAccess: r.defaultAgentAccess,
			status: r.status,
			createdBy: r.createdBy,
			exposed:
				(r.config as { expose_to_agent_sessions?: boolean } | null)?.expose_to_agent_sessions !==
				false,
			gated: isGatedRow(r.config),
			accountLabel: accountLabelOf(r.config),
		}
	})
}

/** The org or login an install belongs to, when the provider stores one (GitHub). */
function accountLabelOf(config: unknown): string | null {
	const login = (config as { owner_login?: unknown } | null)?.owner_login
	return typeof login === 'string' && login.length > 0 ? login : null
}

/** Whether every actor id is an agent in the workspace. Grants name agents only. */
export async function actorsAreWorkspaceAgents(
	db: Database | Transaction,
	workspaceId: string,
	actorIds: string[],
): Promise<boolean> {
	const unique = [...new Set(actorIds)]
	if (unique.length === 0) return true
	const rows = await db
		.select({ id: actors.id })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(actors.type, 'agent'),
				inArray(actors.id, unique),
			),
		)
	return rows.length === unique.length
}
