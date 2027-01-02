import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { installedLoops, marketplaceLoops, objects } from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

// The rung function answers Do for everyone today. Here it answers what each test says, to show
// that every route an agent can write objects through asks it, and that a person is never asked.
const { rungMock } = vi.hoisted(() => ({ rungMock: vi.fn() }))
vi.mock('../../lib/object-write-rung', () => ({ resolveObjectWriteRung: rungMock }))

const { default: objectsRoutes } = await import('../../routes/objects')
const { default: installedLoopsRoutes } = await import('../../routes/installed-loops')

// A bet cannot move to active until its success event can be counted; these cases are about access, not that rule.
const SUCCESS_EVENT = { success_event: 'none, internal | guard: access test | threshold: <= 0' }

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		workspaceRole: string
		notifyBridge: PgNotifyBridge
		agentStorage: never
	}
}

function appAs(actorId: string, actorType: 'human' | 'agent') {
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
		c.set('workspaceRole', 'owner')
		c.set('notifyBridge', {} as PgNotifyBridge)
		c.set('agentStorage', {} as never)
		await next()
	})
	app.route('/api/objects', objectsRoutes)
	app.route('/api/installed-loops', installedLoopsRoutes as never)
	return app
}

async function setup() {
	const person = getTestActorId()
	const workspace = await insertWorkspace(db, person)
	const agent = await insertActor(db, { type: 'agent', name: 'Doer' })
	await ensureWorkspaceMember(db, workspace.id, agent.id)
	return { person, workspace, agent }
}

async function statusOf(id: string) {
	const [row] = await db.select({ status: objects.status }).from(objects).where(eq(objects.id, id))
	return row?.status
}

async function exists(id: string) {
	const rows = await db.select({ id: objects.id }).from(objects).where(eq(objects.id, id))
	return rows.length === 1
}

beforeEach(() => {
	rungMock.mockReset()
	rungMock.mockResolvedValue('do')
})

describe('PATCH /api/objects/{id}', () => {
	it('holds an agent’s move of a bet from define to active at Ask, and writes nothing', async () => {
		const { person, workspace, agent } = await setup()
		const bet = await insertObject(db, workspace.id, person, { type: 'bet', status: 'define' })
		rungMock.mockResolvedValue('ask')

		const res = await appAs(agent.id, 'agent').request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'active' }),
		)

		expect(res.status).toBe(409)
		expect(await statusOf(bet.id)).toBe('define')
		expect(rungMock).toHaveBeenCalledTimes(1)
		expect(rungMock.mock.calls[0]?.[1]).toMatchObject({
			agentId: agent.id,
			objectId: bet.id,
			fromStatus: 'define',
			toStatus: 'active',
			via: 'update',
		})
	})

	it('refuses at Off with a 403 and writes nothing', async () => {
		const { person, workspace, agent } = await setup()
		const bet = await insertObject(db, workspace.id, person, { type: 'bet', status: 'live' })
		rungMock.mockResolvedValue('off')

		const res = await appAs(agent.id, 'agent').request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'succeeded' }),
		)

		expect(res.status).toBe(403)
		expect(await statusOf(bet.id)).toBe('live')
	})

	it('holds an edit of an object another actor created, and lets the agent edit its own', async () => {
		const { person, workspace, agent } = await setup()
		const theirs = await insertObject(db, workspace.id, person, { type: 'task', status: 'todo' })
		const mine = await insertObject(db, workspace.id, agent.id, { type: 'task', status: 'todo' })
		rungMock.mockResolvedValue('ask')
		const app = appAs(agent.id, 'agent')

		const held = await app.request(
			jsonRequest('PATCH', `/api/objects/${theirs.id}`, { title: 'Changed' }),
		)
		const own = await app.request(
			jsonRequest('PATCH', `/api/objects/${mine.id}`, { title: 'Changed' }),
		)

		expect(held.status).toBe(409)
		expect(own.status).toBe(200)
		expect(rungMock).toHaveBeenCalledTimes(1)
	})

	it('changes nothing at Do: the same write goes through as before', async () => {
		const { person, workspace, agent } = await setup()
		const bet = await insertObject(db, workspace.id, person, {
			type: 'bet',
			status: 'define',
			metadata: SUCCESS_EVENT,
		})

		const res = await appAs(agent.id, 'agent').request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'active' }),
		)

		expect(res.status).toBe(200)
		expect(await statusOf(bet.id)).toBe('active')
	})

	it('never asks about a person’s change', async () => {
		const { person, workspace } = await setup()
		const bet = await insertObject(db, workspace.id, person, {
			type: 'bet',
			status: 'define',
			metadata: SUCCESS_EVENT,
		})
		rungMock.mockResolvedValue('off')

		const res = await appAs(person, 'human').request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { status: 'active' }),
		)

		expect(res.status).toBe(200)
		expect(rungMock).not.toHaveBeenCalled()
	})
})

describe('POST /api/objects/bulk-update', () => {
	it('checks each item: the other actor’s item is held, the agent’s own is written', async () => {
		const { person, workspace, agent } = await setup()
		const theirs = await insertObject(db, workspace.id, person, { type: 'task', status: 'todo' })
		const mine = await insertObject(db, workspace.id, agent.id, { type: 'task', status: 'todo' })
		rungMock.mockResolvedValue('ask')

		const res = await appAs(agent.id, 'agent').request(
			jsonRequest(
				'POST',
				'/api/objects/bulk-update',
				{ ids: [theirs.id, mine.id], patch: { title: 'Changed' } },
				{ 'x-workspace-id': workspace.id },
			),
		)

		expect(res.status).toBe(200)
		const body = (await res.json()) as { results: { id: string; ok: boolean; error?: string }[] }
		expect(body.results.find((r) => r.id === theirs.id)).toMatchObject({ ok: false })
		expect(body.results.find((r) => r.id === mine.id)).toMatchObject({ ok: true })
		expect(rungMock).toHaveBeenCalledTimes(1)
		expect(rungMock.mock.calls[0]?.[1]).toMatchObject({ objectId: theirs.id, via: 'bulk_update' })
	})

	it('holds a bulk move of bets to active', async () => {
		const { workspace, agent } = await setup()
		const a = await insertObject(db, workspace.id, agent.id, { type: 'bet', status: 'define' })
		const b = await insertObject(db, workspace.id, agent.id, { type: 'bet', status: 'define' })
		rungMock.mockResolvedValue('ask')

		const res = await appAs(agent.id, 'agent').request(
			jsonRequest(
				'POST',
				'/api/objects/bulk-update',
				{ ids: [a.id, b.id], patch: { status: 'active' } },
				{ 'x-workspace-id': workspace.id },
			),
		)

		expect(res.status).toBe(200)
		expect(await statusOf(a.id)).toBe('define')
		expect(await statusOf(b.id)).toBe('define')
		expect(rungMock).toHaveBeenCalledTimes(2)
	})

	it('never asks about a person’s bulk change', async () => {
		const { person, workspace } = await setup()
		const a = await insertObject(db, workspace.id, person, {
			type: 'bet',
			status: 'define',
			metadata: SUCCESS_EVENT,
		})
		rungMock.mockResolvedValue('off')

		const res = await appAs(person, 'human').request(
			jsonRequest(
				'POST',
				'/api/objects/bulk-update',
				{ ids: [a.id], patch: { status: 'active' } },
				{ 'x-workspace-id': workspace.id },
			),
		)

		expect(res.status).toBe(200)
		expect(await statusOf(a.id)).toBe('active')
		expect(rungMock).not.toHaveBeenCalled()
	})
})

describe('DELETE /api/objects/{id}', () => {
	it('holds an agent’s delete at Ask and keeps the object', async () => {
		const { workspace, agent } = await setup()
		const own = await insertObject(db, workspace.id, agent.id, { type: 'task', status: 'todo' })
		rungMock.mockResolvedValue('ask')

		const res = await appAs(agent.id, 'agent').request(
			jsonRequest('DELETE', `/api/objects/${own.id}`),
		)

		expect(res.status).toBe(409)
		expect(await exists(own.id)).toBe(true)
		expect(rungMock.mock.calls[0]?.[1]).toMatchObject({ via: 'delete', kinds: ['delete'] })
	})

	it('refuses at Read with a 403', async () => {
		const { workspace, agent } = await setup()
		const own = await insertObject(db, workspace.id, agent.id, { type: 'task', status: 'todo' })
		rungMock.mockResolvedValue('read')

		const res = await appAs(agent.id, 'agent').request(
			jsonRequest('DELETE', `/api/objects/${own.id}`),
		)

		expect(res.status).toBe(403)
		expect(await exists(own.id)).toBe(true)
	})

	it('deletes at Do, as before, and never asks about a person’s delete', async () => {
		const { person, workspace, agent } = await setup()
		const byAgent = await insertObject(db, workspace.id, agent.id, { type: 'task', status: 'todo' })
		const byPerson = await insertObject(db, workspace.id, person, { type: 'task', status: 'todo' })

		const agentRes = await appAs(agent.id, 'agent').request(
			jsonRequest('DELETE', `/api/objects/${byAgent.id}`),
		)
		expect(agentRes.status).toBe(200)
		expect(await exists(byAgent.id)).toBe(false)

		rungMock.mockClear()
		rungMock.mockResolvedValue('off')
		const personRes = await appAs(person, 'human').request(
			jsonRequest('DELETE', `/api/objects/${byPerson.id}`),
		)
		expect(personRes.status).toBe(200)
		expect(rungMock).not.toHaveBeenCalled()
	})
})

describe('DELETE /api/installed-loops/{id}', () => {
	it('holds an agent’s uninstall at Ask, and the flow object and the install stay', async () => {
		const { person, workspace, agent } = await setup()
		const flow = await insertObject(db, workspace.id, person, { type: 'loop', status: 'live' })
		const [source] = await db
			.insert(marketplaceLoops)
			.values({
				name: 'Test flow',
				slug: `test-flow-${flow.id.slice(0, 8)}`,
				description: 'A flow',
				version: '1.0.0',
			})
			.returning()
		const [install] = await db
			.insert(installedLoops)
			.values({
				workspaceId: workspace.id,
				sourceLoopId: (source as { id: string }).id,
				objectId: flow.id,
				installedVersion: '1.0.0',
			})
			.returning()
		rungMock.mockResolvedValue('ask')

		const res = await appAs(agent.id, 'agent').request(
			jsonRequest('DELETE', `/api/installed-loops/${(install as { id: string }).id}`, {
				keepProvisionedItems: false,
			}),
		)

		expect(res.status).toBe(403)
		expect(await exists(flow.id)).toBe(true)
		const kept = await db
			.select({ id: installedLoops.id })
			.from(installedLoops)
			.where(eq(installedLoops.id, (install as { id: string }).id))
		expect(kept).toHaveLength(1)
		expect(rungMock.mock.calls[0]?.[1]).toMatchObject({
			via: 'uninstall_flow',
			objectId: flow.id,
			kinds: ['delete'],
		})
	})
})
