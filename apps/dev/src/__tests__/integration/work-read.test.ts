import { nextSteps, relationships, workItems } from '@maskin/db/schema'
import type { ObjectWork, WorkDetailResponse } from '@maskin/shared'
import { beforeEach, describe, expect, it } from 'vitest'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { jsonGet } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

// The read side of work items against real Postgres: the list, the four answers on an object, the
// summary on the object itself and the cross-workspace refusal.

const { default: workRoutes } = await import('../../routes/work')
const { default: objectsRoutes } = await import('../../routes/objects')

function createApp() {
	return createIntegrationApp(
		{ path: '/api/work', module: workRoutes },
		{ path: '/api/objects', module: objectsRoutes },
	)
}

describe('work read surface (Integration)', () => {
	let workspaceId: string
	let human: string
	let agent: string
	let otherAgent: string
	let task: string
	let seq = 0

	async function insertItem(overrides: Partial<typeof workItems.$inferInsert> = {}) {
		seq += 1
		const [row] = await db
			.insert(workItems)
			.values({
				workspaceId,
				objectId: task,
				assigneeActorId: agent,
				cause: 'mention',
				dedupKey: `read-test:${seq}:${Math.random()}`,
				claimKey: `${agent}:read-test:${seq}:${Math.random()}`,
				mode: 'shadow',
				state: 'done',
				closedAt: new Date(),
				...overrides,
			})
			.returning()
		return row
	}

	beforeEach(async () => {
		human = getTestActorId()
		workspaceId = (await insertWorkspace(db, human)).id
		agent = (await insertActor(db, { type: 'agent' })).id
		otherAgent = (await insertActor(db, { type: 'agent' })).id
		await ensureWorkspaceMember(db, workspaceId, agent)
		await ensureWorkspaceMember(db, workspaceId, otherAgent)
		// The owner the read surface reports is the object's driver, so the fixture sets one.
		task = (
			await insertObject(db, workspaceId, human, {
				type: 'task',
				status: 'in_progress',
				driver: human,
			})
		).id
	})

	it('lists short rows newest first, with filters and a cursor', async () => {
		const older = await insertItem({ createdAt: new Date('2026-12-01T10:00:00Z') })
		const newer = await insertItem({
			createdAt: new Date('2026-12-02T10:00:00Z'),
			state: 'running',
			closedAt: null,
		})
		const elsewhere = await insertItem({ objectId: null, assigneeActorId: otherAgent })

		const all = await createApp().request(
			jsonGet('/api/work?limit=2', { 'x-workspace-id': workspaceId }),
		)
		expect(all.status).toBe(200)
		const page = (await all.json()) as {
			work: Array<Record<string, unknown>>
			next_cursor?: string
		}
		expect(page.work).toHaveLength(2)
		expect(page.next_cursor).toBeTruthy()
		// Every row is short and carries no prompt text.
		for (const row of page.work) {
			expect(JSON.stringify(row).length).toBeLessThan(420)
			expect(row).not.toHaveProperty('action_prompt')
		}

		const next = await createApp().request(
			jsonGet(`/api/work?limit=2&cursor=${encodeURIComponent(page.next_cursor as string)}`, {
				'x-workspace-id': workspaceId,
			}),
		)
		const rest = (await next.json()) as { work: Array<{ id: string }>; next_cursor?: string }
		const seen = [...page.work.map((r) => r.id), ...rest.work.map((r) => r.id)]
		expect(new Set(seen).size).toBe(3)
		expect(rest.next_cursor).toBeUndefined()

		const live = await createApp().request(
			jsonGet('/api/work?state=live', { 'x-workspace-id': workspaceId }),
		)
		const liveRows = ((await live.json()) as { work: Array<{ id: string }> }).work
		expect(liveRows.map((r) => r.id)).toEqual([newer.id])

		const byObject = await createApp().request(
			jsonGet(`/api/work?object_id=${task}`, { 'x-workspace-id': workspaceId }),
		)
		const objectRows = ((await byObject.json()) as { work: Array<{ id: string }> }).work
		expect(objectRows.map((r) => r.id)).toEqual([newer.id, older.id])

		const byAssignee = await createApp().request(
			jsonGet(`/api/work?assignee_id=${otherAgent}`, { 'x-workspace-id': workspaceId }),
		)
		const assigneeRows = ((await byAssignee.json()) as { work: Array<{ id: string }> }).work
		expect(assigneeRows.map((r) => r.id)).toEqual([elsewhere.id])
	})

	it('answers all four questions for an object, including its next step as the wait', async () => {
		const ended = await insertItem({
			state: 'failed',
			createdAt: new Date('2026-12-01T10:00:00Z'),
			lastOutcome: {
				status: 'failed',
				reason_code: 'container_lost',
				human_message: null,
				summary: 'The container went away',
				reported_by: 'platform',
			},
		})
		const live = await insertItem({
			state: 'blocked',
			closedAt: null,
			createdAt: new Date('2026-12-02T10:00:00Z'),
			blockedOnActorId: human,
			blockedReason: 'needs a yes',
			blockedQuestion: 'Ship it?',
			pendingCauses: [{ cause: 'mention' }],
		})
		const liveSession = await insertSession(db, workspaceId, agent, human, {
			status: 'running',
			workItemId: live.id,
		})
		const endedSession = await insertSession(db, workspaceId, agent, human, {
			status: 'completed',
			workItemId: ended.id,
		})
		const blockingObject = (await insertObject(db, workspaceId, human, { type: 'task' })).id
		await db.insert(nextSteps).values({
			workspaceId,
			objectId: task,
			action: 'Wait for the review',
			ownerActorId: agent,
			dueAt: new Date('2027-01-02T09:00:00Z'),
			status: 'blocked',
			blockedOnObjectId: blockingObject,
			blockedReason: 'review pending',
			createdBy: human,
		})

		const res = await createApp().request(jsonGet(`/api/work/${task}`))
		expect(res.status).toBe(200)
		const body = (await res.json()) as WorkDetailResponse

		// 1. done or not: the task is in progress and the built-in close list has done.
		expect(body.done.done).toBe(false)
		expect(body.done.object_status).toBe('in_progress')
		expect(body.done.closed_statuses).toContain('done')
		// 2. who has it
		expect(body.who_has_it.assignee_id).toBe(agent)
		expect(body.who_has_it.owner_id).toBe(human)
		expect(body.who_has_it.session_id).toBe(liveSession.id)
		// 3. what it waits for: the attempt's wait and the object's next step
		expect(body.waiting_for.blocked_on_actor_id).toBe(human)
		expect(body.waiting_for.blocked_question).toBe('Ship it?')
		expect(body.waiting_for.pending_starts).toBe(1)
		expect(body.waiting_for.next_step).toMatchObject({
			action: 'Wait for the review',
			status: 'blocked',
			blocked_on_object_id: blockingObject,
			blocked_reason: 'review pending',
		})
		// 4. what the last run did
		expect(body.last_run).toMatchObject({
			work_item_id: ended.id,
			state: 'failed',
			session_id: endedSession.id,
			outcome: { reason_code: 'container_lost' },
		})
		expect(body.current.id).toBe(live.id)
		expect(body.current.session_id).toBe(liveSession.id)
		expect(body.last.id).toBe(ended.id)
		expect(body.last.session_id).toBe(endedSession.id)
		expect(body.history_count).toBe(0)
	})

	it('reports no owner when the object has no driver', async () => {
		const undriven = (
			await insertObject(db, workspaceId, human, { type: 'task', status: 'todo', driver: null })
		).id
		const res = await createApp().request(jsonGet(`/api/work/${undriven}`))
		expect(res.status).toBe(200)
		const body = (await res.json()) as WorkDetailResponse
		expect(body.who_has_it.owner_id).toBeNull()
	})

	it('reads done from the flow close list when the object sits in a flow', async () => {
		const flow = await insertObject(db, workspaceId, human, {
			type: 'loop',
			title: 'Flow',
			metadata: { closed_statuses: { task: ['shipped'] } },
		})
		await db.insert(relationships).values({
			sourceType: 'object',
			sourceId: flow.id,
			targetType: 'object',
			targetId: task,
			type: 'in_loop',
			createdBy: human,
		})
		await insertItem()
		let body = (await (
			await createApp().request(jsonGet(`/api/work/${task}`))
		).json()) as WorkDetailResponse
		expect(body.done.closed_statuses).toEqual(['shipped'])
		expect(body.done.done).toBe(false)

		const shipped = (
			await insertObject(db, workspaceId, human, { type: 'task', status: 'shipped' })
		).id
		await db.insert(relationships).values({
			sourceType: 'object',
			sourceId: flow.id,
			targetType: 'object',
			targetId: shipped,
			type: 'in_loop',
			createdBy: human,
		})
		body = (await (
			await createApp().request(jsonGet(`/api/work/${shipped}`))
		).json()) as WorkDetailResponse
		expect(body.done.done).toBe(true)
	})

	it('reads an attempt by its own id and counts earlier ones', async () => {
		const first = await insertItem({ createdAt: new Date('2026-12-01T10:00:00Z') })
		await insertItem({ createdAt: new Date('2026-12-02T10:00:00Z'), state: 'coalesced' })
		const third = await insertItem({ createdAt: new Date('2026-12-03T10:00:00Z') })

		const res = await createApp().request(jsonGet(`/api/work/${first.id}`))
		const body = (await res.json()) as WorkDetailResponse
		expect(body.work_item_id).toBe(first.id)
		expect(body.object_id).toBe(task)
		expect(body.last.id).toBe(third.id)
		expect(body.current).toBeNull()
		// Three attempts recorded, one shown as last: two earlier.
		expect(body.history_count).toBe(2)
	})

	it('puts the same summary on the object', async () => {
		const live = await insertItem({ state: 'running', closedAt: null })
		const res = await createApp().request(jsonGet(`/api/objects/${task}`))
		expect(res.status).toBe(200)
		const body = (await res.json()) as { work: ObjectWork }
		expect(body.work.current.id).toBe(live.id)
		expect(body.work.last).toBeNull()
		expect(body.work.history_count).toBe(0)
	})

	it('answers 404 for an object in a workspace the caller is not in, and for unknown ids', async () => {
		const stranger = (await insertActor(db)).id
		const foreignWs = (await insertWorkspace(db, stranger)).id
		const foreignObject = (await insertObject(db, foreignWs, stranger, { type: 'task' })).id
		const [foreignItem] = await db
			.insert(workItems)
			.values({
				workspaceId: foreignWs,
				objectId: foreignObject,
				assigneeActorId: stranger,
				cause: 'manual',
				dedupKey: `foreign:${Math.random()}`,
				claimKey: `foreign:${Math.random()}`,
				mode: 'shadow',
			})
			.returning()
		for (const id of [foreignObject, foreignItem.id, '00000000-0000-4000-8000-000000000001']) {
			const res = await createApp().request(jsonGet(`/api/work/${id}`))
			expect(res.status).toBe(404)
		}
	})
})
