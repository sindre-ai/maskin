/**
 * The laptop route: a model on a person's own machine, reached through the
 * workspace's custom endpoint (a tunnel with its own key).
 *
 * It is a data boundary, not a credential boundary. The workspace key stays in
 * the cloud, but the prompts and tool results of a session go to the laptop,
 * and the laptop's replies decide which tools the agent calls. So who may use
 * it is enforced here, in code, and never left to convention:
 *
 *   - a session reaches it only by naming a catalog model of route kind device;
 *   - only agents on custom_llm.device.allowed_agent_ids may name it;
 *   - an agent that holds a send-capable integration or a saved credential is
 *     refused, whatever the list says, and the check runs again at every start.
 *
 * Nothing here moves a session to Claude when the laptop is gone: a refused or
 * unreachable device session fails, with its own reason.
 */

import type { Database } from '@maskin/db'
import { actors, agentGrants, integrations, workspaceMembers } from '@maskin/db/schema'
import type { FailureReasonCode, SessionResultFailureReason } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { MASKIN_MCP_SERVER_KEY } from './mcp-session-header'
import type { WorkspaceSettings } from './types'

/** One reachability check before the session starts. */
export const DEVICE_REACHABILITY_TIMEOUT_MS = 5_000

/**
 * No bytes for this long means the laptop is gone (ASSUMED: the tunnel's own limit is 125 s).
 * A reply that is still arriving never reaches it: the clock restarts on every chunk.
 */
export const DEVICE_SILENCE_LIMIT_MS = 125_000

/** Tools that stay visible from the first request on a laptop session: the reply and comment tools. */
export const DEVICE_PINNED_TOOLS = [
	`mcp__${MASKIN_MCP_SERVER_KEY}__post_conversation_message`,
	`mcp__${MASKIN_MCP_SERVER_KEY}__create_comment`,
] as const

/** The same valid call this many times in a row with the same arguments ends the session (ASSUMED: Hermes steers at 3 and 5). */
export const DEVICE_REPEATED_CALL_LIMIT = 5

/**
 * What a reachability check calls an answer. Any HTTP reply from the machine counts, even a 401 or
 * a 404. A gateway error does not: when the laptop sleeps, a tunnel provider answers for it with a
 * 502, 503, 504 or a 52x page, and that is no answer from the device.
 */
export function isDeviceAnswer(status: number): boolean {
	if (status === 502 || status === 503 || status === 504) return false
	if (status >= 520 && status <= 530) return false
	return true
}

type FetchLike = (
	url: string,
	init: { method: string; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number }>

/** True when the endpoint answers within the timeout. Never throws. */
export async function probeDeviceEndpoint(
	baseUrl: string,
	apiKey: string,
	opts: { timeoutMs?: number; fetchImpl?: FetchLike } = {},
): Promise<boolean> {
	const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike)
	try {
		const res = await fetchImpl(baseUrl, {
			method: 'GET',
			headers: { authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(opts.timeoutMs ?? DEVICE_REACHABILITY_TIMEOUT_MS),
		})
		return isDeviceAnswer(res.status)
	} catch {
		return false
	}
}

/**
 * Whether the workspace's custom endpoint takes ordinary sessions. With "only when asked by name"
 * on it takes none, so every place that asks "is there a custom endpoint route for this session"
 * (the route order, the plan-cap pre-flight, chat credentials) asks this and not the bare flag.
 */
export function customEndpointServesAllSessions(
	custom: WorkspaceSettings['custom_llm'] | null | undefined,
): boolean {
	return Boolean(custom?.enabled) && !custom?.device?.only_when_named
}

/** The failure reasons a laptop session can end with, as reports count them. */
export type DeviceFailureName = 'device_unreachable' | 'not_allowed' | 'repeated_call' | 'other'

const DEVICE_CODES: Partial<Record<FailureReasonCode, DeviceFailureName>> = {
	device_unreachable: 'device_unreachable',
	device_not_allowed: 'not_allowed',
	device_repeated_call: 'repeated_call',
}

/** The failure reason property of agent_session_completed for a failed session ('other' when it is not a laptop reason). */
export function deviceFailureName(
	reasonCode: FailureReasonCode | null | undefined,
): DeviceFailureName {
	return (reasonCode && DEVICE_CODES[reasonCode]) || 'other'
}

const HUMAN_MESSAGES: Record<
	'device_unreachable' | 'device_not_allowed' | 'device_repeated_call',
	string
> = {
	device_unreachable:
		'The machine this session was set to run on did not answer, so the session ended. It was not moved to Claude. Check that the machine is awake and the tunnel is up, then start a new session.',
	device_not_allowed:
		'This agent is not allowed to run on a laptop model. It is not on the laptop allow list, or it holds a send tool or a saved credential. The session was not started and was not moved to Claude.',
	device_repeated_call:
		'The laptop model made the same call five times in a row with the same arguments, so the session was stopped.',
}

export function deviceFailureReason(
	code: 'device_unreachable' | 'device_not_allowed' | 'device_repeated_call',
	detail: string,
): SessionResultFailureReason {
	return {
		provider: 'maskin',
		reason_code: code,
		human_message: HUMAN_MESSAGES[code],
		http_status: null,
		reset_at: null,
		verbatim_output: detail,
	}
}

/**
 * The two ways the proxy in the agent image leaves a stop in a session's output: the error text it
 * hands Claude Code ("[maskin-device:device_unreachable]", which the CLI prints verbatim), and the
 * line agent-run.sh prints when the agent exits ("[maskin-device] stopped=device_unreachable").
 * Either is enough, so a CLI that words its error differently still gets the right reason.
 */
export const DEVICE_FAILURE_MARKER =
	/\[maskin-device:(device_unreachable|repeated_call)\]|\[maskin-device\] stopped=(device_unreachable|repeated_call)/

/** The failure reason for a laptop session that ended on one of the proxy's own stops, or null. */
export function classifyDeviceFailure(tail: string): SessionResultFailureReason | null {
	const match = DEVICE_FAILURE_MARKER.exec(tail)
	if (!match) return null
	const name = (match[1] ?? match[2]) as 'device_unreachable' | 'repeated_call'
	return deviceFailureReason(
		name === 'device_unreachable' ? 'device_unreachable' : 'device_repeated_call',
		`The proxy stopped the session: ${name}`,
	)
}

/**
 * The fake-call count of a laptop session, from the last count line the proxy printed
 * ("[maskin-device] fake_calls=N"), or undefined when the session printed none.
 */
export function readDeviceFakeCallCount(tail: string): number | undefined {
	let last: number | undefined
	for (const m of tail.matchAll(/\[maskin-device\] fake_calls=(\d+)/g)) last = Number(m[1])
	return last
}

/** True when the agent may name the laptop model: it is on the allow list. */
export function onDeviceAllowList(
	device: NonNullable<WorkspaceSettings['custom_llm']>['device'] | undefined,
	agentId: string,
): boolean {
	return Boolean(device?.allowed_agent_ids?.includes(agentId))
}

/**
 * True when the agent can send, post, book or delete through an integration, or holds a saved key
 * or login. Those agents never use the laptop route: a wrong call from a small model would reach
 * a real person or a real account. Draft and Read levels do not count (nothing leaves without a
 * person), a level for one group of actions set to Full does.
 *
 * Out of scope on purpose: tools an agent brings through its own MCP servers (the agent's tools
 * field) are not integrations in this table. The allow list is a short list a person names.
 */
export async function agentHoldsSendOrCredential(
	db: Database,
	workspaceId: string,
	agentId: string,
): Promise<boolean> {
	// Loaded here and not at the top of the file: this file is reached from llm-routing, which the
	// integration test setup imports, and a top-level import would load agent-access (and its
	// session-flow import) before a test file's own mock of session-flow could apply.
	const { effectiveAccess } = await import('./integrations/agent-access')
	const rows = await db
		.select({
			providerMode: integrations.providerMode,
			defaultAgentAccess: integrations.defaultAgentAccess,
			defaultGroupLevels: integrations.defaultGroupLevels,
			grant: agentGrants.access,
			grantGroupLevels: agentGrants.groupLevels,
		})
		.from(integrations)
		.leftJoin(
			agentGrants,
			and(eq(agentGrants.integrationId, integrations.id), eq(agentGrants.actorId, agentId)),
		)
		.where(eq(integrations.workspaceId, workspaceId))
	return rows.some((row) => {
		// A saved sign-in app is settings, not a tool: no agent has access to it.
		if (row.providerMode === 'oauth_app') return false
		const access = effectiveAccess(
			{ providerMode: row.providerMode, defaultAgentAccess: row.defaultAgentAccess },
			row.grant ?? null,
		)
		if (access === 'read_write') return true
		// A saved key or login is on or off, and effectiveAccess already maps on to read_write.
		const groups = { ...(row.defaultGroupLevels ?? {}), ...(row.grantGroupLevels ?? {}) }
		return access !== 'none' && Object.values(groups).some((level) => level === 'read_write')
	})
}

/**
 * Why an agent id cannot go on the allow list, or null. Used by the settings save: the id must be
 * an agent in the workspace and must not hold a send-capable integration or a saved credential.
 */
export async function allowListRefusal(
	db: Database,
	workspaceId: string,
	agentId: string,
): Promise<string | null> {
	const [agent] = await db
		.select({ id: actors.id, type: actors.type })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(and(eq(actors.id, agentId), eq(workspaceMembers.workspaceId, workspaceId)))
		.limit(1)
	if (!agent || agent.type !== 'agent') {
		return `${agentId} is not an agent in this workspace, so it cannot go on the laptop allow list.`
	}
	if (await agentHoldsSendOrCredential(db, workspaceId, agentId)) {
		return `${agentId} holds a send-capable integration or a saved credential, so it cannot go on the laptop allow list. Lower its access first.`
	}
	return null
}

/**
 * The three properties the laptop route adds to agent_session_completed, from the session config.
 * location tells a laptop session apart from any other workspace_custom session; fake_call_count
 * is the proxy's count; failure_reason names why a failed session failed (device_unreachable,
 * not_allowed, repeated_call, or other) so reports count a sleeping laptop apart from a bad model.
 * All three are left off (undefined) for a session that is not on the laptop route, except
 * failure_reason, which is set for every failed session.
 */
export function laptopEventProps(
	config: Record<string, unknown> | null | undefined,
	failureReasonCode: string | null | undefined,
): { location?: string; fakeCallCount?: number; failureReason?: DeviceFailureName } {
	const location = typeof config?.llm_location === 'string' ? config.llm_location : undefined
	const fakes = config?.device_fake_call_count
	return {
		...(location ? { location } : {}),
		...(location ? { fakeCallCount: typeof fakes === 'number' ? fakes : 0 } : {}),
		...(failureReasonCode !== undefined && failureReasonCode !== null
			? { failureReason: deviceFailureName(failureReasonCode as FailureReasonCode) }
			: {}),
	}
}
