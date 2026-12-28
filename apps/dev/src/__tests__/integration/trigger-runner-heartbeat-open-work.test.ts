// A heartbeat whose owner drives something open runs even when no person is active (bet "Agents
// drive goals between messages", task "Heartbeat runs while an agent drives work"). The default
// heartbeat is written with skip_when_idle on, which skipped every quiet weekend. This proves the
// guard against real Postgres: the owner's drive, the human-activity window and the wake it sends.

import { events } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { findDrivenOpenObject } from '../../lib/heartbeat-precheck'
import { HEARTBEAT_METADATA_KEY } from '../../services/default-heartbeat'
import { heartbeatWake } from '../../services/trigger-runner'
import { insertActor, insertObject, insertTrigger, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'
import { newQueueRunner } from './queue-helpers'

const { startSessionMock, captureMock } = vi.hoisted(() => ({
	startSessionMock: vi.fn(
		async (_input: { config?: Record<string, unknown> }) =>
			({ sessionId: '', state: 'queued', createdAt: new Date() }) as const,
	),
	captureMock: vi.fn(async (_event: string, _id: string, _props: Record<string, unknown>) => {}),
}))

vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: captureMock }))

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

vi.mock('../../lib/heartbeat-precheck', async (importOriginal) => {
	const original = await importOriginal<typeof import('../../lib/heartbeat-precheck')>()
	return { ...original, findDrivenOpenObject: vi.fn(original.findDrivenOpenObject) }
})

// Saturday 26 Dec 2026, 02:30 UTC: the tick of a heartbeat on a quiet weekend.
const SATURDAY_TICK = new Date('2026-12-26T02:30:00Z')

describe('heartbeat while the owner drives open work (integration)', () => {
	let workspaceId: string
	let agentId: string

	type FireCron = (trigger: unknown, tick: Date) => Promise<void>
	const fire = (trigger: unknown) => {
		const { runner } = newQueueRunner()
		return (runner as unknown as { fireCronTrigger: FireCron }).fireCronTrigger(
			trigger,
			SATURDAY_TICK,
		)
	}

	// The default heartbeat as addDefaultHeartbeat writes it: skip_when_idle on, with the marker.
	const heartbeat = (overrides?: Record<string, unknown>) =>
		insertTrigger(db, workspaceId, getTestActorId(), agentId, {
			name: 'Heartbeat',
			type: 'cron',
			config: { expression: '30 2 * * *', skip_when_idle: true },
			metadata: { [HEARTBEAT_METADATA_KEY]: { prompt_sha: 'test' } },
			createdAt: new Date(Date.now() - 7 * 86_400_000),
			...overrides,
		})

	const drive = (type: string, status: string) =>
		insertObject(db, workspaceId, getTestActorId(), { type, status, driver: agentId })

	const skips = (triggerId: string) =>
		db
			.select()
			.from(events)
			.where(and(eq(events.entityId, triggerId), eq(events.action, 'trigger_skipped')))

	// The workspace flag driver-heartbeat-open-work, set the way production sets it.
	const setFlag = (on: boolean) => {
		process.env.FF_WORKSPACE_FEATURES = on ? `${workspaceId}:driver-heartbeat-open-work` : ''
		_resetFeatureFlagConfig()
	}

	const woken = () => captureMock.mock.calls.filter((c) => c[0] === 'driver_woken').map((c) => c[2])

	const previousFeatures = process.env.FF_WORKSPACE_FEATURES

	beforeEach(async () => {
		captureMock.mockClear()
		startSessionMock.mockClear()
		workspaceId = (await insertWorkspace(db, getTestActorId())).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Owner' })).id
		// Every test below is about the flag being on, except the ones that turn it off.
		setFlag(true)
	})

	afterAll(() => {
		if (previousFeatures === undefined) Reflect.deleteProperty(process.env, 'FF_WORKSPACE_FEATURES')
		else process.env.FF_WORKSPACE_FEATURES = previousFeatures
		_resetFeatureFlagConfig()
	})

	describe('with the flag off', () => {
		it('a quiet weekend is still skipped, even when the owner drives an active bet', async () => {
			setFlag(false)
			const trigger = await heartbeat()
			await drive('bet', 'active')

			await fire(trigger)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await skips(trigger.id)).toHaveLength(1)
		})

		it('a flag on for another workspace changes nothing here', async () => {
			process.env.FF_WORKSPACE_FEATURES = `${crypto.randomUUID()}:driver-heartbeat-open-work`
			_resetFeatureFlagConfig()
			const trigger = await heartbeat()
			await drive('task', 'in_progress')

			await fire(trigger)

			expect(startSessionMock).not.toHaveBeenCalled()
			expect(await skips(trigger.id)).toHaveLength(1)
		})

		it('a heartbeat that kept its name but lost the marker is skipped as before', async () => {
			setFlag(false)
			const trigger = await heartbeat({ metadata: {} })
			await drive('task', 'in_progress')

			await fire(trigger)

			expect(startSessionMock).not.toHaveBeenCalled()
		})
	})

	it('runs on a quiet weekend when the owner drives an active bet, and names the bet', async () => {
		const trigger = await heartbeat()
		const bet = await drive('bet', 'active')

		await fire(trigger)

		expect(await skips(trigger.id)).toHaveLength(0)
		expect(startSessionMock).toHaveBeenCalledTimes(1)
		const config = startSessionMock.mock.calls[0]?.[0].config
		expect(config).toMatchObject({
			driver_wake: {
				source: 'heartbeat',
				// The pre-check found its own reason (a never-run heartbeat has reached its floor, an
				// active bet has no next step), so that reason is kept. See the heartbeatWake test below.
				reasons: expect.arrayContaining([expect.any(String)]),
				object: { type: 'bet', id: bet.id },
			},
		})
	})

	it('still skips a quiet weekend when the owner drives nothing open', async () => {
		const trigger = await heartbeat()
		// None of these is open work: a bet not yet active, a backlog task, a finished task.
		await drive('bet', 'define')
		await drive('task', 'backlog')
		await drive('task', 'done')

		await fire(trigger)

		expect(startSessionMock).not.toHaveBeenCalled()
		expect(await skips(trigger.id)).toHaveLength(1)
	})

	it('ignores open work that another agent drives', async () => {
		const trigger = await heartbeat()
		const other = await insertActor(db, { type: 'agent', name: 'Other' })
		await insertObject(db, workspaceId, getTestActorId(), {
			type: 'bet',
			status: 'active',
			driver: other.id,
		})

		await fire(trigger)

		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('a hand-made trigger with the skip setting is still skipped when idle', async () => {
		const trigger = await heartbeat({ name: 'Weekly sweep', metadata: {} })
		await drive('bet', 'active')

		await fire(trigger)

		expect(startSessionMock).not.toHaveBeenCalled()
		expect(await skips(trigger.id)).toHaveLength(1)
	})

	it('a heartbeat that kept its name but lost the marker also runs', async () => {
		const trigger = await heartbeat({ metadata: {} })
		await drive('task', 'in_progress')

		await fire(trigger)

		expect(startSessionMock).toHaveBeenCalledTimes(1)
		expect(startSessionMock.mock.calls[0]?.[0].config).toMatchObject({
			driver_wake: { source: 'heartbeat', object: { type: 'task' } },
		})
	})

	it('a failed open-work lookup falls back to the idle guard', async () => {
		const trigger = await heartbeat()
		await drive('bet', 'active')
		vi.mocked(findDrivenOpenObject).mockRejectedValueOnce(new Error('boom'))

		await fire(trigger)

		expect(startSessionMock).not.toHaveBeenCalled()
	})

	describe('heartbeatWake', () => {
		const open = { type: 'bet', id: 'bet-1' }
		const idle = { reasons: ['nothing_due'], wouldSkip: true } as unknown as Parameters<
			typeof heartbeatWake
		>[0]
		const due = { reasons: ['step_overdue'], wouldSkip: false } as unknown as Parameters<
			typeof heartbeatWake
		>[0]

		it('says drives_open_work when nothing else was due, and names the object', () => {
			expect(heartbeatWake(idle, open)).toEqual({
				source: 'heartbeat',
				reasons: ['drives_open_work'],
				object: open,
			})
			expect(heartbeatWake(null, open)).toMatchObject({ reasons: ['drives_open_work'] })
		})

		it('keeps the pre-check reason when there was one, and still names the object', () => {
			expect(heartbeatWake(due, open)).toEqual({
				source: 'heartbeat',
				reasons: ['step_overdue'],
				object: open,
			})
		})

		it('names no object when the owner drives nothing open', () => {
			expect(heartbeatWake(idle, null)).toEqual({ source: 'heartbeat', reasons: ['nothing_due'] })
			expect(heartbeatWake(null, null)).toBeNull()
		})
	})

	describe('findDrivenOpenObject', () => {
		it('puts a bet before a task, then the one untouched longest', async () => {
			const trigger = { workspaceId, targetActorId: agentId }
			expect(await findDrivenOpenObject(db, trigger)).toBeNull()

			const task = await drive('task', 'in_progress')
			expect(await findDrivenOpenObject(db, trigger)).toEqual({ type: 'task', id: task.id })

			const newer = await drive('bet', 'active')
			const older = await insertObject(db, workspaceId, getTestActorId(), {
				type: 'bet',
				status: 'active',
				driver: agentId,
				updatedAt: new Date(Date.now() - 5 * 86_400_000),
			})
			expect(newer.id).not.toBe(older.id)
			expect(await findDrivenOpenObject(db, trigger)).toEqual({ type: 'bet', id: older.id })
		})
	})
})
