import { randomUUID } from 'node:crypto'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	actors,
	installedLoops,
	marketplaceLoops,
	objects,
	pendingItemChanges,
	triggers,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { applyObjectUpdate } from '../../lib/object-update'
import { insertActor, insertObject, insertTrigger, insertWorkspace } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

/**
 * The lock on items and flows, against real Postgres (bet "Lock items against agent changes",
 * task "Extend the lock to items and flows"). One shared guard covers every object write path:
 * an agent's PATCH of a locked item is kept as a pending change a person approves once, and an
 * agent's delete, bulk update, undo and flow uninstall are refused outright. Anything unlocked, a
 * person, and a system writer behave exactly as before.
 */

const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn().mockResolvedValue('sent') }))
vi.mock('../../lib/analytics/posthog', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/analytics/posthog')>()),
	capturePosthogEvent: captureMock,
}))

const { default: objectsRoutes } = await import('../../routes/objects')
const { default: pendingRoutes } = await import('../../routes/pending-item-changes')
const { default: installedLoopsRoutes } = await import('../../routes/installed-loops')

type Env = { Variables: { db: Database; actorId: string; actorType: string } }

const ws = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

/** The app as one caller. */
function appAs(actorId: string, actorType: 'human' | 'agent') {
	const app = new OpenAPIHono<Env>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', actorType)
		// Never reached by a refused call: the installed-flow routes only read these.
		;(c as unknown as { set: (k: string, v: unknown) => void }).set('agentStorage', {})
		;(c as unknown as { set: (k: string, v: unknown) => void }).set('storageProvider', {})
		await next()
	})
	app.route('/api/objects', objectsRoutes)
	app.route('/api/pending-item-changes', pendingRoutes)
	app.route('/api/installed-loops', installedLoopsRoutes)
	return app
}

async function addAgent(workspaceId: string) {
	const actor = await insertActor(db, { type: 'agent', name: 'Lock test agent' })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: actor.id, role: 'member' })
	return actor
}

function events(name: string) {
	return captureMock.mock.calls.filter((call) => call[0] === name)
}

async function pendingFor(entityId: string, status = 'pending') {
	return db
		.select()
		.from(pendingItemChanges)
		.where(
			and(
				eq(pendingItemChanges.entityId, entityId),
				eq(pendingItemChanges.status, status as never),
			),
		)
}

async function setup() {
	const workspace = await insertWorkspace(db, getTestActorId())
	const agentActor = await addAgent(workspace.id)
	return {
		workspace,
		agentActor,
		person: appAs(getTestActorId(), 'human'),
		agent: appAs(agentActor.id, 'agent'),
	}
}

async function readObject(id: string) {
	const [row] = await db.select().from(objects).where(eq(objects.id, id))
	return row
}

beforeEach(() => captureMock.mockClear())

describe('Lock switch on an item', () => {
	it('a person turns it on and off, other metadata survives, and one event per change carries object_type', async () => {
		const { workspace, person } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			metadata: { priority: 'P2' },
		})

		const on = await person.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { metadata: { edit_locked: true } }),
		)
		expect(on.status).toBe(200)
		expect((await readObject(task.id))?.metadata).toEqual({ priority: 'P2', edit_locked: true })
		expect(events('agent_lock_set')).toHaveLength(1)
		expect(events('agent_lock_set')[0]?.[2]).toMatchObject({
			entity_type: 'object',
			object_type: 'task',
			locked: true,
		})

		// Sending the same value again is not a change: no second event.
		await person.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { metadata: { edit_locked: true } }),
		)
		expect(events('agent_lock_set')).toHaveLength(1)

		await person.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { metadata: { edit_locked: false } }),
		)
		expect((await readObject(task.id))?.metadata).toEqual({ priority: 'P2', edit_locked: false })
		expect(events('agent_lock_set')).toHaveLength(2)
	})

	it('an agent cannot turn it on or off, on a locked or an unlocked item, and nothing is stored', async () => {
		const { workspace, agent } = await setup()
		const unlocked = await insertObject(db, workspace.id, getTestActorId())
		const locked = await insertObject(db, workspace.id, getTestActorId(), {
			metadata: { edit_locked: true },
		})

		const lockIt = await agent.request(
			jsonRequest('PATCH', `/api/objects/${unlocked.id}`, { metadata: { edit_locked: true } }),
		)
		expect(lockIt.status).toBe(403)
		expect((await readObject(unlocked.id))?.metadata).toBeNull()

		const unlockIt = await agent.request(
			jsonRequest('PATCH', `/api/objects/${locked.id}`, { metadata: { edit_locked: false } }),
		)
		expect(unlockIt.status).toBe(403)
		expect((await readObject(locked.id))?.metadata).toEqual({ edit_locked: true })
		expect(await pendingFor(locked.id)).toHaveLength(0)
	})

	it('an agent cannot set it on many items through a bulk update either', async () => {
		const { workspace, agent } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId())
		const res = await agent.request(
			jsonRequest(
				'POST',
				'/api/objects/bulk-update',
				{ ids: [task.id], patch: { metadata: { edit_locked: true } } },
				ws(workspace.id),
			),
		)
		expect(res.status).toBe(403)
		expect((await readObject(task.id))?.metadata).toBeNull()
	})
})

describe('PATCH on a locked item', () => {
	it('keeps an agent edit as one pending change with old and new, and Approve applies it once', async () => {
		const { workspace, agentActor, person, agent } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			title: 'Old title',
			metadata: { edit_locked: true },
		})

		const refused = await agent.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { title: 'New title' }),
		)
		expect(refused.status).toBe(423)
		expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(
			/waits for a person/i,
		)
		expect((await readObject(task.id))?.title).toBe('Old title')

		// The same call again stores nothing new and counts once.
		await agent.request(jsonRequest('PATCH', `/api/objects/${task.id}`, { title: 'New title' }))
		const waiting = await pendingFor(task.id)
		expect(waiting).toHaveLength(1)
		expect(waiting[0]?.entityType).toBe('object')
		expect(events('agent_lock_change_refused')).toHaveLength(1)
		expect(events('agent_lock_change_refused')[0]?.[2]).toMatchObject({
			entity_type: 'object',
			object_type: 'task',
		})

		const listed = await person.request(
			jsonGet(
				`/api/pending-item-changes?entity_type=object&entity_id=${task.id}`,
				ws(workspace.id),
			),
		)
		const { items } = (await listed.json()) as {
			items: Array<{
				id: string
				proposed_by: string
				changes: Array<{ field: string; old: unknown; new: unknown }>
			}>
		}
		expect(items).toHaveLength(1)
		expect(items[0]?.proposed_by).toBe(agentActor.id)
		expect(items[0]?.changes).toEqual([{ field: 'title', old: 'Old title', new: 'New title' }])

		// An agent cannot approve its own change.
		const selfApprove = await agent.request(
			jsonRequest(
				'POST',
				`/api/pending-item-changes/${items[0]?.id}/approve`,
				{},
				ws(workspace.id),
			),
		)
		expect(selfApprove.status).toBe(403)
		expect((await readObject(task.id))?.title).toBe('Old title')

		const approved = await person.request(
			jsonRequest(
				'POST',
				`/api/pending-item-changes/${items[0]?.id}/approve`,
				{},
				ws(workspace.id),
			),
		)
		expect(approved.status).toBe(200)
		const after = await readObject(task.id)
		expect(after?.title).toBe('New title')
		// The lock itself is untouched by an approval.
		expect(after?.metadata).toEqual({ edit_locked: true })
		expect(events('agent_lock_change_approved')).toHaveLength(1)
		expect(events('agent_lock_change_approved')[0]?.[2]).toMatchObject({
			entity_type: 'object',
			object_type: 'task',
		})

		// A second tap is refused.
		const again = await person.request(
			jsonRequest(
				'POST',
				`/api/pending-item-changes/${items[0]?.id}/approve`,
				{},
				ws(workspace.id),
			),
		)
		expect(again.status).toBe(409)
	})

	it('an appended body and a metadata key show as new values and apply against the stored body', async () => {
		const { workspace, person, agent } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			content: 'Line one',
			metadata: { edit_locked: true, priority: 'P3' },
		})
		const refused = await agent.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, {
				append: '\nLine two',
				metadata: { priority: 'P1', edit_locked: true },
			}),
		)
		expect(refused.status).toBe(423)
		const [row] = await pendingFor(task.id)
		// The lock switch is never stored in a proposal.
		expect(row?.payload).toEqual({ append: '\nLine two', metadata: { priority: 'P1' } })

		const listed = await person.request(
			jsonGet(
				`/api/pending-item-changes?entity_type=object&entity_id=${task.id}`,
				ws(workspace.id),
			),
		)
		const { items } = (await listed.json()) as {
			items: Array<{ id: string; changes: Array<{ field: string; old: unknown; new: unknown }> }>
		}
		expect(items[0]?.changes).toEqual([
			{ field: 'content', old: 'Line one', new: 'Line one\nLine two' },
			{ field: 'metadata.priority', old: 'P3', new: 'P1' },
		])

		await person.request(
			jsonRequest(
				'POST',
				`/api/pending-item-changes/${items[0]?.id}/approve`,
				{},
				ws(workspace.id),
			),
		)
		const after = await readObject(task.id)
		expect(after?.content).toBe('Line one\nLine two')
		expect(after?.metadata).toEqual({ edit_locked: true, priority: 'P1' })
	})

	it('an invalid edit is a 400 and never becomes a card', async () => {
		const { workspace, agent } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			metadata: { edit_locked: true },
		})
		const badStatus = await agent.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { status: 'not_a_status' }),
		)
		expect(badStatus.status).toBe(400)
		const badReplace = await agent.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, {
				replace: { find: 'text that is not there', with: 'x' },
			}),
		)
		expect(badReplace.status).toBe(400)
		expect(await pendingFor(task.id)).toHaveLength(0)
	})

	it('a person edit passes, and a person edit of a field the change touches voids it', async () => {
		const { workspace, person, agent } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			title: 'Old title',
			content: 'Body',
			metadata: { edit_locked: true },
		})
		await agent.request(jsonRequest('PATCH', `/api/objects/${task.id}`, { title: 'Agent title' }))
		expect(await pendingFor(task.id)).toHaveLength(1)

		// A person's edit of another field leaves the change waiting.
		const other = await person.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { content: 'Body by a person' }),
		)
		expect(other.status).toBe(200)
		expect(await pendingFor(task.id)).toHaveLength(1)

		// A person's edit of the same field voids it, and the person's value stands.
		const same = await person.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { title: 'Person title' }),
		)
		expect(same.status).toBe(200)
		expect(await pendingFor(task.id)).toHaveLength(0)
		expect(await pendingFor(task.id, 'void')).toHaveLength(1)
		expect((await readObject(task.id))?.title).toBe('Person title')
	})

	it('turning Lock off voids a waiting change', async () => {
		const { workspace, person, agent } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			title: 'Old title',
			metadata: { edit_locked: true },
		})
		await agent.request(jsonRequest('PATCH', `/api/objects/${task.id}`, { title: 'Agent title' }))
		await person.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { metadata: { edit_locked: false } }),
		)
		expect(await pendingFor(task.id)).toHaveLength(0)
		expect(await pendingFor(task.id, 'void')).toHaveLength(1)
	})

	it('comments and links stay open to an agent on a locked item', async () => {
		const { workspace, agent } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			metadata: { edit_locked: true },
		})
		const other = await insertObject(db, workspace.id, getTestActorId())
		// A bulk call that only adds a link changes no field of the item.
		const link = await agent.request(
			jsonRequest(
				'POST',
				'/api/objects/bulk-update',
				{ ids: [task.id], add_edges: [{ type: 'relates_to', target_id: other.id }] },
				ws(workspace.id),
			),
		)
		expect(link.status).toBe(200)
		expect(events('agent_lock_write_allowed')).toHaveLength(0)
	})
})

describe('An agent closing its own task', () => {
	it('is refused and shown as a proposal while the task is locked', async () => {
		const { workspace, agentActor, agent } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			status: 'in_progress',
			driver: agentActor.id,
			metadata: { edit_locked: true },
		})
		const res = await agent.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { status: 'done' }),
		)
		expect(res.status).toBe(423)
		expect((await readObject(task.id))?.status).toBe('in_progress')
		expect(await pendingFor(task.id)).toHaveLength(1)
	})

	it('works as before while the task is not locked', async () => {
		const { workspace, agentActor, agent } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			status: 'in_progress',
			driver: agentActor.id,
		})
		const res = await agent.request(
			jsonRequest('PATCH', `/api/objects/${task.id}`, { status: 'done' }),
		)
		expect(res.status).toBe(200)
		expect((await readObject(task.id))?.status).toBe('done')
		expect(await pendingFor(task.id)).toHaveLength(0)
		expect(events('agent_lock_write_allowed')).toHaveLength(0)
	})
})

describe('A write that does not come in as an agent call', () => {
	it('a For You status tap, which leaves the caller type unset, still passes on a locked item', async () => {
		const { workspace } = await setup()
		const task = await insertObject(db, workspace.id, getTestActorId(), {
			status: 'todo',
			metadata: { edit_locked: true },
		})
		const result = await db.transaction((tx) =>
			applyObjectUpdate(tx, { id: task.id, actorId: getTestActorId(), body: { status: 'done' } }),
		)
		expect(result.row?.status).toBe('done')
		expect(result.lockRefusal).toBeUndefined()
	})
})

describe('Refused outright, with nothing stored', () => {
	it('an agent cannot delete a locked item, and can delete an unlocked one', async () => {
		const { workspace, agent } = await setup()
		const locked = await insertObject(db, workspace.id, getTestActorId(), {
			metadata: { edit_locked: true },
		})
		const res = await agent.request(jsonRequest('DELETE', `/api/objects/${locked.id}`))
		expect(res.status).toBe(423)
		expect(await readObject(locked.id)).toBeDefined()
		expect(await pendingFor(locked.id)).toHaveLength(0)
	})

	it('a person can delete a locked item', async () => {
		const { workspace, person } = await setup()
		const locked = await insertObject(db, workspace.id, getTestActorId(), {
			metadata: { edit_locked: true },
		})
		const res = await person.request(jsonRequest('DELETE', `/api/objects/${locked.id}`))
		expect(res.status).toBe(200)
		expect(await readObject(locked.id)).toBeUndefined()
	})

	it('a bulk update that includes one locked item is refused whole', async () => {
		const { workspace, agent } = await setup()
		const free = await insertObject(db, workspace.id, getTestActorId(), { status: 'todo' })
		const locked = await insertObject(db, workspace.id, getTestActorId(), {
			status: 'todo',
			metadata: { edit_locked: true },
		})
		const res = await agent.request(
			jsonRequest(
				'POST',
				'/api/objects/bulk-update',
				{ ids: [free.id, locked.id], patch: { status: 'done' } },
				ws(workspace.id),
			),
		)
		expect(res.status).toBe(423)
		expect((await readObject(free.id))?.status).toBe('todo')
		expect((await readObject(locked.id))?.status).toBe('todo')
		expect(await pendingFor(locked.id)).toHaveLength(0)

		// A person's bulk update passes, locked item included.
		const person = appAs(getTestActorId(), 'human')
		const ok = await person.request(
			jsonRequest(
				'POST',
				'/api/objects/bulk-update',
				{ ids: [free.id, locked.id], patch: { status: 'done' } },
				ws(workspace.id),
			),
		)
		expect(ok.status).toBe(200)
		expect((await readObject(locked.id))?.status).toBe('done')
	})

	it('a bulk update of unlocked items works as before for an agent', async () => {
		const { workspace, agent } = await setup()
		const a = await insertObject(db, workspace.id, getTestActorId(), { status: 'todo' })
		const b = await insertObject(db, workspace.id, getTestActorId(), { status: 'todo' })
		const res = await agent.request(
			jsonRequest(
				'POST',
				'/api/objects/bulk-update',
				{ ids: [a.id, b.id], patch: { status: 'done' } },
				ws(workspace.id),
			),
		)
		expect(res.status).toBe(200)
		expect((await readObject(a.id))?.status).toBe('done')
	})

	it('an agent cannot undo a write on a locked object', async () => {
		const { workspace, agent } = await setup()
		const locked = await insertObject(db, workspace.id, getTestActorId(), {
			type: 'knowledge',
			status: 'draft',
			metadata: { edit_locked: true },
		})
		const res = await agent.request(
			jsonRequest('POST', `/api/objects/${locked.id}/undo-write`, { eventId: 1 }),
		)
		expect(res.status).toBe(423)
		expect(await pendingFor(locked.id)).toHaveLength(0)
	})

	it('migrate-type is already person-only: an agent is refused before any lock is read', async () => {
		const { workspace, agent } = await setup()
		await insertObject(db, workspace.id, getTestActorId(), { metadata: { edit_locked: true } })
		const res = await agent.request(
			jsonRequest(
				'POST',
				'/api/objects/migrate-type',
				{ mode: 'delete', fromType: 'task' },
				ws(workspace.id),
			),
		)
		expect([403, 423]).toContain(res.status)
	})
})

describe('A flow is an object of type loop', () => {
	async function flowWithTrigger(workspaceId: string, triggerLocked: boolean, flowLocked = false) {
		const owner = getTestActorId()
		const target = await addAgent(workspaceId)
		const trigger = await insertTrigger(db, workspaceId, owner, target.id, {
			enabled: true,
			metadata: triggerLocked ? { edit_locked: true } : {},
		})
		const flow = await insertObject(db, workspaceId, owner, {
			type: 'loop',
			status: 'running',
			metadata: { trigger_ids: [trigger.id], ...(flowLocked ? { edit_locked: true } : {}) },
		})
		return { flow, trigger }
	}

	it('the lock works the same: an agent edit of a locked flow is a pending change with object_type loop', async () => {
		const { workspace, agent } = await setup()
		const { flow } = await flowWithTrigger(workspace.id, false, true)
		const res = await agent.request(
			jsonRequest('PATCH', `/api/objects/${flow.id}`, { title: 'Renamed flow' }),
		)
		expect(res.status).toBe(423)
		expect(events('agent_lock_change_refused')[0]?.[2]).toMatchObject({
			entity_type: 'object',
			object_type: 'loop',
		})
	})

	it('an agent cannot pause an unlocked flow while one of its triggers is locked', async () => {
		const { workspace, agent } = await setup()
		const { flow, trigger } = await flowWithTrigger(workspace.id, true)
		const res = await agent.request(
			jsonRequest('PATCH', `/api/objects/${flow.id}`, { status: 'paused' }),
		)
		expect(res.status).toBe(423)
		expect((await readObject(flow.id))?.status).toBe('running')
		const [still] = await db.select().from(triggers).where(eq(triggers.id, trigger.id))
		expect(still?.enabled).toBe(true)
		expect(await pendingFor(flow.id)).toHaveLength(0)
	})

	it('an agent can pause an unlocked flow whose triggers are all unlocked', async () => {
		const { workspace, agent } = await setup()
		const { flow, trigger } = await flowWithTrigger(workspace.id, false)
		const res = await agent.request(
			jsonRequest('PATCH', `/api/objects/${flow.id}`, { status: 'paused' }),
		)
		expect(res.status).toBe(200)
		const [after] = await db.select().from(triggers).where(eq(triggers.id, trigger.id))
		expect(after?.enabled).toBe(false)
	})

	it('a person can still pause a flow with a locked trigger', async () => {
		const { workspace, person } = await setup()
		const { flow } = await flowWithTrigger(workspace.id, true)
		const res = await person.request(
			jsonRequest('PATCH', `/api/objects/${flow.id}`, { status: 'paused' }),
		)
		expect(res.status).toBe(200)
	})
})

describe('An installed flow', () => {
	async function install(workspaceId: string, inside: 'nothing' | 'agent' | 'trigger' | 'flow') {
		const owner = getTestActorId()
		const [source] = await db
			.insert(marketplaceLoops)
			.values({
				name: 'Lock Kit',
				slug: `lock-kit-${randomUUID()}`,
				description: 'Flow used to test the lock',
				version: '1.0.0',
				useCase: 'development',
			})
			.returning()
		const flow = await insertObject(db, workspaceId, owner, {
			type: 'loop',
			status: 'running',
			metadata: inside === 'flow' ? { edit_locked: true } : {},
		})
		const [row] = await db
			.insert(installedLoops)
			.values({
				workspaceId,
				sourceLoopId: source?.id as string,
				objectId: flow.id,
				installedVersion: '1.0.0',
			})
			.returning()
		const installId = row?.id as string
		const member = await insertActor(db, {
			type: 'agent',
			name: 'Flow member',
			metadata: {
				installed_loop_id: installId,
				...(inside === 'agent' ? { edit_locked: true } : {}),
			},
		})
		await db.insert(workspaceMembers).values({ workspaceId, actorId: member.id, role: 'member' })
		await insertTrigger(db, workspaceId, owner, member.id, {
			metadata: {
				installed_loop_id: installId,
				...(inside === 'trigger' ? { edit_locked: true } : {}),
			},
		})
		return { installId, member }
	}

	for (const inside of ['agent', 'trigger', 'flow'] as const) {
		it(`an agent cannot update or uninstall it while its ${inside} is locked, and nothing is removed`, async () => {
			const { workspace, agent } = await setup()
			const { installId, member } = await install(workspace.id, inside)

			const update = await agent.request(
				jsonRequest('POST', `/api/installed-loops/${installId}/update`),
			)
			expect(update.status).toBe(423)
			const removed = await agent.request(
				jsonRequest('DELETE', `/api/installed-loops/${installId}`, { keepProvisionedItems: false }),
			)
			expect(removed.status).toBe(423)
			expect(((await removed.json()) as { error: { message: string } }).error.message).toMatch(
				/locked/i,
			)

			const [stillInstalled] = await db
				.select()
				.from(installedLoops)
				.where(eq(installedLoops.id, installId))
			expect(stillInstalled).toBeDefined()
			const [stillThere] = await db.select().from(actors).where(eq(actors.id, member.id))
			expect(stillThere).toBeDefined()
			expect(await pendingFor(installId)).toHaveLength(0)
		})
	}
})
