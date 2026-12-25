import { EventEmitter } from 'node:events'
import { events, triggerDispatches } from '@maskin/db/schema'
import type { PgEvent, PgNotifyBridge } from '@maskin/realtime'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { awaitIdle } from '../../services/dispatch-inflight'
import type { SessionManager } from '../../services/session-manager'
import { CommentDispatcher, TriggerRunner } from '../../services/trigger-runner'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

// A rolling deploy runs two copies of the app against one database for about 30 seconds. Each test
// here builds two runners or dispatchers in one process, each with its own fake startSession, hands
// both the same tick or the same NOTIFY, and counts the sessions the two fakes were asked to start.
// The guards live in the database (trigger_dispatches, comment_responder_claims, the notification
// lock), so a mocked database could not show two writers racing.

const { captureMock } = vi.hoisted(() => ({
	captureMock: vi.fn(async (_event: string, _id: string, _props: Record<string, unknown>) => {}),
}))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: captureMock }))

type Fake = ReturnType<typeof fakeStart>
function fakeStart() {
	return vi.fn(
		async (_input: Record<string, unknown>) =>
			({ sessionId: crypto.randomUUID(), state: 'queued', createdAt: new Date() }) as const,
	)
}
const startedBy = (fakes: Fake[]) => fakes.reduce((n, f) => n + f.mock.calls.length, 0)
const bridge = () => new EventEmitter() as EventEmitter & PgNotifyBridge
const sessionManager = {} as unknown as SessionManager

async function world() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, {
		type: 'agent',
		name: 'Driver',
		email: `driver-${crypto.randomUUID()}@integration.test`,
		apiKey: `ank_driver_${crypto.randomUUID()}`,
	})
	await ensureWorkspaceMember(db, ws.id, agent.id)
	return { human, ws, agent }
}

describe('two app instances during a rolling deploy', () => {
	beforeEach(() => captureMock.mockClear())

	describe('a cron tick', () => {
		type FireCron = (trigger: unknown, tick: Date) => Promise<void>
		const fire = (runner: TriggerRunner, trigger: unknown, tick: Date) =>
			(runner as unknown as { fireCronTrigger: FireCron }).fireCronTrigger(trigger, tick)

		it('starts one session when both instances fire the same tick', async () => {
			const { human, ws, agent } = await world()
			const trigger = await insertTrigger(db, ws.id, human, agent.id, {
				type: 'cron',
				config: { expression: '*/5 * * * *' },
			})
			const fakes = [fakeStart(), fakeStart()]
			const runners = fakes.map(
				(f) => new TriggerRunner(db, bridge(), sessionManager, { startSession: f }),
			)
			const tick = new Date('2026-12-24T22:05:00.000Z')

			// The scheduled time is the same on both copies, the wall clock a few ms apart.
			await Promise.all(runners.map((r) => fire(r, trigger, tick)))
			await awaitIdle(2000)

			expect(startedBy(fakes)).toBe(1)
			const fired = await db.select().from(events).where(eq(events.entityId, trigger.id))
			expect(fired.filter((e) => e.action === 'trigger_fired')).toHaveLength(1)
			const claims = await db
				.select()
				.from(triggerDispatches)
				.where(eq(triggerDispatches.triggerId, trigger.id))
			expect(claims).toHaveLength(1)
		})

		it('still fires the next tick on either instance', async () => {
			const { human, ws, agent } = await world()
			const trigger = await insertTrigger(db, ws.id, human, agent.id, {
				type: 'cron',
				config: { expression: '*/5 * * * *' },
			})
			const fakes = [fakeStart(), fakeStart()]
			const runners = fakes.map(
				(f) => new TriggerRunner(db, bridge(), sessionManager, { startSession: f }),
			)

			await fire(runners[0], trigger, new Date('2026-12-24T22:05:00.000Z'))
			await fire(runners[1], trigger, new Date('2026-12-24T22:10:00.000Z'))
			await awaitIdle(2000)

			expect(startedBy(fakes)).toBe(2)
		})
	})

	describe('a comment with no mention', () => {
		let bridges: Array<EventEmitter & PgNotifyBridge>
		let dispatchers: CommentDispatcher[]
		let fakes: Fake[]

		beforeEach(() => {
			fakes = [fakeStart(), fakeStart()]
			bridges = fakes.map(() => bridge())
			dispatchers = bridges.map(
				(b, i) => new CommentDispatcher(db, b, sessionManager, { startSession: fakes[i] }),
			)
			for (const d of dispatchers) d.start()
		})
		afterEach(() => {
			for (const d of dispatchers) d.stop()
		})

		it('wakes the driver once when both instances see the comment', async () => {
			const { human, ws, agent } = await world()
			const object = await insertObject(db, ws.id, human, {
				type: 'task',
				title: 'fallback',
				driver: agent.id,
			})
			const [row] = await db
				.insert(events)
				.values({
					workspaceId: ws.id,
					actorId: human,
					action: 'commented',
					entityType: 'object',
					entityId: object.id,
					data: { content: 'any news?', mentions: [] },
				})
				.returning({ id: events.id })
			const payload: PgEvent = {
				workspace_id: ws.id,
				actor_id: human,
				action: 'commented',
				entity_type: 'object',
				entity_id: object.id,
				event_id: String(row.id),
			}

			for (const b of bridges) b.emit('event', payload)
			await new Promise((r) => setTimeout(r, 300))
			await awaitIdle(3000)

			expect(startedBy(fakes)).toBe(1)
			// The copy that lost the claim says nothing: one comment is reported once.
			const resolved = captureMock.mock.calls.filter((c) => c[0] === 'comment_responder_resolved')
			expect(resolved).toHaveLength(1)
			expect(resolved[0][2]).toMatchObject({ case: 'case_2_driver_fallback' })
		})
	})
})
