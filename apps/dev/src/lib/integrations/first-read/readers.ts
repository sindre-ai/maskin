import type { Database } from '@maskin/db'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { logger } from '../../logger'
import { buildUpstreamHeaders } from '../mcp-gateway'
import { MCP_PROBE_TIMEOUT_MS, fetchWithCheckedRedirects } from '../mcp-probe'
import { TokenManager } from '../oauth/token-manager'
import { DEEPDOTS_BASE_URL, buildListRequest, trimPage } from '../providers/deepdots/query'
import {
	KeyRejectedError,
	POSTHOG_CHECK_MESSAGES,
	readEventCount,
} from '../providers/posthog/first-data-check'
import { getProvider } from '../registry'
import { countToolResultRows } from './count-rows'
import { FIRST_READ_MESSAGES, errorOutcome, notChecked, rowsOutcome, withMessage } from './messages'
import { pickReadTool } from './pick-tool'
import type { FirstReadOutcome } from './types'

const DEEPDOTS_READ_TIMEOUT_MS = 20_000

export interface ReadContext {
	db: Database
	integrationId: string
	provider: string
	/** The connection's saved config (for PostHog's project pin). */
	config: Record<string, unknown> | null
	/** Overridable in tests. */
	getToken?: (provider: string) => Promise<string>
	fetchImpl?: typeof fetch
}

const labelOf = (provider: string): string => getProvider(provider).config.displayName

function tokenFor(ctx: ReadContext): Promise<string> {
	if (ctx.getToken) return ctx.getToken(ctx.provider)
	return new TokenManager().getValidToken(ctx.db, ctx.integrationId, getProvider(ctx.provider))
}

/** A sign-in refusal from the vendor, read from the error's code or its name, never shown. */
function isRefusal(err: unknown): boolean {
	const code = (err as { code?: number }).code
	if (code === 401 || code === 403) return true
	return /\b(401|403)\b|unauthori[sz]ed|forbidden/i.test(err instanceof Error ? err.message : '')
}

/** PostHog: how many events the pinned project has had in 30 days. The wording is PostHog's own. */
export async function readPosthog(ctx: ReadContext): Promise<FirstReadOutcome> {
	const projectId = typeof ctx.config?.project_id === 'string' ? ctx.config.project_id : null
	try {
		const apiKey = await tokenFor(ctx)
		const count = await readEventCount(apiKey, projectId)
		return count > 0
			? rowsOutcome(count)
			: withMessage(rowsOutcome(0), POSTHOG_CHECK_MESSAGES.noEvents(projectId))
	} catch (err) {
		return errorOutcome(
			err instanceof KeyRejectedError
				? POSTHOG_CHECK_MESSAGES.keyRejected
				: POSTHOG_CHECK_MESSAGES.projectUnreadable,
		)
	}
}

/** Deepdots: the first page of topics. Issues need a topic name, so they cannot be the first read. */
export async function readDeepdots(ctx: ReadContext): Promise<FirstReadOutcome> {
	const label = labelOf('deepdots')
	const built = buildListRequest('topics', { limit: 1 })
	if (!built.ok) return errorOutcome(FIRST_READ_MESSAGES.unreadable(label))
	let token: string
	try {
		token = await tokenFor(ctx)
	} catch {
		return errorOutcome(FIRST_READ_MESSAGES.rejected(label))
	}
	try {
		// The address is Deepdots' own, built in query.ts: nothing here comes from the customer.
		if (!built.url.startsWith(DEEPDOTS_BASE_URL)) {
			return errorOutcome(FIRST_READ_MESSAGES.unreadable(label))
		}
		const res = await (ctx.fetchImpl ?? fetch)(built.url, {
			method: 'GET',
			headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
			signal: AbortSignal.timeout(DEEPDOTS_READ_TIMEOUT_MS),
		})
		if (res.status === 401 || res.status === 403) {
			return errorOutcome(FIRST_READ_MESSAGES.rejected(label))
		}
		if (!res.ok) return errorOutcome(FIRST_READ_MESSAGES.unreadable(label))
		const page = trimPage('topics', await res.json(), built.limit, 0, built.probed)
		if (!page) return notChecked(FIRST_READ_MESSAGES.uncountable(label))
		// One topic is enough to tell data from none. The number is "at least", not a total.
		return page.items.length > 0
			? rowsOutcome(page.items.length)
			: withMessage(rowsOutcome(0), FIRST_READ_MESSAGES.empty(label))
	} catch {
		return errorOutcome(FIRST_READ_MESSAGES.unreadable(label))
	}
}

/**
 * A provider's hosted tool server: list its tools, call the first read that needs no arguments,
 * and count what comes back. Only the count leaves this function.
 */
export async function readHostedServer(ctx: ReadContext): Promise<FirstReadOutcome> {
	const resolved = getProvider(ctx.provider)
	const label = resolved.config.displayName
	const server = resolved.config.mcp?.server as
		| { type?: string; url?: string; headers?: Record<string, string> }
		| undefined
	const envKey = resolved.config.mcp?.envKey
	if (!server?.url || server.type !== 'http' || !envKey) {
		return notChecked(FIRST_READ_MESSAGES.ownServer(label))
	}
	// An address with a place for the customer's own value is not ours to fill in here.
	if (server.url.includes('$')) return notChecked(FIRST_READ_MESSAGES.customerAddress(label))

	let token: string
	try {
		token = await tokenFor(ctx)
	} catch {
		return errorOutcome(FIRST_READ_MESSAGES.rejected(label))
	}

	const headers = {
		...buildUpstreamHeaders(server.headers, envKey, token),
		...(resolved.config.mcp?.readOnlyHeaders ?? {}),
	}
	const transport = new StreamableHTTPClientTransport(new URL(server.url), {
		requestInit: { headers },
		fetch: fetchWithCheckedRedirects(ctx.fetchImpl),
	})
	const client = new Client({ name: 'maskin-first-read', version: '1.0.0' }, { capabilities: {} })
	const timeout = { timeout: MCP_PROBE_TIMEOUT_MS }
	try {
		await client.connect(transport, timeout)
		const { tools } = await client.listTools(undefined, timeout)
		const tool = pickReadTool(ctx.provider, tools)
		if (!tool) return notChecked(FIRST_READ_MESSAGES.noSafeRead(label))
		const result = await client.callTool({ name: tool.name, arguments: {} }, undefined, timeout)
		if (result.isError) return errorOutcome(FIRST_READ_MESSAGES.unreadable(label))
		const rows = countToolResultRows(result as Parameters<typeof countToolResultRows>[0])
		if (rows === null) return notChecked(FIRST_READ_MESSAGES.uncountable(label))
		return rows > 0
			? rowsOutcome(rows)
			: withMessage(rowsOutcome(0), FIRST_READ_MESSAGES.empty(label))
	} catch (err) {
		// The error's own text can carry a vendor message: log its name, show a fixed sentence.
		logger.warn('First read failed', {
			provider: ctx.provider,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return errorOutcome(
			isRefusal(err) ? FIRST_READ_MESSAGES.rejected(label) : FIRST_READ_MESSAGES.unreadable(label),
		)
	} finally {
		await client.close().catch(() => {})
	}
}
