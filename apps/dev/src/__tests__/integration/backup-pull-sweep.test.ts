// Tasks stalled in in_progress, in_review or validated with no session on them get one session from
// the backup pull; a task with a live or recent session, or the wrong status, is left alone.

import { events, objects, sessions } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	BACKUP_PULL_CAPPED_ACTION,
	BACKUP_PULL_KILLSWITCH_ENV_VAR,
	BackupPullSweep,
	MAX_BACKUP_PULLS_PER_DAY,
	REVIEW_CAP,
	STALL_GRACE_MS,
} from '../../services/backup-pull-sweep'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

const { startSessionMock } = vi.hoisted(() => ({
	startSessionMock: vi.fn(
		async (_input: {
			actorId: string
			config?: Record<string, unknown>
			actionPrompt?: string
			initiatedFromObjectId: string | null
		}) => ({ sessionId: '', state: 'queued', createdAt: new Date() }),
	),
}))

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => undefined),
}))

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

const MINUTE = 60_000

describe('BackupPullSweep', () => {
	let workspaceId: string
	let personId: string
	let developerId: string
	let reviewerId: string
	let ctoId: string
	let now: Date
	let stale: Date

	beforeEach(async () => {
		startSessionMock.mockClear()
		personId = getTestActorId()
		workspaceId = (await insertWorkspace(db, personId)).id
		developerId = (await insertActor(db, { type: 'agent', name: 'Developer' })).id
		reviewerId = (await insertActor(db, { type: 'agent', name: 'Code Reviewer' })).id
		ctoId = (await insertActor(db, { type: 'agent', name: 'CTO' })).id
		for (const id of [developerId, reviewerId, ctoId])
			await ensureWorkspaceMember(db, workspaceId, id)
		now = new Date()
		stale = new Date(now.getTime() - STALL_GRACE_MS - 5 * MINUTE)
		startSessionMock.mockImplementation(async (input) => {
			const started = await insertSession(db, workspaceId, input.actorId, personId, {
				status: 'running',
				config: input.config ?? {},
				initiatedFromObjectId: input.initiatedFromObjectId,
			})
			return { sessionId: started.id, state: 'queued', createdAt: new Date() }
		})
	})

	const makeTask = (status: string, overrides?: Record<string, unknown>) =>
		insertObject(db, workspaceId, personId, {
			type: 'task',
			status,
			driver: developerId,
			updatedAt: stale,
			...overrides,
		})

	const sweep = (env: NodeJS.ProcessEnv = {}) => new BackupPullSweep(db, env).sweep(now)

	it('starts the driver on a stalled in_progress task, the reviewer on in_review, the CTO on validated', async () => {
		const working = await makeTask('in_progress')
		const review = await makeTask('in_review')
		const merge = await makeTask('validated')

		expect(await sweep()).toBe(3)

		const byTask = new Map(
			startSessionMock.mock.calls.map(([input]) => [input.initiatedFromObjectId, input]),
		)
		expect(byTask.get(working.id)?.actorId).toBe(developerId)
		expect(byTask.get(review.id)?.actorId).toBe(reviewerId)
		expect(byTask.get(merge.id)?.actorId).toBe(ctoId)
		expect(byTask.get(review.id)?.config).toEqual({ backup_pull: { status: 'in_review' } })

		// The new sessions are live, so the next tick starts nothing.
		expect(await sweep()).toBe(0)
		expect(startSessionMock).toHaveBeenCalledTimes(3)
	})

	it('picks the oldest first and gives the reviewer at most REVIEW_CAP at once', async () => {
		const oldest = await makeTask('in_review', {
			updatedAt: new Date(stale.getTime() - 3 * MINUTE),
		})
		const older = await makeTask('in_review', { updatedAt: new Date(stale.getTime() - 2 * MINUTE) })
		await makeTask('in_review', { updatedAt: new Date(stale.getTime() - MINUTE) })

		await sweep()

		expect(startSessionMock).toHaveBeenCalledTimes(REVIEW_CAP)
		expect(startSessionMock.mock.calls.map(([i]) => i.initiatedFromObjectId)).toEqual([
			oldest.id,
			older.id,
		])
	})

	it('does nothing when no task is stalled', async () => {
		expect(await sweep()).toBe(0)
		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it.each(['todo', 'backlog', 'blocked', 'done'])('leaves a task in %s alone', async (status) => {
		await makeTask(status)
		await sweep()
		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('leaves alone a task that changed recently, has a live session, or a session that just ended', async () => {
		await makeTask('in_review', { updatedAt: new Date(now.getTime() - 5 * MINUTE) })
		const live = await makeTask('in_review')
		await insertSession(db, workspaceId, reviewerId, personId, {
			status: 'running',
			initiatedFromObjectId: live.id,
		})
		const justEnded = await makeTask('in_review')
		await insertSession(db, workspaceId, reviewerId, personId, {
			status: 'completed',
			initiatedFromObjectId: justEnded.id,
			completedAt: new Date(now.getTime() - 5 * MINUTE),
		})

		await sweep()

		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('leaves an in_progress task driven by a person to that person', async () => {
		await makeTask('in_progress', { driver: personId })
		await sweep()
		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('stops at the daily cap and posts one comment mentioning the CTO', async () => {
		const task = await makeTask('in_review')
		for (let i = 0; i < MAX_BACKUP_PULLS_PER_DAY; i++) {
			await insertSession(db, workspaceId, reviewerId, personId, {
				status: 'completed',
				initiatedFromObjectId: task.id,
				config: { backup_pull: { status: 'in_review' } },
				createdAt: new Date(now.getTime() - 5 * 60 * MINUTE),
				completedAt: new Date(now.getTime() - 4 * 60 * MINUTE),
				updatedAt: new Date(now.getTime() - 4 * 60 * MINUTE),
			})
		}

		await sweep()
		await sweep()

		expect(startSessionMock).not.toHaveBeenCalled()
		const capped = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, task.id), eq(events.action, BACKUP_PULL_CAPPED_ACTION)))
		expect(capped).toHaveLength(1)
		const comments = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, task.id), eq(events.action, 'commented')))
		expect(comments).toHaveLength(1)
	})

	it('does nothing with the killswitch off', async () => {
		await makeTask('in_review')
		expect(await sweep({ [BACKUP_PULL_KILLSWITCH_ENV_VAR]: '0' })).toBe(0)
		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('links the started session to the task', async () => {
		const task = await makeTask('in_progress')
		await sweep()
		const [row] = await db.select().from(objects).where(eq(objects.id, task.id))
		const [live] = await db
			.select()
			.from(sessions)
			.where(eq(sessions.initiatedFromObjectId, task.id))
		expect(row.activeSessionId).toBe(live.id)
	})
})
