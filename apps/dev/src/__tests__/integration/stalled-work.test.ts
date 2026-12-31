// Work stalled in a lane (task in_progress, in_review or validated; an active bet) with no session
// on it gets one session from the sweep; work with a live or recent session, or the wrong status,
// is left alone. A session that ended early on an in-progress task is restarted as the same agent.

import { events, objects, sessions } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PlanCapExceededError } from '../../lib/llm-routing'
import { logger } from '../../lib/logger'
import {
	LANES,
	MAX_STARTS_PER_TICK,
	REVIEW_CAP,
	STALLED_WORK_CAPPED_ACTION,
	STALLED_WORK_EVENT_SOURCE,
	STALLED_WORK_KILLSWITCH_ENV_VAR,
	StalledWorkSweep,
	TASK_RESTART_KILLSWITCH_ENV_VAR,
} from '../../services/stalled-work'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertSession,
	insertTrigger,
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
			parentSessionId?: string
			triggerId?: string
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
const lane = (name: string) => {
	const found = LANES.find((l) => l.name === name)
	if (!found) throw new Error(`no lane ${name}`)
	return found
}

describe('StalledWorkSweep', () => {
	let workspaceId: string
	let personId: string
	let developerId: string
	let reviewerId: string
	let mergerId: string
	let now: Date
	let stale: Date

	beforeEach(async () => {
		startSessionMock.mockClear()
		personId = getTestActorId()
		// The failure block goes in front of a restart only with work_judge at enforce.
		workspaceId = (await insertWorkspace(db, personId, { settings: { work_judge: 'enforce' } })).id
		// Names are deliberately not the ones the sweep used to look for: it finds agents by role.
		developerId = (await insertActor(db, { type: 'agent', name: 'Builder' })).id
		reviewerId = (
			await insertActor(db, { type: 'agent', name: 'Checker', metadata: { roles: ['reviewer'] } })
		).id
		mergerId = (
			await insertActor(db, { type: 'agent', name: 'Seat', metadata: { roles: ['merger'] } })
		).id
		for (const id of [developerId, reviewerId, mergerId])
			await ensureWorkspaceMember(db, workspaceId, id)
		now = new Date()
		stale = new Date(now.getTime() - lane('task_in_progress').idleMs - 5 * MINUTE)
		startSessionMock.mockImplementation(async (input) => {
			const started = await insertSession(db, workspaceId, input.actorId, personId, {
				status: 'running',
				config: input.config ?? {},
				triggerId: input.triggerId ?? null,
				initiatedFromObjectId: input.initiatedFromObjectId,
			})
			return { sessionId: started.id, state: 'queued', createdAt: new Date() }
		})
	})

	const makeObject = (type: string, status: string, overrides?: Record<string, unknown>) =>
		insertObject(db, workspaceId, personId, {
			type,
			status,
			driver: developerId,
			updatedAt: stale,
			...overrides,
		})
	const makeTask = (status: string, overrides?: Record<string, unknown>) =>
		makeObject('task', status, overrides)

	const sweep = (env: NodeJS.ProcessEnv = {}, scope = {}) =>
		new StalledWorkSweep(db, env).sweep(now, scope)

	const sessionsOn = (id: string) =>
		db.select().from(sessions).where(eq(sessions.initiatedFromObjectId, id))

	it('starts the driver on a stalled in_progress task, the reviewer on in_review, the merger on validated', async () => {
		const working = await makeTask('in_progress')
		const review = await makeTask('in_review')
		const merge = await makeTask('validated')

		expect(await sweep()).toBe(3)

		const byObject = new Map(
			startSessionMock.mock.calls.map(([input]) => [input.initiatedFromObjectId, input]),
		)
		expect(byObject.get(working.id)?.actorId).toBe(developerId)
		expect(byObject.get(review.id)?.actorId).toBe(reviewerId)
		expect(byObject.get(merge.id)?.actorId).toBe(mergerId)
		expect(byObject.get(review.id)?.config).toEqual({
			stalled_work: { status: 'in_review', lane: 'task_in_review' },
		})

		// The new sessions are live, so the next tick starts nothing.
		expect(await sweep()).toBe(0)
		expect(startSessionMock).toHaveBeenCalledTimes(3)
	})

	it('starts the driver of an active bet, and leaves a bet with no agent driver alone', async () => {
		const idle = new Date(now.getTime() - lane('bet_active').idleMs - 5 * MINUTE)
		const bet = await makeObject('bet', 'active', { updatedAt: idle })
		await makeObject('bet', 'active', { updatedAt: idle, driver: personId })
		await makeObject('bet', 'active', { updatedAt: stale })

		await sweep()

		expect(startSessionMock).toHaveBeenCalledTimes(1)
		expect(startSessionMock.mock.calls[0][0].initiatedFromObjectId).toBe(bet.id)
		expect(startSessionMock.mock.calls[0][0].actionPrompt).toContain('Read the bet')
	})

	it('starts nothing for in_review or validated in a workspace where no agent holds the role', async () => {
		const other = (await insertWorkspace(db, personId)).id
		const plain = await insertActor(db, { type: 'agent', name: 'Plain', metadata: {} })
		await ensureWorkspaceMember(db, other, plain.id)
		for (const status of ['in_review', 'validated'])
			await insertObject(db, other, personId, {
				type: 'task',
				status,
				driver: plain.id,
				updatedAt: stale,
			})

		await sweep({}, { workspaceId: other })

		expect(startSessionMock).not.toHaveBeenCalled()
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

	it('logs a workspace over its plan cap as info, not an error, and tries it once per pass', async () => {
		await makeTask('in_progress')
		await makeTask('in_review')
		startSessionMock.mockRejectedValue(
			new PlanCapExceededError({ plan: 'trial', used: 50, cap: 50, periodEnd: null }),
		)
		const errorSpy = vi.spyOn(logger, 'error')
		const infoSpy = vi.spyOn(logger, 'info')

		expect(await sweep()).toBe(0)

		expect(startSessionMock).toHaveBeenCalledTimes(1)
		expect(errorSpy).not.toHaveBeenCalledWith('StalledWorkSweep.startOne failed', expect.anything())
		expect(infoSpy).toHaveBeenCalledWith(
			'StalledWorkSweep: workspace is over its plan cap, not starting',
			expect.objectContaining({ workspaceId }),
		)
		errorSpy.mockRestore()
		infoSpy.mockRestore()
	})

	it('starts at most MAX_STARTS_PER_TICK in one tick', async () => {
		for (let i = 0; i < MAX_STARTS_PER_TICK + 2; i++) await makeTask('validated')
		await sweep()
		expect(startSessionMock).toHaveBeenCalledTimes(MAX_STARTS_PER_TICK)
	})

	it('does nothing when no work is stalled', async () => {
		expect(await sweep()).toBe(0)
		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it.each(['todo', 'backlog', 'blocked', 'done'])('leaves a task in %s alone', async (status) => {
		await makeTask(status)
		await sweep()
		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('leaves alone work that changed recently, has a live session, or a session that just ended', async () => {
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

	it('restarts a session that ended early as the same agent, from its saved folder', async () => {
		const trigger = await insertTrigger(db, workspaceId, personId, developerId)
		const task = await makeTask('in_progress', { updatedAt: new Date(now.getTime() - 20 * MINUTE) })
		const ended = await insertSession(db, workspaceId, developerId, personId, {
			status: 'completed',
			interactive: true,
			triggerId: trigger.id,
			initiatedFromObjectId: task.id,
			createdAt: new Date(now.getTime() - 40 * MINUTE),
			completedAt: new Date(now.getTime() - 10 * MINUTE),
			updatedAt: new Date(now.getTime() - 10 * MINUTE),
		})

		await sweep()

		expect(startSessionMock).toHaveBeenCalledTimes(1)
		const call = startSessionMock.mock.calls[0][0]
		expect(call.actorId).toBe(developerId)
		expect(call.parentSessionId).toBe(ended.id)
		expect(call.triggerId).toBe(trigger.id)
		expect(call.config).toEqual({
			stalled_work: { status: 'in_progress', lane: 'task_ended_early' },
		})
		expect(call.actionPrompt).toContain('the attempt before this one did not finish')
		expect(call.actionPrompt).toContain('What went wrong (ended_early)')
		expect(call.actionPrompt).toContain('automatic restart 1')
	})

	it('waits for the end event to settle before restarting', async () => {
		const trigger = await insertTrigger(db, workspaceId, personId, developerId)
		const task = await makeTask('in_progress', { updatedAt: new Date(now.getTime() - 20 * MINUTE) })
		await insertSession(db, workspaceId, developerId, personId, {
			status: 'completed',
			triggerId: trigger.id,
			initiatedFromObjectId: task.id,
			createdAt: new Date(now.getTime() - 30 * MINUTE),
			completedAt: new Date(now.getTime() - MINUTE),
		})

		await sweep()

		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('turns the resume lane off with its own killswitch and keeps the other lanes', async () => {
		const trigger = await insertTrigger(db, workspaceId, personId, developerId)
		const task = await makeTask('in_progress', { updatedAt: new Date(now.getTime() - 20 * MINUTE) })
		await insertSession(db, workspaceId, developerId, personId, {
			status: 'completed',
			triggerId: trigger.id,
			initiatedFromObjectId: task.id,
			createdAt: new Date(now.getTime() - 40 * MINUTE),
			completedAt: new Date(now.getTime() - 10 * MINUTE),
			updatedAt: new Date(now.getTime() - 10 * MINUTE),
		})
		const review = await makeTask('in_review')

		await sweep({ [TASK_RESTART_KILLSWITCH_ENV_VAR]: '0' })

		expect(startSessionMock).toHaveBeenCalledTimes(1)
		expect(startSessionMock.mock.calls[0][0].initiatedFromObjectId).toBe(review.id)
	})

	const cappedPulls = async (taskId: string, status: string, actorId: string) => {
		for (let i = 0; i < 2; i++) {
			await insertSession(db, workspaceId, actorId, personId, {
				status: 'completed',
				initiatedFromObjectId: taskId,
				config: { stalled_work: { status, lane: 'x' } },
				createdAt: new Date(now.getTime() - 5 * 60 * MINUTE),
				completedAt: new Date(now.getTime() - 4 * 60 * MINUTE),
				updatedAt: new Date(now.getTime() - 4 * 60 * MINUTE),
			})
		}
	}

	it('stops a review at the daily cap and posts one comment mentioning the merger', async () => {
		const task = await makeTask('in_review')
		await cappedPulls(task.id, 'in_review', reviewerId)

		await sweep()
		await sweep()

		expect(startSessionMock).not.toHaveBeenCalled()
		const capped = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, task.id), eq(events.action, STALLED_WORK_CAPPED_ACTION)))
		expect(capped).toHaveLength(1)
		const comments = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, task.id), eq(events.action, 'commented')))
		expect(comments).toHaveLength(1)
		expect((comments[0].data as { mentions?: string[] }).mentions).toEqual([mergerId])
		const [after] = await db.select().from(objects).where(eq(objects.id, task.id))
		expect(after.status).toBe('in_review')
	})

	it('blocks an in_progress task at the daily cap, once, and says the platform did it', async () => {
		const task = await makeTask('in_progress')
		await cappedPulls(task.id, 'in_progress', developerId)

		await sweep()
		await sweep()

		expect(startSessionMock).not.toHaveBeenCalled()
		const [after] = await db.select().from(objects).where(eq(objects.id, task.id))
		expect(after.status).toBe('blocked')
		const statusEvents = await db
			.select()
			.from(events)
			.where(and(eq(events.action, 'status_changed'), eq(events.entityId, task.id)))
		expect(statusEvents).toHaveLength(1)
		expect(statusEvents[0].data).toMatchObject({
			source: STALLED_WORK_EVENT_SOURCE,
			changes: [{ field: 'status', old: 'in_progress', new: 'blocked' }],
		})
		const comments = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, task.id), eq(events.action, 'commented')))
		expect(comments).toHaveLength(1)
	})

	it('stays quiet for a bet at its cap', async () => {
		const idle = new Date(now.getTime() - lane('bet_active').idleMs - 5 * MINUTE)
		const bet = await makeObject('bet', 'active', { updatedAt: idle })
		await insertSession(db, workspaceId, developerId, personId, {
			status: 'completed',
			initiatedFromObjectId: bet.id,
			config: { stalled_work: { status: 'active', lane: 'bet_active' } },
			createdAt: new Date(now.getTime() - 5 * 60 * MINUTE),
			completedAt: new Date(now.getTime() - 4 * 60 * MINUTE),
			updatedAt: new Date(now.getTime() - 4 * 60 * MINUTE),
		})

		await sweep()

		expect(startSessionMock).not.toHaveBeenCalled()
		expect(await sessionsOn(bet.id)).toHaveLength(1)
		const comments = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, bet.id), eq(events.action, 'commented')))
		expect(comments).toHaveLength(0)
	})

	it('does nothing with the killswitch off', async () => {
		await makeTask('in_review')
		expect(await sweep({ [STALLED_WORK_KILLSWITCH_ENV_VAR]: '0' })).toBe(0)
		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('links the started session to the task', async () => {
		const task = await makeTask('in_progress')
		await sweep()
		const [row] = await db.select().from(objects).where(eq(objects.id, task.id))
		const [live] = await sessionsOn(task.id)
		expect(row.activeSessionId).toBe(live.id)
	})

	it('leaves a workspace with a stalled_work trigger to that trigger, and runs it when scoped', async () => {
		await insertTrigger(db, workspaceId, personId, developerId, {
			type: 'cron',
			config: { expression: '*/30 * * * *', action_kind: 'handler', handler: 'stalled_work' },
		})
		await makeTask('in_review')

		expect(await sweep()).toBe(0)
		expect(startSessionMock).not.toHaveBeenCalled()

		expect(await sweep({}, { workspaceId })).toBe(1)
		expect(startSessionMock).toHaveBeenCalledTimes(1)
	})
})
