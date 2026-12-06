// The cron scope gate on the fire path: zero matches starts no session, writes no trigger_fired
// event and counts one trigger_skipped; a gate that cannot run lets the trigger fire as before.

import { events } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { insertActor, insertObject, insertTrigger, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'
import { newQueueRunner } from './queue-helpers'

const { startSessionMock, captureMock } = vi.hoisted(() => ({
	startSessionMock: vi.fn(
		async (_input: { actionPrompt?: string }) =>
			({ sessionId: '', state: 'queued', createdAt: new Date() }) as const,
	),
	captureMock: vi.fn(async (_event: string, _id: string, _props: Record<string, unknown>) => {}),
}))

vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: captureMock }))

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

describe('cron scope gate (integration)', () => {
	let workspaceId: string
	let agentId: string

	type FireCron = (trigger: unknown, tick: Date) => Promise<void>
	const fire = (trigger: unknown) => {
		const { runner } = newQueueRunner()
		return (runner as unknown as { fireCronTrigger: FireCron }).fireCronTrigger(trigger, new Date())
	}

	const gated = (scope: Record<string, unknown>) =>
		insertTrigger(db, workspaceId, getTestActorId(), agentId, {
			type: 'cron',
			config: { expression: '0 2 * * *', scope },
		})

	const fired = (triggerId: string) =>
		db
			.select()
			.from(events)
			.where(and(eq(events.entityId, triggerId), eq(events.action, 'trigger_fired')))

	const skipped = () =>
		captureMock.mock.calls.filter((c) => c[0] === 'trigger_skipped').map((c) => c[2])

	beforeEach(async () => {
		captureMock.mockClear()
		startSessionMock.mockClear()
		workspaceId = (await insertWorkspace(db, getTestActorId())).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Owner' })).id
	})

	it('starts no session and writes no event when the gate matches nothing, and counts the skip', async () => {
		const trigger = await gated({ entity_type: 'task', metadata_empty: ['pool_id'] })
		await insertObject(db, workspaceId, getTestActorId(), {
			type: 'task',
			metadata: { pool_id: 'p1' },
		})

		await fire(trigger)

		expect(startSessionMock).not.toHaveBeenCalled()
		expect(await fired(trigger.id)).toHaveLength(0)
		expect(skipped()).toEqual([
			{
				workspace_id: workspaceId,
				trigger_id: trigger.id,
				agent_id: agentId,
				trigger_type: 'cron',
				reason: 'scope_matched_zero',
			},
		])
	})

	it('starts one session with the matches, and counts no skip, when the gate finds work', async () => {
		const trigger = await gated({ entity_type: 'task', metadata_empty: ['pool_id'] })
		await insertObject(db, workspaceId, getTestActorId(), { type: 'task', metadata: {} })

		await fire(trigger)

		expect(startSessionMock).toHaveBeenCalledTimes(1)
		expect(startSessionMock.mock.calls[0]?.[0].actionPrompt).toContain('Scope matches:')
		expect(await fired(trigger.id)).toHaveLength(1)
		expect(skipped()).toEqual([])
	})

	it('fires anyway when the gate cannot run', async () => {
		// Looks like a date to the guard but is not one, so the cast fails inside Postgres.
		await insertObject(db, workspaceId, getTestActorId(), {
			type: 'task',
			metadata: { checked_at: '2026-13-45' },
		})
		const trigger = await gated({
			entity_type: 'task',
			metadata_older_than_days: { checked_at: 7 },
		})

		await fire(trigger)

		expect(startSessionMock).toHaveBeenCalledTimes(1)
		expect(skipped()).toEqual([])
	})
})
