import { type Grant, loadCapabilityGrants } from '@mandat/api'
import type { Database, Transaction } from '@maskin/db'
import {
	type AgentGrantAccess,
	type GroupLevels,
	type IntegrationDefaultAccess,
	type IntegrationProviderMode,
	actors,
	agentChatGrants,
	agentGrants,
	integrations,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { levelFromGrants } from '../mandates/grants-as-rules'
import { readsGrants } from '../mandates/moved-marker'
import { isSessionInPilot } from '../session-flow'
import { isGatedRow } from './custom-mcp'
import { OAUTH_APP_MODE } from './oauth-app'
import { effectiveGroupLevels, groupOfTool, groupsOf, providerHasGroups } from './tool-groups'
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
 * What decides an agent's level on one integration, apart from which tool is called: the saved
 * level (the agent's own row, else the integration's default), the levels a person set for action
 * groups in that same row, whether an Allow for this chat is live, and whether the calling session
 * runs under a flow in pilot (set only when a send is judged).
 */
export interface LevelInputs {
	provider: string
	keychain: boolean
	saved: AgentAccess
	/**
	 * What a person set for named groups of actions (LinkedIn posts, Slack deletes): group key to
	 * level, from the same row as `saved`. Empty when none is set, on a saved key or login, and at a
	 * saved level of none (that switches everything off, groups ignored).
	 */
	groups: GroupLevels
	chatAllowed: boolean
	inPilot: boolean
}

/**
 * The one function that gives an agent's effective level for one tool of one integration: the
 * level of the tool's group if the row sets that group, else its saved level lifted by an Allow
 * for this chat, with a send capped at Draft when the session runs under a flow in pilot. Every
 * gate and screen reads this, so they cannot disagree.
 *
 * `tool` is the tool's name as the provider lists it, or null for the integration as a whole (the
 * level a screen shows, or the check that the integration is usable at all). It is a required
 * argument so a caller has to say which it means. A tool in no group has the integration level.
 *
 * The lookup for a tool in a group: the saved level of that group (the agent's own row, else the
 * integration's default), else the group's built-in level if it has one, else the integration
 * level. A tool in no group has the integration level.
 *
 * A group may sit above or below the integration level, because a person chose it. An Allow for one
 * chat lifts the integration level and never a group a person set, so a person who blocked messages
 * stays blocked in an Allowed chat. The pilot cap applies on top of the group level: a send that
 * has a draft path (the saved draft a person approves) becomes Draft, a tool with none keeps its
 * level and waits through the pilot hold.
 */
export function effectiveLevel(inputs: LevelInputs, tool: string | null): AgentAccess {
	const group = tool ? groupOfTool(inputs.provider, tool) : undefined
	// Level none switches everything off, so the groups of a row saved at none are not read.
	const set =
		group && !inputs.keychain && inputs.saved !== 'none' ? inputs.groups[group.key] : undefined
	let level: AgentAccess
	if (set) {
		level = set
	} else {
		level = inputs.saved
		if (inputs.chatAllowed) {
			// An Allow for just this chat lifts the agent for that conversation (to Draft where the
			// provider has Draft, else to read_write). A saved key or login (on or off) lifts to on.
			level = inputs.keychain ? 'read_write' : liftForChat(level, inputs.provider)
		}
		// A group nobody set has its built-in level if it has one (Resend own address email: Draft).
		// It only caps, so Read and No access stay, and a chat Allow never lifts above it.
		if (group?.defaultLevel && !inputs.keychain && RANK[level] > RANK[group.defaultLevel]) {
			level = group.defaultLevel
		}
	}
	return capForPilotTool(level, inputs, group)
}

/**
 * The pilot cap on a send: Full becomes Draft when the session runs under a flow in pilot and the
 * tool has a draft path. A tool in a group has a draft path only if its group does; any other tool,
 * if its provider does. Never raises a level.
 */
function capForPilotTool(
	level: AgentAccess,
	inputs: { provider: string; keychain: boolean; inPilot: boolean },
	group: { draft: boolean } | undefined,
): AgentAccess {
	const hasDraftPath = group ? group.draft : providerHasDraft(inputs.provider)
	return inputs.inPilot && !inputs.keychain && level === 'read_write' && hasDraftPath
		? 'draft'
		: level
}

/**
 * An agent's levels on one integration, loaded once per request so a tool list of 140 tools does
 * not cost 140 queries. `forTool` is effectiveLevel for that agent and integration.
 */
export interface AgentLevels {
	provider: string
	forTool: (tool: string | null) => AgentAccess
}

/** Levels that are the same for every tool, for a caller with no integration row (and for tests). */
export const flatLevels = (level: AgentAccess, provider = ''): AgentLevels => ({
	provider,
	forTool: () => level,
})

/**
 * Loads what effectiveLevel needs for one agent on one integration. Null when the integration is
 * not in the workspace. A person resolves to read_write on an ordinary integration.
 */
export async function loadAgentLevels(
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
): Promise<AgentLevels | null> {
	const [row] = await db
		.select({
			provider: integrations.provider,
			providerMode: integrations.providerMode,
			defaultAgentAccess: integrations.defaultAgentAccess,
			defaultGroupLevels: integrations.defaultGroupLevels,
			actorType: actors.type,
			grant: agentGrants.access,
			grantGroupLevels: agentGrants.groupLevels,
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
	if (row.actorType === null) return flatLevels('none', row.provider)
	// A saved sign-in app is settings, not a tool: no grant, default or chat Allow can open it.
	if (row.providerMode === 'oauth_app') return flatLevels('none', row.provider)
	// A saved key or login needs an explicit grant for anyone. Other integrations let people through.
	if (row.actorType !== 'agent' && !isKeychainMode(row.providerMode)) {
		return flatLevels('read_write', row.provider)
	}
	const keychain = isKeychainMode(row.providerMode)
	// A workspace that has moved is answered from its grants, and the old level and group rows are
	// not read at all: the grants hold the agent's own rung per capability, its chat lifts and the
	// default row for an agent added later. Grants name agents only: a person's saved-key access
	// stays in the old row, which is frozen but still read.
	if (row.actorType === 'agent' && (await readsGrants(db, workspaceId))) {
		const grants = await loadCapabilityGrants(db, workspaceId)
		const context = { conversationId: opts.conversationId ?? null, now: new Date() }
		const inPilot =
			!!opts.forSendSessionId &&
			!keychain &&
			(providerHasDraft(row.provider) || providerHasGroups(row.provider))
				? await isSessionInPilot(db as Database, {
						workspaceId,
						agentId: actorId,
						sessionId: opts.forSendSessionId,
					})
				: false
		return {
			provider: row.provider,
			forTool: (tool) =>
				capForPilotTool(
					levelFromGrants({
						provider: row.provider,
						tool,
						agentId: actorId,
						keychain,
						integrationId,
						grants,
						context,
					}),
					{ provider: row.provider, keychain, inPilot },
					tool ? groupOfTool(row.provider, tool) : undefined,
				),
		}
	}
	const saved = effectiveAccess(row, row.grant)
	const groups = savedGroups(row, saved, keychain)
	// A saved key or login (on or off) is lifted from 'none' and its grant never ends on its own; a
	// connected integration is lifted from anything below the lift level and only while the grant
	// has an expiry that has not passed.
	let chatAllowed = false
	if (
		opts.conversationId &&
		(keychain ? saved === 'none' : liftForChat(saved, row.provider) !== saved)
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
		chatAllowed = !!chat
	}
	// Asked only for a send, and only where the cap can matter: a provider with Draft or with
	// groups. The cap itself is applied per tool in effectiveLevel.
	const inPilot =
		!!opts.forSendSessionId &&
		!keychain &&
		(providerHasDraft(row.provider) || providerHasGroups(row.provider))
			? await isSessionInPilot(db as Database, {
					workspaceId,
					agentId: actorId,
					sessionId: opts.forSendSessionId,
				})
			: false
	const inputs: LevelInputs = {
		provider: row.provider,
		keychain,
		saved,
		groups,
		chatAllowed,
		inPilot,
	}
	return { provider: row.provider, forTool: (tool) => effectiveLevel(inputs, tool) }
}

/**
 * The level of the integration as a whole for a saved level with no chat Allow and no pilot: what
 * the attach rule reads when it has no database row to load. Goes through effectiveLevel with no tool.
 */
export const savedIntegrationLevel = (provider: string, saved: AgentAccess): AgentAccess =>
	effectiveLevel(
		{ provider, keychain: false, saved, groups: {}, chatAllowed: false, inPilot: false },
		null,
	)

/**
 * The group levels that apply to this agent: its own row's, and for a group the row does not set,
 * the integration default's. An agent with no row of its own takes the default's throughout.
 *
 * The default is the policy for every agent, so a row that only set a level must not silently drop
 * it: a Send email group at Draft on the default once let an agent with a Full row send directly,
 * because an empty row was read as "every group follows Full". An agent that really should send
 * directly gets an explicit Full on its own row's group, which always wins.
 *
 * A default group level is inherited only where it sits at or below the agent's own level, so a
 * default Full never opens a Read or Draft agent. The agent's own group levels still sit above or
 * below its level, as a person chose them.
 *
 * Only for a connected integration (a saved key or login is on or off) and only at a saved level
 * that is on: none switches everything off, so an Allow that lifts a level from none brings back no
 * group. Keys the code does not know are dropped.
 */
function savedGroups(
	row: {
		provider: string
		grant: AgentGrantAccess | null
		grantGroupLevels: GroupLevels | null
		defaultGroupLevels: GroupLevels | null
	},
	saved: AgentAccess,
	keychain: boolean,
): GroupLevels {
	if (keychain || saved === 'none') return {}
	const fromDefault = effectiveGroupLevels(row.provider, row.defaultGroupLevels)
	// No row of its own: the default decides the level and every group.
	if (!row.grant) return fromDefault
	const own = effectiveGroupLevels(row.provider, row.grantGroupLevels)
	if (Object.keys(fromDefault).length === 0) return own
	const merged: GroupLevels = { ...own }
	for (const [key, level] of Object.entries(fromDefault)) {
		if (Object.hasOwn(own, key)) continue
		if (RANK[level] <= RANK[saved]) merged[key] = level
	}
	return merged
}

/**
 * The group levels an agent sees for one grant, for the access screens: the same answer the gate
 * reads (see savedGroups), so a screen cannot show Full for a group the gate holds at Draft.
 */
export function groupsForGrant(
	provider: string,
	access: AgentGrantAccess,
	grantGroupLevels: GroupLevels | null,
	defaultGroupLevels: GroupLevels | null,
): GroupLevels {
	return savedGroups(
		{ provider, grant: access, grantGroupLevels, defaultGroupLevels },
		access,
		false,
	)
}

/** effectiveLevel for one tool, loaded in one go. For a caller that judges a single tool. */
export async function resolveEffectiveLevel(
	db: Database | Transaction,
	workspaceId: string,
	integrationId: string,
	actorId: string,
	tool: string | null,
	opts: Parameters<typeof loadAgentLevels>[4] = {},
): Promise<AgentAccess | null> {
	const levels = await loadAgentLevels(db, workspaceId, integrationId, actorId, opts)
	return levels ? levels.forTool(tool) : null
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
	/**
	 * The levels a person set for action groups of this provider (posts, messages), read the way
	 * loadAgentLevels reads them: none on a saved key or login and at a saved level of none, and
	 * never lifted by a chat Allow. A group not listed follows `access`. Judge a tool with effectiveLevel and these groups.
	 */
	groups: GroupLevels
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
 * `access` is the integration as a whole (effectiveLevel with no tool): the server attaches when the
 * agent may use it at all. Session launch uses it to attach, and every screen and tool that says "attached" uses it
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
			defaultGroupLevels: integrations.defaultGroupLevels,
			status: integrations.status,
			createdBy: integrations.createdBy,
			config: integrations.config,
			grant: agentGrants.access,
			grantGroupLevels: agentGrants.groupLevels,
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
	// A workspace that has moved is answered from its grants: the level of the integration as a whole
	// and of each group come from the agent's grants, and the old rows are not read for them.
	const fromGrants = await grantsFor(db, workspaceId, actorId)
	const list = rows.map((r) => {
		const keychain = isKeychainMode(r.providerMode)
		// Same rule as loadAgentLevels: a Keychain grant has no end, any other needs a future expiry.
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
		const groups = savedGroups(r, base, keychain)
		return {
			integrationId: r.integrationId,
			provider: r.provider,
			providerMode: r.providerMode,
			displayName: r.displayName,
			// The integration as a whole (tool null): what the access list and the attach rule read.
			access: effectiveLevel(
				{
					provider: r.provider,
					keychain,
					saved: base,
					groups,
					chatAllowed: viaChat,
					inPilot: false,
				},
				null,
			),
			groups,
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
	if (!fromGrants) return list
	return list.map((item) => {
		const levelOf = (tool: string | null) =>
			levelFromGrants({
				provider: item.provider,
				tool,
				agentId: actorId,
				keychain: isKeychainMode(item.providerMode),
				integrationId: item.integrationId,
				grants: fromGrants.grants,
				context: { conversationId: opts.conversationId ?? null, now: new Date() },
			})
		const access = levelOf(null)
		const groups: GroupLevels = {}
		if (!isKeychainMode(item.providerMode) && access !== 'none') {
			for (const group of groupsOf(item.provider)) {
				const level = levelOf(group.tools[0] ?? null)
				if (level !== access) groups[group.key] = level === 'none' ? 'read' : level
			}
		}
		return { ...item, access, groups }
	})
}

/** The agent's grants when its workspace has moved, else null. Only an agent is answered from grants. */
async function grantsFor(
	db: Database | Transaction,
	workspaceId: string,
	actorId: string,
): Promise<{ grants: Grant[] } | null> {
	if (!(await readsGrants(db, workspaceId))) return null
	const [actor] = await db
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, actorId))
		.limit(1)
	if (actor?.type !== 'agent') return null
	return { grants: await loadCapabilityGrants(db, workspaceId) }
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
