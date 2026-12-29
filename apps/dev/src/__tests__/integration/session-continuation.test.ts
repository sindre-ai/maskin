// The platform starts the next run on a task when a run ended with an open, due next step: found
// through the run's own task or through its comment, never while the step waits on something, a
// person or a blocker, held by caps with one card each, and started once even when the Developer
// restarter would pick the same task.

import { events, actors, nextSteps, notifications, objects, triggers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { withHumanPauseMarker } from '../../lib/agent-pause'
import { NextStepError, SESSION_CONTINUE_STARTS_AT, setNextStep } from '../../lib/next-steps'
import { admitSessionStart } from '../../services/self-start-limits'
import {
	CARD_HEADLINES,
	CONTINUE_CATCHUP_WINDOW_MS,
	MAX_CONTINUE_COST_USD_PER_DAY,
	MAX_CONTINUE_SESSIONS_PER_DAY,
	SESSION_CONTINUATION_ACTION,
	SESSION_CONTINUE_KILLSWITCH_ENV_VAR,
	SessionContinuation,
	readContinuationSummary,
} from '../../services/session-continuation'
import { DEVELOPER_NAME, TaskSessionRestarter } from '../../services/task-session-restart'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertRelationship,
	insertSession,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { db } from './global-setup'

const { startSessionMock } = vi.hoisted(() => ({
	startSessionMock: vi.fn(
		async (_input: {
			config?: Record<string, unknown>
			initiatedFromObjectId: string | null
			parentSessionId?: string
			actionPrompt?: string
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
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// A card the shared parser accepts, as in the sweep tests.
const LIVE_CARD = {
	title: 'Which way should we go?',
	summary: 'Both routes are drafted and the call is open.',
	options: [
		{
			label: 'Route A',
			recommended: true,
			consequences: ['Ships this week', 'Costs one more day'],
		},
		{ label: 'Route B', consequences: ['Ships next week', 'Costs nothing extra'] },
	],
}

describe('SessionContinuation', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string
	let taskId: string
	// A clock after the rule goes live, at noon so "today" holds the last 12 hours.
	let now: Date

	beforeEach(async () => {
		startSessionMock.mockClear()
		const human = await insertActor(db, { type: 'human' })
		humanId = human.id
		workspaceId = (await insertWorkspace(db, humanId)).id
		const agent = await insertActor(db, { type: 'agent', name: 'Test agent' })
		agentId = agent.id
		await ensureWorkspaceMember(db, workspaceId, agentId)
		taskId = (
			await insertObject(db, workspaceId, humanId, {
				type: 'task',
				status: 'in_progress',
				driver: agentId,
				title: 'Bring the books current',
			})
		).id
		now = new Date(SESSION_CONTINUE_STARTS_AT.getTime() + 2 * DAY + 12 * HOUR)
		// Stand-in for the real startSession: the live row the new run would have.
		startSessionMock.mockImplementation(async (input) => {
			const started = await insertSession(db, workspaceId, agentId, humanId, {
				status: 'running',
				config: input.config ?? {},
				initiatedFromObjectId: input.initiatedFromObjectId,
				createdAt: now,
			})
			return { sessionId: started.id, state: 'queued', createdAt: now }
		})
	})

	const continuation = (env: NodeJS.ProcessEnv = {}) => new SessionContinuation(db, { env })
	const ago = (ms: number) => new Date(now.getTime() - ms)

	// A run that ended 2 minutes ago, started by a cron trigger for the task.
	const endedRun = (overrides?: Record<string, unknown>) =>
		insertSession(db, workspaceId, agentId, humanId, {
			status: 'completed',
			config: { start_reason: 'trigger_cron' },
			initiatedFromObjectId: taskId,
			createdAt: ago(30 * MINUTE),
			startedAt: ago(30 * MINUTE),
			completedAt: ago(2 * MINUTE),
			...overrides,
		})

	// An older run by the same agent on the task, `endedAgo` ms before now, lasting 10 minutes.
	const olderRun = (endedAgo: number, reason: string, overrides?: Record<string, unknown>) =>
		insertSession(db, workspaceId, agentId, humanId, {
			status: 'completed',
			config: { start_reason: reason },
			initiatedFromObjectId: taskId,
			createdAt: ago(endedAgo + 10 * MINUTE),
			startedAt: ago(endedAgo + 10 * MINUTE),
			completedAt: ago(endedAgo),
			...overrides,
		})

	const openStep = (overrides?: Record<string, unknown>) =>
		db
			.insert(nextSteps)
			.values({
				workspaceId,
				objectId: taskId,
				action: 'Book the Unipile invoices',
				ownerActorId: agentId,
				dueAt: ago(5 * MINUTE),
				status: 'open',
				createdAt: ago(HOUR),
				...overrides,
			})
			.returning()

	const insertEvent = (values: Record<string, unknown>) =>
		db
			.insert(events)
			.values({ workspaceId, createdAt: ago(10 * MINUTE), ...values } as never)
			.returning()

	const decisionRows = (sessionId: string) =>
		db
			.select()
			.from(events)
			.where(
				and(
					eq(events.entityType, 'session'),
					eq(events.entityId, sessionId),
					eq(events.action, SESSION_CONTINUATION_ACTION),
				),
			)

	const stopReasonOf = async (sessionId: string) =>
		((await decisionRows(sessionId))[0]?.data as { stop_reason?: string } | undefined)?.stop_reason

	const ownerCards = () =>
		db
			.select()
			.from(notifications)
			.where(
				and(eq(notifications.workspaceId, workspaceId), eq(notifications.targetActorId, humanId)),
			)

	const comments = async () =>
		(
			await db
				.select()
				.from(events)
				.where(
					and(
						eq(events.workspaceId, workspaceId),
						eq(events.entityId, taskId),
						eq(events.action, 'commented'),
					),
				)
		).length

	describe('starting the next run', () => {
		it('starts one run for a cron run that ended with an open step due, with no timer', async () => {
			const ended = await endedRun()
			await openStep()

			const outcome = await continuation().run(ended.id, now)

			expect(outcome?.started).toBe(true)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
			const call = startSessionMock.mock.calls[0][0]
			expect(call.initiatedFromObjectId).toBe(taskId)
			expect(call.parentSessionId).toBe(ended.id)
			expect(call.config).toMatchObject({ start_reason: 'continue' })
			expect(call.actionPrompt).toContain('Your last session ended with work left on this task.')
			expect(call.actionPrompt).toContain('Book the Unipile invoices')
			expect(await db.select().from(triggers).where(eq(triggers.workspaceId, workspaceId))).toEqual(
				[],
			)
			const [row] = await decisionRows(ended.id)
			expect(row?.data).toMatchObject({
				decision: 'started',
				task_id: taskId,
				started_session_id: outcome?.startedSessionId,
			})
			const [task] = await db.select().from(objects).where(eq(objects.id, taskId))
			expect(task?.activeSessionId).toBe(outcome?.startedSessionId)
		})

		describe('on a bet', () => {
			const insertBet = async (status = 'active', driver: string = agentId) =>
				(
					await insertObject(db, workspaceId, humanId, {
						type: 'bet',
						status,
						driver,
						title: 'Restart sales in January',
					})
				).id

			it('starts the next run on an active bet the agent drives', async () => {
				const betId = await insertBet()
				const ended = await endedRun({ initiatedFromObjectId: betId })
				await openStep({ objectId: betId, action: 'Audit the outreach pools' })

				const outcome = await continuation().run(ended.id, now)

				expect(outcome?.started).toBe(true)
				const call = startSessionMock.mock.calls[0][0]
				expect(call.initiatedFromObjectId).toBe(betId)
				expect(call.config).toMatchObject({ start_reason: 'continue' })
				expect(call.actionPrompt).toContain('Your last session ended with work left on this bet.')
				expect(call.actionPrompt).toContain('Audit the outreach pools')
				const [row] = await decisionRows(ended.id)
				expect(row?.data).toMatchObject({
					decision: 'started',
					task_id: betId,
					object_type: 'bet',
				})
			})

			it('finds the bet a heartbeat run wrote on when it was started for no object', async () => {
				const betId = await insertBet()
				const ended = await endedRun({ initiatedFromObjectId: null })
				await openStep({ objectId: betId })
				await insertEvent({
					actorId: agentId,
					action: 'commented',
					entityType: 'object',
					entityId: betId,
					data: { content: 'Pools are at 120 of 400.', authorSessionId: ended.id },
				})

				const outcome = await continuation().run(ended.id, now)

				expect(outcome?.started).toBe(true)
				expect(startSessionMock.mock.calls[0][0].initiatedFromObjectId).toBe(betId)
			})

			it.each(['define', 'paused', 'succeeded'])('starts nothing on a %s bet', async (status) => {
				const betId = await insertBet(status)
				const ended = await endedRun({ initiatedFromObjectId: betId })
				await openStep({ objectId: betId })

				const outcome = await continuation().run(ended.id, now)

				expect(outcome?.started).toBe(false)
				expect(outcome?.stopReason).toBe('done')
				expect(startSessionMock).not.toHaveBeenCalled()
			})

			it('starts nothing on a bet someone else drives', async () => {
				const betId = await insertBet('active', humanId)
				const ended = await endedRun({ initiatedFromObjectId: betId })
				await openStep({ objectId: betId })

				const outcome = await continuation().run(ended.id, now)

				expect(outcome?.started).toBe(false)
				expect(startSessionMock).not.toHaveBeenCalled()
			})

			it('stops after two quiet runs on a bet when nothing changed on it or its tasks', async () => {
				const betId = await insertBet()
				await insertRelationship(db, humanId, {
					sourceType: 'object',
					sourceId: betId,
					targetType: 'object',
					targetId: taskId,
					type: 'breaks_into',
				})
				await olderRun(3 * HOUR, 'trigger_cron', { initiatedFromObjectId: betId })
				const ended = await endedRun({ initiatedFromObjectId: betId })
				await openStep({ objectId: betId })

				await continuation().run(ended.id, now)

				expect(startSessionMock).not.toHaveBeenCalled()
				expect(await stopReasonOf(ended.id)).toBe('nothing_changed')
			})

			it('does not stop for quiet when the run changed a task the bet breaks into', async () => {
				const betId = await insertBet()
				await insertRelationship(db, humanId, {
					sourceType: 'object',
					sourceId: betId,
					targetType: 'object',
					targetId: taskId,
					type: 'breaks_into',
				})
				await olderRun(3 * HOUR, 'trigger_cron', { initiatedFromObjectId: betId })
				const ended = await endedRun({ initiatedFromObjectId: betId })
				await openStep({ objectId: betId })
				await insertEvent({
					actorId: agentId,
					action: 'commented',
					entityType: 'object',
					entityId: taskId,
					data: { content: 'Qualified 40 more firms.' },
					createdAt: ago(10 * MINUTE),
				})

				await continuation().run(ended.id, now)

				expect(startSessionMock).toHaveBeenCalledTimes(1)
				expect(startSessionMock.mock.calls[0][0].initiatedFromObjectId).toBe(betId)
			})

			it('stops the 6th run in a row on a bet and asks the owners with a bet card', async () => {
				const betId = await insertBet()
				for (let i = 1; i <= 4; i++) {
					await olderRun(i * 30 * MINUTE, 'continue', { initiatedFromObjectId: betId })
				}
				const ended = await endedRun({
					initiatedFromObjectId: betId,
					config: { start_reason: 'continue' },
				})
				await openStep({ objectId: betId })

				const outcome = await continuation().run(ended.id, now)

				expect(outcome?.started).toBe(false)
				expect(startSessionMock).not.toHaveBeenCalled()
				const cards = await ownerCards()
				expect(cards).toHaveLength(1)
				expect(cards[0]?.title).toContain('a bet')
			})
		})

		it('decides once per ended run, however often it is asked', async () => {
			const ended = await endedRun()
			await openStep()

			await continuation().run(ended.id, now)
			const again = await continuation().run(ended.id, now)

			expect(again).toBeNull()
			expect(startSessionMock).toHaveBeenCalledTimes(1)
			expect(await decisionRows(ended.id)).toHaveLength(1)
		})

		it('finds the task through the run comment when the run was started for no object', async () => {
			const ended = await endedRun({ initiatedFromObjectId: null })
			await openStep()
			await insertEvent({
				actorId: agentId,
				action: 'commented',
				entityType: 'object',
				entityId: taskId,
				data: { content: 'Booked the first batch.', authorSessionId: ended.id },
				createdAt: ago(10 * MINUTE),
			})

			const outcome = await continuation().run(ended.id, now)

			expect(outcome?.started).toBe(true)
			expect(startSessionMock.mock.calls[0][0].initiatedFromObjectId).toBe(taskId)
		})

		it('does not count an older chain against a new cron run that was started for no object', async () => {
			// Five continue runs yesterday stopped at the cap. Today's cron run starts a new chain.
			for (let i = 0; i < 5; i++) {
				await olderRun(DAY + i * 30 * MINUTE, 'continue')
			}
			const ended = await endedRun({ initiatedFromObjectId: null })
			await openStep()
			await insertEvent({
				actorId: agentId,
				action: 'commented',
				entityType: 'object',
				entityId: taskId,
				data: { content: 'Started.', authorSessionId: ended.id },
			})

			const outcome = await continuation().run(ended.id, now)

			expect(outcome?.started).toBe(true)
		})

		it('lets the admission gate pass a continue run behind five earlier ones', async () => {
			for (let i = 0; i < 5; i++) await olderRun(i * 30 * MINUTE + 5 * MINUTE, 'continue')

			const admitted = await admitSessionStart(
				db,
				{
					workspaceId,
					actorId: agentId,
					callerKind: 'internal',
					config: { start_reason: 'continue' },
					hasChat: false,
					createdBy: agentId,
					initiatedFromObjectId: taskId,
				},
				{},
				now,
			)

			expect(admitted.reason).toBe('continue')
		})
	})

	describe('waiting is not stopping', () => {
		it('starts nothing for a step blocked on a person', async () => {
			const ended = await endedRun()
			await openStep({
				status: 'blocked',
				blockedOnActorId: humanId,
				blockedReason: 'Which price?',
			})

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('blocked_on_person')
		})

		it('starts nothing while the agent has a live decision card on the task', async () => {
			const ended = await endedRun()
			await openStep()
			await insertEvent({
				actorId: agentId,
				action: 'commented',
				entityType: 'object',
				entityId: taskId,
				data: { content: 'Which way?', decision: LIVE_CARD },
			})

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('blocked_on_person')
		})

		it('starts nothing while an open object blocks the task', async () => {
			const ended = await endedRun()
			await openStep()
			const blocker = await insertObject(db, workspaceId, humanId, {
				type: 'task',
				status: 'in_progress',
			})
			await insertRelationship(db, humanId, {
				sourceType: 'object',
				sourceId: blocker.id,
				targetType: 'object',
				targetId: taskId,
				type: 'blocks',
			})

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('blocked_on_object')
		})

		it('starts nothing for a step due in 2 days that says what it waits for', async () => {
			const ended = await endedRun()
			await openStep({
				dueAt: new Date(now.getTime() + 2 * DAY),
				waitsFor: 'Dinero feed updates after 31 Dec',
			})

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			const [row] = await decisionRows(ended.id)
			expect(row?.data).toMatchObject({
				stop_reason: 'waiting_with_reason',
				detail: 'Dinero feed updates after 31 Dec',
			})
		})

		it('treats a step made before the rule went live as a wait', async () => {
			const ended = await endedRun()
			await openStep({ createdAt: new Date(SESSION_CONTINUE_STARTS_AT.getTime() - HOUR) })

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('waiting_with_reason')
		})

		it.each([
			['in_review', 'done'],
			['done', 'done'],
		])('writes only the decision row when the task is %s', async (status, reason) => {
			const ended = await endedRun()
			await openStep()
			await db.update(objects).set({ status }).where(eq(objects.id, taskId))

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe(reason)
			expect(await ownerCards()).toHaveLength(0)
			expect(await comments()).toBe(0)
		})

		it('stops quietly when the task has no open step', async () => {
			const ended = await endedRun()

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('done')
		})
	})

	describe('caps', () => {
		it('stops the 6th run in a row and asks the owners once', async () => {
			for (let i = 1; i <= 4; i++) await olderRun(i * 30 * MINUTE, 'continue')
			// The run that just ended is the 5th continue run in a row.
			const ended = await endedRun({ config: { start_reason: 'continue' } })
			await openStep()

			await continuation().run(ended.id, now)
			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('cap_in_a_row')
			const cards = await ownerCards()
			expect(cards).toHaveLength(1)
			expect(cards[0]?.title).toBe(CARD_HEADLINES.cap_in_a_row)
			expect(await comments()).toBe(0)
		})

		it('stops the 9th run of the day and asks the owners once', async () => {
			for (let i = 0; i < MAX_CONTINUE_SESSIONS_PER_DAY; i++) {
				await olderRun(HOUR + i * 20 * MINUTE, 'continue')
			}
			// A cron run is newest, so the chain in a row is broken: only the day count is over.
			const ended = await endedRun()
			await openStep()

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('cap_per_day')
			const cards = await ownerCards()
			expect(cards).toHaveLength(1)
			expect(cards[0]?.title).toBe(CARD_HEADLINES.cap_per_day)
		})

		it('stops at the cost limit for the day and asks the owners once', async () => {
			await olderRun(HOUR, 'continue', {
				totalCostUsd: String(MAX_CONTINUE_COST_USD_PER_DAY + 0.5),
			})
			const ended = await endedRun()
			await openStep()

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('cap_cost')
			const cards = await ownerCards()
			expect(cards).toHaveLength(1)
			expect(cards[0]?.title).toBe(CARD_HEADLINES.cap_cost)
		})

		it('stops after two quiet runs in a row and asks the owners once', async () => {
			await olderRun(3 * HOUR, 'trigger_cron')
			const ended = await endedRun()
			await openStep()

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('nothing_changed')
			const cards = await ownerCards()
			expect(cards).toHaveLength(1)
			expect(cards[0]?.title).toBe(CARD_HEADLINES.nothing_changed)
		})

		it('does not stop for quiet when the run changed something on the task', async () => {
			await olderRun(3 * HOUR, 'trigger_cron')
			const ended = await endedRun()
			await openStep()
			await insertEvent({
				actorId: agentId,
				action: 'commented',
				entityType: 'object',
				entityId: taskId,
				data: { content: 'Booked three invoices.' },
				createdAt: ago(10 * MINUTE),
			})

			await continuation().run(ended.id, now)

			expect(startSessionMock).toHaveBeenCalledTimes(1)
		})
	})

	describe('runs it leaves alone', () => {
		it('starts nothing after a run a person started', async () => {
			const ended = await endedRun({ config: { start_reason: 'person' } })
			await openStep()

			const outcome = await continuation().run(ended.id, now)

			expect(outcome).toBeNull()
			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await decisionRows(ended.id)).toHaveLength(0)
		})

		it('starts nothing after a failed or stopped run', async () => {
			await openStep()
			const failed = await endedRun({ status: 'failed' })
			const stopped = await endedRun({ status: 'stopped' })

			expect(await continuation().run(failed.id, now)).toBeNull()
			expect(await continuation().run(stopped.id, now)).toBeNull()
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('starts nothing while a person has the agent paused', async () => {
			const ended = await endedRun()
			await openStep()
			await db
				.update(actors)
				.set({ agentState: 'paused', metadata: withHumanPauseMarker })
				.where(eq(actors.id, agentId))

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await stopReasonOf(ended.id)).toBe('paused')
		})

		it('starts nothing while another run is live on the task', async () => {
			const ended = await endedRun()
			await openStep()
			await insertSession(db, workspaceId, agentId, humanId, {
				status: 'running',
				config: { start_reason: 'agent_request' },
				initiatedFromObjectId: taskId,
				createdAt: ago(MINUTE),
			})

			await continuation().run(ended.id, now)

			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('does nothing with the kill switch off', async () => {
			const ended = await endedRun()
			await openStep()

			const outcome = await continuation({ [SESSION_CONTINUE_KILLSWITCH_ENV_VAR]: '0' }).run(
				ended.id,
				now,
			)

			expect(outcome).toBeNull()
			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await decisionRows(ended.id)).toHaveLength(0)
		})
	})

	describe('with the Developer restarter', () => {
		it('starts a Developer task once when both would pick it', async () => {
			const developer = await insertActor(db, { type: 'agent', name: DEVELOPER_NAME })
			await ensureWorkspaceMember(db, workspaceId, developer.id)
			await db.update(objects).set({ driver: developer.id }).where(eq(objects.id, taskId))
			const trigger = await insertTrigger(db, workspaceId, humanId, developer.id)
			startSessionMock.mockImplementation(async (input) => {
				const started = await insertSession(db, workspaceId, developer.id, humanId, {
					status: 'running',
					config: input.config ?? {},
					initiatedFromObjectId: input.initiatedFromObjectId,
					createdAt: new Date(now.getTime() - MINUTE),
				})
				return { sessionId: started.id, state: 'queued', createdAt: now }
			})
			const ended = await insertSession(db, workspaceId, developer.id, humanId, {
				status: 'completed',
				interactive: true,
				triggerId: trigger.id,
				config: { start_reason: 'trigger_event' },
				initiatedFromObjectId: taskId,
				createdAt: ago(40 * MINUTE),
				startedAt: ago(40 * MINUTE),
				completedAt: ago(10 * MINUTE),
			})
			await openStep({ ownerActorId: developer.id })

			await continuation().run(ended.id, now)
			// Leave only the newer-run check to hold the restarter back.
			await db.update(objects).set({ activeSessionId: null }).where(eq(objects.id, taskId))
			await new TaskSessionRestarter(db, {}).sweep(now)

			expect(startSessionMock).toHaveBeenCalledTimes(1)
			expect(startSessionMock.mock.calls[0][0].config).toMatchObject({ start_reason: 'continue' })
		})
	})

	describe('catching up', () => {
		it('decides for a run that ended while the server was down, once', async () => {
			const ended = await endedRun({ completedAt: ago(10 * MINUTE) })
			await openStep()
			const old = await endedRun({
				createdAt: ago(CONTINUE_CATCHUP_WINDOW_MS + 2 * HOUR),
				startedAt: ago(CONTINUE_CATCHUP_WINDOW_MS + 2 * HOUR),
				completedAt: ago(CONTINUE_CATCHUP_WINDOW_MS + HOUR),
			})
			const person = await endedRun({
				config: { start_reason: 'person' },
				completedAt: ago(10 * MINUTE),
			})

			await continuation().catchUp(now)
			await continuation().catchUp(now)

			expect(startSessionMock).toHaveBeenCalledTimes(1)
			expect(await decisionRows(ended.id)).toHaveLength(1)
			expect(await decisionRows(old.id)).toHaveLength(0)
			expect(await decisionRows(person.id)).toHaveLength(0)
		})
	})

	describe('next step writes', () => {
		// A run that started on its own, writing on the task.
		const selfStartedRun = () =>
			insertSession(db, workspaceId, agentId, humanId, {
				status: 'running',
				config: { start_reason: 'trigger_cron' },
				initiatedFromObjectId: taskId,
			})
		const personRun = () =>
			insertSession(db, workspaceId, agentId, humanId, {
				status: 'running',
				config: { start_reason: 'person' },
				initiatedFromObjectId: taskId,
			})
		const inTwoDays = () => new Date(Date.now() + 2 * DAY).toISOString()
		const write = (sessionId: string, extra: Record<string, unknown> = {}) =>
			db.transaction((tx) =>
				setNextStep(
					tx,
					{ objectId: taskId, actorId: agentId, sessionId },
					{
						action: 'Check the Dinero feed',
						due_at: inTwoDays(),
						replace: false,
						...extra,
					},
				),
			)

		it('refuses a step due in 2 days with no reason from a run that started on its own', async () => {
			const run = await selfStartedRun()

			const err = await write(run.id).then(
				() => null,
				(e) => e,
			)

			expect(err).toBeInstanceOf(NextStepError)
			expect((err as NextStepError).message).toContain('waits_for')
		})

		it('accepts the same step with waits_for and stores it', async () => {
			const run = await selfStartedRun()

			const row = await write(run.id, { waits_for: 'Dinero feed updates after 31 Dec' })

			expect(row.waitsFor).toBe('Dinero feed updates after 31 Dec')
		})

		it('accepts a step due soon without a reason', async () => {
			const run = await selfStartedRun()

			const row = await write(run.id, { due_at: new Date(Date.now() + HOUR).toISOString() })

			expect(row.waitsFor).toBeNull()
		})

		it('does not ask a run a person started for a reason', async () => {
			const run = await personRun()

			const row = await write(run.id)

			expect(row.status).toBe('open')
		})
	})

	describe('what the task shows', () => {
		it('reads the runs of the day and the last stop', async () => {
			const ended = await endedRun()
			await openStep({
				status: 'blocked',
				blockedOnActorId: humanId,
				blockedReason: 'Which price?',
			})
			await olderRun(HOUR, 'continue')
			await continuation().run(ended.id, now)

			const summary = await readContinuationSummary(db, { id: taskId, workspaceId }, now)

			expect(summary).toMatchObject({
				sessions_today: 1,
				last_stop_reason: 'blocked_on_person',
			})
			expect(summary?.last_decision_at).not.toBeNull()
		})

		it('is null for a task the platform never decided anything for', async () => {
			expect(await readContinuationSummary(db, { id: taskId, workspaceId }, now)).toBeNull()
		})
	})
})
