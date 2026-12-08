import type { Database } from '@maskin/db'
import {
	AGENT_ACCESS_EFFECT,
	AGENT_ACCESS_LABELS,
	isPilotHeldIntegrationTool,
} from '@maskin/shared'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { recordEvent } from '../events/record-event'
import { logger } from '../logger'
import { loadMandateRows } from '../mandates/rows'
import { decideToolCallByRules } from '../mandates/tool-call'
import { wordDecision } from '../mandates/wording'
import { checkPilotHold, holdOutsideFlow } from '../pilot-hold'
import { type AgentAccess, canRead, canWrite, resolveAgentAccess } from './agent-access'
import { type ToolKind, classifyTool } from './tool-kinds'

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
	access: AgentAccess
	/**
	 * The calling session, from X-Maskin-Session-Id. With it, a write tool waits for a person when
	 * the session runs under a flow in pilot. Without it (a person chatting) nothing is held.
	 */
	sessionId?: string
}

/** The level as the UI names it ("Read", "Read & write"), so a refusal matches what the person sees. */
const levelName = (access: AgentAccess) => AGENT_ACCESS_LABELS[access]

export function allows(access: AgentAccess, kind: ToolKind): boolean {
	return kind === 'read' ? canRead(access) : canWrite(access)
}

/** What the agent is told when a call is refused. Plain words, no ids, says what to do next. */
export function accessDeniedMessage(input: {
	providerLabel: string
	toolName: string
	kind: ToolKind
	access: AgentAccess
}): string {
	const { providerLabel, toolName, kind, access } = input
	const need = kind === 'read' ? 'read' : 'write'
	const have =
		access === 'none'
			? `You have no access to ${providerLabel}.`
			: `Your access to ${providerLabel} is "${levelName(access)}" (${AGENT_ACCESS_EFFECT[access]}).`
	return [
		`Access denied: ${toolName} needs ${need} access to ${providerLabel}. ${have}`,
		'This is a permission set by a person, not an outage, so do not retry the same call. It is not the end of the task: ask for the access.',
		`If a person is in this chat, call request_integration_access for ${providerLabel} with level "${need === 'read' ? 'read' : 'read_write'}" and end your turn; you are restarted if they allow it. Otherwise say in your reply that this agent needs ${need} access to ${providerLabel}; a workspace admin can grant it under Settings → Integrations.`,
	].join(' ')
}

/** The note added to a tool's description when this agent cannot use it. */
export function unavailableNote(
	providerLabel: string,
	kind: ToolKind,
	access: AgentAccess,
): string {
	const need = kind === 'read' ? 'read' : 'write'
	return access === 'none'
		? `[Unavailable: you have no access to ${providerLabel}.]`
		: `[Unavailable: needs ${need} access to ${providerLabel}; your access is "${levelName(access)}".]`
}

async function recordDenial(cfg: ToolGateConfig, toolName: string, kind: ToolKind): Promise<void> {
	try {
		await recordEvent(cfg.db, {
			workspaceId: cfg.workspaceId,
			actorId: cfg.actorId,
			action: 'agent_access_denied',
			entityType: 'integration',
			entityId: cfg.integrationId,
			// A tool this server registered is a real one: the access card may name it.
			data: { provider: cfg.provider, tool: toolName, kind, access: cfg.access, tool_listed: true },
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
	'db' | 'workspaceId' | 'actorId' | 'integrationId' | 'provider' | 'providerLabel' | 'access'
>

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
		const ok = allows(cfg.access, kind)
		const description = typeof config.description === 'string' ? config.description : ''
		const nextConfig = {
			...config,
			// Clients use this to separate reads from actions; ours is the authority.
			annotations: { ...annotations, readOnlyHint: kind === 'read' },
			description: ok
				? description
				: `${unavailableNote(cfg.providerLabel, kind, cfg.access)} ${description}`.trim(),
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
				if (ruleChecked) {
					const stopped = await ruleStopText(cfg, { sessionId, tool, name, args, annotations })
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
			await recordDenial(cfg, name, kind)
			return {
				isError: true,
				content: [
					{
						type: 'text' as const,
						text: accessDeniedMessage({
							providerLabel: cfg.providerLabel,
							toolName: name,
							kind,
							access: cfg.access,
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
	const access =
		(await resolveAgentAccess(db, input.workspaceId, integrationId, input.actorId, {
			conversationId: input.conversationId,
		})) ?? 'none'
	return (server) =>
		gateMcpServer(server, {
			db,
			workspaceId: input.workspaceId,
			actorId: input.actorId,
			integrationId,
			provider: input.provider,
			providerLabel: input.providerLabel,
			access,
			sessionId: input.sessionId,
		})
}
