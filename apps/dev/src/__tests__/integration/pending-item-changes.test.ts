import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors, pendingItemChanges, triggers, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { insertActor, insertTrigger, insertWorkspace } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

/**
 * Approve one exact change, against real Postgres: an agent's refused edit to a locked agent or
 * trigger is kept as one pending change, a person approves it once, and anything that makes it
 * stale (a person's edit to a field it touches, the lock turned off, a newer proposal) refuses or
 * voids it. The partial unique index on (entity_type, entity_id) where status is pending is what
 * keeps it to one.
 */

const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn().mockResolvedValue('sent') }))
vi.mock('../../lib/analytics/posthog', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../lib/analytics/posthog')>()),
	capturePosthogEvent: captureMock,
}))

const { default: actorsRoutes } = await import('../../routes/actors')
const { default: triggersRoutes } = await import('../../routes/triggers')
const { default: pendingRoutes } = await import('../../routes/pending-item-changes')

type Env = { Variables: { db: Database; actorId: string; actorType: string } }

const ws = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

/** The app as one caller: the shared harness always acts as the test owner. */
function appAs(actorId: string, actorType: 'human' | 'agent') {
	const app = new OpenAPIHono<Env>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', actorType)
		await next()
	})
	app.route('/api/actors', actorsRoutes)
	app.route('/api/triggers', triggersRoutes)
	app.route('/api/pending-item-changes', pendingRoutes)
	return app
}

async function addMember(
	workspaceId: string,
	type: 'agent' | 'human',
	role: 'member' | 'admin',
	overrides: Record<string, unknown> = {},
) {
	const actor = await insertActor(db, { type, name: `${type}-${role}`, ...overrides })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: actor.id, role })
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

beforeEach(() => captureMock.mockClear())

describe('Pending changes on a locked agent', () => {
	async function setup() {
		const workspace = await insertWorkspace(db, getTestActorId())
		const target = await addMember(workspace.id, 'agent', 'member', {
			description: 'Reviews pull requests',
			metadata: { tags: ['Dev'], edit_locked: true },
		})
		// An admin agent: allowed to propose a tools change, which a plain member could not.
		const proposer = await addMember(workspace.id, 'agent', 'admin')
		const person = appAs(getTestActorId(), 'human')
		const agent = appAs(proposer.id, 'agent')
		return { workspace, target, proposer, person, agent }
	}

	it('keeps a refused edit as one pending change, shows old and new, and approving applies it once', async () => {
		const { workspace, target, proposer, person, agent } = await setup()

		const refused = await agent.request(
			jsonRequest(
				'PATCH',
				`/api/actors/${target.id}`,
				{ description: 'Reviews and merges' },
				ws(workspace.id),
			),
		)
		expect(refused.status).toBe(423)
		expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(
			/waits for a person/i,
		)
		// Nothing was written to the agent.
		const [untouched] = await db.select().from(actors).where(eq(actors.id, target.id))
		expect(untouched?.description).toBe('Reviews pull requests')

		// The same call again stores nothing new and counts once.
		await agent.request(
			jsonRequest(
				'PATCH',
				`/api/actors/${target.id}`,
				{ description: 'Reviews and merges' },
				ws(workspace.id),
			),
		)
		const waiting = await pendingFor(target.id)
		expect(waiting).toHaveLength(1)
		expect(events('agent_lock_change_refused')).toHaveLength(1)

		// The card shows old and new per field, and who asked.
		const listed = await person.request(
			jsonGet(
				`/api/pending-item-changes?entity_type=agent&entity_id=${target.id}`,
				ws(workspace.id),
			),
		)
		const { items } = (await listed.json()) as {
			items: Array<{
				proposed_by: string
				changes: Array<{ field: string; old: unknown; new: unknown }>
			}>
		}
		expect(items).toHaveLength(1)
		expect(items[0]?.proposed_by).toBe(proposer.id)
		expect(items[0]?.changes).toEqual([
			{ field: 'description', old: 'Reviews pull requests', new: 'Reviews and merges' },
		])

		const count = await person.request(
			jsonGet('/api/pending-item-changes/count?entity_type=agent', ws(workspace.id)),
		)
		expect(await count.json()).toEqual({ count: 1, entity_ids: [target.id] })

		const approved = await person.request(
			jsonRequest(
				'POST',
				`/api/pending-item-changes/${waiting[0]?.id}/approve`,
				{},
				ws(workspace.id),
			),
		)
		expect(approved.status).toBe(200)
		const [after] = await db.select().from(actors).where(eq(actors.id, target.id))
		expect(after?.description).toBe('Reviews and merges')
		// The other metadata keys, and the lock itself, survived the stored and applied change.
		expect(after?.metadata).toMatchObject({ tags: ['Dev'], edit_locked: true })
		expect(events('agent_lock_change_approved')).toHaveLength(1)
		expect(events('agent_lock_write_allowed')).toHaveLength(0)

		// A second tap is refused and applies nothing twice.
		const again = await person.request(
			jsonRequest(
				'POST',
				`/api/pending-item-changes/${waiting[0]?.id}/approve`,
				{},
				ws(workspace.id),
			),
		)
		expect(again.status).toBe(409)
		expect(events('agent_lock_change_approved')).toHaveLength(1)
	})

	it('refuses an approval from an agent', async () => {
		const { workspace, target, agent } = await setup()
		await agent.request(
			jsonRequest('PATCH', `/api/actors/${target.id}`, { description: 'x' }, ws(workspace.id)),
		)
		const [pending] = await pendingFor(target.id)

		const res = await agent.request(
			jsonRequest('POST', `/api/pending-item-changes/${pending?.id}/approve`, {}, ws(workspace.id)),
		)
		expect(res.status).toBe(403)
		const rejectRes = await agent.request(
			jsonRequest('POST', `/api/pending-item-changes/${pending?.id}/reject`, {}, ws(workspace.id)),
		)
		expect(rejectRes.status).toBe(403)
		expect(await pendingFor(target.id)).toHaveLength(1)
	})

	it('refuses an approval after a person edited a field the change touches', async () => {
		const { workspace, target, person, agent } = await setup()
		await agent.request(
			jsonRequest(
				'PATCH',
				`/api/actors/${target.id}`,
				{ description: 'Agent text' },
				ws(workspace.id),
			),
		)
		const [pending] = await pendingFor(target.id)

		const edit = await person.request(
			jsonRequest(
				'PATCH',
				`/api/actors/${target.id}`,
				{ description: 'Person text' },
				ws(workspace.id),
			),
		)
		expect(edit.status).toBe(200)

		// The person's edit voided it in the same write, so there is nothing left to approve.
		expect(await pendingFor(target.id)).toHaveLength(0)
		const res = await person.request(
			jsonRequest('POST', `/api/pending-item-changes/${pending?.id}/approve`, {}, ws(workspace.id)),
		)
		expect(res.status).toBe(409)
		const [after] = await db.select().from(actors).where(eq(actors.id, target.id))
		expect(after?.description).toBe('Person text')
	})

	it('still applies the change after a person edited a different field', async () => {
		const { workspace, target, person, agent } = await setup()
		await agent.request(
			jsonRequest(
				'PATCH',
				`/api/actors/${target.id}`,
				{ description: 'Agent text' },
				ws(workspace.id),
			),
		)
		const [pending] = await pendingFor(target.id)

		await person.request(
			jsonRequest('PATCH', `/api/actors/${target.id}`, { tags: ['Ops'] }, ws(workspace.id)),
		)
		expect(await pendingFor(target.id)).toHaveLength(1)

		const res = await person.request(
			jsonRequest('POST', `/api/pending-item-changes/${pending?.id}/approve`, {}, ws(workspace.id)),
		)
		expect(res.status).toBe(200)
		const [after] = await db.select().from(actors).where(eq(actors.id, target.id))
		expect(after?.description).toBe('Agent text')
		expect(after?.metadata).toMatchObject({ tags: ['Ops'] })
	})

	it('voids the change when a person turns Lock off, and a newer proposal replaces an older one', async () => {
		const { workspace, target, person, agent } = await setup()
		await agent.request(
			jsonRequest('PATCH', `/api/actors/${target.id}`, { description: 'First' }, ws(workspace.id)),
		)
		const [first] = await pendingFor(target.id)
		await agent.request(
			jsonRequest('PATCH', `/api/actors/${target.id}`, { description: 'Second' }, ws(workspace.id)),
		)

		const waiting = await pendingFor(target.id)
		expect(waiting).toHaveLength(1)
		expect(waiting[0]?.id).not.toBe(first?.id)
		expect(await pendingFor(target.id, 'void')).toHaveLength(1)
		// Only the newest can be approved.
		const old = await person.request(
			jsonRequest('POST', `/api/pending-item-changes/${first?.id}/approve`, {}, ws(workspace.id)),
		)
		expect(old.status).toBe(409)

		await person.request(
			jsonRequest('PATCH', `/api/actors/${target.id}`, { edit_locked: false }, ws(workspace.id)),
		)
		expect(await pendingFor(target.id)).toHaveLength(0)
		expect(await pendingFor(target.id, 'void')).toHaveLength(2)
	})

	it('reject clears the change and leaves the agent untouched', async () => {
		const { workspace, target, person, agent } = await setup()
		await agent.request(
			jsonRequest(
				'PATCH',
				`/api/actors/${target.id}`,
				{ description: 'No thanks' },
				ws(workspace.id),
			),
		)
		const [pending] = await pendingFor(target.id)

		const res = await person.request(
			jsonRequest('POST', `/api/pending-item-changes/${pending?.id}/reject`, {}, ws(workspace.id)),
		)
		expect(res.status).toBe(200)
		expect(await pendingFor(target.id)).toHaveLength(0)
		expect(await pendingFor(target.id, 'rejected')).toHaveLength(1)
		const [after] = await db.select().from(actors).where(eq(actors.id, target.id))
		expect(after?.description).toBe('Reviews pull requests')
	})

	it('stores a tool secret masked and refuses an approval by a plain member for a tools change', async () => {
		const { workspace, target, agent } = await setup()
		const tools = {
			mcpServers: {
				crm: {
					type: 'http',
					url: 'https://crm.example.test/mcp',
					headers: { Authorization: 'real-secret' },
				},
			},
		}
		await db.update(actors).set({ tools }).where(eq(actors.id, target.id))

		// The proposal changes a non-secret part of the server and keeps the secret by sending the mask.
		const changed = {
			mcpServers: {
				crm: {
					type: 'http',
					url: 'https://crm.example.test/mcp',
					headers: { Authorization: '********' },
					args: [],
				},
			},
		}
		const refused = await agent.request(
			jsonRequest('PATCH', `/api/actors/${target.id}`, { tools: changed }, ws(workspace.id)),
		)
		expect(refused.status).toBe(423)
		const [pending] = await pendingFor(target.id)
		expect(JSON.stringify(pending?.payload)).not.toContain('real-secret')

		const member = await addMember(workspace.id, 'human', 'member')
		const res = await appAs(member.id, 'human').request(
			jsonRequest('POST', `/api/pending-item-changes/${pending?.id}/approve`, {}, ws(workspace.id)),
		)
		expect(res.status).toBe(403)
		// Not applied, and still waiting for someone who may approve it.
		expect(await pendingFor(target.id)).toHaveLength(1)
	})

	it('refuses outright, with no card, a change that adds a new tool secret', async () => {
		const { workspace, target, agent } = await setup()
		const res = await agent.request(
			jsonRequest(
				'PATCH',
				`/api/actors/${target.id}`,
				{
					tools: {
						mcpServers: {
							crm: {
								type: 'http',
								url: 'https://crm.example.test/mcp',
								headers: { Authorization: 'brand-new-secret' },
							},
						},
					},
				},
				ws(workspace.id),
			),
		)
		expect(res.status).toBe(423)
		expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
			/a person must make it/i,
		)
		expect(await pendingFor(target.id)).toHaveLength(0)
		expect(events('agent_lock_change_refused')).toHaveLength(0)
	})
})

describe('Pending changes on a locked trigger', () => {
	it('keeps the trigger’s other metadata through a stored and an applied change', async () => {
		const workspace = await insertWorkspace(db, getTestActorId())
		const target = await addMember(workspace.id, 'agent', 'member')
		const proposer = await addMember(workspace.id, 'agent', 'member')
		const trigger = await insertTrigger(db, workspace.id, getTestActorId(), target.id, {
			name: 'Nightly check',
			metadata: {
				edit_locked: true,
				slack_setup: {
					channel_ids: ['C1'],
					join_attempts: [],
					confirmation_posted_at: { C1: '2026-01-01T00:00:00.000Z' },
					last_setup_at: '2026-01-01T00:00:00.000Z',
				},
			},
		})
		const person = appAs(getTestActorId(), 'human')
		const agent = appAs(proposer.id, 'agent')

		const refused = await agent.request(
			jsonRequest('PATCH', `/api/triggers/${trigger.id}`, { name: 'Renamed' }, {}),
		)
		expect(refused.status).toBe(423)
		const [pending] = await pendingFor(trigger.id)
		expect(pending?.entityType).toBe('trigger')
		const [stillLocked] = await db.select().from(triggers).where(eq(triggers.id, trigger.id))
		expect(stillLocked?.name).toBe('Nightly check')
		expect(stillLocked?.metadata).toMatchObject({
			slack_setup: {
				channel_ids: ['C1'],
				confirmation_posted_at: { C1: '2026-01-01T00:00:00.000Z' },
			},
		})

		const res = await person.request(
			jsonRequest('POST', `/api/pending-item-changes/${pending?.id}/approve`, {}, ws(workspace.id)),
		)
		expect(res.status).toBe(200)
		const [after] = await db.select().from(triggers).where(eq(triggers.id, trigger.id))
		expect(after?.name).toBe('Renamed')
		// The apply runs the normal update path, which rewrites slack_setup in its own shape but
		// must keep the confirmation stamp, and must not drop the lock flag.
		expect(after?.metadata).toMatchObject({
			edit_locked: true,
			slack_setup: { confirmation_posted_at: { C1: '2026-01-01T00:00:00.000Z' } },
		})
	})
})

describe('pending_item_changes table', () => {
	it('allows one pending row per item and any number of resolved ones', async () => {
		const workspace = await insertWorkspace(db, getTestActorId())
		const row = {
			workspaceId: workspace.id,
			entityType: 'agent' as const,
			entityId: 'item-1',
			operation: 'update',
			payload: {},
			contentHash: 'h',
		}
		await db.insert(pendingItemChanges).values(row)
		await expect(db.insert(pendingItemChanges).values(row)).rejects.toThrow()
		await db.insert(pendingItemChanges).values({ ...row, entityId: 'item-2' })
		await db
			.update(pendingItemChanges)
			.set({ status: 'void' })
			.where(eq(pendingItemChanges.entityId, 'item-1'))
		await db.insert(pendingItemChanges).values(row)
		expect(await pendingFor('item-1')).toHaveLength(1)
	})
})
