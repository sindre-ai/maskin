import { events, triggerEventQueue, workspaces } from '@maskin/db/schema'
import type { PgEvent } from '@maskin/realtime'
import { and, eq, isNull } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { TrialNotStartedError } from '../../lib/llm-routing'
import { QUEUE_RETENTION_MS } from '../../services/trigger-event-queue'
import { buildWorkspace, insertActor, insertTrigger, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'
import { emitObjectCreated, newQueueRunner, pollUntil } from './queue-helpers'

// A workspace that signed up through the card step has no trial yet, and every session it starts
// is refused. The refused events must not be used up: they stay held, and run once when the trial
// starts. The stubbed SessionManager refuses like the real pre-flight check while the workspace
// still waits for its card.

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))

async function seedAwaitingCardWorkspace() {
	const actorId = getTestActorId()
	const base = buildWorkspace().settings
	const ws = await insertWorkspace(db, actorId, {
		settings: { ...base, billing: { plan: 'trial', trial_state: 'awaiting_card' } },
	})
	const target = await insertActor(db, { type: 'agent', name: 'Trial target' })
	await insertTrigger(db, ws.id, actorId, target.id, {
		name: 'Trial hold trigger',
		type: 'event',
		config: { entity_type: 'object', action: 'created' },
	})
	return { actorId, ws, target }
}

async function startTrialAndEmit(
	bridge: { emit: (name: string, payload: PgEvent) => unknown },
	ws: { id: string; settings: unknown },
	actorId: string,
	action: 'trial_started' | 'updated',
	billing: Record<string, unknown>,
) {
	await db
		.update(workspaces)
		.set({ settings: { ...(ws.settings as object), billing } })
		.where(eq(workspaces.id, ws.id))
	const [row] = await db
		.insert(events)
		.values({
			workspaceId: ws.id,
			actorId,
			action,
			entityType: 'workspace',
			entityId: ws.id,
			data: {},
		})
		.returning({ id: events.id })
	bridge.emit('event', {
		workspace_id: ws.id,
		actor_id: actorId,
		action,
		entity_type: 'workspace',
		entity_id: ws.id,
		event_id: String(row.id),
	})
}

/** Makes the stubbed SessionManager refuse sessions for a workspace that has no trial yet. */
function refuseWhileAwaitingCard(
	createSession: ReturnType<typeof newQueueRunner>['createSession'],
) {
	const accept = createSession.getMockImplementation()
	createSession.mockImplementation(async (workspaceId, opts) => {
		const [row] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
		const billing = (row?.settings as { billing?: { trial_state?: string } }).billing
		if (billing?.trial_state === 'awaiting_card') throw new TrialNotStartedError()
		return accept?.(workspaceId, opts) as Promise<{ id: string }>
	})
}

const pending = (workspaceId: string) =>
	db
		.select()
		.from(triggerEventQueue)
		.where(
			and(eq(triggerEventQueue.workspaceId, workspaceId), isNull(triggerEventQueue.replayedAt)),
		)

describe('events held while a workspace waits for its card', () => {
	it('holds the events, then starts each held run exactly once when the trial starts', async () => {
		const { actorId, ws, target } = await seedAwaitingCardWorkspace()
		const { bridge, createSession, dispatches, runner } = newQueueRunner()
		refuseWhileAwaitingCard(createSession)
		await runner.start()
		try {
			const eventIds: number[] = []
			for (let i = 0; i < 3; i++) eventIds.push(await emitObjectCreated(bridge, ws.id, actorId))

			await pollUntil(async () => (await pending(ws.id)).length === 3)
			expect(dispatches).toHaveLength(0)

			await startTrialAndEmit(bridge, ws, actorId, 'trial_started', {
				plan: 'trial',
				trial_state: 'started',
			})
			await pollUntil(() => dispatches.length === 3)
			await pollUntil(async () => (await pending(ws.id)).length === 0)

			expect(dispatches.map((d) => d.eventId)).toEqual([...eventIds].sort((a, b) => a - b))
			expect(dispatches.every((d) => d.actorId === target.id)).toBe(true)

			// A later event runs once, and nothing held is replayed a second time.
			await emitObjectCreated(bridge, ws.id, actorId)
			await pollUntil(() => dispatches.length === 4)
			await new Promise((resolve) => setTimeout(resolve, 200))
			expect(dispatches).toHaveLength(4)
		} finally {
			await runner.stop()
		}
	})

	it('keeps the events held when an unrelated settings change happens before the card', async () => {
		const { actorId, ws } = await seedAwaitingCardWorkspace()
		const { bridge, createSession, dispatches, runner } = newQueueRunner()
		refuseWhileAwaitingCard(createSession)
		await runner.start()
		try {
			const heldEventId = await emitObjectCreated(bridge, ws.id, actorId)
			await pollUntil(async () => (await pending(ws.id)).length === 1)

			await startTrialAndEmit(bridge, ws, actorId, 'updated', {
				plan: 'trial',
				trial_state: 'awaiting_card',
			})
			await new Promise((resolve) => setTimeout(resolve, 300))

			expect(dispatches).toHaveLength(0)
			expect((await pending(ws.id)).map((r) => r.eventId)).toContain(heldEventId)
		} finally {
			await runner.stop()
		}
	})

	it('drops a held event older than the 7 day queue limit instead of replaying it', async () => {
		const { actorId, ws } = await seedAwaitingCardWorkspace()
		const { bridge, createSession, dispatches, runner } = newQueueRunner()
		refuseWhileAwaitingCard(createSession)
		await runner.start()
		try {
			const oldEventId = await emitObjectCreated(bridge, ws.id, actorId)
			await pollUntil(async () => (await pending(ws.id)).length === 1)
			await db
				.update(triggerEventQueue)
				.set({ enqueuedAt: new Date(Date.now() - QUEUE_RETENTION_MS - 60_000) })
				.where(eq(triggerEventQueue.eventId, oldEventId))
			const freshEventId = await emitObjectCreated(bridge, ws.id, actorId)
			await pollUntil(async () => (await pending(ws.id)).length === 2)

			await startTrialAndEmit(bridge, ws, actorId, 'trial_started', {
				plan: 'trial',
				trial_state: 'started',
			})
			await pollUntil(() => dispatches.length === 1)
			await pollUntil(async () => (await pending(ws.id)).length === 0)
			await new Promise((resolve) => setTimeout(resolve, 200))

			expect(dispatches.map((d) => d.eventId)).toEqual([freshEventId])
		} finally {
			await runner.stop()
		}
	})
})
