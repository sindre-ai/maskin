import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { conversations, integrations, messages, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import { insertActor, insertSession, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: sessionsRoutes } = await import('../../routes/sessions')

/**
 * POST /sessions/:id/integration-owner-card: the route the `request_integration_owner` MCP tool posts to when it
 * runs inside a chat session.
 *
 * Against real Postgres because the behaviour under test is a write: the card has to land as a
 * real `messages` row authored by the agent, carrying the backend-owned
 * `metadata.integration_owner_request` marker.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		sessionManager: Record<string, ReturnType<typeof vi.fn>>
	}
}

function createSessionsApp(actorId: string) {
	const app = new OpenAPIHono<Env>({
		defaultHook: (result, c) => {
			if (!result.success) {
				return c.json(
					createApiError(
						'VALIDATION_ERROR',
						'Request validation failed',
						formatZodError(result.error),
					),
					400,
				)
			}
			return undefined
		},
	})

	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'agent')
		c.set('sessionManager', {
			createSession: vi.fn(),
			writeInput: vi.fn(),
		} as unknown as Env['Variables']['sessionManager'])
		await next()
	})

	app.route('/api/sessions', sessionsRoutes)
	return app
}

function ownerCard(sessionId: string, workspaceId: string, body: Record<string, unknown>) {
	return jsonRequest('POST', `/api/sessions/${sessionId}/integration-owner-card`, body, {
		'X-Workspace-Id': workspaceId,
	})
}

describe('POST /sessions/:id/integration-owner-card', () => {
	let workspaceId: string
	let agentId: string
	let humanId: string
	let conversationId: string
	let integrationId: string

	beforeEach(async () => {
		humanId = getTestActorId()
		const ws = await insertWorkspace(db, humanId)
		if (!ws) throw new Error('failed to seed workspace')
		workspaceId = ws.id
		const agent = await insertActor(db, { type: 'agent' })
		if (!agent) throw new Error('failed to seed agent')
		agentId = agent.id
		await db.insert(workspaceMembers).values({ workspaceId, actorId: agentId, role: 'member' })
		const [conversation] = await db
			.insert(conversations)
			.values({ workspaceId, title: 'Test chat', createdBy: humanId })
			.returning()
		if (!conversation) throw new Error('failed to seed conversation')
		conversationId = conversation.id
		const [integration] = await db
			.insert(integrations)
			.values({
				workspaceId,
				provider: 'slack',
				status: 'active',
				credentials: 'x',
				createdBy: humanId,
			})
			.returning()
		if (!integration) throw new Error('failed to seed integration')
		integrationId = integration.id
	})

	async function chatSession() {
		const session = await insertSession(db, workspaceId, agentId, humanId, {
			interactive: true,
			conversationId,
			status: 'running',
		})
		if (!session) throw new Error('failed to seed session')
		return session
	}

	it('posts the card for the person who connected it, holding no access change', async () => {
		const session = await chatSession()
		const res = await createSessionsApp(agentId).request(
			ownerCard(session.id, workspaceId, { integration_id: integrationId }),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as { posted: boolean; message_id: number }
		expect(body.posted).toBe(true)

		const rows = await db.select().from(messages).where(eq(messages.conversationId, conversationId))
		expect(rows).toHaveLength(1)
		expect(rows[0]?.actorId).toBe(agentId)
		const card = (rows[0]?.metadata as Record<string, unknown>).integration_owner_request as Record<
			string,
			unknown
		>
		expect(card).toMatchObject({
			session_id: session.id,
			integration_id: integrationId,
			provider: 'slack',
			for_actor_id: humanId,
		})
	})

	it('posts nothing when the integration already has an owner', async () => {
		await db
			.update(integrations)
			.set({ ownerActorId: agentId })
			.where(eq(integrations.id, integrationId))
		const session = await chatSession()
		const res = await createSessionsApp(agentId).request(
			ownerCard(session.id, workspaceId, { integration_id: integrationId }),
		)
		expect(res.status).toBe(200)
		expect(((await res.json()) as { posted: boolean }).posted).toBe(false)
		const rows = await db.select().from(messages).where(eq(messages.conversationId, conversationId))
		expect(rows).toHaveLength(0)
	})

	it('404s for an integration that is not connected here', async () => {
		const session = await chatSession()
		const res = await createSessionsApp(agentId).request(
			ownerCard(session.id, workspaceId, { integration_id: crypto.randomUUID() }),
		)
		expect(res.status).toBe(404)
	})
})
