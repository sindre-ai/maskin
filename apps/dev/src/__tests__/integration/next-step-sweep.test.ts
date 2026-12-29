// The sweep for overdue or missing next steps (bet "Agents take the lead", rule 4). It finds a
// covered object whose step is overdue or missing, claims it once per hour across instances, and
// wakes the driver through startSession. In its first 3 days in a workspace it only records what it
// would have woken, and it only starts runs after 3 days of recording. It looks at every workspace.

import { events, nextStepSweepClaims, nextSteps, objects, sessions } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { recordEventReturning } from '../../lib/events/record-event'
import { readPrecheckFacts } from '../../lib/heartbeat-precheck'
import { PlanCapExceededError } from '../../lib/llm-routing'
import {
	MAX_OBJECTS_PER_QUEUE_RUN,
	MAX_WAKES_PER_AGENT_PER_TICK,
	NextStepSweep,
	PLAN_CAP_BACKOFF_MS,
} from '../../services/next-step-sweep'
import { SessionNotAdmittedError } from '../../services/self-start-limits'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertRelationship,
	insertSession,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'
import { withHistoryUnlocked } from './history-unlock'

const { startSessionMock, captureMock } = vi.hoisted(() => ({
	startSessionMock: vi.fn(
		async (_input: {
			actorId: string
			actionPrompt?: string
			config?: Record<string, unknown>
			initiatedFromObjectId: string | null
		}) => ({ sessionId: '', state: 'queued', createdAt: new Date() }),
	),
	captureMock: vi.fn(async (_event: string, _id: string, _props: Record<string, unknown>) => {}),
}))

vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: captureMock }))

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

// A card the shared parser accepts. One that does not parse is not a card, so it would not hold the sweep back.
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

const HOUR = 3_600_000
const DAY = 24 * HOUR

describe('NextStepSweep', () => {
	let workspaceId: string
	let ownerId: string
	let driverId: string

	const woken = () => captureMock.mock.calls.filter((c) => c[0] === 'driver_woken').map((c) => c[2])
	const claims = () =>
		db.select().from(nextStepSweepClaims).where(eq(nextStepSweepClaims.workspaceId, workspaceId))
	const sweep = () => new NextStepSweep(db)

	// Makes the sweep think it has been recording in this workspace for `ageMs`.
	async function recordedFor(ageMs: number) {
		const [anyClaim] = await claims()
		if (!anyClaim) throw new Error('nothing recorded yet')
		await db
			.update(nextStepSweepClaims)
			.set({ createdAt: new Date(Date.now() - ageMs) })
			.where(eq(nextStepSweepClaims.workspaceId, workspaceId))
	}

	// A bet the driver drives, quiet for 3 hours, with an open step that fell due an hour ago.
	async function overdueBet(driver = driverId) {
		const bet = await insertObject(db, workspaceId, ownerId, {
			type: 'bet',
			status: 'active',
			driver,
		})
		await db
			.update(objects)
			.set({ updatedAt: new Date(Date.now() - 3 * HOUR) })
			.where(eq(objects.id, bet.id))
		await db.insert(nextSteps).values({
			workspaceId,
			objectId: bet.id,
			action: 'Check the numbers',
			ownerActorId: driver,
			dueAt: new Date(Date.now() - HOUR),
		})
		return bet
	}

	// A bet the driver drives with no step at all, untouched for 3 hours.
	async function stepLessBet(updatedAgo = 3 * HOUR) {
		const bet = await insertObject(db, workspaceId, ownerId, {
			type: 'bet',
			status: 'active',
			driver: driverId,
		})
		await db
			.update(objects)
			.set({ updatedAt: new Date(Date.now() - updatedAgo) })
			.where(eq(objects.id, bet.id))
		return bet
	}

	beforeEach(async () => {
		captureMock.mockClear()
		startSessionMock.mockReset()
		ownerId = getTestActorId()
		workspaceId = (await insertWorkspace(db, ownerId)).id
		driverId = (await insertActor(db, { type: 'agent', name: 'Driver' })).id
		await ensureWorkspaceMember(db, workspaceId, driverId)
		startSessionMock.mockImplementation(async (input) => {
			const started = await insertSession(db, workspaceId, driverId, driverId, {
				status: 'running',
				config: input.config ?? {},
				initiatedFromObjectId: input.initiatedFromObjectId,
			})
			return { sessionId: started.id, state: 'queued', createdAt: new Date() }
		})
	})

	it('records by default: a claim row and an event, no run', async () => {
		const bet = await overdueBet()

		await sweep().sweepWorkspace(workspaceId)

		expect(startSessionMock).not.toHaveBeenCalled()
		expect(await claims()).toEqual([
			expect.objectContaining({ objectId: bet.id, reason: 'step_overdue', mode: 'recorded' }),
		])
		expect(woken()).toEqual([
			expect.objectContaining({
				source: 'sweep',
				reason: 'step_overdue',
				outcome: 'recorded_only',
				// A wake on a bet is told from a wake on a task.
				object_type: 'bet',
				object_id: bet.id,
			}),
		])
	})

	it('a pass visits every workspace, and only records in one it has not recorded in before', async () => {
		const bet = await overdueBet()

		await sweep().tick()

		expect(startSessionMock).not.toHaveBeenCalled()
		expect(await claims()).toEqual([
			expect.objectContaining({ objectId: bet.id, mode: 'recorded' }),
		])
	})

	it('records the same object once per day, not on every tick', async () => {
		await overdueBet()
		await sweep().sweepWorkspace(workspaceId)
		await sweep().sweepWorkspace(workspaceId)
		expect(await claims()).toHaveLength(1)
		expect(woken()).toHaveLength(1)
	})

	it('starts nothing in the first 3 days', async () => {
		await overdueBet()

		await sweep().sweepWorkspace(workspaceId)
		await recordedFor(2 * DAY)
		await sweep().sweepWorkspace(workspaceId)

		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('wakes the driver of an overdue step after 3 days of recording, once per hour', async () => {
		const bet = await overdueBet()
		await sweep().sweepWorkspace(workspaceId)
		await recordedFor(4 * DAY)

		await sweep().sweepWorkspace(workspaceId)
		await sweep().sweepWorkspace(workspaceId)

		expect(startSessionMock).toHaveBeenCalledTimes(1)
		const call = startSessionMock.mock.calls[0]?.[0]
		expect(call?.actorId).toBe(driverId)
		expect(call?.initiatedFromObjectId).toBe(bet.id)
		expect(call?.config).toMatchObject({
			start_reason: 'sweep',
			driver_wake: { source: 'sweep', reasons: ['step_overdue'] },
		})
		expect(call?.actionPrompt).toContain('Check the numbers')
		const [row] = await db.select().from(nextSteps).where(eq(nextSteps.objectId, bet.id))
		expect(row?.wakeCount).toBe(1)
		expect(row?.lastWokenAt).not.toBeNull()
		const [woke] = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, workspaceId), eq(events.action, 'driver_woken')))
		expect(woke?.data).toMatchObject({ object_id: bet.id, reason: 'step_overdue' })
	})

	describe('a backlog task that is due soon', () => {
		// A task the driver owns, still in backlog, due in `dueInMs`.
		const backlogTask = (dueInMs: number, status = 'backlog') =>
			insertObject(db, workspaceId, ownerId, {
				type: 'task',
				status,
				driver: driverId,
				metadata: { due_at: new Date(Date.now() + dueInMs).toISOString() },
			})

		it('is recorded, then wakes its owner as task_ready once it has been recording for 3 days', async () => {
			const task = await backlogTask(6 * HOUR)
			await sweep().sweepWorkspace(workspaceId)
			expect(await claims()).toEqual([
				expect.objectContaining({ objectId: task.id, reason: 'task_ready', mode: 'recorded' }),
			])
			expect(startSessionMock).not.toHaveBeenCalled()
			await recordedFor(4 * DAY)

			await sweep().sweepWorkspace(workspaceId)
			await sweep().sweepWorkspace(workspaceId)

			expect(startSessionMock).toHaveBeenCalledTimes(1)
			const call = startSessionMock.mock.calls[0]?.[0]
			expect(call?.actorId).toBe(driverId)
			expect(call?.initiatedFromObjectId).toBe(task.id)
			expect(call?.config).toMatchObject({
				start_reason: 'sweep',
				driver_wake: { source: 'sweep', reasons: ['task_ready'] },
			})
		})

		it('leaves a task due in more than 24 hours, one already in progress, and one with no date', async () => {
			await backlogTask(3 * DAY)
			await backlogTask(2 * HOUR, 'in_progress')
			await insertObject(db, workspaceId, ownerId, {
				type: 'task',
				status: 'backlog',
				driver: driverId,
			})

			await sweep().sweepWorkspace(workspaceId)

			expect(await claims()).toHaveLength(0)
		})
	})

	describe('a target behind its pace line', () => {
		// A target made `ageDays` ago with a deadline `leftDays` from now: the line is `age / (age + left)` of the goal.
		const target = (
			ageDays: number,
			leftDays: number,
			actual: number,
			opts: { goal?: number; driver?: string; status?: string } = {},
		) =>
			insertObject(db, workspaceId, ownerId, {
				type: 'target',
				status: opts.status ?? 'open',
				driver: opts.driver ?? driverId,
				title: 'Paying customers',
				createdAt: new Date(Date.now() - ageDays * DAY),
				metadata: {
					target: opts.goal ?? 100,
					actual,
					deadline: new Date(Date.now() + leftDays * DAY).toISOString().slice(0, 10),
				},
			})
		const targetOf = (targetId: string, betId: string) =>
			insertRelationship(db, ownerId, {
				sourceType: 'object',
				sourceId: targetId,
				targetType: 'object',
				targetId: betId,
				type: 'target_of',
			})
		const activeBet = (driver = driverId) =>
			insertObject(db, workspaceId, ownerId, { type: 'bet', status: 'active', driver })
		// Records for a day, then lets the recording count as 4 days old, so the next sweep starts runs.
		async function readyToWake() {
			await sweep().sweepWorkspace(workspaceId)
			await recordedFor(4 * DAY)
		}

		it('wakes the driver of the active bet it measures, once a day, with the gap named', async () => {
			const bet = await activeBet()
			const behind = await target(10, 10, 20)
			await targetOf(behind.id, bet.id)
			await readyToWake()

			await sweep().sweepWorkspace(workspaceId)
			await sweep().sweepWorkspace(workspaceId)

			expect(startSessionMock).toHaveBeenCalledTimes(1)
			const call = startSessionMock.mock.calls[0]?.[0]
			expect(call?.actorId).toBe(driverId)
			expect(call?.initiatedFromObjectId).toBe(bet.id)
			expect(call?.config).toMatchObject({
				start_reason: 'sweep',
				driver_wake: { source: 'sweep', reasons: ['behind_pace'] },
			})
			// The deadline is a date, so where the line sits today moves with the hour: match the shape, not the digits.
			expect(call?.actionPrompt).toMatch(
				/Paying customers: 20 of 100, should be about (4\d|50)(\.\d)? by today/,
			)
			expect(call?.actionPrompt).toMatch(/so (2\d|30)(\.\d)? behind/)
			expect(await claims()).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ objectId: bet.id, reason: 'behind_pace', mode: 'woken' }),
				]),
			)
		})

		it('does not wake again within the same day, even an hour later', async () => {
			const bet = await activeBet()
			const behind = await target(10, 10, 20)
			await targetOf(behind.id, bet.id)
			await readyToWake()
			await sweep().sweepWorkspace(workspaceId)
			// A run an hour old is no longer "busy"; only the daily claim holds the object back.
			await db
				.update(sessions)
				.set({
					createdAt: new Date(Date.now() - 2 * HOUR),
					status: 'completed',
					completedAt: new Date(),
				})
				.where(eq(sessions.workspaceId, workspaceId))
			await db.update(objects).set({ activeSessionId: null }).where(eq(objects.id, bet.id))

			await sweep().sweepWorkspace(workspaceId)

			expect(
				startSessionMock.mock.calls.filter((c) => c[0].initiatedFromObjectId === bet.id),
			).toHaveLength(1)
		})

		it('names every target behind under one bet in one run', async () => {
			const bet = await activeBet()
			await targetOf((await target(10, 10, 20)).id, bet.id)
			await targetOf((await target(10, 10, 5, { goal: 40 })).id, bet.id)
			await readyToWake()

			await sweep().sweepWorkspace(workspaceId)

			const forBet = startSessionMock.mock.calls.filter(
				(c) => c[0].initiatedFromObjectId === bet.id,
			)
			expect(forBet).toHaveLength(1)
			expect(forBet[0]?.[0].actionPrompt).toContain('20 of 100')
			expect(forBet[0]?.[0].actionPrompt).toContain('5 of 40')
		})

		it('wakes a target with no bet on the target itself', async () => {
			const behind = await target(10, 10, 20)
			await readyToWake()

			await sweep().sweepWorkspace(workspaceId)

			expect(startSessionMock).toHaveBeenCalledTimes(1)
			expect(startSessionMock.mock.calls[0]?.[0].initiatedFromObjectId).toBe(behind.id)
		})

		it('is recorded, not woken, in the first 3 days', async () => {
			const bet = await activeBet()
			await targetOf((await target(10, 10, 20)).id, bet.id)

			await sweep().sweepWorkspace(workspaceId)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await claims()).toEqual([
				expect.objectContaining({ objectId: bet.id, reason: 'behind_pace', mode: 'recorded' }),
			])
		})

		it('leaves a target on pace, past its deadline, closed, without a deadline, or driven by a person', async () => {
			await target(10, 10, 50)
			await target(10, -2, 10)
			await target(10, 10, 10, { status: 'dropped' })
			await insertObject(db, workspaceId, ownerId, {
				type: 'target',
				status: 'open',
				driver: driverId,
				metadata: { target: 100, actual: 0 },
			})
			await target(10, 10, 10, { driver: ownerId })

			await sweep().sweepWorkspace(workspaceId)

			expect(await claims()).toHaveLength(0)
		})
	})

	describe('flows, contacts and other types', () => {
		// An object of `type` the driver drives, with an open step that fell due an hour ago.
		async function overdue(type: string, status: string, driver = driverId) {
			const object = await insertObject(db, workspaceId, ownerId, { type, status, driver })
			await db.insert(nextSteps).values({
				workspaceId,
				objectId: object.id,
				action: `Next touch on ${type}`,
				ownerActorId: driver,
				dueAt: new Date(Date.now() - HOUR),
			})
			return object
		}

		async function wakeAfterRecording() {
			await sweep().sweepWorkspace(workspaceId)
			await recordedFor(4 * DAY)
			await sweep().sweepWorkspace(workspaceId)
		}

		it.each(['pilot', 'learning', 'supervised', 'live', 'fully_autonomous'])(
			'sweeps a flow in %s',
			async (status) => {
				const loop = await insertObject(db, workspaceId, ownerId, {
					type: 'loop',
					status,
					driver: driverId,
					updatedAt: new Date(Date.now() - 3 * HOUR),
				})
				await sweep().sweepWorkspace(workspaceId)
				const rows = await claims()
				expect(rows.map((r) => r.objectId)).toContain(loop.id)
			},
		)

		it('does not sweep a flow that is a draft or paused', async () => {
			for (const status of ['draft', 'paused', 'archived']) {
				await insertObject(db, workspaceId, ownerId, {
					type: 'loop',
					status,
					driver: driverId,
					updatedAt: new Date(Date.now() - 3 * HOUR),
				})
			}
			await sweep().sweepWorkspace(workspaceId)
			expect(await claims()).toHaveLength(0)
		})

		it('covers an overdue contact, but not a contact with no step', async () => {
			const late = await overdue('contact', 'follow_up_later')
			await insertObject(db, workspaceId, ownerId, {
				type: 'contact',
				status: 'messaged',
				driver: driverId,
				updatedAt: new Date(Date.now() - 5 * HOUR),
			})
			await sweep().sweepWorkspace(workspaceId)
			expect((await claims()).map((r) => r.objectId)).toEqual([late.id])
		})

		it('leaves a closed contact and a contact driven by a person alone', async () => {
			await overdue('contact', 'converted')
			await overdue('contact', 'rejected')
			await overdue('contact', 'messaged', ownerId)
			await sweep().sweepWorkspace(workspaceId)
			expect(await claims()).toHaveLength(0)
		})

		it('wakes the agent once for every contact that is due, not once per contact', async () => {
			const contacts = [
				await overdue('contact', 'messaged'),
				await overdue('contact', 'qualified'),
				await overdue('contact', 'follow_up_later'),
			]
			await wakeAfterRecording()

			expect(startSessionMock).toHaveBeenCalledTimes(1)
			const call = startSessionMock.mock.calls[0]?.[0]
			expect(call?.actorId).toBe(driverId)
			expect(call?.initiatedFromObjectId).toBeNull()
			expect(call?.config).toMatchObject({
				start_reason: 'sweep',
				driver_wake: { source: 'sweep', reasons: ['step_overdue'], queued: true },
			})
			for (const c of contacts) expect(call?.actionPrompt).toContain(c.id)
			expect(call?.actionPrompt).toContain('Next touch on contact')
			const decided = (await claims()).filter((r) => r.mode === 'woken')
			expect(decided.map((r) => r.objectId).sort()).toEqual(contacts.map((c) => c.id).sort())
			const steps = await db.select().from(nextSteps).where(eq(nextSteps.workspaceId, workspaceId))
			expect(steps.every((st) => st.wakeCount === 1)).toBe(true)

			// Nothing more starts within the hour.
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
		})

		it('keeps one run per agent for contacts, and a separate one for each bet', async () => {
			await overdue('contact', 'messaged')
			await overdue('contact', 'qualified')
			await overdueBet()
			await overdueBet()
			await wakeAfterRecording()
			// Two bets alone, one queued run for the two contacts.
			expect(startSessionMock).toHaveBeenCalledTimes(3)
			expect(
				startSessionMock.mock.calls.filter((c) => c[0]?.initiatedFromObjectId === null),
			).toHaveLength(1)
		})

		it(`puts at most ${MAX_OBJECTS_PER_QUEUE_RUN} objects in one run and leaves the rest for the next sweep`, async () => {
			for (let i = 0; i < MAX_OBJECTS_PER_QUEUE_RUN + 2; i++) await overdue('contact', 'messaged')
			await wakeAfterRecording()
			expect(startSessionMock).toHaveBeenCalledTimes(1)
			const woken = (await claims()).filter((r) => r.mode === 'woken')
			expect(woken).toHaveLength(MAX_OBJECTS_PER_QUEUE_RUN)
		})

		it('reaches the objects past the cap on the next tick, even while the first ones are still overdue', async () => {
			for (let i = 0; i < MAX_OBJECTS_PER_QUEUE_RUN + 2; i++) await overdue('contact', 'messaged')
			await wakeAfterRecording()
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(2)
			const woken = (await claims()).filter((r) => r.mode === 'woken')
			expect(woken).toHaveLength(MAX_OBJECTS_PER_QUEUE_RUN + 2)
		})

		it('frees the claims of a queued run that could not start, so the next tick retries', async () => {
			await overdue('contact', 'messaged')
			await overdue('contact', 'qualified')
			await sweep().sweepWorkspace(workspaceId)
			await recordedFor(4 * DAY)
			startSessionMock.mockRejectedValueOnce(new Error('boom'))
			await sweep().sweepWorkspace(workspaceId)
			expect((await claims()).filter((r) => r.mode === 'woken')).toHaveLength(0)
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(2)
		})

		it('covers an overdue step on any type that is a member of a running flow', async () => {
			const loop = await insertObject(db, workspaceId, ownerId, {
				type: 'loop',
				status: 'learning',
				driver: ownerId,
			})
			const inFlow = await overdue('webinar_task', 'open')
			const outside = await overdue('webinar_task', 'open')
			const closed = await overdue('insight', 'discarded')
			await insertRelationship(db, ownerId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: inFlow.id,
				type: 'in_loop',
			})
			await insertRelationship(db, ownerId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: closed.id,
				type: 'in_loop',
			})
			await sweep().sweepWorkspace(workspaceId)
			const ids = (await claims()).map((r) => r.objectId)
			expect(ids).toContain(inFlow.id)
			expect(ids).not.toContain(outside.id)
			expect(ids).not.toContain(closed.id)
		})

		it('stops covering a flow member once its flow is a draft', async () => {
			const loop = await insertObject(db, workspaceId, ownerId, {
				type: 'loop',
				status: 'draft',
				driver: ownerId,
			})
			const member = await overdue('webinar_task', 'open')
			await insertRelationship(db, ownerId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: member.id,
				type: 'in_loop',
			})
			await sweep().sweepWorkspace(workspaceId)
			expect(await claims()).toHaveLength(0)
		})
	})

	describe('what it leaves alone', () => {
		beforeEach(async () => {
			// The sweep has been recording in this workspace for 4 days.
			const old = await insertObject(db, workspaceId, ownerId, { type: 'task', status: 'done' })
			await db.insert(nextStepSweepClaims).values({
				workspaceId,
				objectId: old.id,
				driverActorId: driverId,
				reason: 'no_next_step',
				bucketStart: new Date(Date.now() - 4 * DAY),
				mode: 'recorded',
				createdAt: new Date(Date.now() - 4 * DAY),
			})
		})

		it('a step that is not late, and a blocked one', async () => {
			const early = await stepLessBet()
			await db.insert(nextSteps).values({
				workspaceId,
				objectId: early.id,
				action: 'Later',
				ownerActorId: driverId,
				dueAt: new Date(Date.now() + HOUR),
			})
			const waiting = await insertObject(db, workspaceId, ownerId, {
				type: 'task',
				status: 'in_progress',
			})
			const blocked = await stepLessBet()
			await db.insert(nextSteps).values({
				workspaceId,
				objectId: blocked.id,
				action: 'Waits',
				ownerActorId: driverId,
				dueAt: new Date(Date.now() - HOUR),
				status: 'blocked',
				blockedOnObjectId: waiting.id,
			})

			await sweep().sweepWorkspace(workspaceId)

			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('an object with no step that was touched in the last 2 hours', async () => {
			await stepLessBet(30 * 60_000)
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('wakes an object with no step that has been quiet for 2 hours', async () => {
			const bet = await stepLessBet()
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
			expect(startSessionMock.mock.calls[0]?.[0].initiatedFromObjectId).toBe(bet.id)
			expect(startSessionMock.mock.calls[0]?.[0].config).toMatchObject({
				driver_wake: { reasons: ['no_next_step'] },
			})
		})

		it('an object that already has a run on it', async () => {
			const bet = await overdueBet()
			await insertSession(db, workspaceId, driverId, driverId, {
				status: 'running',
				initiatedFromObjectId: bet.id,
			})
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('an object whose active session is still running, even if it was not started from it', async () => {
			const bet = await overdueBet()
			const running = await insertSession(db, workspaceId, driverId, driverId, {
				status: 'running',
				initiatedFromObjectId: null,
			})
			await db.update(objects).set({ activeSessionId: running.id }).where(eq(objects.id, bet.id))
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('wakes an object whose active session field points at a session that has ended', async () => {
			const bet = await overdueBet()
			const ended = await insertSession(db, workspaceId, driverId, driverId, {
				status: 'completed',
				completedAt: new Date(Date.now() - 3 * HOUR),
				initiatedFromObjectId: null,
			})
			await db.update(objects).set({ activeSessionId: ended.id }).where(eq(objects.id, bet.id))
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
		})

		it('an object a run started on within the hour', async () => {
			const bet = await overdueBet()
			await insertSession(db, workspaceId, driverId, driverId, {
				status: 'completed',
				completedAt: new Date(),
				initiatedFromObjectId: bet.id,
			})
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('an object where the driver has a live decision card', async () => {
			const bet = await overdueBet()
			await recordEventReturning(db, {
				workspaceId,
				actorId: driverId,
				action: 'commented',
				entityType: 'object',
				entityId: bet.id,
				data: {
					content: 'Which way?',
					decision: LIVE_CARD,
				},
			})
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('wakes again once a person has answered the card', async () => {
			const bet = await overdueBet()
			const card = await recordEventReturning(db, {
				workspaceId,
				actorId: driverId,
				action: 'commented',
				entityType: 'object',
				entityId: bet.id,
				data: {
					content: 'Which way?',
					decision: LIVE_CARD,
				},
			})
			await recordEventReturning(db, {
				workspaceId,
				actorId: ownerId,
				action: 'commented',
				entityType: 'object',
				entityId: bet.id,
				data: { content: 'A' },
			})
			expect(card.id).toBeGreaterThan(0)
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
		})

		it('an object driven by a person, and a task', async () => {
			await insertObject(db, workspaceId, ownerId, {
				type: 'bet',
				status: 'active',
				driver: ownerId,
				updatedAt: new Date(Date.now() - 5 * HOUR),
			})
			await insertObject(db, workspaceId, ownerId, {
				type: 'task',
				status: 'in_progress',
				driver: driverId,
				updatedAt: new Date(Date.now() - 5 * HOUR),
			})
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it(`wakes one agent for at most ${MAX_WAKES_PER_AGENT_PER_TICK} objects in a tick`, async () => {
			for (let i = 0; i < MAX_WAKES_PER_AGENT_PER_TICK + 2; i++) await overdueBet()
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(MAX_WAKES_PER_AGENT_PER_TICK)
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(MAX_WAKES_PER_AGENT_PER_TICK + 2)
		})

		it('does not retry an object the limits refused, and says so', async () => {
			const bet = await overdueBet()
			startSessionMock.mockRejectedValue(
				new SessionNotAdmittedError(
					'no_change_backoff',
					'deferred',
					'sweep',
					new Date(Date.now() + HOUR),
					'wait',
				),
			)
			await sweep().sweepWorkspace(workspaceId)
			await sweep().sweepWorkspace(workspaceId)

			expect(startSessionMock).toHaveBeenCalledTimes(1)
			const rows = await db
				.select()
				.from(nextStepSweepClaims)
				.where(eq(nextStepSweepClaims.objectId, bet.id))
			expect(rows).toEqual([expect.objectContaining({ mode: 'refused' })])
			expect(woken()).toEqual([
				expect.objectContaining({
					outcome: 'dropped_other_mechanism',
					drop_reason: 'not_admitted',
					source: 'sweep',
				}),
			])
		})

		it('keeps the claim and skips the workspace when the plan is used up', async () => {
			const first = await overdueBet()
			const second = await overdueBet()
			startSessionMock.mockRejectedValue(
				new PlanCapExceededError({ plan: 'trial', used: 100, cap: 100, periodEnd: null }),
			)
			const instance = sweep()
			await instance.sweepWorkspace(workspaceId)
			await instance.sweepWorkspace(workspaceId)
			await instance.sweepWorkspace(workspaceId)

			// One refused start, then the workspace is left alone: not one per object per tick.
			expect(startSessionMock).toHaveBeenCalledTimes(1)
			const refused = (await claims()).filter((c) => c.mode === 'refused')
			expect(refused).toHaveLength(1)
			expect([first.id, second.id]).toContain(refused[0]?.objectId)
			expect(woken().filter((w) => w.outcome === 'dropped_other_mechanism')).toEqual([
				expect.objectContaining({ drop_reason: 'plan_cap' }),
			])
		})

		it('wakes a workspace again once the plan back-off has passed', async () => {
			await overdueBet()
			let clock = new Date()
			const instance = new NextStepSweep(db, { now: () => clock })
			startSessionMock.mockRejectedValueOnce(
				new PlanCapExceededError({ plan: 'trial', used: 100, cap: 100, periodEnd: null }),
			)
			await instance.sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(1)

			clock = new Date(clock.getTime() + PLAN_CAP_BACKOFF_MS + 2 * HOUR)
			await instance.sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(2)
		})

		it('tries again next tick when the start failed for another reason', async () => {
			const bet = await overdueBet()
			startSessionMock.mockRejectedValueOnce(new Error('database blip'))
			await sweep().sweepWorkspace(workspaceId)
			expect(
				await db.select().from(nextStepSweepClaims).where(eq(nextStepSweepClaims.objectId, bet.id)),
			).toHaveLength(0)
			await sweep().sweepWorkspace(workspaceId)
			expect(startSessionMock).toHaveBeenCalledTimes(2)
		})

		it('two server instances never start two runs for one step', async () => {
			await overdueBet()
			await Promise.all([sweep().sweepWorkspace(workspaceId), sweep().sweepWorkspace(workspaceId)])
			const live = await db
				.select()
				.from(sessions)
				.where(and(eq(sessions.workspaceId, workspaceId), eq(sessions.actorId, driverId)))
			expect(live.length).toBeLessThanOrEqual(1)
			expect(startSessionMock.mock.calls.length).toBeLessThanOrEqual(1)
		})
	})
})

describe('heartbeat pre-check facts', () => {
	let workspaceId: string
	let ownerId: string
	let agentId: string

	beforeEach(async () => {
		ownerId = getTestActorId()
		workspaceId = (await insertWorkspace(db, ownerId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Owner' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
	})

	const heartbeat = () => insertTrigger(db, workspaceId, agentId, agentId, { type: 'cron' })

	async function fired(triggerId: string, ago: number) {
		const row = await recordEventReturning(db, {
			workspaceId,
			actorId: agentId,
			action: 'trigger_fired',
			entityType: 'trigger',
			entityId: triggerId,
			data: {},
		})
		await withHistoryUnlocked(db, () =>
			db
				.update(events)
				.set({ createdAt: new Date(Date.now() - ago) })
				.where(eq(events.id, row.id)),
		)
	}

	it('counts an overdue step and an object with no step', async () => {
		const trigger = await heartbeat()
		await insertObject(db, workspaceId, ownerId, { type: 'loop', status: 'live', driver: agentId })
		const facts = await readPrecheckFacts(db, trigger, new Date())
		expect(facts.missing).toBe(1)
		expect(facts.overdue).toBe(0)
	})

	it('counts a comment from someone else since the last run, not one before it', async () => {
		const trigger = await heartbeat()
		const bet = await insertObject(db, workspaceId, ownerId, {
			type: 'bet',
			status: 'active',
			driver: agentId,
		})
		await fired(trigger.id, 6 * HOUR)
		const old = await recordEventReturning(db, {
			workspaceId,
			actorId: ownerId,
			action: 'commented',
			entityType: 'object',
			entityId: bet.id,
			data: { content: 'earlier' },
		})
		await withHistoryUnlocked(db, () =>
			db
				.update(events)
				.set({ createdAt: new Date(Date.now() - 12 * HOUR) })
				.where(eq(events.id, old.id)),
		)
		expect((await readPrecheckFacts(db, trigger, new Date())).otherActorEvents).toBe(0)

		await recordEventReturning(db, {
			workspaceId,
			actorId: ownerId,
			action: 'commented',
			entityType: 'object',
			entityId: bet.id,
			data: { content: 'new customer comment' },
		})
		expect((await readPrecheckFacts(db, trigger, new Date())).otherActorEvents).toBe(1)
	})

	it('counts a new insight linked to something a flow it drives contains', async () => {
		const trigger = await heartbeat()
		const loop = await insertObject(db, workspaceId, ownerId, {
			type: 'loop',
			status: 'live',
			driver: agentId,
		})
		const task = await insertObject(db, workspaceId, ownerId, { type: 'task', status: 'todo' })
		await insertRelationship(db, ownerId, {
			sourceType: 'object',
			sourceId: loop.id,
			targetType: 'object',
			targetId: task.id,
			type: 'in_loop',
		})
		await fired(trigger.id, 6 * HOUR)
		expect((await readPrecheckFacts(db, trigger, new Date())).newInsights).toBe(0)

		const insight = await insertObject(db, workspaceId, ownerId, { type: 'insight', status: 'new' })
		await insertRelationship(db, ownerId, {
			sourceType: 'object',
			sourceId: insight.id,
			targetType: 'object',
			targetId: task.id,
			type: 'relates_to',
		})
		expect((await readPrecheckFacts(db, trigger, new Date())).newInsights).toBe(1)
	})
})
