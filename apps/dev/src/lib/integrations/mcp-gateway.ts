import { PILOT_REFUSAL } from '@maskin/shared'
import { MASKIN_SESSION_HEADER, MASKIN_SESSION_HEADER_VALUE } from '../mcp-session-header'
import { type AgentAccess, type AgentLevels, canRead, canWrite } from './agent-access'
import { type CustomMcpServer, placedToolLevel } from './custom-mcp'
import { type BaselineJudgement, judgeAgainstBaseline } from './provider-tool-baselines'
import { withoutBookVoucherPointer } from './providers/dinero/descriptions'
import type { ToolPin } from './tool-fingerprint'
import {
	ACCESS_LEVEL_DENIED,
	accessDeniedMessage,
	allows,
	refusedGroupOf,
	unavailableNote,
} from './tool-gate'
import {
	type ToolAnnotationsLike,
	type ToolKind,
	type ToolLevel,
	classifyCall,
	classifyLevel,
	isCommandGated,
} from './tool-kinds'
import { blockMarker, blockMessage, judgeListed, storedBlock } from './tool-trust'

/**
 * Pure parts of the MCP gateway (routes/integrations-gateway.ts): which providers go
 * through it, how a launch rewrites their MCP entries, and how a JSON-RPC message is
 * judged. No I/O here, so every rule is unit-tested without a server.
 *
 * Why a gateway at all: a hosted MCP (Linear, Gmail, ...) is a third party's server that
 * only knows a bearer token. To refuse writes for a read-only agent, Maskin has to see the
 * call, and for that the agent must never hold the token. So the token stays here, the
 * agent talks to Maskin with its own API key, and Maskin forwards what it allows.
 */

/**
 * Providers served through the gateway: a hosted HTTP MCP, authenticated by a token
 * Maskin already holds. Explicit, not derived: adding a provider here changes what a
 * container receives (no token env var), which is a decision, not a side effect.
 *
 * Resend and Ubersuggest are here because a grant now attaches their MCP server to an agent
 * by itself: with the token in the container, "read" could not stop Resend sending email.
 *
 * Not here, on purpose:
 *  - slack, linkedin-unipile, google-meet, google-search-console, youtube: Maskin hosts the MCP,
 *    gated in-process.
 *  - github: a stdio server in the container that also needs the token for git itself.
 */
export const GATEWAY_PROVIDERS: ReadonlySet<string> = new Set([
	'ahrefs',
	'airtable',
	'amplitude',
	'apify',
	'apollo',
	'asana',
	'atlassian',
	'attio',
	'azure-devops',
	'box',
	'brevo',
	'brex',
	'business-central',
	'calendly',
	'canva',
	'clay',
	'clickup',
	'cloudflare',
	'coda',
	'context7',
	'datadog',
	'deel',
	'dinero',
	'docusign',
	'drata',
	'dropbox',
	'fathom',
	'figma',
	'firecrawl',
	'fireflies',
	'framer',
	'freshbooks',
	'gmail',
	'gong',
	'google-calendar',
	'granola',
	'greenhouse',
	'gusto',
	'hex',
	'hubspot',
	'intercom',
	'klaviyo',
	'lattice',
	'linear',
	'looker',
	'mailchimp',
	'make',
	'mercury',
	'miro',
	'mixpanel',
	'monday',
	'mural',
	'neon',
	'netlify',
	'new-relic',
	'notion',
	'numina',
	'otter',
	'outreach',
	'pagerduty',
	'pipedrive',
	'planetscale',
	'posthog',
	'power-bi',
	'ramp',
	'resend',
	'retool',
	'salesforce',
	'semrush',
	'sentry',
	'squarespace',
	'stripe',
	'supabase',
	'tavily',
	'trello',
	'ubersuggest',
	'uniconta',
	'vanta',
	'vercel',
	'webflow',
	'wix',
	'woocommerce',
	'wordpress',
	'xero',
	'zapier',
	'zendesk',
	'zoom',
	'zoominfo',
])

export const GATEWAY_BODY_LIMIT_BYTES = 1_000_000

/**
 * The gateway address. Without an integration id it is the provider's default connection (the
 * oldest active one); with an id it is exactly that connection.
 */
export function gatewayPath(provider: string, integrationId?: string): string {
	return `/api/integrations/${provider}/gateway${integrationId ? `/${integrationId}` : ''}`
}

/** A short, stable word for an account (an email address, say) to put in an MCP server key. */
export function accountSlug(account: string): string {
	return account
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
}

/** The MCP server entry an agent uses to reach a provider through Maskin. */
export function gatewayServerSpec(
	provider: string,
	integrationId?: string,
): Record<string, unknown> {
	return {
		type: 'http',
		url: `\${MASKIN_API_URL}${gatewayPath(provider, integrationId)}`,
		headers: {
			Authorization: 'Bearer ${MASKIN_API_KEY}',
			'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
			// Tells the gateway which chat the call comes from, so an Allow in this chat counts.
			[MASKIN_SESSION_HEADER]: MASKIN_SESSION_HEADER_VALUE,
		},
	}
}

function normalizeUrl(url: string): string {
	return url.trim().replace(/\/+$/, '')
}

/**
 * Points every entry that targets a gateway provider's upstream URL at the gateway
 * instead. Matched on the URL, not the key: the key is user-editable, while the URL is
 * what decides where a call goes (same reasoning as mcp-detach.ts). An entry that does
 * not target an upstream is returned untouched.
 */
export function rewriteMcpServersForGateway(
	servers: Record<string, unknown> | undefined,
	upstreamByProvider: ReadonlyMap<string, string>,
): { servers: Record<string, unknown> | undefined; rewritten: string[] } {
	if (!servers || typeof servers !== 'object') return { servers, rewritten: [] }
	const byUrl = new Map<string, string>()
	for (const [provider, url] of upstreamByProvider) byUrl.set(normalizeUrl(url), provider)
	const out: Record<string, unknown> = {}
	const rewritten: string[] = []
	for (const [key, entry] of Object.entries(servers)) {
		const url = (entry as { url?: unknown } | null)?.url
		const provider = typeof url === 'string' ? byUrl.get(normalizeUrl(url)) : undefined
		if (provider) {
			out[key] = gatewayServerSpec(provider)
			rewritten.push(key)
		} else {
			out[key] = entry
		}
	}
	return { servers: out, rewritten }
}

// ── JSON-RPC ─────────────────────────────────────────────────────────────

export type JsonRpcId = string | number | null

export interface JsonRpcMessage {
	jsonrpc?: string
	id?: JsonRpcId
	method?: string
	params?: Record<string, unknown>
}

export function parseJsonRpc(
	text: string,
): { ok: true; message: JsonRpcMessage } | { ok: false; reason: 'invalid' | 'batch' } {
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		return { ok: false, reason: 'invalid' }
	}
	if (Array.isArray(parsed)) return { ok: false, reason: 'batch' }
	if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'invalid' }
	return { ok: true, message: parsed as JsonRpcMessage }
}

export function toolsCallName(message: JsonRpcMessage): string | null {
	if (message.method !== 'tools/call') return null
	const name = message.params?.name
	return typeof name === 'string' && name.length > 0 ? name : null
}

/** A refusal shaped like a failed tool result, so the agent reads it as the tool's own answer. */
export function denialResult(id: JsonRpcId | undefined, text: string) {
	return {
		jsonrpc: '2.0' as const,
		id: id ?? null,
		result: { isError: true, content: [{ type: 'text' as const, text }] },
	}
}

/**
 * The answer to a call a rehearsal captured: a normal result, not an error, so the agent reads
 * "recorded, not sent" and carries on with the rest of the job. Nothing was forwarded upstream.
 */
export function recordedResult(id: JsonRpcId | undefined, text: string) {
	return {
		jsonrpc: '2.0' as const,
		id: id ?? null,
		result: { content: [{ type: 'text' as const, text }] },
	}
}

/** Why a call was refused, as the code the usage event carries. Never text. */
export const TOOL_NOT_LISTED_DENIED = 'TOOL_NOT_LISTED'

export interface GatewayDecision {
	allowed: boolean
	kind: ToolKind
	/** The level the tool needs: read, draft or full. */
	level: ToolLevel
	/** Set on a refusal: the code for the usage event. A route that refuses for its own reason sets its own. */
	code?: string
	/** For PostHog exec: the inner tool of a call, so a refusal and its event can name it. */
	innerTool?: string
	message?: string
}

/** Resend's own tools that send an email to someone. */
export const RESEND_SEND_TOOLS: ReadonlySet<string> = new Set([
	'send-email',
	'send-batch-emails',
	'send-broadcast',
	'send-inbox-draft',
	'send-new-inbox-email',
	'reply-to-inbox-thread-email',
	'forward-inbox-thread-email',
])

/**
 * The refusal for one of those tools when the agent may not send directly: it is on Draft, or
 * the flow it runs under is in pilot. Full alone lets an agent use them. Both are pointed at
 * resend_send_email, which sends a draft once a person approved it.
 */
export function resendSendRefusal(
	toolName: string,
	send: 'needs_approval' | 'denied',
	pilot = false,
): string {
	return send === 'denied'
		? `${toolName} is not available to this agent: sending emails from its own address needs Draft or Full access to Resend. Nothing was sent. Do not retry or look for another way to send it.`
		: `${toolName} is not available to this agent because ${
				pilot
					? PILOT_REFUSAL
					: 'it has Draft access to Resend, so a person approves its emails first'
			}. Nothing was sent. Save the email as a task or object with metadata.kind email (to, subject; the text as its content), show it to a person (link it in the chat or put it on a decision card), and once they approved it (from the card, or by saying yes in the chat, then call approve_draft_from_chat), call resend_send_email with only object_id.`
}

/**
 * Google's hosted Gmail server lists tools that send mail (send_message, reply, forward). Maskin's send
 * level only covers gmail_send_email, so these are refused for every access level:
 * there is no second send path. Matched on the verb as well, so a send tool Google adds later is
 * refused before anyone has listed it.
 */
export const GMAIL_SEND_TOOLS: ReadonlySet<string> = new Set([
	'send_message',
	'reply',
	'forward',
	'send_draft',
])

export function isGmailSendTool(toolName: string): boolean {
	return GMAIL_SEND_TOOLS.has(toolName) || /^(send|reply|forward)(_|$)/.test(toolName)
}

/** The refusal for one of those tools. Points at gmail_send_email, which honours the access level. */
export function gmailSendRefusal(toolName: string): string {
	return `${toolName} is not available: Gmail's own send, reply and forward tools skip the agent's access level, so they are turned off for every agent. Nothing was sent. Save the email as a task or object with metadata.kind email (to, subject; the text as its content), show it to a person, and once it is approved call gmail_send_email with only object_id. To answer or forward a thread, write the reply or forward as that email object and send it the same way.`
}

const COMMAND_GATED_HINT =
	'Read access runs one query or lookup command per call; create, update and delete commands, chained commands and --confirm are refused.'
const COMMAND_GATED_LIST_NOTE =
	'Read access: query and lookup commands run; create, update and delete commands are refused.'

/** The refusal for a tool that is not on the server's list of allowed tools. */
export function toolNotListedMessage(providerLabel: string, toolName: string): string {
	return `Access denied: ${toolName} is not one of the tools ${providerLabel} may use here. A person limited this server to a short list of tools. This is a permission, not an outage, so do not retry the same call or look for another way to do it. Say in your reply what you needed it for; a person can change the list.`
}

export function decideToolCall(input: {
	provider: string
	providerLabel: string
	toolName: string
	/** The tools/call arguments. Only read for a tool whose verdict depends on them. */
	args?: unknown
	/** The agent's levels: the call is judged at the level for this tool. */
	levels: AgentLevels
	annotations?: ToolAnnotationsLike | null
	/** A custom server's allowed tools. Set, a tool outside it is refused whatever the access. */
	allowedTools?: readonly string[]
	/** A custom server's tool levels. Set, only the named tools are placed and any other tool is Full. */
	toolLevels?: Readonly<Record<string, ToolLevel>>
}): GatewayDecision {
	const verdict = classifyCall(input.provider, input.toolName, input.args, input.annotations)
	const { innerTool } = verdict
	const level = placedToolLevel(input.toolLevels, input.toolName) ?? verdict.level
	const kind: ToolKind = level === 'read' ? 'read' : 'write'
	if (input.allowedTools && !input.allowedTools.includes(input.toolName)) {
		return {
			allowed: false,
			kind,
			level,
			code: TOOL_NOT_LISTED_DENIED,
			innerTool,
			message: toolNotListedMessage(input.providerLabel, input.toolName),
		}
	}
	// Gmail's own send, reply and forward tools are refused at every level, ahead of the level check.
	if (input.provider === 'gmail' && isGmailSendTool(input.toolName)) {
		return {
			allowed: false,
			kind: 'write',
			level: 'full',
			code: ACCESS_LEVEL_DENIED,
			innerTool,
			message: gmailSendRefusal(input.toolName),
		}
	}
	const access = input.levels.forTool(input.toolName)
	if (allows(access, level)) return { allowed: true, kind, level, innerTool }
	const named = innerTool ? `${input.toolName} (${innerTool})` : input.toolName
	const message = accessDeniedMessage({
		providerLabel: input.providerLabel,
		toolName: named,
		kind: level,
		access,
		group: refusedGroupOf(input.provider, input.toolName),
	})
	return {
		allowed: false,
		kind,
		level,
		code: ACCESS_LEVEL_DENIED,
		innerTool,
		message: isCommandGated(input.provider, input.toolName)
			? `${message} ${COMMAND_GATED_HINT}`
			: message,
	}
}

// ── tools/list ───────────────────────────────────────────────────────────

interface ListedTool {
	name: string
	description?: string
	annotations?: ToolAnnotationsLike & Record<string, unknown>
	[k: string]: unknown
}

/**
 * What a provider's own tool description leaves out, added to the end of it. Google's
 * hosted Gmail tool only saves a draft, and agents read "create_draft" as sending.
 */
const TOOL_DESCRIPTION_NOTES: Record<string, Record<string, string>> = {
	gmail: {
		create_draft:
			'This only saves a draft in Gmail. It does not send anything. To send an email, use the gmail_send_email tool after a person has approved it, and say "sent" only once that returns a message id.',
	},
}

/**
 * A tool whose verdict depends on the call (PostHog exec). It lists as usable to anyone who
 * can read, since some of its commands are reads; readOnlyHint stays false because it can
 * write; a read-only agent is told which commands run. No access still shows it unavailable.
 */
function annotateCommandGatedTool(
	tool: ListedTool,
	ctx: { providerLabel: string; access: AgentAccess },
): ListedTool {
	const description = tool.description ?? ''
	const annotations = { ...tool.annotations, readOnlyHint: false }
	let note = ''
	if (!canRead(ctx.access)) note = unavailableNote(ctx.providerLabel, 'full', ctx.access)
	else if (!canWrite(ctx.access)) note = COMMAND_GATED_LIST_NOTE
	return {
		...tool,
		annotations,
		description: canRead(ctx.access)
			? `${description} ${note}`.trim()
			: `${note} ${description}`.trim(),
	}
}

/**
 * Rewrites an upstream tools/list result for this agent: every tool carries our
 * read/write verdict as readOnlyHint, and one it cannot use says so in its description.
 * Returns the annotations the server itself sent, to classify later calls with.
 */
export function annotateToolsList(
	result: { tools?: ListedTool[] } & Record<string, unknown>,
	ctx: {
		provider: string
		providerLabel: string
		/** The agent's levels: each tool is marked usable or not at the level for that tool. */
		levels: AgentLevels
		/** A custom server's allowed tools. Set, every other tool is left out of the list. */
		allowedTools?: readonly string[]
		/** A custom server's tool levels. Set, only the named tools are placed and any other tool is Full. */
		toolLevels?: Readonly<Record<string, ToolLevel>>
		/**
		 * A custom server's stored trust: its pins and the tools marked changed, new or flagged. A
		 * listed tool whose definition no longer matches its pin, a tool with no pin on a trusted
		 * server and a flagged tool are marked unavailable in the list, at every access level.
		 * Read only: nothing is stored here.
		 */
		toolTrust?: Pick<
			CustomMcpServer,
			| 'tool_pins'
			| 'tool_fingerprints'
			| 'trusted'
			| 'changed_tools'
			| 'new_tools'
			| 'flagged_tools'
		>
		/**
		 * The baseline of a provider whose tool server is Google's (provider-tool-baselines.ts). A
		 * listed tool whose text differs from it, or that it does not have, is marked unavailable for
		 * everyone. Not set for a provider with no baseline yet.
		 */
		providerBaseline?: Readonly<Record<string, string>>
		/** The account behind this server (an email address), named in every tool description. */
		account?: string
	},
): {
	result: Record<string, unknown>
	upstreamAnnotations: Map<string, ToolAnnotationsLike>
	/** The listed tools whose definition no longer matches what a person approved. */
	changedTools: string[]
	/** The listed tools a trusted server had no pin for. */
	addedTools: string[]
	/** What differs from the provider's baseline, for us to review. Null when there is no baseline. */
	providerChanges: BaselineJudgement | null
	/** Pins to store for tools that still match the older fingerprint. */
	upgrades: Record<string, ToolPin>
	seen: Record<string, ToolPin>
} {
	const upstreamAnnotations = new Map<string, ToolAnnotationsLike>()
	const allowed = ctx.allowedTools
	// Dinero's tools above the agent's level are left out, as its fixed list left them out before: a
	// Draft agent does not see BookVoucher or the four tools that email a customer, a Full agent does.
	const aboveLevel = (tool: ListedTool) =>
		ctx.provider === 'dinero' &&
		!allows(ctx.levels.forTool(tool.name), classifyLevel(ctx.provider, tool.name, tool.annotations))
	const listed = (result.tools ?? []).filter(
		(tool) => (!allowed || allowed.includes(tool.name)) && !aboveLevel(tool),
	)
	// Below Full the agent cannot book, so a description that points at BookVoucher is rewritten.
	const canBook = allows(
		ctx.levels.forTool('BookVoucher'),
		classifyLevel(ctx.provider, 'BookVoucher'),
	)
	// Compared on the tool as the server sent it, before anything here rewrites it.
	const judged = ctx.toolTrust
		? judgeListed(ctx.toolTrust, listed)
		: { changed: [], added: [], upgrades: {}, seen: {} }
	const providerChanges = ctx.providerBaseline
		? judgeAgainstBaseline(ctx.providerBaseline, listed)
		: null
	const blockOf = (name: string): PausedKind | null =>
		(ctx.toolTrust ? storedBlock(ctx.toolTrust, name) : null) ??
		(judged.changed.includes(name) ? 'changed' : judged.added.includes(name) ? 'added' : null) ??
		(providerChanges &&
		(providerChanges.changed.includes(name) || providerChanges.added.includes(name))
			? 'provider'
			: null)
	const annotated = listed.map((tool) => {
		if (tool.annotations) upstreamAnnotations.set(tool.name, tool.annotations)
		const access = ctx.levels.forTool(tool.name)
		if (isCommandGated(ctx.provider, tool.name)) {
			return annotateCommandGatedTool(tool, { providerLabel: ctx.providerLabel, access })
		}
		if (ctx.provider === 'gmail' && isGmailSendTool(tool.name)) {
			return {
				...tool,
				annotations: { ...tool.annotations, readOnlyHint: false },
				description:
					`[Unavailable: Gmail's own send tools are turned off for every agent. Use gmail_send_email after a person approved the email.] ${tool.description ?? ''}`.trim(),
			}
		}
		const level =
			placedToolLevel(ctx.toolLevels, tool.name) ??
			classifyLevel(ctx.provider, tool.name, tool.annotations)
		const usable = allows(access, level)
		const note = TOOL_DESCRIPTION_NOTES[ctx.provider]?.[tool.name]
		const upstream =
			ctx.provider === 'dinero' && !canBook
				? withoutBookVoucherPointer(tool.description ?? '')
				: (tool.description ?? '')
		const described = note ? `${upstream} ${note}`.trim() : upstream
		const description = ctx.account
			? `${described} (${ctx.providerLabel} account: ${ctx.account}.)`.trim()
			: described
		return {
			...tool,
			annotations: { ...tool.annotations, readOnlyHint: level === 'read' },
			description: usable
				? description
				: `${unavailableNote(ctx.providerLabel, level, access, refusedGroupOf(ctx.provider, tool.name))} ${description}`.trim(),
		}
	})
	const tools = annotated.map((tool) => {
		const kind = blockOf(tool.name)
		return kind ? markPaused(tool, kind) : tool
	})
	return {
		result: { ...result, tools },
		upstreamAnnotations,
		changedTools: judged.changed,
		addedTools: judged.added,
		providerChanges,
		upgrades: judged.upgrades,
		seen: judged.seen,
	}
}

/**
 * A tool a person has not approved as it stands: its text changed, it is new on a trusted server,
 * or it was flagged. It stays in the list so the agent can read why, marked unavailable, and a call
 * to it is refused at the gateway at every access level. The agent's stored grants are not touched.
 */
type PausedKind = 'flagged' | 'changed' | 'added' | 'provider'

function markPaused(tool: ListedTool, kind: PausedKind): ListedTool {
	return {
		...tool,
		annotations: { ...tool.annotations, pausedUntilApproved: kind },
		description: `${
			kind === 'provider'
				? "[Unavailable: this tool's text changed on the provider's side and is paused for everyone until it has been reviewed.]"
				: blockMarker(kind)
		} ${tool.description ?? ''}`.trim(),
	}
}

/** Why a call is refused for a tool a person has not approved as it stands, or null. */
export const TOOL_PAUSED_DENIED = 'TOOL_PAUSED'

export interface ToolTrustCheck {
	/** The marks stored on the server. Checked first, with no network. */
	stored: Pick<CustomMcpServer, 'changed_tools' | 'new_tools' | 'flagged_tools'>
	/**
	 * A fresh look at the server's own listing, so a call is judged on the text the server has now
	 * even when the agent never listed tools first. Null result: it could not be checked.
	 */
	live?: () => Promise<{
		changed: string[]
		added: string[]
		/**
		 * Set for a trusted server: every tool name a person approved. A call to a name outside it is
		 * refused as new, even if the server does not list it.
		 */
		approved?: readonly string[]
	} | null>
}

/**
 * The refusal for a call to a tool that is paused, or null when it may go on. Holds at every
 * access level: it runs before the access level is read. A server that was never trusted has no
 * pins and nothing to check, so this is null for it.
 */
export async function pausedToolRefusal(
	check: ToolTrustCheck,
	toolName: string,
): Promise<{ code: string; message: string } | null> {
	const known = storedBlock(check.stored, toolName)
	if (known) return { code: TOOL_PAUSED_DENIED, message: blockMessage(known, toolName) }
	if (!check.live) return null
	const seen = await check.live()
	if (!seen) {
		return {
			code: TOOL_PAUSED_DENIED,
			message: `Access denied: ${toolName} was not run because its text could not be checked against what a person approved. This is a safety stop, not a permission. Try again in a moment.`,
		}
	}
	if (seen.changed.includes(toolName)) {
		return { code: TOOL_PAUSED_DENIED, message: blockMessage('changed', toolName) }
	}
	if (seen.added.includes(toolName)) {
		return { code: TOOL_PAUSED_DENIED, message: blockMessage('added', toolName) }
	}
	// A server can accept a call to a tool it never lists. On a trusted server a name nobody
	// approved is new, whatever the listing says.
	if (seen.approved && !seen.approved.includes(toolName)) {
		return { code: TOOL_PAUSED_DENIED, message: blockMessage('added', toolName) }
	}
	return null
}

// ── SSE ──────────────────────────────────────────────────────────────────

export { parseSseData } from './sse'

export function toSse(messages: unknown[]): string {
	return messages.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join('')
}

// ── upstream auth ────────────────────────────────────────────────────────

/** Fills a provider's header templates (`Bearer ${LINEAR_TOKEN}`) with the real token. */
export function buildUpstreamHeaders(
	template: Record<string, string> | undefined,
	envKey: string,
	token: string,
): Record<string, string> {
	const headers: Record<string, string> = {}
	for (const [name, value] of Object.entries(template ?? {})) {
		const filled = value.split(`\${${envKey}}`).join(token)
		// A template still holding a placeholder we cannot fill is dropped, not sent as text.
		if (!/\$\{[^}]*\}/.test(filled)) headers[name] = filled
	}
	return headers
}

/**
 * The headers with the provider's read-only switch added when the agent may not write, for a
 * server that has one (Azure DevOps: X-MCP-Readonly). A read and write agent gets them unchanged.
 */
export function withReadOnlyHeaders(
	headers: Record<string, string>,
	readOnlyHeaders: Record<string, string> | undefined,
	access: AgentAccess,
): Record<string, string> {
	return canWrite(access) ? headers : { ...headers, ...readOnlyHeaders }
}
