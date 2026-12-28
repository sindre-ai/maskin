import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, doneWhenLines, objects } from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { writeDraftDoneWhen } from '../../lib/done-when'
import { createApiError, formatZodError } from '../../lib/errors'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

type Env = {
	Variables: { db: Database; actorId: string; actorType: string; notifyBridge: PgNotifyBridge }
}

const { default: objectsRoutes } = await import('../../routes/objects')

/**
 * A bet's goal fields, against real Postgres. An agent sets and updates the deadline and the plan
 * with an ordinary write, a bad value is refused with nothing written, and the object read returns
 * deadline, plan and the done-when list as one goal block for the status view.
 */

function appAs(actorId: string, actorType: 'agent' | 'human') {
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
		c.set('notifyBridge', {} as PgNotifyBridge)
		await next()
	})
	app.route('/api/objects', objectsRoutes)
	return app
}

async function setup() {
	const person = getTestActorId()
	const workspace = await insertWorkspace(db, person)
	const agent = await insertActor(db, { type: 'agent', name: 'Driver' })
	await ensureWorkspaceMember(db, workspace.id, agent.id)
	const bet = await insertObject(db, workspace.id, person, {
		type: 'bet',
		status: 'active',
		driver: agent.id,
	})
	return { person, workspace, agent, bet }
}

describe('a bet carries deadline, plan and done-when as goal fields', () => {
	it('an agent sets the deadline and plan, and the read returns them in the goal block', async () => {
		const { agent, bet } = await setup()
		const app = appAs(agent.id, 'agent')

		const patch = await app.request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, {
				metadata: { deadline: '2027-01-31', plan: '1. Build the list\n2. Send the first ten' },
			}),
		)
		expect(patch.status).toBe(200)

		const res = await app.request(`/api/objects/${bet.id}`)
		expect(res.status).toBe(200)
		const body = (await res.json()) as { goal?: Record<string, unknown> }
		expect(body.goal).toEqual({
			deadline: '2027-01-31',
			plan: '1. Build the list\n2. Send the first ten',
			done_when: null,
		})
	})

	it('an update changes one field and leaves the other, and an empty value clears it', async () => {
		const { agent, bet } = await setup()
		const app = appAs(agent.id, 'agent')
		await app.request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, {
				metadata: { deadline: '2027-01-31', plan: 'First plan' },
			}),
		)

		await app.request(jsonRequest('PATCH', `/api/objects/${bet.id}`, { metadata: { plan: 'v2' } }))
		let goal = ((await (await app.request(`/api/objects/${bet.id}`)).json()) as { goal: unknown })
			.goal
		expect(goal).toMatchObject({ deadline: '2027-01-31', plan: 'v2' })

		const cleared = await app.request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { metadata: { deadline: null } }),
		)
		expect(cleared.status).toBe(200)
		goal = ((await (await app.request(`/api/objects/${bet.id}`)).json()) as { goal: unknown }).goal
		expect(goal).toMatchObject({ deadline: null, plan: 'v2' })
	})

	it('refuses a deadline that is not a real date and writes nothing', async () => {
		const { agent, bet } = await setup()
		const app = appAs(agent.id, 'agent')

		for (const deadline of ['next week', '2027-02-30', '31/01/2027', 20270131]) {
			const res = await app.request(
				jsonRequest('PATCH', `/api/objects/${bet.id}`, {
					metadata: { deadline, plan: 'Should not be saved' },
				}),
			)
			expect(res.status).toBe(400)
			const error = (await res.json()) as { error?: { message?: string } }
			expect(JSON.stringify(error)).toContain('deadline must be a real date')
		}
		const [row] = await db.select().from(objects).where(eq(objects.id, bet.id))
		expect(row?.metadata ?? {}).not.toHaveProperty('plan')
		expect(row?.metadata ?? {}).not.toHaveProperty('deadline')
	})

	it('refuses a plan that is too long', async () => {
		const { agent, bet } = await setup()
		const res = await appAs(agent.id, 'agent').request(
			jsonRequest('PATCH', `/api/objects/${bet.id}`, { metadata: { plan: 'x'.repeat(4001) } }),
		)
		expect(res.status).toBe(400)
	})

	it('puts the done-when list in the same block, and a task has no goal block', async () => {
		const { workspace, agent, bet } = await setup()
		const [card] = await db
			.insert(events)
			.values({
				workspaceId: workspace.id,
				actorId: agent.id,
				entityType: 'object',
				entityId: bet.id,
				action: 'commented',
				data: { content: 'List ready' },
			})
			.returning()
		if (!card) throw new Error('no card')
		await db.transaction((tx) =>
			writeDraftDoneWhen(tx, {
				workspaceId: workspace.id,
				objectId: bet.id,
				actorId: agent.id,
				cardEventId: Number(card.id),
				block: { lines: [{ text: 'The first 10 emails are sent', checked_by: 'person' }] },
			}),
		)

		const app = appAs(agent.id, 'agent')
		const body = (await (await app.request(`/api/objects/${bet.id}`)).json()) as {
			goal: { done_when: { total: number; status: string } | null }
			done_when: unknown
		}
		expect(body.goal.done_when).toMatchObject({ total: 1, status: 'draft' })
		expect(body.goal.done_when).toEqual(body.done_when)
		const rows = await db.select().from(doneWhenLines).where(eq(doneWhenLines.objectId, bet.id))
		expect(rows).toHaveLength(1)

		const task = await insertObject(db, workspace.id, agent.id, { type: 'task', status: 'todo' })
		const taskBody = (await (await app.request(`/api/objects/${task.id}`)).json()) as {
			goal?: unknown
		}
		expect(taskBody.goal).toBeUndefined()
	})
})
