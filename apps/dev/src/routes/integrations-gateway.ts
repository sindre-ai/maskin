import type { Database } from '@maskin/db'
import { integrations } from '@maskin/db/schema'
import { and, asc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { trackIntegrationToolCalled } from '../lib/analytics/integration-events'
import { countReceiptDraft, receiptDraftConnector } from '../lib/analytics/receipt-events'
import { createApiError } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { heldToolCallMessage, holdToolCall, isDelayedToolCall } from '../lib/held-sends/tool-call'
import { type AgentLevels, flatLevels, loadAgentLevels } from '../lib/integrations/agent-access'
import { resolveCallerChat } from '../lib/integrations/chat-lift'
import { placedToolLevel } from '../lib/integrations/custom-mcp'
import {
	CustomerValueError,
	fillCustomerValue,
	hasCustomerValueToken,
} from '../lib/integrations/customer-value'
import { checkGoogleToken } from '../lib/integrations/google-token-check'
import {
	GATEWAY_BODY_LIMIT_BYTES,
	GATEWAY_PROVIDERS,
	RESEND_SEND_TOOLS,
	annotateToolsList,
	buildUpstreamHeaders,
	decideToolCall,
	denialResult,
	parseJsonRpc,
	parseSseData,
	pausedToolRefusal,
	recordedResult,
	resendSendRefusal,
	toSse,
	toolsCallName,
	withReadOnlyHeaders,
} from '../lib/integrations/mcp-gateway'
import { loadOAuthApp } from '../lib/integrations/oauth-app'
import { TokenManager } from '../lib/integrations/oauth/token-manager'
import {
	PROVIDER_PAUSED_DENIED,
	judgeAgainstBaseline,
	providerBaselineOf,
	providerPausedMessage,
	reportProviderToolChange,
} from '../lib/integrations/provider-tool-baselines'
import {
	dineroCallRefusal,
	isDineroLoggedTool,
	recordDineroAction,
} from '../lib/integrations/providers/dinero/action-log'
import { prepareBookingForGateway } from '../lib/integrations/providers/dinero/booking-read'
import {
	DINERO_BRIDGE_TOOLS,
	callDineroBridge,
	isDineroBridgeTool,
} from '../lib/integrations/providers/dinero/bridge'
import {
	DINERO_LOCKED_MESSAGE,
	isDineroPeriodLocked,
} from '../lib/integrations/providers/dinero/review'
import {
	DINERO_APP_TOOLS,
	answerDineroAppTool,
	isDineroAppTool,
} from '../lib/integrations/providers/dinero/vat-check-tool'
import { assertPublicHost } from '../lib/integrations/public-host'
import { getProvider } from '../lib/integrations/registry'
import type { ToolPin } from '../lib/integrations/tool-fingerprint'
import { ACCESS_LEVEL_DENIED, accessLevelForEvent } from '../lib/integrations/tool-gate'
import type { ToolAnnotationsLike, ToolLevel } from '../lib/integrations/tool-kinds'
import { liveToolDefinitions } from '../lib/integrations/tool-live'
import { getKmsProvider } from '../lib/keychain-kms'
import { logger } from '../lib/logger'
import { recordLevelRefusal, resolveToolAccess } from '../lib/mandates/resolve-tool'
import { recordToolEnding } from '../lib/mandates/tool-outcome'
import { RehearsalCapped, RehearsalUnavailable, rehearseTool } from '../lib/rehearsal/capture'
import { decideSend, pilotIsReason } from '../lib/send-gate'
import { callingSessionId } from '../lib/session-flow'
import type { IntegrationConfig } from '../lib/types'
import { isWorkspaceWriter } from '../lib/workspace-auth'

/**
 * Gateway to a provider's hosted MCP server: `/api/integrations/:provider/gateway`.
 *
 * The agent talks to Maskin with its own API key. Maskin holds the provider token,
 * decides what the agent may call, and forwards the rest. The upstream URL comes only
 * from the provider's config, never from the request, so the route cannot be pointed at
 * another host.
 *
 * What it does to each message:
 *  - tools/call: classified read or write against the agent's access. A refused call is
 *    answered here as a failed tool result and never reaches the provider.
 *  - tools/list: forwarded, then every tool is marked read-only or not and one the agent
 *    cannot use says so in its description.
 *  - everything else (initialize, notifications, ping, resources, prompts, the SSE
 *    stream, session end): forwarded as is.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType?: string
		apiKeySessionId?: string | null
		maskinSessionId?: string
	}
}

const app = new Hono<Env>()

const UPSTREAM_TIMEOUT_MS = 60_000
const FORWARDED_REQUEST_HEADERS = [
	'accept',
	'content-type',
	'mcp-session-id',
	'mcp-protocol-version',
	'last-event-id',
]
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'mcp-session-id', 'cache-control']

// What each server said about its own tools (readOnlyHint, destructiveHint), kept from the
// last tools/list so a later tools/call can be classified. Bounded; a miss falls back to the
// name rules, which fail closed.
const ANNOTATION_CACHE_MAX = 200
const annotationCache = new Map<string, Map<string, ToolAnnotationsLike>>()

function rememberAnnotations(key: string, annotations: Map<string, ToolAnnotationsLike>): void {
	if (annotations.size === 0) return
	if (annotationCache.size >= ANNOTATION_CACHE_MAX && !annotationCache.has(key)) {
		const oldest = annotationCache.keys().next().value
		if (oldest !== undefined) annotationCache.delete(oldest)
	}
	annotationCache.set(key, annotations)
}

// The tool names each server listed last, so a refused call can say whether the name is one the
// provider really has (an agent can send any name in tools/call). Bounded the same way.
const toolNameCache = new Map<string, Set<string>>()

function rememberToolNames(key: string, names: Set<string>): void {
	if (names.size === 0) return
	if (toolNameCache.size >= ANNOTATION_CACHE_MAX && !toolNameCache.has(key)) {
		const oldest = toolNameCache.keys().next().value
		if (oldest !== undefined) toolNameCache.delete(oldest)
	}
	toolNameCache.set(key, names)
}

/** Refusal codes a route sets when it refuses for its own reason (the gate's own are in tool-gate and mcp-gateway). */
const SEND_NEEDS_APPROVAL_DENIED = 'SEND_NEEDS_APPROVAL'
const DINERO_BOOKING_DENIED = 'DINERO_BOOKING'
const DINERO_PERIOD_LOCKED_DENIED = 'DINERO_PERIOD_LOCKED'

/** Test seam. */
export function clearGatewayAnnotationCache(): void {
	annotationCache.clear()
	toolNameCache.clear()
}

function jsonRpcError(status: 400 | 403 | 404 | 413 | 502, code: number, message: string) {
	return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }), {
		status,
		headers: { 'content-type': 'application/json' },
	})
}

async function handle(c: import('hono').Context<Env>): Promise<Response> {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const provider = c.req.param('provider') ?? ''
	// Set when the agent was given one specific connection of a provider (a second Gmail account).
	const integrationId = c.req.param('integrationId')
	const workspaceId = c.req.header('x-workspace-id')

	if (!GATEWAY_PROVIDERS.has(provider)) {
		return c.json(createApiError('NOT_FOUND', 'No gateway for this provider'), 404)
	}
	if (!workspaceId) {
		return c.json(createApiError('BAD_REQUEST', 'Missing X-Workspace-Id header'), 400)
	}
	if (!(await isWorkspaceWriter(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'Actor is not a member of this workspace'), 403)
	}

	const resolved = getProvider(provider)
	const server = resolved.config.mcp?.server as
		| { type?: string; url?: string; headers?: Record<string, string> }
		| undefined
	const envKey = resolved.config.mcp?.envKey
	if (!server?.url || server.type !== 'http' || !envKey || server.url.startsWith('$')) {
		return c.json(createApiError('NOT_FOUND', 'No hosted MCP server for this provider'), 404)
	}
	const label = resolved.config.displayName

	if (integrationId !== undefined && !z.string().uuid().safeParse(integrationId).success) {
		return jsonRpcError(404, -32001, `${label} is not connected to this workspace.`)
	}
	// Without an id, the oldest active connection: the same rule as lookup.ts, so a workspace
	// with two accounts never answers from whichever row the database returns first.
	const [integration] = await db
		.select({
			id: integrations.id,
			config: integrations.config,
			externalId: integrations.externalId,
		})
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, provider),
				eq(integrations.providerMode, 'registered'),
				eq(integrations.status, 'active'),
				...(integrationId ? [eq(integrations.id, integrationId)] : []),
			),
		)
		.orderBy(asc(integrations.createdAt), asc(integrations.id))
		.limit(1)
	if (!integration) {
		return jsonRpcError(404, -32001, `${label} is not connected to this workspace.`)
	}
	if ((integration.config as IntegrationConfig | null)?.expose_to_agent_sessions === false) {
		return jsonRpcError(403, -32001, `${label} is switched off for agent sessions.`)
	}

	// A tool at a per-customer address: the server URL carries a place for the workspace's saved
	// value. It is checked again here, so a stored value that no longer passes is never called.
	let upstreamUrl = server.url
	if (resolved.config.auth.type === 'oauth2') {
		try {
			const app = resolved.config.auth.config.customerValue
				? await loadOAuthApp(db, getKmsProvider(), workspaceId, provider)
				: null
			upstreamUrl = fillCustomerValue(
				server.url,
				resolved.config.auth.config.customerValue,
				app?.value,
			)
			// Looked up on every call: a name that now points inside our network is never called.
			if (hasCustomerValueToken(server.url)) await assertPublicHost(new URL(upstreamUrl).hostname)
		} catch (err) {
			if (!(err instanceof CustomerValueError)) throw err
			return jsonRpcError(
				400,
				-32001,
				`${label} cannot be called: ${err.message} Check it under Settings → Integrations.`,
			)
		}
	}

	// The chat the call comes from, so an Allow in this chat counts. Unchecked header: no lift.
	const chat = await resolveCallerChat(db, c.req.header('x-maskin-session-id'), {
		workspaceId,
		actorId,
	})
	const levels =
		(await loadAgentLevels(db, workspaceId, integration.id, actorId, {
			conversationId: chat?.conversationId ?? null,
		})) ?? flatLevels('none', provider)

	return proxyMcp(c, {
		workspaceId,
		actorId,
		provider,
		label,
		integrationId: integration.id,
		levels,
		// The id is part of the key: two accounts of one provider list the same tool names.
		cacheKey: `${workspaceId}:${provider}:${integration.id}`,
		// Named in the tool descriptions only when the agent picked one connection by id.
		account: integrationId ? (integration.externalId ?? undefined) : undefined,
		upstreamUrl,
		upstreamHeaders: async () => {
			let token: string
			try {
				token = await new TokenManager().getValidToken(db, integration.id, resolved)
			} catch (err) {
				logger.warn('Gateway could not load the provider token', {
					workspaceId,
					integrationId: integration.id,
					provider,
					error: err instanceof Error ? err.name : 'unknown',
				})
				throw new GatewayUpstreamError(
					`${label} needs to be reconnected. Ask a workspace admin to reconnect it under Settings → Integrations.`,
				)
			}
			return withReadOnlyHeaders(
				buildUpstreamHeaders(server.headers, envKey, token),
				resolved.config.mcp?.readOnlyHeaders,
				// The whole integration (no tool): the vendor's read-only switch is one setting for all
				// its tools, so it is on unless the agent may write.
				levels.forTool(null),
			)
		},
	})
}

/** What the proxy needs to know about one upstream MCP server and the agent calling it. */
export interface ProxyContext {
	workspaceId: string
	actorId: string
	/** Classifies tools (a provider name, or custom-mcp) and names the denied-call event. */
	provider: string
	label: string
	integrationId: string
	/** The agent's level per tool (effectiveLevel): each call and each listed tool is judged at its own. */
	levels: AgentLevels
	/** Remembers each server's own tool annotations between a tools/list and a later call. */
	cacheKey: string
	/** The account behind this server (an email address), named in each tool description. Optional. */
	account?: string
	upstreamUrl: string
	/** A custom server's fixed list of allowed tools: any other tool is refused and left out of tools/list. */
	allowedTools?: readonly string[]
	/** A custom server's tool levels: only the named tools are placed, any other tool is Full. */
	toolLevels?: Readonly<Record<string, ToolLevel>>
	/**
	 * A custom server's stored trust (pins and marks). A tool whose text no longer matches its pin,
	 * a new tool on a trusted server and a flagged tool are marked unavailable in the list and
	 * refused on a call, at every access level.
	 */
	toolTrust?: NonNullable<Parameters<typeof annotateToolsList>[1]['toolTrust']>
	/**
	 * A fresh look at what the server lists now, so a call is judged on its current text even when
	 * the agent never listed tools first. Null when it could not be read.
	 */
	liveTools?: () => Promise<{ changed: string[]; added: string[] } | null>
	/** Told what a listing or a call found, so the marks and the card can be kept. A failure here never breaks the call. */
	onJudged?: (found: {
		changed: string[]
		added: string[]
		upgrades: Record<string, ToolPin>
		seen: Record<string, ToolPin>
	}) => Promise<unknown>
	/** The headers that sign in upstream. Throws GatewayUpstreamError when it cannot. */
	upstreamHeaders: () => Promise<Record<string, string>>
}

export class GatewayUpstreamError extends Error {}

/**
 * Judges and forwards one MCP message to the upstream server: refuses a tool call the
 * agent's access does not allow, marks each tool read or write in tools/list, and passes
 * everything else through. Shared by the provider gateway and the custom-server gateway.
 */
export async function proxyMcp(
	c: import('hono').Context<Env>,
	ctx: ProxyContext,
): Promise<Response> {
	const db = c.get('db')
	const { workspaceId, actorId, provider, label, levels, cacheKey } = ctx
	const integration = { id: ctx.integrationId }
	const server = { url: ctx.upstreamUrl }

	// Read the body once: it is both judged and forwarded.
	const method = c.req.method
	let bodyText: string | undefined
	let message: ReturnType<typeof parseJsonRpc> | undefined
	if (method === 'POST') {
		bodyText = await c.req.text()
		if (Buffer.byteLength(bodyText) > GATEWAY_BODY_LIMIT_BYTES) {
			return jsonRpcError(413, -32600, 'Request too large.')
		}
		message = parseJsonRpc(bodyText)
		if (!message.ok) {
			return jsonRpcError(
				400,
				-32600,
				message.reason === 'batch'
					? 'JSON-RPC batches are not supported here. Send one message per request.'
					: 'Invalid JSON-RPC request.',
			)
		}
	}

	const rpc = message?.ok ? message.message : undefined
	const toolName = rpc ? toolsCallName(rpc) : null
	// The level this call is judged and counted at: the one for this tool (null: not a tool call).
	const access = levels.forTool(toolName)
	// A repeated key is read one way here (the last wins) and could be read the other way
	// upstream. So what goes upstream is the re-serialized message that was judged, for every
	// provider and custom server.
	const forwardBody = rpc ? JSON.stringify(rpc) : bodyText
	let allowed = false
	// The decision the resolver filed this call under, so its ending can be written on it.
	let toolDecisionId: number | null = null

	if (toolName) {
		let decision = decideToolCall({
			provider,
			providerLabel: label,
			toolName,
			args: rpc?.params?.arguments,
			levels,
			annotations: annotationCache.get(cacheKey)?.get(toolName),
			allowedTools: ctx.allowedTools,
			toolLevels: ctx.toolLevels,
		})
		// A tool whose text a person has not approved as it stands is paused whatever the access
		// level, Full autonomy included: checked before the level is read.
		if (ctx.toolTrust) {
			const paused = await pausedToolRefusal(
				{ stored: ctx.toolTrust, live: ctx.liveTools },
				toolName,
			)
			if (paused)
				decision = { ...decision, allowed: false, code: paused.code, message: paused.message }
		}
		// A provider whose tool server is Google's has one baseline of our own. A tool whose text
		// differs from it is paused for everyone, at every access level, until we have read the change.
		// A listing that cannot be read lets the call through (it would fail upstream anyway).
		const baseline = ctx.toolTrust ? undefined : providerBaselineOf(provider)
		if (baseline && decision.allowed) {
			const listed = await liveToolDefinitions(`provider:${cacheKey}`, async () => ({
				url: ctx.upstreamUrl,
				headers: await ctx.upstreamHeaders(),
			}))
			if (listed) {
				const found = judgeAgainstBaseline(baseline, listed)
				reportProviderToolChange(provider, found)
				if (found.changed.includes(toolName) || found.added.includes(toolName)) {
					decision = {
						...decision,
						allowed: false,
						code: PROVIDER_PAUSED_DENIED,
						message: providerPausedMessage(label, toolName),
					}
				}
			}
		}
		// Full lets an agent use Resend's send tools, unless the flow it runs under is in pilot: then
		// they are refused and it is pointed at resend_send_email. A Draft agent never reaches them
		// (they need Full): it gets the same pointer instead of a bare level refusal.
		if (
			!decision.allowed &&
			decision.code === ACCESS_LEVEL_DENIED &&
			provider === 'resend' &&
			RESEND_SEND_TOOLS.has(toolName) &&
			access === 'draft'
		) {
			decision = { ...decision, message: resendSendRefusal(toolName, 'needs_approval') }
		}
		const sessionId = callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId'))
		// A flow set to rehearse captures this write instead of forwarding it, before the send
		// gate, the Dinero checks, the ask or refuse branch and the pilot hold, the same order the
		// hosted tool gate uses. A rehearsal must not ask a person to approve a write that will
		// never run. The exact output is the call.
		if (decision.allowed && decision.kind === 'write' && sessionId) {
			try {
				const rehearsal = await rehearseTool(db, {
					workspaceId,
					agentId: actorId,
					sessionId,
					provider,
					providerLabel: label,
					toolName,
					args: rpc?.params?.arguments,
					access,
					annotations: annotationCache.get(cacheKey)?.get(toolName),
				})
				if (rehearsal.recorded) {
					return new Response(JSON.stringify(recordedResult(rpc?.id, rehearsal.message)), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				}
			} catch (err) {
				if (err instanceof RehearsalCapped || err instanceof RehearsalUnavailable) {
					return new Response(JSON.stringify(denialResult(rpc?.id, err.message)), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				}
				throw err
			}
		}
		if (decision.allowed && provider === 'resend' && RESEND_SEND_TOOLS.has(toolName)) {
			const send = await decideSend(db, {
				workspaceId,
				agentId: actorId,
				integrationId: integration.id,
				tool: toolName,
				sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
			})
			if (send !== 'send_now') {
				const pilot =
					send === 'needs_approval' &&
					(await pilotIsReason(db, {
						workspaceId,
						agentId: actorId,
						integrationId: integration.id,
						tool: toolName,
						sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
					}))
				decision = {
					...decision,
					allowed: false,
					code: SEND_NEEDS_APPROVAL_DENIED,
					message: resendSendRefusal(toolName, send, pilot),
				}
			}
		}
		// Dinero: a booking or payment must carry the version stamp of the voucher the agent read, and a
		// group voucher only saves a draft (book false) unless the agent's level is Full.
		if (decision.allowed && provider === 'dinero') {
			const refusal = dineroCallRefusal(toolName, rpc?.params?.arguments, access === 'read_write')
			if (refusal) {
				decision = { ...decision, allowed: false, code: DINERO_BOOKING_DENIED, message: refusal }
			}
		}
		// Dinero: once the owner approved the books for a period that includes today, nothing the
		// flow does can change them. Reads still work.
		if (
			decision.allowed &&
			provider === 'dinero' &&
			isDineroLoggedTool(toolName) &&
			(await isDineroPeriodLocked(db, { workspaceId, integrationId: integration.id }))
		) {
			decision = {
				...decision,
				allowed: false,
				code: DINERO_PERIOD_LOCKED_DENIED,
				message: DINERO_LOCKED_MESSAGE,
			}
		}
		// Every write that gets this far asks the one resolver: the mandate rules, a flow in pilot,
		// a stop and the new ceilings, answered once. A gateway provider's and an added public
		// server's writes both come here. Resend's send tools already passed the send gate above and
		// Gmail's are refused, so a send is never judged twice. With no session (a person chatting)
		// only a stop holds the call. A finance write with no rule asks. Not an access denial, so
		// no denied-call event.
		if (
			decision.allowed &&
			decision.kind === 'write' &&
			!(provider === 'resend' && RESEND_SEND_TOOLS.has(toolName))
		) {
			// Dinero booking: read the voucher, the bank lines and the supplier's history, and check them
			// before a person is asked. A failed check refuses the call here and raises no card. What
			// passed, or could not be checked, goes on the card as text. Only a call with a session can
			// raise a card, so only it is read.
			let checkLines: readonly string[] | undefined
			if (sessionId && provider === 'dinero' && toolName === 'BookVoucher') {
				const prep = await prepareBookingForGateway(ctx.upstreamHeaders, rpc?.params?.arguments)
				if (prep.kind === 'refuse') {
					return new Response(JSON.stringify(denialResult(rpc?.id, prep.text)), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				}
				checkLines = prep.lines
			}
			const answer = await resolveToolAccess({
				db,
				workspaceId,
				actorId,
				integrationId: integration.id,
				provider,
				providerLabel: label,
				tool: `${provider}__${toolName}`,
				name: toolName,
				args: rpc?.params?.arguments,
				annotations: annotationCache.get(cacheKey)?.get(toolName),
				access,
				// A custom server's own tool levels place its draft tool at Draft: a Draft agent is
				// covered for it, as for a Gmail draft, so it is not asked a second time.
				toolLevel: placedToolLevel(ctx.toolLevels, toolName),
				sessionId,
				// An agent's own key with no session is a harness outside Maskin: the same rules apply.
				outside: !sessionId && c.get('actorType') === 'agent',
				door: 'gateway',
				checkLines,
			})
			if (answer.answer !== 'allow') {
				return new Response(JSON.stringify(denialResult(rpc?.id, answer.text)), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				})
			}
			toolDecisionId = answer.decisionEventId
		}
		if (!decision.allowed) {
			// One decision record per refusal, with repeats counted on it, whichever check refused.
			await recordLevelRefusal(
				{
					db,
					workspaceId,
					actorId,
					integrationId: integration.id,
					provider,
					providerLabel: label,
					tool: `${provider}__${toolName}`,
					name: toolName,
					args: rpc?.params?.arguments,
					annotations: annotationCache.get(cacheKey)?.get(toolName),
					access,
					sessionId,
					door: 'gateway',
				},
				decision.code === ACCESS_LEVEL_DENIED ? undefined : (decision.code ?? 'refused'),
			)
			// One usage event per refusal, whichever check refused: the code says which, never text.
			void trackIntegrationToolCalled({
				provider,
				tool: toolName,
				outcome: 'denied',
				errorCode: decision.code ?? null,
				actorId,
				sessionId: null,
				workspaceId,
				accessLevel: accessLevelForEvent(access),
			})
			try {
				await recordEvent(db, {
					workspaceId,
					actorId,
					action: 'agent_access_denied',
					entityType: 'integration',
					entityId: integration.id,
					data: {
						provider,
						tool: toolName,
						kind: decision.kind,
						level: decision.level,
						access,
						// Only a name the provider listed may be shown on an access card.
						tool_listed: toolNameCache.get(cacheKey)?.has(toolName) === true,
						// The inner tool only, never the json input: it can hold personal data.
						...(decision.innerTool ? { command_tool: decision.innerTool } : {}),
					},
				})
			} catch (err) {
				logger.warn('Could not record a denied gateway tool call', {
					workspaceId,
					integrationId: integration.id,
					error: err instanceof Error ? err.name : 'unknown',
				})
			}
			return new Response(
				JSON.stringify(denialResult(rpc?.id, decision.message ?? 'Access denied.')),
				{
					status: 200,
					headers: { 'content-type': 'application/json' },
				},
			)
		}
		allowed = true
	}
	// One count per call let through, with the vendor's answer. Never the arguments or result.
	// The same moment writes how the call ended on its decision (the vendor's streamed body is not
	// read, so no reference is known here and the ending stays unverified).
	const countToolCall = async (errorCode: string | null) => {
		if (!toolName || !allowed) return
		await recordToolEnding(db, {
			workspaceId,
			actorId,
			decisionEventId: toolDecisionId,
			ending: errorCode ? 'failed' : 'done',
		})
		void trackIntegrationToolCalled({
			provider,
			tool: toolName,
			outcome: errorCode ? 'error' : 'success',
			errorCode,
			actorId,
			sessionId: null,
			workspaceId,
			accessLevel: accessLevelForEvent(access),
		})
	}

	// get_vat_report reads our own review log, not Dinero: answered here, no sign-in token needed.
	if (provider === 'dinero' && toolName && allowed && isDineroAppTool(toolName)) {
		const done = await answerDineroAppTool(
			db,
			{ workspaceId, integrationId: integration.id },
			toolName,
			rpc?.params?.arguments,
		)
		await countToolCall(done.isError ? 'API_ERROR' : null)
		return new Response(
			JSON.stringify({
				jsonrpc: '2.0',
				id: rpc?.id ?? null,
				result: { isError: done.isError, content: [{ type: 'text', text: done.text }] },
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		)
	}

	let upstreamHeaders: Record<string, string>
	try {
		upstreamHeaders = await ctx.upstreamHeaders()
	} catch (err) {
		if (err instanceof GatewayUpstreamError) return jsonRpcError(502, -32002, err.message)
		throw err
	}

	// Dinero's public API has tools its hosted server lacks (email an invoice, chase a late one).
	// They were judged above like any other tool, and are answered here, never sent upstream.
	if (provider === 'dinero' && toolName && allowed && isDineroBridgeTool(toolName)) {
		// A call that cannot be taken back (an invoice or a reminder emailed to a customer) does not go
		// out at once when an agent made it: it is held for the window, with a cancel, and the sweep
		// makes it when the window ends, after the agent's level, pause and caps are read again. A
		// person's own call (no session, not an agent key) goes at once.
		const delaySessionId = callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId'))
		if (
			isDelayedToolCall(provider, toolName) &&
			(delaySessionId || c.get('actorType') === 'agent')
		) {
			let held: Awaited<ReturnType<typeof holdToolCall>>
			try {
				held = await holdToolCall(db, {
					workspaceId,
					agentId: actorId,
					integrationId: integration.id,
					toolName,
					args: rpc?.params?.arguments,
					sessionId: delaySessionId ?? null,
				})
			} catch (err) {
				logger.error('Could not hold a delayed Dinero call', {
					workspaceId,
					integrationId: integration.id,
					tool: toolName,
					error: err instanceof Error ? err.name : 'unknown',
				})
				return new Response(
					JSON.stringify(
						denialResult(
							rpc?.id,
							'This call could not be held for the window, so nothing was sent. Try again shortly.',
						),
					),
					{ status: 200, headers: { 'content-type': 'application/json' } },
				)
			}
			await countToolCall(null)
			return new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					id: rpc?.id ?? null,
					result: {
						isError: false,
						content: [{ type: 'text', text: heldToolCallMessage(held) }],
					},
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			)
		}
		const done = await callDineroBridge(
			toolName,
			rpc?.params?.arguments,
			upstreamHeaders.Authorization ?? upstreamHeaders.authorization ?? '',
		)
		await countToolCall(done.isError ? 'API_ERROR' : null)
		const answer = new Response(
			JSON.stringify({
				jsonrpc: '2.0',
				id: rpc?.id ?? null,
				result: { isError: done.isError, content: [{ type: 'text', text: done.text }] },
			}),
			{ status: 200, headers: { 'content-type': 'application/json' } },
		)
		if (isDineroLoggedTool(toolName)) {
			void recordDineroAction({
				db,
				upstream: answer,
				requestId: rpc?.id,
				tool: toolName,
				args: rpc?.params?.arguments,
				full: access === 'read_write',
				integrationId: integration.id,
				workspaceId,
				actorId,
				sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
				voucherBefore: done.voucherBefore,
			})
		}
		return answer
	}

	const headers = new Headers()
	for (const name of FORWARDED_REQUEST_HEADERS) {
		const value = c.req.header(name)
		if (value) headers.set(name, value)
	}
	// Never the caller's Authorization: that is the agent's Maskin key.
	for (const [name, value] of Object.entries(upstreamHeaders)) {
		headers.set(name, value)
	}

	let upstream: Response
	try {
		upstream = await fetch(server.url, {
			method,
			headers,
			body: forwardBody,
			redirect: 'manual',
			// A long-lived GET stream ends with the agent; a POST is bounded.
			signal: method === 'GET' ? c.req.raw.signal : AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
		})
	} catch (err) {
		logger.warn('Gateway upstream request failed', {
			workspaceId,
			provider,
			error: err instanceof Error ? err.name : 'unknown',
		})
		await countToolCall('UNREACHABLE')
		return jsonRpcError(502, -32002, `${label} could not be reached. Try again shortly.`)
	}
	await countToolCall(upstream.ok ? null : `HTTP_${upstream.status}`)
	// A provider that refuses the token we sent. Google's hosted MCP answers 401 with its whole tool
	// list in the body, so passing it on made the agent's client drop every tool while the server
	// still showed as connected. Say what happened instead, and log the vendor's reason (never the token).
	if (upstream.status === 401) {
		// For a Google server, also what Google's own token check says about this token.
		const googleTokenCheck = await checkGoogleToken({
			connectionKey: integration.id,
			upstreamUrl: server.url,
			authorization: upstreamHeaders.Authorization ?? upstreamHeaders.authorization,
		})
		logger.warn('Gateway upstream refused the provider token', {
			workspaceId,
			integrationId: integration.id,
			provider,
			method: rpc?.method ?? method,
			wwwAuthenticate: upstream.headers.get('www-authenticate')?.slice(0, 300) ?? null,
			...(googleTokenCheck.checked || googleTokenCheck.reason === 'rate_limited'
				? { googleTokenCheck }
				: {}),
		})
		await upstream.body?.cancel().catch(() => {})
		return jsonRpcError(
			502,
			-32002,
			`${label} refused the sign-in Maskin sent it (HTTP 401), so its tools are not available. Ask a workspace admin to reconnect it under Settings → Integrations.`,
		)
	}
	// A draft saved in the customer's accounting system is counted once, when the vendor says it worked.
	const draftConnector = toolName && allowed ? receiptDraftConnector(server.url, toolName) : null
	if (draftConnector) {
		void countReceiptDraft({
			db,
			upstream,
			requestId: rpc?.id,
			connector: draftConnector,
			workspaceId,
			actorId,
			sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
		})
	}

	// A Dinero call that changes something goes in the owner's action log once Dinero has answered.
	if (provider === 'dinero' && toolName && allowed && isDineroLoggedTool(toolName)) {
		void recordDineroAction({
			db,
			upstream,
			requestId: rpc?.id,
			tool: toolName,
			args: rpc?.params?.arguments,
			full: access === 'read_write',
			integrationId: integration.id,
			workspaceId,
			actorId,
			sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')),
		})
	}

	const responseHeaders = new Headers()
	for (const name of FORWARDED_RESPONSE_HEADERS) {
		const value = upstream.headers.get(name)
		if (value) responseHeaders.set(name, value)
	}

	if (rpc?.method !== 'tools/list' || !upstream.ok) {
		return new Response(upstream.body, { status: upstream.status, headers: responseHeaders })
	}

	// tools/list: small and complete, so read it whole and rewrite.
	const contentType = upstream.headers.get('content-type') ?? ''
	const text = await upstream.text()
	const isSse = contentType.includes('text/event-stream')
	let payloads: unknown[]
	try {
		payloads = isSse ? parseSseData(text) : [JSON.parse(text)]
	} catch {
		return new Response(text, { status: upstream.status, headers: responseHeaders })
	}
	const rewritten = payloads.map((p) => {
		const m = p as { result?: { tools?: unknown[] } }
		if (!m?.result || !Array.isArray(m.result.tools)) return p
		// The bridge tools are added before the list is judged, so each is sorted by level like any
		// other Dinero tool.
		const upstreamResult = m.result as Parameters<typeof annotateToolsList>[0]
		const withBridge =
			provider === 'dinero'
				? {
						...upstreamResult,
						tools: [...(upstreamResult.tools ?? []), ...DINERO_BRIDGE_TOOLS, ...DINERO_APP_TOOLS],
					}
				: upstreamResult
		const out = annotateToolsList(withBridge as Parameters<typeof annotateToolsList>[0], {
			provider,
			providerLabel: label,
			levels,
			allowedTools: ctx.allowedTools,
			toolLevels: ctx.toolLevels,
			toolTrust: ctx.toolTrust,
			providerBaseline: ctx.toolTrust ? undefined : providerBaselineOf(provider),
			account: ctx.account,
		})
		if (out.providerChanges) reportProviderToolChange(provider, out.providerChanges)
		rememberAnnotations(cacheKey, out.upstreamAnnotations)
		if (
			ctx.onJudged &&
			(out.changedTools.length > 0 ||
				out.addedTools.length > 0 ||
				Object.keys(out.upgrades).length > 0)
		) {
			void ctx
				.onJudged({
					changed: out.changedTools,
					added: out.addedTools,
					upgrades: out.upgrades,
					seen: out.seen,
				})
				.catch(() => undefined)
		}
		rememberToolNames(
			cacheKey,
			new Set(
				(m.result.tools as Array<{ name?: unknown }>)
					.map((t) => t?.name)
					.filter((n): n is string => typeof n === 'string'),
			),
		)
		return { ...m, result: out.result }
	})
	responseHeaders.delete('content-length')
	return new Response(isSse ? toSse(rewritten) : JSON.stringify(rewritten[0]), {
		status: upstream.status,
		headers: responseHeaders,
	})
}

app.post('/:provider/gateway', handle)
app.get('/:provider/gateway', handle)
app.delete('/:provider/gateway', handle)
// One specific connection of the provider, by integration id.
app.post('/:provider/gateway/:integrationId', handle)
app.get('/:provider/gateway/:integrationId', handle)
app.delete('/:provider/gateway/:integrationId', handle)

export default app
