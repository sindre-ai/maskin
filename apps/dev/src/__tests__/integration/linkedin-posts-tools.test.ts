import { INTEGRATION_STATUS_ACTIVE, integrations, linkedinActions } from '@maskin/db/schema'
import type { LinkedInMcpInstanceConfig } from '@maskin/mcp/linkedin'
import { toolName } from '@maskin/mcp/linkedin'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn(async () => {}) }))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: captureMock }))

import { encrypt } from '../../lib/crypto'
import { POSTS_READS_AUTHOR_ID } from '../../lib/integrations/providers/linkedin-unipile/__mocks__/handlers/posts-reads'
import {
	type LinkedInMockServer,
	startLinkedInMock,
} from '../../lib/integrations/providers/linkedin-unipile/__mocks__/unipile-server'
import { registerLinkedInMcpInstance } from '../../lib/integrations/providers/linkedin-unipile/mcp-server'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The posts, company and like tools with their budget and rules, against real Postgres: the
 * counts, the advisory lock and the log rows only exist in the database. Unipile is our own
 * mock server, so this proves our bookkeeping and what was (not) sent, not LinkedIn's behaviour.
 */

let mock: LinkedInMockServer

beforeAll(async () => {
	process.env.INTEGRATION_ENCRYPTION_KEY = 'a'.repeat(64)
	process.env.UNIPILE_API_KEY = 'test-api-key'
	mock = await startLinkedInMock()
	process.env.UNIPILE_BASE_URL = mock.baseUrl
})

afterAll(async () => {
	await mock.close()
})

beforeEach(() => {
	mock.resetInbox()
	captureMock.mockClear()
})

async function connect() {
	const actorId = getTestActorId()
	const ws = await insertWorkspace(db, actorId)
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'linkedin-unipile',
			status: INTEGRATION_STATUS_ACTIVE,
			credentials: encrypt(JSON.stringify({ account_id: 'acc_1', account_status: 'OK' })),
			actorId,
			createdBy: actorId,
		})
		.returning()
	const cfg: LinkedInMcpInstanceConfig = {
		unipileAccSlug: 'test-acc',
		identityType: 'personal',
		identityUrn: 'urn:li:person:test',
		identitySlug: 'personal',
		displayName: 'Test User',
		mailboxId: null,
		messagingEnabled: true,
		workspaceId: ws.id,
		actorId,
		integrationId: integration.id,
		unipileAccountId: 'acc_1',
	}
	const server = new McpServer({ name: 'test', version: '1.0.0' })
	registerLinkedInMcpInstance(server, cfg, { db, actorId, workspaceId: ws.id })
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
	await server.connect(serverSide)
	const mcp = new Client({ name: 'test-client', version: '1.0.0' })
	await mcp.connect(clientSide)
	return { cfg, mcp, workspaceId: ws.id, actorId, integrationId: integration.id }
}

type Connected = Awaited<ReturnType<typeof connect>>

const rowsFor = (integrationId: string) =>
	db.select().from(linkedinActions).where(eq(linkedinActions.integrationId, integrationId))

/** Seed `count` finished rows, as if the tool had been called that often just now. */
async function seed(
	c: Connected,
	tool: string,
	count: number,
	extra: { targetProviderId?: string; refId?: string; outcome?: string } = {},
) {
	await db.insert(linkedinActions).values(
		Array.from({ length: count }, (_, i) => ({
			workspaceId: c.workspaceId,
			integrationId: c.integrationId,
			actorId: c.actorId,
			tool,
			kind: tool === 'react_to_post' ? 'write' : 'read',
			targetProviderId: extra.targetProviderId ?? `seed-${tool}-${i}`,
			refId: extra.refId ?? (tool === 'react_to_post' ? `seed-post-${i}` : null),
			outcome: extra.outcome ?? 'ok',
		})),
	)
}

function call(c: Connected, verb: string, args: Record<string, unknown>) {
	return c.mcp.callTool({ name: toolName(c.cfg, verb), arguments: args })
}

function text(result: Awaited<ReturnType<typeof call>>): string {
	return (result.content as { text: string }[])[0]?.text ?? ''
}

describe('profile-view budget', () => {
	it('shares 100 a day across get_profile, list_user_posts and get_company, and the 101st sends nothing', async () => {
		const c = await connect()
		await seed(c, 'get_profile', 40)
		await seed(c, 'list_user_posts', 40)
		await seed(c, 'get_company', 20)

		for (const [verb, args] of [
			['get_company', { company: 'analytical-engines' }],
			['list_user_posts', { person: POSTS_READS_AUTHOR_ID }],
			['get_profile', { identifier: 'gracehopper' }],
		] as const) {
			const result = await call(c, verb, args)
			expect(result.isError, verb).toBe(true)
			expect(text(result), verb).toContain('RATE_LIMITED_LINKEDIN')
		}
		expect(mock.inbox()).toHaveLength(0)
		const refused = (await rowsFor(c.integrationId)).filter((r) => r.outcome === 'refused_cap')
		expect(refused.map((r) => r.tool).sort()).toEqual([
			'get_company',
			'get_profile',
			'list_user_posts',
		])
	})

	it('counts the lookup inside list_user_posts as a view of its own', async () => {
		const c = await connect()
		await seed(c, 'get_profile', 98)

		const result = await call(c, 'list_user_posts', { person: 'gracehopper' })
		expect(result.isError).toBeFalsy()
		const rows = await rowsFor(c.integrationId)
		// 98 seeded + the list call + its get_profile lookup = 100 ok rows.
		expect(rows.filter((r) => r.outcome === 'ok')).toHaveLength(100)
		expect(
			rows.filter((r) => r.tool === 'get_profile' && r.targetProviderId === 'mock-user-2'),
		).toHaveLength(1)
		expect(mock.inbox().map((r) => `${r.method} ${r.path}`)).toEqual([
			'GET /v2/acc_1/users/gracehopper',
			'GET /v2/acc_1/users/mock-user-2/posts?limit=10',
		])
	})

	it('sends nothing when a handle can afford the list call but not the lookup', async () => {
		const c = await connect()
		await seed(c, 'get_profile', 99)

		const result = await call(c, 'list_user_posts', { person: 'gracehopper' })
		expect(result.isError).toBe(true)
		expect(text(result)).toContain('RATE_LIMITED_LINKEDIN')
		expect(mock.inbox()).toHaveLength(0)
		const rows = await rowsFor(c.integrationId)
		expect(rows.filter((r) => r.outcome === 'ok')).toHaveLength(99)
		expect(
			rows
				.filter((r) => r.outcome === 'refused_cap')
				.map((r) => r.tool)
				.sort(),
		).toEqual(['get_profile', 'list_user_posts'])
	})

	it('logs the posts read against the author, with no post text', async () => {
		const c = await connect()
		const result = await call(c, 'list_user_posts', { person: POSTS_READS_AUTHOR_ID })
		expect(result.isError).toBeFalsy()
		const [row] = await rowsFor(c.integrationId)
		expect(row).toMatchObject({
			tool: 'list_user_posts',
			kind: 'read',
			targetProviderId: POSTS_READS_AUTHOR_ID,
			outcome: 'ok',
		})
		expect(JSON.stringify(row)).not.toContain('Ada Lovelace')
	})
})
