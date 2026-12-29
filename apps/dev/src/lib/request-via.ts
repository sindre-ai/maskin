import { AsyncLocalStorage } from 'node:async_hooks'
import { MCP_VIA_HEADER, type McpViaClient, parseMcpVia } from '@maskin/shared'
import type { MiddlewareHandler } from 'hono'

/**
 * Which outside tool (Claude, Cursor, ...) is writing through MCP on a person's behalf, for the
 * request being handled. The MCP server adds `X-Maskin-Via` to its calls back to the API; this
 * keeps the value for the length of the request so every comment, change and chat message the
 * request writes can carry it, and the app can show "via Claude" next to the person's name.
 *
 * The header is read only on a call that says it came through MCP, and only when it is one of the
 * fixed keys in MCP_VIA_CLIENTS. Anything else is dropped, so caller text never reaches a screen.
 * A write from the web app, or from one of Maskin's own agents, has no value and no mark.
 */
// Same header name as CLIENT_SOURCE_HEADER in analytics/knowledge-events, which imports the event
// writer that imports this file, so it is repeated here to keep the imports from going in a circle.
const CLIENT_SOURCE = 'x-client-source'

const viaStore = new AsyncLocalStorage<{ via: McpViaClient }>()

export function currentVia(): McpViaClient | null {
	return viaStore.getStore()?.via ?? null
}

export function requestVia(): MiddlewareHandler {
	return async (c, next) => {
		const via =
			c.req.header(CLIENT_SOURCE) === 'mcp'
				? parseMcpVia(c.req.header(MCP_VIA_HEADER)?.trim())
				: null
		if (!via) return next()
		return viaStore.run({ via }, () => next())
	}
}

// Writes shown next to a person's name: a comment, a create, an edit or a status change.
const MARKED_ACTIONS = new Set(['commented', 'created', 'updated', 'status_changed'])

/**
 * The event data with `via` added when the current request came through an outside tool. Data that
 * is not a plain object is left as it is, and a `via` the writer already set is kept.
 */
export function withVia(action: string, data: unknown): unknown {
	const via = currentVia()
	if (!via || !MARKED_ACTIONS.has(action)) return data
	if (data === null || data === undefined) return { via }
	if (typeof data !== 'object' || Array.isArray(data)) return data
	return 'via' in data ? data : { ...data, via }
}

/** Message metadata with `via` added when the current request came through an outside tool. */
export function withViaMetadata<T extends object | null>(metadata: T): T {
	const via = currentVia()
	return (via ? { ...(metadata ?? {}), via } : metadata) as T
}
