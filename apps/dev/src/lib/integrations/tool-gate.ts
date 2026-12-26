import type { Database } from '@maskin/db'
import { AGENT_ACCESS_EFFECT, isPilotHeldIntegrationTool } from '@maskin/shared'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { trackIntegrationToolCalled } from '../analytics/integration-events'
import { recordEvent } from '../events/record-event'
import { logger } from '../logger'
import { loadMandateRows } from '../mandates/rows'
import { decideToolCallByRules } from '../mandates/tool-call'
import { wordDecision } from '../mandates/wording'
import { checkPilotHold, holdOutsideFlow } from '../pilot-hold'
import { RehearsalCapped, RehearsalUnavailable, rehearseTool } from '../rehearsal/capture'
import { type AgentAccess, type AgentLevels, flatLevels, loadAgentLevels } from './agent-access'
import { groupOfTool } from './tool-groups'
import { type ToolKind, type ToolLevel, classifyLevel, classifyTool } from './tool-kinds'

/**
 * Enforces agent access on an integration's tools.
 *
 * The same decision is made in two places so an agent hears about it twice: the tool's
 * description says it is unavailable (so a model that reads tools/list does not reach
 * for it), and a call that goes through anyway is refused with a message that says why
 * and what to do. Without the second, a refused agent sees a bare error and concludes
 * the integration is broken.
 */
export interface ToolGateConfig {
	db: Database
	workspaceId: string
	actorId: string
	integrationId: string
	provider: string
	/** Name a person recognises: "Slack", "LinkedIn". */
	providerLabel: string
	/** The agent's level per tool: gateMcpServer asks it for each tool it registers. */
	levels: AgentLevels
	/**
	 * The calling session, from X-Maskin-Session-Id. With it, a write tool waits for a person when
	 * the session runs under a flow in pilot. Without it (a person chatting) nothing is held.
	 */
	sessionId?: string
}

/** The level as a refusal names it. read_write is Full: it sends, posts, books and deletes. */
const LEVEL_NAME: Record<AgentAccess, string> = {
	none: 'No access',
	read: 'Read',
	draft: 'Draft',
	read_write: 'Full',
}
const levelName = (access: AgentAccess) => LEVEL_NAME[access]

/** What a tool needs, in the words of a refusal: "needs Full access". */
const NEED_NAME: Record<ToolLevel, string> = { read: 'Read', draft: 'Draft', full: 'Full' }

const ACCESS_RANK: Record<AgentAccess, number> = { none: 0, read: 1, draft: 2, read_write: 3 }
const NEED_RANK: Record<ToolLevel, number> = { read: 1, draft: 2, full: 3 }

/** The level a tool needs. A kind of 'write' (not a read) means full: the old two-way split. */
export function toolLevelOf(need: ToolKind | ToolLevel): ToolLevel {
	return need === 'write' ? 'full' : need
}

/** Whether an agent's level covers a tool: none, read, draft and full each allow the tools at or below their own. */
export function allows(access: AgentAccess, need: ToolKind | ToolLevel): boolean {
	return ACCESS_RANK[access] >= NEED_RANK[toolLevelOf(need)]
}

/** The access level of an agent as the denied-call event records it: none, read, draft or full. */
export function accessLevelForEvent(access: AgentAccess): 'none' | 'read' | 'draft' | 'full' {
	return access === 'read_write' ? 'full' : access
}

/** Error code of a refusal because the agent's level is too low. */
export const ACCESS_LEVEL_DENIED = 'ACCESS_LEVEL'

/** The action group a tool is in, as a refusal names it: LinkedIn posts, Slack deletes. */
export interface RefusedGroup {
	key: string
	label: string
}

/** The group of a provider's tool, or undefined when the tool follows the integration level. */
export function refusedGroupOf(provider: string, toolName: string): RefusedGroup | undefined {
	const group = groupOfTool(provider, toolName)
	return group ? { key: group.key, label: group.label } : undefined
}

/** What the refusal calls the thing it refused: "LinkedIn", or "LinkedIn posts" for a tool in a group. */
const subjectOf = (providerLabel: string, group?: RefusedGroup) =>
	group ? `${providerLabel} ${group.label.toLowerCase()}` : providerLabel

/** What the agent is told when a call is refused. Plain words, no ids, says what to do next. */
export function accessDeniedMessage(input: {
	providerLabel: string
	toolName: string
	/** What the tool needs. A kind of 'write' counts as full. */
	kind: ToolKind | ToolLevel
	access: AgentAccess
	/** The action group of the tool, when it is in one: the refusal then names the group. */
	group?: RefusedGroup
}): string {
	const { providerLabel, toolName, access, group } = input
	const level = toolLevelOf(input.kind)
	const need = NEED_NAME[level]
	const subject = subjectOf(providerLabel, group)
	const have =
		access === 'none'
			? `You have no access to ${providerLabel}.`
			: `Your access to ${subject} is "${levelName(access)}" (${AGENT_ACCESS_EFFECT[access]}).`
	const levelValue = level === 'full' ? 'read_write' : level
	// For a tool in a group, ask for that group at the level it needs and the rest at the lowest level.
	const ask = group
		? `level "read" and groups { "${group.key}": "${levelValue}" }`
		: `level "${levelValue}"`
	return [
		`Access denied: ${toolName} needs ${need} access to ${subject}. ${have}`,
		'This is a permission set by a person, not an outage, so do not retry the same call. It is not the end of the task: ask for the access.',
		`If a person is in this chat, call request_integration_access for ${providerLabel} with ${ask} and end your turn; you are restarted if they allow it. Otherwise say in your reply that this agent needs ${need} access to ${subject}; a workspace admin can grant it under Settings → Integrations.`,
	].join(' ')
}

/** The note added to a tool's description when this agent cannot use it. */
export function unavailableNote(
	providerLabel: string,
	kind: ToolKind | ToolLevel,
	access: AgentAccess,
	group?: RefusedGroup,
): string {
	const need = NEED_NAME[toolLevelOf(kind)]
	const subject = subjectOf(providerLabel, group)
	return access === 'none'
		? `[Unavailable: you have no access to ${providerLabel}.]`
		: `[Unavailable: needs ${need} access to ${subject}; your access is "${levelName(access)}".]`
}

async function recordDenial(
	cfg: ToolGateConfig,
	toolName: string,
	kind: ToolKind,
	level: ToolLevel,
	access: AgentAccess,
): Promise<void> {
	// One usage event per refusal, with the refusal as the error code and the agent's level. No text.
	void trackIntegrationToolCalled({
		provider: cfg.provider,
		tool: toolName,
		outcome: 'denied',
		errorCode: ACCESS_LEVEL_DENIED,
		actorId: cfg.actorId,
		sessionId: null,
		workspaceId: cfg.workspaceId,
		accessLevel: accessLevelForEvent(access),
		integrationId: cfg.integrationId,
	})
	try {
		await recordEvent(cfg.db, {
			workspaceId: cfg.workspaceId,
			actorId: cfg.actorId,
			action: 'agent_access_denied',
			entityType: 'integration',
			entityId: cfg.integrationId,
			// A tool this server registered is a real one: the access card may name it.
			data: {
				provider: cfg.provider,
				tool: toolName,
				kind,
				level,
				access,
				tool_listed: true,
			},
		})
	} catch (err) {
		// The refusal matters more than its log line.
		logger.warn('Could not record a denied integration tool call', {
			workspaceId: cfg.workspaceId,
			integrationId: cfg.integrationId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}

/** What the rule check needs to know about the integration a call goes through. */
export type RuleScope = Pick<
	ToolGateConfig,
	'db' | 'workspaceId' | 'actorId' | 'integrationId' | 'provider' | 'providerLabel'
> & {
	/** The agent's level for the tool being called (its group level where a person set one). */
	access: AgentAccess
}

/**
 * The mandate rules for one write call, shared by the hosted tools (here), the gateway and the
 * proxy for added public servers (routes/integrations-gateway.ts). Returns the text to give the
 * agent when the call must not go on, or null when it may. A rule that asks holds the call on a
 * card with its arguments, in a flow or not.
 * With no rows and no group map for the provider the answer is Allow, except where a hard floor
 * applies (a finance write, an access change): those ask with no row at all.
 * Not being able to read the rules holds the call: a rule that cannot be read must not be skipped.
 */
export async function ruleStopText(
	scope: RuleScope,
	call: {
		sessionId: string
		tool: string
		name: string
		args: unknown
		annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
		/** What was checked before asking, shown on the card (a Dinero booking's checks). */
		checkLines?: readonly string[]
	},
): Promise<string | null> {
	try {
		const rows = await loadMandateRows(scope.db, scope.workspaceId)
		const decision = decideToolCallByRules({
			provider: scope.provider,
			toolName: call.name,
			args: call.args,
			annotations: call.annotations,
			access: scope.access,
			agentId: scope.actorId,
			rows,
			approvalPath: true,
		})
		if (decision.outcome === 'allow') return null
		const wording = wordDecision(decision, `${scope.providerLabel} tools`)
		if (decision.outcome === 'refuse') return wording.text
		// ask, and check until the check exists: a person decides on the exact call.
		const hold = await holdOutsideFlow(scope.db, {
			workspaceId: scope.workspaceId,
			agentId: scope.actorId,
			sessionId: call.sessionId,
			tool: call.tool,
			args: call.args,
			checkLines: call.checkLines,
		})
		return hold.held ? `${hold.message} ${wording.cause} ${wording.changedBy}` : null
	} catch (err) {
		logger.error('Could not read the mandate rules, holding the call', {
			workspaceId: scope.workspaceId,
			integrationId: scope.integrationId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return 'This call was held because the rules for it could not be read just now. Nothing was done. Try again shortly.'
	}
}

/**
 * Wraps `server.registerTool` so every tool registered afterwards is gated. Call it
 * immediately after `new McpServer(...)` and before any tool is registered.
 */
export function gateMcpServer(server: McpServer, cfg: ToolGateConfig): void {
	const register = server.registerTool.bind(server) as (
		name: string,
		config: Record<string, unknown>,
		cb: (...args: unknown[]) => unknown,
	) => unknown

	const gated = (
		name: string,
		config: Record<string, unknown>,
		cb: (...args: unknown[]) => unknown,
	) => {
		const annotations = (config.annotations ?? undefined) as
			| { readOnlyHint?: boolean; destructiveHint?: boolean }
			| undefined
		const kind = classifyTool(cfg.provider, name, annotations)
		const level = classifyLevel(cfg.provider, name, annotations)
		// The level for this tool: where a group level a person set for it would count.
		const access = cfg.levels.forTool(name)
		const ok = allows(access, level)
		const group = refusedGroupOf(cfg.provider, name)
		const description = typeof config.description === 'string' ? config.description : ''
		const nextConfig = {
			...config,
			// Clients use this to separate reads from actions; ours is the authority.
			annotations: { ...annotations, readOnlyHint: kind === 'read' },
			description: ok
				? description
				: `${unavailableNote(cfg.providerLabel, level, access, group)} ${description}`.trim(),
		}
		if (ok) {
			// A write through an outside integration waits in pilot, unless it has its own hold
			// (Slack, LinkedIn). Asked on every call, so a flow moved out of pilot applies at once.
			// Separately, a write asks or is refused when a mandate rule or an unplaced tool says so.
			// Both need a session: a person chatting has no session and nothing is held.
			const sessionId = cfg.sessionId
			const pilotHeld = !!sessionId && isPilotHeldIntegrationTool(cfg.provider, kind)
			const ruleChecked = !!sessionId && kind === 'write'
			if (!sessionId || (!pilotHeld && !ruleChecked)) {
				return register(name, nextConfig, cb)
			}
			return register(name, nextConfig, async (...cbArgs: unknown[]) => {
				// A tool with no input schema is called with only the request extras.
				const args = config.inputSchema ? cbArgs[0] : undefined
				const tool = `${cfg.provider}__${name}`
				// A flow set to rehearse captures this write instead of running it, before any card
				// would be posted. Fail closed: a cap or a capture that cannot be written refuses.
				if (kind === 'write' && sessionId) {
					try {
						const rehearsal = await rehearseTool(cfg.db, {
							workspaceId: cfg.workspaceId,
							agentId: cfg.actorId,
							sessionId,
							provider: cfg.provider,
							providerLabel: cfg.providerLabel,
							toolName: name,
							args,
							access,
							annotations,
						})
						if (rehearsal.recorded) {
							return { content: [{ type: 'text' as const, text: rehearsal.message }] }
						}
					} catch (err) {
						if (err instanceof RehearsalCapped || err instanceof RehearsalUnavailable) {
							return { isError: true, content: [{ type: 'text' as const, text: err.message }] }
						}
						throw err
					}
				}
				if (ruleChecked) {
					const stopped = await ruleStopText(
						{ ...cfg, access },
						{ sessionId, tool, name, args, annotations },
					)
					if (stopped) return { isError: true, content: [{ type: 'text' as const, text: stopped }] }
				}
				if (pilotHeld) {
					const hold = await checkPilotHold(cfg.db, {
						workspaceId: cfg.workspaceId,
						agentId: cfg.actorId,
						sessionId,
						tool,
						args,
					})
					if (hold.held) {
						return { isError: true, content: [{ type: 'text' as const, text: hold.message }] }
					}
				}
				return cb(...cbArgs)
			})
		}
		return register(name, nextConfig, async () => {
			await recordDenial(cfg, name, kind, level, access)
			return {
				isError: true,
				content: [
					{
						type: 'text' as const,
						text: accessDeniedMessage({
							providerLabel: cfg.providerLabel,
							toolName: name,
							kind: level,
							access,
							group,
						}),
					},
				],
			}
		})
	}
	server.registerTool = gated as unknown as McpServer['registerTool']
}

/**
 * Resolves the caller's access once per request and returns the function a server
 * factory calls right after `new McpServer(...)`. With no integration row there is
 * nothing to gate: the tools already fail with their own "not connected" error.
 */
export async function toolGateFor(
	db: Database,
	input: {
		workspaceId: string
		actorId: string
		integrationId: string | null
		provider: string
		providerLabel: string
		/** The chat the call comes from (resolveCallerChat), so an Allow for this chat counts. */
		conversationId?: string | null
		sessionId?: string
	},
): Promise<(server: McpServer) => void> {
	if (!input.integrationId) return () => {}
	const integrationId = input.integrationId
	// An integration this workspace does not have resolves to null: treat as no access.
	const levels =
		(await loadAgentLevels(db, input.workspaceId, integrationId, input.actorId, {
			conversationId: input.conversationId,
		})) ?? flatLevels('none', input.provider)
	return (server) =>
		gateMcpServer(server, {
			db,
			workspaceId: input.workspaceId,
			actorId: input.actorId,
			integrationId,
			provider: input.provider,
			providerLabel: input.providerLabel,
			levels,
			sessionId: input.sessionId,
		})
}
