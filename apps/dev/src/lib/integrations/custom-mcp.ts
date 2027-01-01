import { z } from '@hono/zod-openapi'
import { MASKED_VALUE, maskActorTools } from '../actor-tools-redaction'
import { decrypt } from '../crypto'
import { type ToolLevel, classifyTool } from './tool-kinds'

/** `integrations.provider` for a custom MCP server. See providers/custom-mcp/config.ts. */
export const CUSTOM_MCP_PROVIDER = 'custom-mcp'

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/

const envSchema = z
	.record(
		z.string().regex(ENV_KEY_RE, 'Environment variable names are letters, digits and _'),
		z.string().max(4096),
	)
	.refine((v) => Object.keys(v).length <= 50, 'At most 50 environment variables')
const headersSchema = z
	.record(z.string().regex(HEADER_NAME_RE, 'Not a valid header name'), z.string().max(4096))
	.refine((v) => Object.keys(v).length <= 50, 'At most 50 headers')

/** A URL to call: http(s), or starting with a ${PLACEHOLDER} the container fills in. */
const urlSchema = z
	.string()
	.trim()
	.max(2048)
	.refine((v) => {
		if (v.startsWith('${')) return true
		try {
			const u = new URL(v)
			return u.protocol === 'http:' || u.protocol === 'https:'
		} catch {
			return false
		}
	}, 'Enter an http(s) URL')

const TOOL_LEVELS = ['read', 'draft', 'full'] as const satisfies readonly ToolLevel[]

/** The most tools one server can place by name, as the old list could hold. */
const MAX_PLACED_TOOLS = 200

const serverFields = {
	type: z.enum(['stdio', 'http']).optional(),
	command: z.string().trim().min(1).max(512).optional(),
	args: z.array(z.string().max(2048)).max(100).optional(),
	env: envSchema.optional(),
	url: urlSchema.optional(),
	headers: headersSchema.optional(),
	/**
	 * The level each named tool needs, by the name the server gives it: read, draft or full. Once a
	 * server has this, only the tools named here are placed and every other tool is Full, so a tool
	 * a person never looked at (or one the vendor adds later) is never open to a Read or Draft agent.
	 * Without it the name and hint sorter places reads, as for any hosted server. Enforced by the
	 * gateway on tools/call and tools/list, so it needs a server the gateway can sit in front of.
	 */
	tool_levels: z.record(z.string().trim().min(1).max(200), z.enum(TOOL_LEVELS)).optional(),
}

function checkServer(
	v: {
		type?: 'stdio' | 'http'
		command?: string
		url?: string
		tool_levels?: Record<string, ToolLevel>
	},
	ctx: z.RefinementCtx,
) {
	const http = v.type === 'http' || (v.type === undefined && v.url !== undefined)
	if (http && !v.url) ctx.addIssue({ code: 'custom', path: ['url'], message: 'A URL is required' })
	if (!http && !v.command) {
		ctx.addIssue({ code: 'custom', path: ['command'], message: 'A command is required' })
	}
	const placed = Object.keys(v.tool_levels ?? {}).length
	if (v.tool_levels && (placed === 0 || placed > MAX_PLACED_TOOLS)) {
		ctx.addIssue({
			code: 'custom',
			path: ['tool_levels'],
			message: `Place 1 to ${MAX_PLACED_TOOLS} tools, or leave tool_levels out`,
		})
	}
	// A level nobody can enforce would read as a limit and be none.
	if (v.tool_levels && !isGatewayable(v)) {
		ctx.addIssue({
			code: 'custom',
			path: ['tool_levels'],
			message: 'Tool levels need an HTTP server at a public address, so Maskin can enforce them',
		})
	}
}

/** What a person or agent may send: a server as it is defined today. */
export const customMcpServerWriteSchema = z.object(serverFields).strict().superRefine(checkServer)

/**
 * A stored server. The same as a write plus the old list of allowed tools, which a row saved
 * before tool levels may still carry until migrateCustomServerToolLists has moved it. Until then
 * the gateway keeps refusing every tool off that list. Nothing can write it any more.
 */
export const customMcpServerSchema = z
	.object({
		...serverFields,
		allowed_tools: z.array(z.string().trim().min(1).max(200)).min(1).max(200).optional(),
		/**
		 * The approved baseline: a hash of each tool's definition (name, description, input shape)
		 * when the server was connected. Written only by the server at save, never by a caller, so it
		 * is not in the write schema. Later tool lists are compared against it and never overwrite it.
		 */
		tool_fingerprints: z
			.record(z.string().min(1).max(200), z.string().regex(/^[0-9a-f]{64}$/))
			.refine((v) => Object.keys(v).length <= 500, 'At most 500 tool fingerprints')
			.optional(),
		/**
		 * Tools the gateway saw with a definition that differs from the baseline. A mark, kept until a
		 * person approves the change (which takes a new baseline and clears it). Written only by the
		 * server, never by a caller, so it is not in the write schema.
		 */
		changed_tools: z.array(z.string().min(1).max(200)).max(500).optional(),
		/**
		 * The pin of each tool when a person trusted the server: a hash of its full definition plus
		 * the text the hash was taken from, so a change can be shown as old text beside new text. The
		 * first baseline (tool_fingerprints) covered less and keeps working until a tool is seen
		 * matching it, when its pin is written. Written only by the server, never by a caller.
		 */
		tool_pins: z
			.record(
				z.string().min(1).max(200),
				z
					.object({
						hash: z.string().regex(/^[0-9a-f]{64}$/),
						description: z.string().max(20_000),
						input: z.string().max(30_000),
						output: z.string().max(30_000),
						annotations: z.string().max(2_000),
						title: z.string().max(300),
						truncated: z.boolean(),
					})
					.strict(),
			)
			.refine((v) => Object.keys(v).length <= 500, 'At most 500 tool pins')
			.optional(),
		/** Tools listed that no pin covers, on a trusted server. Not callable until a person approves. */
		new_tools: z.array(z.string().min(1).max(200)).max(500).optional(),
		/** Tools a person or an agent flagged. Blocked, and only a person lifts it. */
		flagged_tools: z.array(z.string().min(1).max(200)).max(500).optional(),
		/**
		 * Who trusted the server and when. Only a person writes it. launch is, for a server that runs
		 * in the agent's container, the hash of the exact command and arguments that was trusted: any
		 * edit to either stops being that server.
		 */
		trusted: z
			.object({
				by: z.string().uuid(),
				at: z.string().datetime(),
				launch: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional(),
			})
			.strict()
			.optional(),
		/** A server that runs in the container, flagged whole (it has no per-tool list to flag from). */
		flagged: z.boolean().optional(),
	})
	.strict()
	.superRefine(checkServer)

export type CustomMcpServer = z.infer<typeof customMcpServerSchema>

/** What lets a server be told apart on the page without opening its secrets. */
export function summarizeServer(server: CustomMcpServer): {
	transport: 'stdio' | 'http'
	target: string
	/** Served through the gateway, so it has Read / Draft / Full access. */
	gated: boolean
	/** Has a tool placed at Draft, so Draft means something here. Said by the summary so no screen needs the secret blob. */
	drafts: boolean
} {
	const gated = isGatewayable(server)
	const drafts = Object.values(server.tool_levels ?? {}).includes('draft')
	const http = server.type === 'http' || (server.type === undefined && !!server.url)
	if (http) return { transport: 'http', target: server.url ?? '', gated, drafts }
	// Args can carry a credential; the summary is visible to every member.
	const masked = maskServer(server)
	return {
		transport: 'stdio',
		target: [masked.command, ...(masked.args ?? [])].join(' '),
		gated,
		drafts,
	}
}

function asRecord(server: CustomMcpServer): Record<string, unknown> {
	return server as unknown as Record<string, unknown>
}

/** The server with env and header values (and secret-looking args) replaced by the mask. */
export function maskServer(server: CustomMcpServer): CustomMcpServer {
	const masked = maskActorTools({ mcpServers: { s: asRecord(server) } }) as {
		mcpServers: { s: CustomMcpServer }
	}
	const out = masked.mcpServers.s
	// A value that only names a saved credential is not a secret, so show it: it is what
	// lets a person see (and keep) which credential a server uses. Any other text stays masked.
	for (const field of ['env', 'headers'] as const) {
		const original = server[field]
		const shown = out[field]
		if (!original || !shown) continue
		for (const [key, value] of Object.entries(original)) {
			if (isCredentialReference(value)) shown[key] = value
		}
	}
	return out
}

const KEYCHAIN_REF = /\$\{KEYCHAIN_[A-Za-z0-9_]*\}/

/** True for a value that is a Keychain reference, with at most a short word like "Bearer" around it. */
export function isCredentialReference(value: string): boolean {
	if (!KEYCHAIN_REF.test(value)) return false
	return /^[A-Za-z ]{0,16}$/.test(value.replace(new RegExp(KEYCHAIN_REF, 'g'), ''))
}

export { MASKED_VALUE }

/** The registry key a custom server is attached under in a session's MCP config. */
export function customServerKey(row: { id: string; displayName: string | null }): string {
	const slug = (row.displayName ?? 'server')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40)
	return `custom-${slug || 'server'}-${row.id.slice(0, 8)}`
}

/** Decrypts a custom server row's definition, or null when the blob is unreadable or not a server. */
export function readCustomServer(row: { credentials: string | null }): CustomMcpServer | null {
	if (!row.credentials) return null
	try {
		const parsed = JSON.parse(decrypt(row.credentials)) as { server?: unknown }
		const result = customMcpServerSchema.safeParse(parsed.server)
		return result.success ? result.data : null
	} catch {
		return null
	}
}

// ── Tool levels ────────────────────────────────────────────────────────────

/**
 * Places the tools of an old allowed-tools list: a tool the sorter reads is Read, any other listed
 * tool is Draft (it needed Read and write before and a migrated Read and write grant is Draft).
 * Every tool off the list is left unplaced, which is Full, so it stays closed to a Draft agent.
 */
export function toolLevelsFromAllowedList(allowed: readonly string[]): Record<string, ToolLevel> {
	const levels: Record<string, ToolLevel> = {}
	for (const name of allowed) {
		levels[name] = classifyTool(CUSTOM_MCP_PROVIDER, name) === 'read' ? 'read' : 'draft'
	}
	return levels
}

/**
 * The level a tool on a custom server needs when the server places its tools, or null when it
 * does not and the sorter decides (a read by name or hint, otherwise Full). A server that has
 * tool_levels places only the tools it names: any other tool is Full.
 */
export function placedToolLevel(
	toolLevels: Readonly<Record<string, ToolLevel>> | undefined,
	toolName: string,
): ToolLevel | null {
	if (!toolLevels) return null
	return Object.hasOwn(toolLevels, toolName) ? (toolLevels[toolName] as ToolLevel) : 'full'
}

// ── Gateway ────────────────────────────────────────────────────────────────
//
// An HTTP server at a public address is reached through Maskin, like Linear or Gmail: Maskin
// keeps its headers, the agent signs in with its own key, and Maskin refuses writes for a
// read-only agent. A stdio server runs inside the agent's container and cannot be watched
// from outside, and a URL that only resolves from inside the container (a ${PLACEHOLDER} or
// a private address) is not reachable from here, so those stay on or off.

const PRIVATE_V4 = [
	/^0\./,
	/^10\./,
	/^127\./,
	/^169\.254\./,
	/^172\.(1[6-9]|2\d|3[01])\./,
	/^192\.168\./,
	/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
	/^192\.0\.0\./,
	/^(22[4-9]|2[3-5]\d)\./,
]

/** False for a loopback, private, link-local or otherwise internal address or name. */
export function isPublicHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, '')
	if (!h || h === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(h)) return false
	if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return !PRIVATE_V4.some((re) => re.test(h))
	if (h.includes(':')) {
		if (h === '::' || h === '::1') return false
		if (/^(fc|fd|fe[89ab])/.test(h)) return false
		const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
		return mapped ? isPublicHost(mapped[1] as string) : true
	}
	// A bare name ("redis", "api") only resolves on an internal network.
	return h.includes('.')
}

/** The part of a server definition that decides whether the gateway can serve it. */
type GatewayTarget = { type?: 'stdio' | 'http'; url?: string }

/** True when Maskin can sit in front of this server: HTTP, absolute URL, public host. */
export function isGatewayable(server: GatewayTarget): boolean {
	const http = server.type === 'http' || (server.type === undefined && !!server.url)
	if (!http || !server.url || server.url.startsWith('$')) return false
	try {
		const u = new URL(server.url)
		return (u.protocol === 'https:' || u.protocol === 'http:') && isPublicHost(u.hostname)
	} catch {
		return false
	}
}

/** The entry an agent uses to reach a gated custom server through Maskin. */
export function customGatewayServerSpec(id: string): Record<string, unknown> {
	return {
		type: 'http',
		url: `\${MASKIN_API_URL}/api/custom-mcp-servers/${id}/gateway`,
		headers: {
			Authorization: 'Bearer ${MASKIN_API_KEY}',
			'X-Workspace-Id': '${MASKIN_WORKSPACE_ID}',
			// Lets the gateway honour a credential allowed for just this chat.
			'X-Maskin-Session-Id': '${SESSION_ID}',
		},
	}
}

/** Whether a stored row's server is served through the gateway (from its non-secret summary). */
export function isGatedRow(config: unknown): boolean {
	return (config as { custom_mcp?: { gated?: boolean } } | null)?.custom_mcp?.gated === true
}

/** Whether a stored row's server has a tool placed at Draft (from its non-secret summary). */
export function hasDraftRow(config: unknown): boolean {
	return (config as { custom_mcp?: { drafts?: boolean } } | null)?.custom_mcp?.drafts === true
}
