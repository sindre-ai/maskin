import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import { loadAgentLevels } from '../integrations/agent-access'
import { buildUpstreamHeaders } from '../integrations/mcp-gateway'
import { TokenManager } from '../integrations/oauth/token-manager'
import { isDineroLoggedTool, recordDineroAction } from '../integrations/providers/dinero/action-log'
import { callDineroBridge, isDineroBridgeTool } from '../integrations/providers/dinero/bridge'
import { getProvider } from '../integrations/registry'
import { logger } from '../logger'
import { financeWriteFloor } from '../mandates/finance-tools'
import {
	agentStopKind,
	protectionsFor,
	rungOfDecision,
	tagOfTool,
	tightenDecision,
} from '../mandates/resolver'
import { type HeldSendRow, TOOL_CALL_KIND, holdSend } from './hold'
import type { HeldSendSender, SendResult } from './release'

/**
 * The delay before a call goes out (bet "One access system for agents", task "Cap sends and spend,
 * pause on bursts", part b).
 *
 * An invoice that was emailed or a payment that was made cannot be taken back, so for those the
 * cancel window is a delay: the gateway does not make the call, it keeps it as a held send of kind
 * "tool_call" and the sweep makes it when the window ends, unless a person cancelled it first. The
 * row keeps the tool's name and its arguments (held_sends.tool_name, tool_args), because unlike a
 * draft there is nothing to rebuild the call from.
 *
 * Only calls this file knows how to replay are delayed: the Dinero tools that email an invoice or a
 * reminder to a customer, which Maskin makes itself against Dinero's public API (dinero/bridge.ts).
 * A tool on a hosted tool server (Numina, Stripe, Dinero's own server) needs a live call from the
 * sweep and is not delayed here. It keeps its cap and its activity line.
 *
 * The arguments are financial data at rest: stored only for these tools, and cleared when the row
 * settles, is cancelled or is put back (clearToolArgs below, and the settle and cancel updates).
 */

/** Dinero tools that email a customer, made by Maskin against Dinero's public API. */
const DELAYED_DINERO_TOOLS: ReadonlySet<string> = new Set([
	'send_invoice_email',
	'send_invoice_reminder_email',
])

/** Whether a call waits for the delay before it goes out. Everything else goes at once. */
export function isDelayedToolCall(provider: string, toolName: string): boolean {
	return provider === 'dinero' && isDineroBridgeTool(toolName) && DELAYED_DINERO_TOOLS.has(toolName)
}

/** Keys in a stable order, so the same call always has the same hash. */
function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
	}
	return JSON.stringify(value) ?? 'null'
}

/** The hash a hold is keyed on: the same call twice is the same hold, a different call is not. */
export function toolCallHash(integrationId: string, toolName: string, args: unknown): string {
	return createHash('sha256')
		.update(`${integrationId}\n${toolName}\n${stableJson(args)}`)
		.digest('hex')
}

export interface HoldToolCallParams {
	workspaceId: string
	agentId: string
	integrationId: string
	toolName: string
	args: unknown
	sessionId?: string | null
	windowSeconds?: number
}

/**
 * Holds one tool call for the window. Holding the same call twice returns the first hold, so an
 * agent that retries cannot start a second window or send twice. The row names the integration
 * (held_sends.object_id is the integration, object_type "integration"): there is no draft.
 */
export async function holdToolCall(db: Database, p: HoldToolCallParams): Promise<HeldSendRow> {
	return holdSend(db, {
		workspaceId: p.workspaceId,
		agentId: p.agentId,
		kind: TOOL_CALL_KIND,
		objectId: p.integrationId,
		objectType: 'integration',
		contentHash: toolCallHash(p.integrationId, p.toolName, p.args),
		authorActorId: null,
		sessionId: p.sessionId ?? null,
		mandateId: null,
		tier: 'do_and_tell',
		integrationId: p.integrationId,
		toolName: p.toolName,
		toolArgs: stableJson(p.args ?? {}),
		windowSeconds: p.windowSeconds,
	})
}

/** What the agent is told: nothing went out, and the result is not available in this session. */
export function heldToolCallMessage(
	held: Pick<HeldSendRow, 'releaseAt' | 'holdUntilDigest'>,
): string {
	const hh = String(held.releaseAt.getUTCHours()).padStart(2, '0')
	const mm = String(held.releaseAt.getUTCMinutes()).padStart(2, '0')
	const until = held.holdUntilDigest
		? 'until the next digest, 24 hours at most'
		: `until ${hh}:${mm} UTC`
	return `Held ${until} so a person can cancel it. Nothing has been sent yet. It goes out on its own when the hold ends unless it is cancelled, and you will not see its result in this session. Do not call this tool again for the same call, and do not plan a step that needs its result.`
}

type Recheck = { ok: true } | { ok: false; cause: 'setting_changed' | 'rule_changed' }

/**
 * The rule again at release: the agent's level for the tool, its pause, and its daily caps, read
 * now. The call was counted when it was held, so the caps are read with no new item and no new
 * amount: a cap is tripped here only if other calls have since used the day up. A pause or a cap
 * sends the call back to Ask and nothing leaves.
 */
export async function recheckToolCall(db: Database, held: HeldSendRow): Promise<Recheck> {
	const { toolName, integrationId } = held
	if (!toolName || !integrationId || held.toolArgs === null) {
		return { ok: false, cause: 'setting_changed' }
	}
	const levels = await loadAgentLevels(db, held.workspaceId, integrationId, held.agentId, {
		forSendSessionId: held.sessionId,
	})
	if (!levels || levels.forTool(toolName) !== 'read_write') {
		return { ok: false, cause: 'rule_changed' }
	}
	if ((await agentStopKind(db, held.workspaceId, held.agentId)) !== null) {
		return { ok: false, cause: 'setting_changed' }
	}
	let args: unknown
	try {
		args = JSON.parse(held.toolArgs)
	} catch {
		return { ok: false, cause: 'setting_changed' }
	}
	const floor = financeWriteFloor('dinero', toolName, args)
	const tag = tagOfTool({ provider: 'dinero', toolName, floor })
	const allow = {
		outcome: 'allow' as const,
		cause: { source: 'direct_call' as const, tier: 'do_and_tell' as const, rowId: '' },
		inputs: {
			rowId: null,
			level: null,
			floorId: floor,
			ownWork: false,
			initiator: 'unknown' as const,
		},
	}
	const { result } = await protectionsFor(db, {
		workspaceId: held.workspaceId,
		agentId: held.agentId,
		sessionId: held.sessionId,
		integrationId,
		tool: toolName,
		capability: 'dinero',
		tag,
		rung: rungOfDecision(allow),
		items: 0,
		amount: null,
		door: 'gateway',
	})
	if (tightenDecision(allow, result).outcome !== 'allow') {
		return { ok: false, cause: 'setting_changed' }
	}
	return { ok: true }
}

const refused = (reason: string): SendResult => ({ outcome: 'refused', reason })

/**
 * Makes the held call. The integration is the one the row names, and Dinero's own sign-in is read
 * now, so a reconnect during the window is honoured and a disconnect stops the call. A refusal by
 * Dinero sends the hold back to Ask (nothing was done). A Dinero that could not be reached may or
 * may not have acted, so it is not retried: a person looks.
 */
export const toolCallSender: HeldSendSender = async (db, held): Promise<SendResult> => {
	const { toolName, integrationId } = held
	if (!toolName || !integrationId || held.toolArgs === null) {
		return refused('The held call has no tool or arguments to replay.')
	}
	if (!isDelayedToolCall('dinero', toolName)) {
		return refused('This tool cannot be replayed from a hold.')
	}
	let args: unknown
	try {
		args = JSON.parse(held.toolArgs)
	} catch {
		return refused('The held arguments could not be read.')
	}
	const resolved = getProvider('dinero')
	const server = resolved.config.mcp?.server as { headers?: Record<string, string> } | undefined
	const envKey = resolved.config.mcp?.envKey
	if (!envKey) return refused('Dinero is not set up to be called from a hold.')
	let authorization: string
	try {
		const token = await new TokenManager().getValidToken(db, integrationId, resolved)
		const headers = buildUpstreamHeaders(server?.headers, envKey, token)
		authorization = headers.Authorization ?? headers.authorization ?? ''
	} catch (err) {
		logger.warn('Could not load the Dinero sign-in for a held call', {
			workspaceId: held.workspaceId,
			integrationId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return refused('Dinero needs to be reconnected.')
	}
	if (!authorization) return refused('Dinero needs to be reconnected.')

	const done = await callDineroBridge(toolName, args, authorization)
	if (isDineroLoggedTool(toolName)) {
		void recordDineroAction({
			db,
			upstream: new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					id: held.id,
					result: { isError: done.isError, content: [{ type: 'text', text: done.text }] },
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			),
			requestId: held.id,
			tool: toolName,
			args,
			full: true,
			integrationId,
			workspaceId: held.workspaceId,
			actorId: held.agentId,
			sessionId: held.sessionId ?? undefined,
		})
	}
	if (!done.isError) return { outcome: 'sent' }
	if (done.text.startsWith('Dinero could not be reached')) {
		return { outcome: 'unknown', reason: done.text.slice(0, 300) }
	}
	if (done.text.startsWith('Dinero refused') || done.text.includes('Nothing was sent to Dinero')) {
		return refused(done.text.slice(0, 300))
	}
	return { outcome: 'unknown', reason: done.text.slice(0, 300) }
}
