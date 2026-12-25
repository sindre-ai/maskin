import type { Database } from '@maskin/db'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../../lib/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
const recordEvent = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined))
vi.mock('../../../../../lib/events/record-event', () => ({ recordEvent }))

import type { AgentAccess } from '../../../../../lib/integrations/agent-access'
import { flatLevels } from '../../../../../lib/integrations/agent-access'
import {
	DAY_MS,
	type MetaCredentials,
} from '../../../../../lib/integrations/providers/meta/credentials'
import {
	type MetaMcpContext,
	createMetaMcpServer,
} from '../../../../../lib/integrations/providers/meta/mcp-server'
import {
	metaError,
	ok,
	refused,
	runMetaTool,
} from '../../../../../lib/integrations/providers/meta/tool-call'
import { gateMcpServer } from '../../../../../lib/integrations/tool-gate'
import { classifyTool } from '../../../../../lib/integrations/tool-kinds'

const SYSTEM_TOKEN = 'SYSTEM-TOKEN-SECRET-VALUE-0001'
const ADMIN_TOKEN = 'ADMIN-TOKEN-SECRET-VALUE-0002'
const NOW = Date.now()

const credentials = (system: number | null = NOW + 40 * DAY_MS): MetaCredentials => ({
	appId: '111',
	appSecret: 'app-secret-value',
	verifyToken: 'verify',
	system: { token: SYSTEM_TOKEN, expiresAt: system, checkedAt: NOW },
	admin: { token: ADMIN_TOKEN, expiresAt: null, checkedAt: NOW },
})

async function connect(overrides: Partial<MetaMcpContext> = {}, access?: AgentAccess) {
	const trackToolCalled = vi.fn(async () => undefined)
	const ctx: MetaMcpContext = {
		db: {} as Database,
		workspaceId: 'ws-1',
		actorId: 'agent-1',
		sessionId: 'sess-1',
		integrationId: 'int-1',
		loadCredentials: async () => credentials(),
		trackToolCalled,
		...overrides,
	}
	const server = createMetaMcpServer(
		ctx,
		access
			? (s) =>
					gateMcpServer(s, {
						db: ctx.db,
						workspaceId: ctx.workspaceId,
						actorId: ctx.actorId,
						integrationId: 'int-1',
						provider: 'meta',
						providerLabel: 'Meta',
						levels: flatLevels(access),
					})
			: undefined,
	)
	const client = new Client({ name: 'c', version: '0.0.0' })
	const [a, b] = InMemoryTransport.createLinkedPair()
	await Promise.all([server.connect(a), client.connect(b)])
	return { client, trackToolCalled }
}

const payload = (r: Awaited<ReturnType<Client['callTool']>>) =>
	JSON.parse((r.content as Array<{ text: string }>)[0].text)

describe('Meta MCP server', () => {
	it('lists the status tool, classified as a read', async () => {
		const { client } = await connect()
		const { tools } = await client.listTools()
		expect(tools.map((t) => t.name)).toEqual(['meta_connection_status'])
		expect(classifyTool('meta', 'meta_connection_status', undefined)).toBe('read')
	})

	it('reports expiry and never returns a token or the app secret', async () => {
		const { client } = await connect()
		const res = await client.callTool({ name: 'meta_connection_status', arguments: {} })
		const body = payload(res)
		expect(body.connected).toBe(true)
		expect(body.system_token.days_left).toBe(39)
		expect(body.admin_token).toEqual({ expires_at: null, days_left: null })
		const text = JSON.stringify(res)
		for (const secret of [SYSTEM_TOKEN, ADMIN_TOKEN, 'app-secret-value']) {
			expect(text).not.toContain(secret)
		}
	})

	it('fires integration_tool_called once with provider meta, the tool name and success', async () => {
		const { client, trackToolCalled } = await connect()
		await client.callTool({ name: 'meta_connection_status', arguments: {} })
		expect(trackToolCalled).toHaveBeenCalledOnce()
		expect(trackToolCalled).toHaveBeenCalledWith({
			provider: 'meta',
			tool: 'meta_connection_status',
			outcome: 'success',
			errorCode: null,
			actorId: 'agent-1',
			sessionId: 'sess-1',
			workspaceId: 'ws-1',
			integrationId: 'int-1',
		})
	})

	it('refuses with a plain sentence when the token has expired, and counts it as our guard', async () => {
		const { client, trackToolCalled } = await connect({
			loadCredentials: async () => credentials(NOW - DAY_MS),
		})
		const res = await client.callTool({ name: 'meta_connection_status', arguments: {} })
		expect(res.isError).toBe(true)
		expect(payload(res).error).toMatchObject({ code: 'TOKEN_EXPIRED', refused_by: 'maskin' })
		expect(trackToolCalled).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: 'refused_by_guard', errorCode: 'TOKEN_EXPIRED' }),
		)
	})

	it('answers NOT_CONNECTED when the workspace has no connection', async () => {
		const { client } = await connect({ integrationId: null, loadCredentials: undefined })
		const res = await client.callTool({ name: 'meta_connection_status', arguments: {} })
		expect(payload(res).error.code).toBe('NOT_CONNECTED')
	})

	it('lets a Read agent use the status tool and refuses an agent with no access', async () => {
		const read = await connect({}, 'read')
		expect(
			(await read.client.callTool({ name: 'meta_connection_status', arguments: {} })).isError,
		).toBeFalsy()
		const none = await connect({}, 'none')
		expect(
			(await none.client.callTool({ name: 'meta_connection_status', arguments: {} })).isError,
		).toBe(true)
	})
})

describe('runMetaTool', () => {
	const ctx = {
		workspaceId: 'ws-1',
		actorId: 'agent-1',
		integrationId: 'int-1',
	}
	it('separates success, refused by our guard and error from Meta, with codes and no text', async () => {
		const track = vi.fn(async () => undefined)
		const c = { ...ctx, trackToolCalled: track }
		await runMetaTool(c, 'instagram_publish', async () => ok({ id: 'm1' }))
		await runMetaTool(c, 'whatsapp_send', async () => refused('WINDOW_CLOSED', 'closed'))
		await runMetaTool(c, 'page_role_assign', async () =>
			metaError({
				kind: 'permission',
				code: '200',
				subcode: null,
				message: 'secret words',
				status: 403,
			}),
		)
		const sent = track.mock.calls.map(([e]) => e as unknown as Record<string, unknown>)
		expect(sent.map((e) => [e.tool, e.outcome, e.errorCode])).toEqual([
			['instagram_publish', 'success', null],
			['whatsapp_send', 'refused_by_guard', 'WINDOW_CLOSED'],
			['page_role_assign', 'error_from_meta', '200'],
		])
		expect(JSON.stringify(sent)).not.toContain('secret words')
	})

	it('counts a crashing tool body as refused instead of losing the event', async () => {
		const track = vi.fn(async () => undefined)
		const res = await runMetaTool(
			{ ...ctx, trackToolCalled: track },
			'instagram_publish',
			async () => {
				throw new Error('bug with details')
			},
		)
		expect(res.isError).toBe(true)
		expect(JSON.stringify(res)).not.toContain('bug with details')
		expect(track).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'refused_by_guard' }))
	})
})
