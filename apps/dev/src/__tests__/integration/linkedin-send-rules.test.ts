import { events, INTEGRATION_STATUS_ACTIVE, integrations, mandates } from '@maskin/db/schema'
import type { LinkedInMcpInstanceConfig } from '@maskin/mcp/linkedin'
import { toolName } from '@maskin/mcp/linkedin'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: vi.fn(async () => {}) }))

import { encrypt } from '../../lib/crypto'
import { registerLinkedInMcpInstance } from '../../lib/integrations/providers/linkedin-unipile/mcp-server'
import { __setLinkedInClientForTests } from '../../lib/integrations/providers/linkedin-unipile/operations'
import type { LinkedInClient } from '../../lib/integrations/providers/linkedin-unipile/unipile-client'
import { AUTO_SENT_ACTION } from '../../lib/object-delivery'
import { insertAgentGrant, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The mandate rules on the LinkedIn send tools, for an agent set to always allow. A workspace with
 * no rows keeps today's behaviour: the call goes out as given. From the first row on, a direct call
 * with text and a draft with no approval are held by the rules and the hard floors, with one fixed
 * wording naming the cause. Driven through a real MCP client and server pair against real Postgres.
 * The Unipile client is our own stub: this proves what we send and hold, not what LinkedIn does.
 */

beforeAll(() => {
	process.env.INTEGRATION_ENCRYPTION_KEY = 'a'.repeat(64)
	process.env.UNIPILE_BASE_URL = 'http://ignored-by-test-stub'
	process.env.UNIPILE_API_KEY = 'ignored-by-test-stub'
})

afterAll(() => {
	__setLinkedInClientForTests(null)
})

beforeEach(() => {
	__setLinkedInClientForTests(null)
})

const json = (body: unknown) => ({ status: 200, body, headers: {} })
const started = { object: 'ChatStarted', chat_id: 'chat-1', message_id: 'msg-1' }

function stubClient() {
	const sendMessage = vi.fn(async (_payload: Record<string, unknown>) => json(started))
	const reply = vi.fn(async (_payload: Record<string, unknown>) => json(started))
	const sendConnectionRequest = vi.fn(async () => json({ invitation_id: 'inv-1' }))
	const publishPost = vi.fn(async () =>
		json({
			object: 'PostPublished',
			post_id: 'urn:li:share:1',
			published_at: '2026-11-11T10:00:00.000Z',
		}),
	)
	const commentOnPost = vi.fn(async () =>
		json({ comment_id: 'cmt-1', commented_at: '2026-11-11T10:00:00.000Z' }),
	)
	const replyToComment = vi.fn(async () =>
		json({ comment_id: 'rep-1', commented_at: '2026-11-11T10:00:00.000Z' }),
	)
	const editPost = vi.fn(async () => json({ edited_at: '2026-11-11T10:00:00.000Z' }))
	const getProfile = vi.fn(async () =>
		json({
			id: 'ACoRecipient',
			display_name: 'Ada Lovelace',
			specifics: { network_distance: 'SECOND_DEGREE' },
		}),
	)
	const getInmailCredits = vi.fn(async () => json({ credits: { classic: 15 } }))
	const client = {
		sendMessage,
		reply,
		sendConnectionRequest,
		publishPost,
		commentOnPost,
		replyToComment,
		editPost,
		getProfile,
		getInmailCredits,
	} as unknown as LinkedInClient
	__setLinkedInClientForTests(() => client)
	return {
		sendMessage,
		reply,
		sendConnectionRequest,
		publishPost,
		commentOnPost,
		replyToComment,
		editPost,
	}
}

const ALL_ROW_KINDS = [
	'linkedin_message',
	'linkedin_connection_request',
	'linkedin_post',
	'linkedin_comment',
	'linkedin_comment_reply',
	'linkedin_post_edit',
]

async function connect(withRows: boolean, rowKinds: string[] = ALL_ROW_KINDS) {
	const actorId = getTestActorId()
	const ws = await insertWorkspace(db, actorId)
	if (withRows) {
		await db.insert(mandates).values(
			rowKinds.map((kind) => ({
				workspaceId: ws.id,
				kind,
				tier: 'ask' as const,
				source: 'person' as const,
			})),
		)
	}
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'linkedin-unipile',
			status: INTEGRATION_STATUS_ACTIVE,
			credentials: encrypt(JSON.stringify({ account_id: 'acc-1', account_status: 'OK' })),
			actorId,
			createdBy: actorId,
		})
		.returning()
	if (!integration) throw new Error('integration was not inserted')
	// The agent has Full on LinkedIn, so a send goes out as given and only the rules can hold it.
	await insertAgentGrant(db, {
		workspaceId: ws.id,
		integrationId: integration.id,
		actorId,
		access: 'read_write',
	})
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
		unipileAccountId: 'acc-1',
	}
	const server = new McpServer({ name: 'test', version: '1.0.0' })
	registerLinkedInMcpInstance(server, cfg, { db, actorId, workspaceId: ws.id })
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
	await server.connect(serverSide)
	const mcp = new Client({ name: 'test-client', version: '1.0.0' })
	await mcp.connect(clientSide)
	const call = (tool: string, args: Record<string, unknown>) =>
		mcp.callTool({ name: toolName(cfg, tool), arguments: args })
	return { integrationId: integration.id, workspaceId: ws.id, actorId, call }
}

const textOf = (result: unknown) =>
	((result as { content?: Array<{ text?: string }> }).content ?? [])
		.map((c) => c.text ?? '')
		.join('')

const DIRECT_SENDS: Array<[string, string, Record<string, unknown>]> = [
	[
		'send_message',
		'sendMessage',
		{ recipient_urn: 'ACoAAA1', body: 'Hej Ada', idempotency_key: 'k1' },
	],
	['reply', 'reply', { thread_id: 'thread-1', body: 'Tak', in_reply_to_message_id: 'm-direct-1' }],
	['send_connection_request', 'sendConnectionRequest', { user_id: 'user-direct', message: 'Hej' }],
	['publish_post', 'publishPost', { text: 'Direct post one' }],
	['comment_on_post', 'commentOnPost', { post_id: 'urn:li:activity:1', text: 'Well said' }],
	[
		'reply_to_comment',
		'replyToComment',
		{ comment_id: 'urn:li:comment:(urn:li:activity:1,2)', text: 'Thank you' },
	],
	['edit_post', 'editPost', { post_id: 'urn:li:share:1', text: 'Edited' }],
]

describe('LinkedIn send tools with the mandate rules', () => {
	it.each(DIRECT_SENDS)(
		'%s goes out as given when the workspace has no rows',
		async (tool, stub, args) => {
			const stubs = stubClient()
			const { call } = await connect(false)
			const result = await call(tool, args)
			expect(result.isError).toBeFalsy()
			expect(stubs[stub as keyof typeof stubs]).toHaveBeenCalledTimes(1)
		},
	)

	it.each(DIRECT_SENDS)(
		'%s is held from the first row on, with the cause named',
		async (tool, stub, args) => {
			const stubs = stubClient()
			const { call } = await connect(true)
			const result = await call(tool, args)
			expect(result.isError).toBe(true)
			expect(textOf(result)).toContain('Not sent.')
			expect(stubs[stub as keyof typeof stubs]).not.toHaveBeenCalled()
		},
	)

	// The first contact floor is waived for a connection request at Full, and only for that kind: the
	// rows still apply, so these workspaces have a row for messages and none for invitations.
	it('sends a connection request at Full once rows exist, with no row for invitations', async () => {
		const stubs = stubClient()
		const { call } = await connect(true, ['linkedin_message'])
		const result = await call('send_connection_request', { user_id: 'user-1', message: 'Hej' })
		expect(result.isError).toBeFalsy()
		expect(stubs.sendConnectionRequest).toHaveBeenCalledTimes(1)
	})

	it('still holds a message at Full when the same workspace sends an invitation', async () => {
		const stubs = stubClient()
		const { call } = await connect(true, ['linkedin_message'])
		const result = await call('send_message', {
			recipient_urn: 'ACoAAA1',
			body: 'Hej Ada',
			idempotency_key: 'k-first-contact',
		})
		expect(result.isError).toBe(true)
		expect(textOf(result)).toContain('First contact')
		expect(stubs.sendMessage).not.toHaveBeenCalled()
	})

	it('still holds a connection request that carries a price', async () => {
		const stubs = stubClient()
		const { call } = await connect(true, ['linkedin_message'])
		const result = await call('send_connection_request', {
			user_id: 'user-1',
			message: 'Hej, vores pris er 1.500 kr om måneden',
		})
		expect(result.isError).toBe(true)
		expect(stubs.sendConnectionRequest).not.toHaveBeenCalled()
	})

	it('holds an unapproved draft from the first row on, and does not log it as sent', async () => {
		const stubs = stubClient()
		const { call, workspaceId, actorId } = await connect(true)
		const draft = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			content: 'A short note for the network.',
			metadata: { kind: 'linkedin_post' },
		})
		const result = await call('publish_post', { object_id: draft.id })
		expect(result.isError).toBe(true)
		expect(textOf(result)).toContain('Not sent.')
		expect(stubs.publishPost).not.toHaveBeenCalled()
		const logged = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, draft.id), eq(events.workspaceId, workspaceId)))
		expect(logged.some((e) => e.action === AUTO_SENT_ACTION)).toBe(false)
	})
})
