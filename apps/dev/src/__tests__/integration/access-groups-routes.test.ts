import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	type GroupLevels,
	agentGrants,
	conversations,
	integrations,
	messages,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import { describeAgentAccess } from '../../lib/integrations/agent-access-view'
import { insertActor, insertAgentGrant, insertSession, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: sessionsRoutes } = await import('../../routes/sessions')
const { default: grantsRoutes } = await import('../../routes/integrations-grants')

/**
 * Action groups on the screens' routes, against real Postgres: a level saved per group (LinkedIn
 * posts at Full, messages at Draft) on an agent's entry and on the default, that a write which
 * leaves the groups out keeps them (an old iPhone build sends only a level), what an agent can ask
 * for in a card and what Allow gives it.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		workspaceRole?: string
		sessionManager: Record<string, ReturnType<typeof vi.fn>>
	}
}

function appFor(actorId: string, actorType: 'human' | 'agent') {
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
		c.set('actorType', actorType)
		c.set('sessionManager', {
			stopSession: vi.fn(async () => {}),
			findConversationSessionAnyActive: vi.fn(async () => null),
			createSession: vi.fn(),
			writeInput: vi.fn(),
		} as unknown as Env['Variables']['sessionManager'])
		await next()
	})
	app.route('/api/sessions', sessionsRoutes)
	app.route('/api/integrations', grantsRoutes as never)
	return app
}

async function setup(provider = 'linkedin-unipile') {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	const [conversation] = await db
		.insert(conversations)
		.values({ workspaceId: ws.id, title: 'Chat', createdBy: human })
		.returning()
	const session = await insertSession(db, ws.id, agent.id, human, {
		interactive: true,
		conversationId: conversation.id,
		status: 'running',
	})
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider,
			status: 'active',
			credentials: 'x',
			defaultAgentAccess: 'read',
			createdBy: human,
		})
		.returning()
	if (!integration) throw new Error('integration was not inserted')
	return { human, ws, agent, conversation, session, integration }
}
type Setup = Awaited<ReturnType<typeof setup>>

const H = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

const person = (s: Setup) => appFor(s.human, 'human')

const putGrant = (s: Setup, body: unknown) =>
	person(s).request(
		jsonRequest(
			'PUT',
			`/api/integrations/${s.integration.id}/grants/${s.agent.id}`,
			body,
			H(s.ws.id),
		),
	)

const putDefault = (s: Setup, body: unknown) =>
	person(s).request(
		jsonRequest('PUT', `/api/integrations/${s.integration.id}/default-access`, body, H(s.ws.id)),
	)

const getGrants = async (s: Setup) =>
	(await (
		await person(s).request(
			new Request(`http://localhost/api/integrations/${s.integration.id}/grants`, {
				headers: H(s.ws.id),
			}),
		)
	).json()) as {
		defaultAgentAccess: string
		defaultGroupLevels: GroupLevels | null
		grants: { actorId: string; access: string; groupLevels: GroupLevels | null }[]
	}

const savedGroups = async (s: Setup) =>
	(
		await db
			.select({ groupLevels: agentGrants.groupLevels })
			.from(agentGrants)
			.where(
				and(eq(agentGrants.integrationId, s.integration.id), eq(agentGrants.actorId, s.agent.id)),
			)
	)[0]?.groupLevels

const card = (s: Setup, body: unknown) =>
	appFor(s.agent.id, 'agent').request(
		jsonRequest('POST', `/api/sessions/${s.session.id}/integration-access-card`, body, H(s.ws.id)),
	)

const allow = (s: Setup, body: unknown) =>
	person(s).request(
		jsonRequest('POST', `/api/integrations/${s.integration.id}/allow-access`, body, H(s.ws.id)),
	)

describe('PUT /integrations/:id/grants/:actorId with groups (Integration)', () => {
	it('saves LinkedIn posts at Full and messages at Draft on one agent in one write, and lists them', async () => {
		const s = await setup()

		const res = await putGrant(s, {
			access: 'read',
			groupLevels: { posts: 'read_write', messages: 'draft' },
		})

		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({
			access: 'read',
			groupLevels: { posts: 'read_write', messages: 'draft' },
		})
		expect(await savedGroups(s)).toEqual({ posts: 'read_write', messages: 'draft' })
		const listed = await getGrants(s)
		expect(listed.grants).toEqual([
			{
				actorId: s.agent.id,
				access: 'read',
				groupLevels: { posts: 'read_write', messages: 'draft' },
			},
		])
	})

	it('keeps the saved groups when a write leaves them out, as an app that only sends a level does', async () => {
		const s = await setup()
		await putGrant(s, { access: 'read', groupLevels: { posts: 'read_write' } })

		expect((await putGrant(s, { access: 'draft' })).status).toBe(200)

		expect(await savedGroups(s)).toEqual({ posts: 'read_write' })
	})

	it('gives an agent that takes an entry of its own the default’s groups, so they are not lost', async () => {
		const s = await setup()
		await putDefault(s, { defaultAgentAccess: 'read', defaultGroupLevels: { messages: 'draft' } })

		// A person adds the agent with only a level, as the Add an agent picker and old apps do.
		const res = await putGrant(s, { access: 'read_write' })

		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ groupLevels: { messages: 'draft' } })
		expect(await savedGroups(s)).toEqual({ messages: 'draft' })
	})

	it('lists the group a row inherits from a default set after the row was added', async () => {
		const s = await setup()
		// The row predates the default, so it stores no group of its own.
		await putGrant(s, { access: 'read_write' })
		await putDefault(s, {
			defaultAgentAccess: 'read',
			defaultGroupLevels: { messages: 'draft' },
		})

		expect(await savedGroups(s)).toBeNull()
		expect((await getGrants(s)).grants[0]?.groupLevels).toEqual({ messages: 'draft' })
	})

	it('clears the groups with null, and drops a group key the provider does not have', async () => {
		const s = await setup()
		await putGrant(s, { access: 'read', groupLevels: { posts: 'read_write', nonsense: 'read' } })
		expect(await savedGroups(s)).toEqual({ posts: 'read_write' })

		await putGrant(s, { access: 'read', groupLevels: null })

		expect(await savedGroups(s)).toBeNull()
	})

	it('refuses Draft on a group with no draft path, naming the group, and saves nothing', async () => {
		const s = await setup()

		const res = await putGrant(s, { access: 'read', groupLevels: { withdraw_delete: 'draft' } })

		expect(res.status).toBe(400)
		expect(JSON.stringify(await res.json())).toContain('Withdraw and delete')
		expect(await savedGroups(s)).toBeUndefined()
	})

	it('refuses a level that is not read, draft or read_write for a group', async () => {
		const s = await setup()

		expect((await putGrant(s, { access: 'read', groupLevels: { posts: 'none' } })).status).toBe(400)
	})

	it('writes the group levels before and after on the audit event', async () => {
		const s = await setup()
		await putGrant(s, { access: 'read', groupLevels: { posts: 'read_write' } })
		await putGrant(s, { access: 'read', groupLevels: { posts: 'read' } })

		const rows = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, s.integration.id), eq(events.entityType, 'integration')))
		const data = rows.map((r) => r.data as Record<string, unknown>)
		expect(data).toContainEqual(
			expect.objectContaining({
				change: 'agent_grant',
				group_levels_before: { posts: 'read_write' },
				group_levels_after: { posts: 'read' },
			}),
		)
	})
})

describe('PUT /integrations/:id/default-access with groups (Integration)', () => {
	it('saves group levels for agents without an entry, keeps them when left out, clears them with null', async () => {
		const s = await setup()

		const res = await putDefault(s, {
			defaultAgentAccess: 'read',
			defaultGroupLevels: { comments: 'draft' },
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			defaultAgentAccess: 'read',
			defaultGroupLevels: { comments: 'draft' },
		})
		expect((await getGrants(s)).defaultGroupLevels).toEqual({ comments: 'draft' })

		await putDefault(s, { defaultAgentAccess: 'draft' })
		expect((await getGrants(s)).defaultGroupLevels).toEqual({ comments: 'draft' })

		await putDefault(s, { defaultAgentAccess: 'draft', defaultGroupLevels: null })
		expect((await getGrants(s)).defaultGroupLevels).toBeNull()
	})

	it('refuses Draft on Slack reactions, which have no draft path', async () => {
		const s = await setup('slack')

		const res = await putDefault(s, {
			defaultAgentAccess: 'read',
			defaultGroupLevels: { reactions: 'draft' },
		})

		expect(res.status).toBe(400)
	})
})

describe('what an agent is shown for its groups (Integration)', () => {
	it('lists every group with its level and whether it was set or follows the integration', async () => {
		const s = await setup()
		await insertAgentGrant(db, {
			workspaceId: s.ws.id,
			integrationId: s.integration.id,
			actorId: s.agent.id,
			access: 'read',
			groupLevels: { posts: 'read_write', messages: 'draft' },
			createdBy: s.human,
		})

		const view = await describeAgentAccess(db, s.ws.id, s.agent.id)

		const row = view.integrations.find((i) => i.integration_id === s.integration.id)
		expect(row?.access).toBe('read')
		expect(row?.groups.map((g) => [g.key, g.level, g.source])).toEqual([
			['posts', 'read_write', 'group'],
			['comments', 'read', 'integration'],
			['messages', 'draft', 'group'],
			['connection_requests', 'read', 'integration'],
			['withdraw_delete', 'read', 'integration'],
		])
		// Draft is a choice for four of the five LinkedIn groups.
		expect(row?.groups.map((g) => g.draft)).toEqual([true, true, true, true, false])
	})

	it('has no groups on an integration that has none', async () => {
		const s = await setup('github')

		const view = await describeAgentAccess(db, s.ws.id, s.agent.id)

		expect(view.integrations.find((i) => i.integration_id === s.integration.id)?.groups).toEqual([])
	})
})

describe('request_integration_access with groups (Integration)', () => {
	it('posts a card that names the groups and shows Read to a build that cannot read Draft', async () => {
		const s = await setup()

		const res = await card(s, {
			integration_id: s.integration.id,
			level: 'draft',
			groups: { posts: 'read_write' },
		})

		expect(res.status).toBe(200)
		const rows = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, s.conversation.id))
		const request = (
			rows[0]?.metadata as {
				integration_access_request: {
					level: string
					asked_level: string
					groups: { key: string; label: string; level: string }[]
				}
			}
		).integration_access_request
		expect(request.level).toBe('read')
		expect(request.asked_level).toBe('draft')
		expect(request.groups).toEqual([{ key: 'posts', label: 'Posts', level: 'read_write' }])
		expect(rows[0]?.content).toContain('Full access for posts')
	})

	it('posts nothing when the agent already has the group at that level', async () => {
		const s = await setup()
		await insertAgentGrant(db, {
			workspaceId: s.ws.id,
			integrationId: s.integration.id,
			actorId: s.agent.id,
			access: 'read',
			groupLevels: { posts: 'read_write' },
			createdBy: s.human,
		})

		const res = await card(s, {
			integration_id: s.integration.id,
			level: 'read',
			groups: { posts: 'read_write' },
		})

		expect(await res.json()).toMatchObject({ posted: false, already_granted: true })
	})

	it('still posts when the level is covered but a group is not', async () => {
		const s = await setup()
		await insertAgentGrant(db, {
			workspaceId: s.ws.id,
			integrationId: s.integration.id,
			actorId: s.agent.id,
			access: 'read',
			createdBy: s.human,
		})

		const res = await card(s, {
			integration_id: s.integration.id,
			level: 'read',
			groups: { messages: 'draft' },
		})

		expect(await res.json()).toMatchObject({ posted: true })
	})

	it('refuses Draft for a group with no draft path, naming it', async () => {
		const s = await setup()

		const res = await card(s, {
			integration_id: s.integration.id,
			level: 'read',
			groups: { withdraw_delete: 'draft' },
		})

		expect(res.status).toBe(400)
		expect(JSON.stringify(await res.json())).toContain('Withdraw and delete')
	})
})

describe('POST /integrations/:id/allow-access with groups (Integration)', () => {
	it('raises only the asked group and leaves the level for the rest where it was', async () => {
		const s = await setup()

		const res = await allow(s, {
			sessionId: s.session.id,
			level: 'read',
			groups: { posts: 'read_write' },
		})

		expect(res.status).toBe(200)
		const [grant] = await db
			.select()
			.from(agentGrants)
			.where(eq(agentGrants.integrationId, s.integration.id))
		expect(grant).toMatchObject({
			actorId: s.agent.id,
			access: 'read',
			groupLevels: { posts: 'read_write' },
		})
	})

	it('never narrows: a group already at Full stays, and the level is not lowered', async () => {
		const s = await setup()
		await insertAgentGrant(db, {
			workspaceId: s.ws.id,
			integrationId: s.integration.id,
			actorId: s.agent.id,
			access: 'draft',
			groupLevels: { posts: 'read_write', comments: 'read_write' },
			createdBy: s.human,
		})

		const res = await allow(s, {
			sessionId: s.session.id,
			level: 'read',
			groups: { posts: 'draft', messages: 'read_write' },
		})

		expect(res.status).toBe(200)
		const [grant] = await db
			.select()
			.from(agentGrants)
			.where(eq(agentGrants.integrationId, s.integration.id))
		expect(grant).toMatchObject({
			access: 'draft',
			groupLevels: { posts: 'read_write', comments: 'read_write', messages: 'read_write' },
		})
	})

	it('says nothing changed when the level and every asked group are already covered', async () => {
		const s = await setup()
		await insertAgentGrant(db, {
			workspaceId: s.ws.id,
			integrationId: s.integration.id,
			actorId: s.agent.id,
			access: 'read_write',
			createdBy: s.human,
		})

		const res = await allow(s, {
			sessionId: s.session.id,
			level: 'read',
			groups: { posts: 'read_write' },
		})

		expect(await res.json()).toMatchObject({ changed: false })
	})

	it('does not allow groups for one chat only', async () => {
		const s = await setup('gmail')

		const res = await allow(s, {
			sessionId: s.session.id,
			level: 'read_write',
			scope: 'chat',
			groups: { send: 'read_write' },
		})

		expect(res.status).toBe(400)
	})
})
