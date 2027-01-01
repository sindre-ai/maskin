import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CUSTOM_MCP_PROVIDER } from './custom-mcp'
import { isPrivateAddress } from './public-host'
import { type ToolDefinition, type ToolPin, fingerprintTool, pinTool } from './tool-fingerprint'
import { classifyToolKind } from './tool-kind'
import { type StartRung, type ToolTag, tagTool } from './tool-tags'

/** The modal gives a slow server this long before it shows the error band. */
export const MCP_PROBE_TIMEOUT_MS = 10_000

/** A redirect chain longer than this is refused. */
const MAX_PROBE_REDIRECTS = 3
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/** A server exposing more than this is cut off; the modal only ever keeps 20. */
const MAX_PROBED_TOOLS = 500

export type McpProbeTool = {
	name: string
	kind: 'read' | 'write'
	/** What the tool does: read, change, send, spend or delete. null when it could not be told. */
	tag: ToolTag | null
	/** The rung the tool starts at on an agent: Off when untagged, Read for a read, else Ask. */
	rung: StartRung
	/** Hash of the tool's name, full description and input shape, to spot a later change. */
	fingerprint: string
	/** The pin of the full definition: its hash and the text it was taken from. */
	pin: ToolPin
	/** The definition as the server sent it, for a comparison against stored pins. */
	definition: ToolDefinition
	description?: string
}

export type McpProbeResult =
	| { ok: true; tools: McpProbeTool[] }
	| { ok: false; reason: 'rejected' | 'unreachable' | 'invalid' | 'blocked'; message: string }

/**
 * The probe makes this server call a URL a workspace owner typed in, so it
 * must not be a way to reach our own network. HTTPS only, and every address the
 * host resolves to has to be public. A resolver answering differently between
 * this check and the connection is not covered.
 */
async function blockedReason(url: URL): Promise<string | null> {
	if (url.protocol !== 'https:') return 'The server URL must start with https://.'
	const host = url.hostname.replace(/^\[|\]$/g, '')
	if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
		return 'That address is not reachable from here.'
	}
	const addresses = isIP(host)
		? [host]
		: await lookup(host, { all: true }).then(
				(r) => r.map((x) => x.address),
				() => null,
			)
	if (!addresses || addresses.length === 0) return "Couldn't find that server."
	return addresses.some(isPrivateAddress) ? 'That address is not reachable from here.' : null
}

/** A redirect hop the probe will not follow. The message is shown to the owner as is. */
export class ProbeRefusedError extends Error {}

/**
 * fetch for the probe's transport. The default fetch follows redirects, so a
 * public https server could send the probe on to an internal address that the
 * check on the typed URL never sees. This one asks for redirect: 'manual' and
 * follows a 3xx itself, at most 3 times, running the same check on every
 * target before fetching it. A hop that is not https, has no Location, fails
 * the check, or comes after the third is refused. The Authorization header is
 * dropped when a hop changes origin.
 */
export function fetchWithCheckedRedirects(
	fetchImpl: typeof fetch = fetch,
): (input: string | URL, init?: RequestInit) => Promise<Response> {
	return async (input, init) => {
		let target = new URL(input)
		let method = init?.method ?? 'GET'
		let body = init?.body
		const headers = new Headers(init?.headers)
		for (let followed = 0; ; followed++) {
			const response = await fetchImpl(target, {
				...init,
				method,
				body,
				headers,
				redirect: 'manual',
			})
			if (!REDIRECT_STATUSES.has(response.status)) return response
			await response.body?.cancel().catch(() => {})
			if (followed >= MAX_PROBE_REDIRECTS) {
				throw new ProbeRefusedError('The server redirected too many times.')
			}
			const location = response.headers.get('location')
			if (!location) throw new ProbeRefusedError('The server sent a redirect with no address.')
			let next: URL
			try {
				next = new URL(location, target)
			} catch {
				throw new ProbeRefusedError('The server sent a redirect to an invalid address.')
			}
			const blocked = await blockedReason(next)
			if (blocked) throw new ProbeRefusedError(blocked)
			if (next.origin !== target.origin) headers.delete('authorization')
			// As fetch does: 303, and 301/302 after a POST, continue as a GET with no body.
			if (
				response.status === 303 ||
				(response.status !== 307 && response.status !== 308 && method === 'POST')
			) {
				method = 'GET'
				body = undefined
				headers.delete('content-type')
			}
			target = next
		}
	}
}

function describeFailure(
	err: unknown,
	timeoutMs: number = MCP_PROBE_TIMEOUT_MS,
): McpProbeResult & { ok: false } {
	const code = (err as { code?: number }).code
	const message = err instanceof Error ? err.message : String(err)
	if (code === 401 || code === 403 || /\b(401|403)\b|unauthori[sz]ed|forbidden/i.test(message)) {
		return { ok: false, reason: 'rejected', message: 'The server rejected the API key.' }
	}
	if (/timed? ?out|abort/i.test(message)) {
		return {
			ok: false,
			reason: 'unreachable',
			message: `The server did not answer within ${timeoutMs / 1000} seconds.`,
		}
	}
	if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|fetch failed|certificate/i.test(message)) {
		return { ok: false, reason: 'unreachable', message: "Couldn't reach the server." }
	}
	return {
		ok: false,
		reason: 'invalid',
		message: "The server didn't answer like an MCP server.",
	}
}

/**
 * Ask a hosted MCP server for its tools (tools/list) with the given API key as
 * a Bearer header. Nothing is stored; the key lives only for this call. Each
 * tool comes back with a read/write default from its name, and a tag (read, change, send,
 * spend or delete) with the rung it starts at, read from its name, hints and description only.
 */
export async function probeMcpTools(serverUrl: string, apiKey?: string): Promise<McpProbeResult> {
	return probeMcpToolsWithHeaders(
		serverUrl,
		apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
	)
}

/**
 * The same probe with a server's own saved headers, as the save route needs. The optional timeout
 * caps the whole probe (connect and list together), and aborts both calls when it runs out, so
 * nothing keeps running behind a caller that has moved on.
 */
export async function probeMcpToolsWithHeaders(
	serverUrl: string,
	headers?: Record<string, string>,
	timeoutMs: number = MCP_PROBE_TIMEOUT_MS,
): Promise<McpProbeResult> {
	let url: URL
	try {
		url = new URL(serverUrl)
	} catch {
		return { ok: false, reason: 'blocked', message: 'That is not a valid URL.' }
	}
	const blocked = await blockedReason(url)
	if (blocked) return { ok: false, reason: 'blocked', message: blocked }

	const transport = new StreamableHTTPClientTransport(url, {
		requestInit: headers && Object.keys(headers).length > 0 ? { headers } : undefined,
		fetch: fetchWithCheckedRedirects(),
	})
	const client = new Client(
		{ name: 'maskin-extension-probe', version: '1.0.0' },
		{ capabilities: {} },
	)
	try {
		const requestOptions = { timeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs) }
		await client.connect(transport, requestOptions)
		const listed = await client.listTools(undefined, requestOptions)
		const tools = (listed.tools ?? []).slice(0, MAX_PROBED_TOOLS).map((t) => {
			const { tag, rung } = tagTool({
				provider: CUSTOM_MCP_PROVIDER,
				name: t.name,
				description: t.description,
				annotations: t.annotations,
			})
			return {
				name: t.name,
				kind: classifyToolKind(t.name),
				tag,
				rung,
				fingerprint: fingerprintTool(t),
				pin: pinTool(t),
				definition: {
					name: t.name,
					title: t.title,
					description: t.description,
					inputSchema: t.inputSchema,
					outputSchema: t.outputSchema,
					annotations: t.annotations,
				},
				...(t.description ? { description: t.description.slice(0, 300) } : {}),
			}
		})
		return { ok: true, tools }
	} catch (err) {
		if (err instanceof ProbeRefusedError) {
			return { ok: false, reason: 'blocked', message: err.message }
		}
		return describeFailure(err, timeoutMs)
	} finally {
		await client.close().catch(() => {})
	}
}
