import { sessions, workItems, workspaces } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setNextStep } from '../../lib/next-steps'
import type { SettleDependencies, SettleOutcome } from '../../services/session-lifecycle'
import { settleSession } from '../../services/session-lifecycle'
import { SessionManager } from '../../services/session-manager'
import {
	getObjectWork,
	getWorkDetail,
	listWork,
	workStartForSession,
} from '../../services/work-read'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertRelationship,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

// The read side of the attempt record against real Postgres: the four answers for an object, the
// short list, the object summary and what a start call says about its own record.

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => undefined),
}))

function stubStorage(): StorageProvider {
	return {
		put: async () => {},
		get: async () => Buffer.from(''),
		list: async () => [],
		delete: async () => {},
		exists: async () => false,
		ensureBucket: async () => {},
	}
}

const deps: SettleDependencies = {
	db,
	stopSandbox: async () => 'local',
	pushAgentFiles: async () => 'ok',
}

const COMPLETE: SettleOutcome = {
	kind: 'complete',
	classification: 'agent_completed',
	source: 'sandbox-exit',
}

describe('work read surface (Integration)', () => {
	let manager: SessionManager
	let workspaceId: string
	let human: string
	let agent: string
	let owner: string
	let task: string
	let seq = 0

	beforeEach(async () => {
		human = getTestActorId()
		workspaceId = (await insertWorkspace(db, human)).id
		const mk = async (name: string) => {
			const a = await insertActor(db, { type: 'agent', name })
			await ensureWorkspaceMember(db, workspaceId, a.id)
			return a.id
		}
		agent = await mk('Worker')
		owner = await mk('Owner')
		task = (
			await insertObject(db, workspaceId, human, {
				type: 'task',
				title: 'one',
				status: 'in_progress',
				driver: owner,
			})
		).id
		manager = new SessionManager(db, stubStorage())
		const [ws] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
		await db
			.update(workspaces)
			.set({ settings: { ...(ws.settings as Record<string, unknown>), work_items_mode: 'shadow' } })
			.where(eq(workspaces.id, workspaceId))
	})

	function start(actorId: string, objectId: string | null, cause: 'mention' | 'manual' = 'manual') {
		seq += 1
		return manager.createSession(workspaceId, {
			actorId,
			actionPrompt: `secret prompt text ${seq}`,
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: objectId,
			workItem: { cause, dedupKey: `start:${seq}:${Math.random()}` },
		})
	}

	it('answers all four questions for an object, with its next step as the wait', async () => {
		await db.transaction((tx) =>
			setNextStep(
				tx,
				{ objectId: task, actorId: human },
				{
					action: 'Review the draft',
					due_at: new Date(Date.now() + 86_400_000).toISOString(),
					owner_id: owner,
					replace: false,
				},
			),
		)
		const session = await start(agent, task, 'mention')

		const live = await getWorkDetail(db, workspaceId, { objectId: task })
		expect(live?.work_item).toMatchObject({ state: 'running', assignee_id: agent })
		expect(live?.answers.done).toMatchObject({ done: false, object_status: 'in_progress' })
		expect(live?.answers.who_has_it).toMatchObject({
			assignee_id: agent,
			assignee_name: 'Worker',
			owner_id: owner,
			owner_name: 'Owner',
		})
		expect(live?.answers.waiting_for.next_step).toMatchObject({
			action: 'Review the draft',
			owner_id: owner,
			status: 'open',
		})
		expect(live?.answers.last_run.state).toBeNull()

		await settleSession(deps, session.id, COMPLETE)
		const after = await getWorkDetail(db, workspaceId, { objectId: task })
		expect(after?.work_item).toMatchObject({ state: 'done' })
		expect(after?.answers.last_run).toMatchObject({
			state: 'done',
			session_id: session.id,
			outcome: { status: 'completed' },
		})
		expect(after?.answers.waiting_for.record).toBeNull()
		expect(after?.answers.waiting_for.next_step).not.toBeNull()
	})

	it('reads done from the flow closed statuses, else the shared default for the type', async () => {
		const loop = await insertObject(db, workspaceId, human, {
			type: 'loop',
			title: 'A flow',
			metadata: { closed_statuses: { task: ['in_progress'] } },
		})
		await insertRelationship(db, human, {
			sourceType: 'object',
			sourceId: loop.id,
			targetType: 'object',
			targetId: task,
			type: 'in_loop',
		})
		const detail = await getWorkDetail(db, workspaceId, { objectId: task })
		expect(detail?.answers.done).toMatchObject({
			done: true,
			closed_statuses: ['in_progress'],
		})
		expect(detail?.work_item).toBeNull()

		const loose = (await insertObject(db, workspaceId, human, { type: 'task', status: 'done' })).id
		const looseDetail = await getWorkDetail(db, workspaceId, { objectId: loose })
		expect(looseDetail?.answers.done.done).toBe(true)
	})

	it('shows current, last and a count of earlier attempts on an object', async () => {
		for (let i = 0; i < 3; i += 1) {
			const s = await start(agent, task)
			await settleSession(deps, s.id, COMPLETE)
		}
		const running = await start(agent, task)

		const summary = await getObjectWork(db, task)
		expect(summary.current?.session_id).toBe(running.id)
		expect(summary.current?.state).toBe('running')
		expect(summary.last?.state).toBe('done')
		expect(summary.history_count).toBe(2)

		const empty = await getObjectWork(
			db,
			(await insertObject(db, workspaceId, human, { type: 'task' })).id,
		)
		expect(empty).toEqual({ current: null, last: null, history_count: 0 })
	})

	it('does not count a dropped start as an attempt', async () => {
		const first = await start(agent, task)
		const second = await start(agent, task)
		expect(second.id).toBe(first.id)
		expect(second.workStart).toMatchObject({ status: 'coalesced', session_id: null })
		expect(second.workStart?.coalesced_into).toBe(first.workStart?.work_item_id)

		const summary = await getObjectWork(db, task)
		expect(summary.current?.id).toBe(first.workStart?.work_item_id)
		expect(summary.history_count).toBe(0)
	})

	it('lists short rows with no prompt text, live by default, and pages', async () => {
		const other = (await insertObject(db, workspaceId, human, { type: 'task' })).id
		const a = await start(agent, task)
		const b = await start(agent, other)
		await settleSession(deps, b.id, COMPLETE)

		const live = await listWork(db, workspaceId, { limit: 25 })
		expect(live.rows.map((r) => r.session_id)).toEqual([a.id])
		const row = live.rows[0]
		expect(JSON.stringify(row)).not.toContain('secret prompt')
		expect(JSON.stringify(row).length).toBeLessThan(420)

		const done = await listWork(db, workspaceId, { state: 'done', limit: 25 })
		expect(done.rows).toHaveLength(1)
		expect(done.rows[0]?.object_id).toBe(other)

		const first = await listWork(db, workspaceId, { objectId: other, limit: 1 })
		expect(first.rows).toHaveLength(1)
		expect(first.nextCursor).toBeUndefined()

		// Another workspace never sees these rows.
		const foreign = (await insertWorkspace(db, human)).id
		expect((await listWork(db, foreign, { limit: 25 })).rows).toEqual([])
		const detail = await getWorkDetail(db, foreign, { workItemId: live.rows[0]?.id as string })
		expect(detail).toBeNull()
	})

	it('tells a start call what its record is, also for a session that already exists', async () => {
		const s = await start(agent, task)
		expect(s.workStart).toMatchObject({ status: 'running', session_id: s.id, coalesced_into: null })
		const again = await workStartForSession(db, s.id)
		expect(again).toEqual({
			work_item_id: s.workStart?.work_item_id,
			status: 'running',
			session_id: s.id,
			coalesced_into: null,
		})
		const [row] = await db.select().from(sessions).where(eq(sessions.id, s.id))
		expect(row.workItemId).toBe(s.workStart?.work_item_id)
		const [item] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, row.workItemId as string))
		expect(item.state).toBe('running')
	})
})
