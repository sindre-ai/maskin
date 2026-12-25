import type { Database } from '@maskin/db'
import { INTEGRATION_STATUS_ACTIVE, integrations } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { and, desc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { createApiError } from '../lib/errors'
import { createMetaMcpServer } from '../lib/integrations/providers/meta/mcp-server'
import { toolGateFor } from '../lib/integrations/tool-gate'
import { logger } from '../lib/logger'
import { isWorkspaceWriter } from '../lib/workspace-auth'

/**
 * Streamable-HTTP MCP endpoint for Meta, mounted at `/api/integrations/meta/mcp`.
 * Same shape as `integrations-google-search-console-mcp.ts`: the route looks up only the
 * integration id, the per-agent tool gate decides what the caller may run, and the tools in
 * `meta/mcp-server.ts` resolve the tokens server-side.
 *
 * A workspace with no active Meta integration still lists the tools; each call then
 * answers NOT_CONNECTED.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		maskinSessionId?: string
		storageProvider: StorageProvider
	}
}

const app = new Hono<Env>()

app.post('/', async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const workspaceId = c.req.header('x-workspace-id') ?? c.req.header('X-Workspace-Id')

	if (!workspaceId) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'Missing X-Workspace-Id header',
				undefined,
				'The Meta MCP route is workspace-scoped — include the workspace id in the request headers.',
			),
			400,
		)
	}

	if (!(await isWorkspaceWriter(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'Actor is not a member of this workspace'), 403)
	}

	// Only the id is needed, to look up this agent's access. The credential is not read here.
	// Newest first, so a reconnect wins over an older row that is still active.
	const [meta] = await db
		.select({ id: integrations.id })
		.from(integrations)
		.where(
			and(
				eq(integrations.workspaceId, workspaceId),
				eq(integrations.provider, 'meta'),
				eq(integrations.providerMode, 'registered'),
				eq(integrations.status, INTEGRATION_STATUS_ACTIVE),
			),
		)
		.orderBy(desc(integrations.createdAt))
		.limit(1)
	const integrationId = meta?.id ?? null
	const gate = await toolGateFor(db, {
		workspaceId,
		actorId,
		integrationId,
		provider: 'meta',
		providerLabel: 'Meta',
		// With a session, a write waits for a person when the flow runs in pilot, and the rules apply.
		sessionId: c.req.header('x-maskin-session-id') || undefined,
	})
	const mcpServer = createMetaMcpServer(
		{
			db,
			workspaceId,
			actorId,
			sessionId: c.get('maskinSessionId'),
			integrationId,
			storage: c.get('storageProvider'),
		},
		gate,
	)

	const transport = new StreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	})

	const nodeRes = (c.env as Record<string, unknown>).outgoing as import('node:http').ServerResponse
	const nodeReq = (c.env as Record<string, unknown>).incoming as import('node:http').IncomingMessage

	let body: unknown
	try {
		body = await c.req.json()
	} catch {
		return c.json(createApiError('BAD_REQUEST', 'Invalid JSON in request body'), 400)
	}

	logger.info('Meta MCP request', {
		workspaceId,
		actorId,
		method: (body as { method?: string })?.method,
	})

	await mcpServer.connect(transport)
	await transport.handleRequest(nodeReq, nodeRes, body)

	return new Response(null, { headers: { 'x-hono-already-sent': '1' } })
})

app.get('/', (c) => c.text('Method Not Allowed', 405))
app.delete('/', (c) => c.text('Method Not Allowed', 405))

export default app
