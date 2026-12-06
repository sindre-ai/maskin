import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { triggerEventQueue, triggers } from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { and, eq, isNull } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { configureSessionLifecycle } from '../../services/session-lifecycle'
import type { SessionManager } from '../../services/session-manager'
import { TriggerRunner } from '../../services/trigger-runner'
import { insertActor, insertTrigger, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'
import { emitObjectCreated, pollUntil } from './queue-helpers'

// A trigger with config.batch_window_seconds holds its matching events and starts ONE
// session with the list once the window closes. Real Postgres, real TriggerRunner,
// stubbed SessionManager.

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))

interface BatchInternals {
	sweepEventQueue(): Promise<void>
}

function newRunner() {
	const bridge = new EventEmitter() as EventEmitter & PgNotifyBridge
	const prompts: string[] = []
	const createSession = vi.fn(async (_workspaceId: string, opts: Record<string, unknown>) => {
		prompts.push(String(opts.actionPrompt))
		return { id: randomUUID() }
	})
	const sessionManager = { createSession } as unknown as SessionManager
	configureSessionLifecycle({ db, sessionManager })
	const runner = new TriggerRunner(db, bridge, sessionManager)
	return { bridge, prompts, runner, internals: runner as unknown as BatchInternals }
}

async function seed(config: Record<string, unknown>) {
	const actorId = getTestActorId()
	const ws = await insertWorkspace(db, actorId)
	const target = await insertActor(db, { type: 'agent', name: 'Batch target' })
	const trig = await insertTrigger(db, ws.id, actorId, target.id, {
		name: 'Batching trigger',
		type: 'event',
		config: { entity_type: 'object', action: 'created', ...config },
	})
	return { actorId, ws, trig }
}

function pendingBatch(triggerId: string) {
	return db
		.select()
		.from(triggerEventQueue)
		.where(and(eq(triggerEventQueue.triggerId, triggerId), isNull(triggerEventQueue.replayedAt)))
}

async function closeWindow(triggerId: string) {
	await db
		.update(triggerEventQueue)
		.set({ replayAfter: new Date(Date.now() - 1_000) })
		.where(eq(triggerEventQueue.triggerId, triggerId))
}

describe('trigger batch window', () => {
	it('holds events until the window closes, then starts one session with all of them', async () => {
		const { actorId, ws, trig } = await seed({ batch_window_seconds: 60 })
		const { bridge, prompts, runner, internals } = newRunner()
		await runner.start()
		try {
			const ids: number[] = []
			for (let i = 0; i < 3; i++) ids.push(await emitObjectCreated(bridge, ws.id, actorId))
			await pollUntil(async () => (await pendingBatch(trig.id)).length === 3)

			const held = await pendingBatch(trig.id)
			expect(held.every((r) => r.reason === 'batch')).toBe(true)
			// The window opens at the first event; later events share its end.
			expect(new Set(held.map((r) => r.replayAfter.getTime())).size).toBe(1)

			// Window still open: nothing starts.
			await internals.sweepEventQueue()
			expect(prompts).toHaveLength(0)

			await closeWindow(trig.id)
			await internals.sweepEventQueue()

			expect(prompts).toHaveLength(1)
			expect(prompts[0]).toContain('3 events were collected in one batch window')
			for (const id of ids) expect(prompts[0]).toContain(`"event_id":"${id}"`)
			expect(await pendingBatch(trig.id)).toHaveLength(0)

			// Flushed rows do not flush again.
			await internals.sweepEventQueue()
			expect(prompts).toHaveLength(1)
		} finally {
			await runner.stop()
		}
	})

	it('a batch of one reads like a single event', async () => {
		const { actorId, ws, trig } = await seed({ batch_window_seconds: 60 })
		const { bridge, prompts, runner, internals } = newRunner()
		await runner.start()
		try {
			const id = await emitObjectCreated(bridge, ws.id, actorId)
			await pollUntil(async () => (await pendingBatch(trig.id)).length === 1)
			await closeWindow(trig.id)
			await internals.sweepEventQueue()

			expect(prompts).toHaveLength(1)
			expect(prompts[0]).toContain('Triggering event: ')
			expect(prompts[0]).toContain(`"event_id":"${id}"`)
		} finally {
			await runner.stop()
		}
	})

	it('a trigger without a window still starts one session per event', async () => {
		const { actorId, ws, trig } = await seed({})
		const { bridge, prompts, runner } = newRunner()
		await runner.start()
		try {
			await emitObjectCreated(bridge, ws.id, actorId)
			await emitObjectCreated(bridge, ws.id, actorId)
			await pollUntil(() => prompts.length === 2)
			expect(await pendingBatch(trig.id)).toHaveLength(0)
		} finally {
			await runner.stop()
		}
	})

	it('drops a held batch when the trigger was switched off meanwhile', async () => {
		const { actorId, ws, trig } = await seed({ batch_window_seconds: 60 })
		const { bridge, prompts, runner, internals } = newRunner()
		await runner.start()
		try {
			await emitObjectCreated(bridge, ws.id, actorId)
			await pollUntil(async () => (await pendingBatch(trig.id)).length === 1)
			await db.update(triggers).set({ enabled: false }).where(eq(triggers.id, trig.id))
			await closeWindow(trig.id)
			await internals.sweepEventQueue()

			expect(prompts).toHaveLength(0)
			expect(await pendingBatch(trig.id)).toHaveLength(0)
		} finally {
			await runner.stop()
		}
	})
})
