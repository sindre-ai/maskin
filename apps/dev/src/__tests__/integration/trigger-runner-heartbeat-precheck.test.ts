// The heartbeat pre-check on the cron path (bet "Agents take the lead", sweep task, item 4).
// It is record-only unless the trigger sets skip_when_nothing_due: a daily heartbeat writes what it
// found and the run starts either way, even when the check itself fails. With the setting on, a run
// is skipped only when nothing is due (no trigger_fired, no session); any reason still runs.

import { events, nextSteps } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readPrecheckFacts } from '../../lib/heartbeat-precheck'
import { HEARTBEAT_METADATA_KEY } from '../../services/default-heartbeat'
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
	return { ...original, readPrecheckFacts: vi.fn(original.readPrecheckFacts) }
})

describe('cron heartbeat pre-check (integration)', () => {
	let workspaceId: string
	let agentId: string

	type FireCron = (trigger: unknown, tick: Date) => Promise<void>
	const fire = (trigger: unknown) => {
		const { runner } = newQueueRunner()
		return (runner as unknown as { fireCronTrigger: FireCron }).fireCronTrigger(trigger, new Date())
	}

	const heartbeat = (metadata?: Record<string, unknown>, config?: Record<string, unknown>) =>
		insertTrigger(db, workspaceId, getTestActorId(), agentId, {
			type: 'cron',
			config: { expression: '0 2 * * *', ...config },
			metadata: metadata ?? { [HEARTBEAT_METADATA_KEY]: { prompt_sha: 'test' } },
		})

	// The heartbeat last ran a day ago, so the 3-day floor is not reached and nothing is due.
	const ranYesterday = (triggerId: string) => ranHoursAgo(triggerId, 24)

	async function ranHoursAgo(triggerId: string, hours: number) {
		await db.insert(events).values({
			workspaceId,
			actorId: agentId,
			action: 'trigger_fired',
			entityType: 'trigger',
			entityId: triggerId,
			data: {},
			createdAt: new Date(Date.now() - hours * 3_600_000),
		})
	}

	const prechecks = (triggerId: string) =>
		db
			.select()
			.from(events)
			.where(and(eq(events.entityId, triggerId), eq(events.action, 'heartbeat_precheck')))

	const eventsOf = (triggerId: string, action: string) =>
		db
			.select()
			.from(events)
			.where(and(eq(events.entityId, triggerId), eq(events.action, action)))

	const woken = () => captureMock.mock.calls.filter((c) => c[0] === 'driver_woken').map((c) => c[2])

	beforeEach(async () => {
		captureMock.mockClear()
		startSessionMock.mockClear()
		vi.mocked(readPrecheckFacts).mockClear()
		workspaceId = (await insertWorkspace(db, getTestActorId())).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Owner' })).id
	})

	it('it writes the event and the run still starts', async () => {
		const trigger = await heartbeat()
		await ranYesterday(trigger.id)

		await fire(trigger)

		const [row] = await prechecks(trigger.id)
		expect(row?.data).toMatchObject({ would_skip: true, reasons: ['nothing_due'] })
		expect(startSessionMock).toHaveBeenCalledTimes(1)
		expect(startSessionMock.mock.calls[0]?.[0].config).toMatchObject({
			driver_wake: { source: 'heartbeat', reasons: ['nothing_due'] },
		})
		expect(woken()).toEqual([
			expect.objectContaining({ source: 'heartbeat', outcome: 'skipped_nothing_due' }),
		])
	})

	it('a trigger without the daily heartbeat marker is not pre-checked', async () => {
		const trigger = await heartbeat({})
		await ranYesterday(trigger.id)

		await fire(trigger)

		expect(await prechecks(trigger.id)).toHaveLength(0)
		expect(startSessionMock).toHaveBeenCalledTimes(1)
	})

	it('when the check fails the run still starts and nothing is written', async () => {
		const trigger = await heartbeat()
		await ranYesterday(trigger.id)
		vi.mocked(readPrecheckFacts).mockRejectedValueOnce(new Error('boom'))

		await fire(trigger)

		expect(await prechecks(trigger.id)).toHaveLength(0)
		expect(startSessionMock).toHaveBeenCalledTimes(1)
		// No heartbeat marker, but the run still carries its scheduled tick (lib/run-timing.ts).
		const config = startSessionMock.mock.calls[0]?.[0].config
		expect(config).not.toHaveProperty('driver_wake')
		expect(config).toHaveProperty('scheduled_for')
		expect(woken()).toHaveLength(0)
	})

	describe('with skip_when_nothing_due on', () => {
		const skipping = () => heartbeat(undefined, { skip_when_nothing_due: true })

		it('skips when nothing is due: same logged answer, one skip event, no run', async () => {
			const trigger = await skipping()
			await ranYesterday(trigger.id)

			await fire(trigger)

			const [row] = await prechecks(trigger.id)
			expect(row?.data).toMatchObject({ would_skip: true, reasons: ['nothing_due'] })
			expect(woken()).toEqual([
				expect.objectContaining({ source: 'heartbeat', outcome: 'skipped_nothing_due' }),
			])
			const skipped = await eventsOf(trigger.id, 'trigger_skipped')
			expect(skipped).toHaveLength(1)
			expect(skipped[0]?.data).toMatchObject({
				trigger_name: trigger.name,
				reason: 'precheck idle',
			})
			// Only the seeded earlier run: a skip must not move the last run.
			expect(await eventsOf(trigger.id, 'trigger_fired')).toHaveLength(1)
			expect(startSessionMock).not.toHaveBeenCalled()
		})

		it('still runs when the 3 day floor is reached', async () => {
			const trigger = await skipping()
			await ranHoursAgo(trigger.id, 4 * 24)

			await fire(trigger)

			const [row] = await prechecks(trigger.id)
			expect(row?.data).toMatchObject({ would_skip: false, reasons: ['floor_reached'] })
			expect(await eventsOf(trigger.id, 'trigger_skipped')).toHaveLength(0)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
		})

		it('still runs when a next step is overdue', async () => {
			const trigger = await skipping()
			await ranYesterday(trigger.id)
			const bet = await insertObject(db, workspaceId, getTestActorId(), {
				type: 'bet',
				status: 'active',
				driver: agentId,
			})
			await db.insert(nextSteps).values({
				workspaceId,
				objectId: bet.id,
				action: 'Check the numbers',
				ownerActorId: agentId,
				dueAt: new Date(Date.now() - 3_600_000),
			})

			await fire(trigger)

			const [row] = await prechecks(trigger.id)
			expect(row?.data).toMatchObject({ would_skip: false, reasons: ['step_overdue'] })
			expect(await eventsOf(trigger.id, 'trigger_skipped')).toHaveLength(0)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
		})

		it('still runs when someone else wrote on what the owner drives', async () => {
			const trigger = await skipping()
			await ranYesterday(trigger.id)
			// A task is not covered by the next-step check, so only the other writer counts.
			const task = await insertObject(db, workspaceId, getTestActorId(), {
				type: 'task',
				status: 'in_progress',
				driver: agentId,
			})
			await db.insert(events).values({
				workspaceId,
				actorId: getTestActorId(),
				action: 'commented',
				entityType: 'object',
				entityId: task.id,
				data: {},
			})

			await fire(trigger)

			const [row] = await prechecks(trigger.id)
			expect(row?.data).toMatchObject({ would_skip: false, reasons: ['new_evidence'] })
			expect(await eventsOf(trigger.id, 'trigger_skipped')).toHaveLength(0)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
		})

		it('runs when the check itself fails', async () => {
			const trigger = await skipping()
			await ranYesterday(trigger.id)
			vi.mocked(readPrecheckFacts).mockRejectedValueOnce(new Error('boom'))

			await fire(trigger)

			expect(await eventsOf(trigger.id, 'trigger_skipped')).toHaveLength(0)
			expect(startSessionMock).toHaveBeenCalledTimes(1)
		})
	})

	it('with the setting off a quiet heartbeat runs and writes no skip event', async () => {
		const trigger = await heartbeat(undefined, { skip_when_nothing_due: false })
		await ranYesterday(trigger.id)

		await fire(trigger)

		expect(await eventsOf(trigger.id, 'trigger_skipped')).toHaveLength(0)
		expect(startSessionMock).toHaveBeenCalledTimes(1)
	})
})
