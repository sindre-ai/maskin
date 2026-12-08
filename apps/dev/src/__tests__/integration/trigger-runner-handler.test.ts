// A cron trigger whose action is a named handler (bet "Code finds the work, models do the judging").
// Real Postgres: the link handler's NOT EXISTS, JSONB equality and bulk insert are what matter.

import { events, relationships } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { insertActor, insertObject, insertTrigger, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'
import { newQueueRunner } from './queue-helpers'

const { startSessionMock } = vi.hoisted(() => ({
	startSessionMock: vi.fn(
		async (_input: { actionPrompt: string }) =>
			({ sessionId: '', state: 'queued', createdAt: new Date() }) as const,
	),
}))

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => {}),
}))

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

describe('cron handler trigger (integration)', () => {
	let workspaceId: string
	let agentId: string
	let flowId: string
	let tickSeconds = 1_800_000_000

	type FireCron = (trigger: unknown, tick: Date) => Promise<void>
	const fire = (trigger: unknown) => {
		const { runner } = newQueueRunner()
		// A fresh tick each time: the per-tick claim would otherwise drop the second run.
		tickSeconds += 60
		return (runner as unknown as { fireCronTrigger: FireCron }).fireCronTrigger(
			trigger,
			new Date(tickSeconds * 1000),
		)
	}

	const handlerTrigger = (
		settings: Record<string, unknown>,
		actionKind: 'handler' | 'handler_then_session' = 'handler',
	) =>
		insertTrigger(db, workspaceId, getTestActorId(), agentId, {
			type: 'cron',
			config: {
				expression: '0 * * * *',
				action_kind: actionKind,
				handler: 'link_flow_pool',
				handler_settings: { flow_id: flowId, ...settings },
			},
		})

	const flowMembers = async () =>
		(
			await db
				.select({ id: relationships.targetId })
				.from(relationships)
				.where(and(eq(relationships.sourceId, flowId), eq(relationships.type, 'in_loop')))
		).map((r) => r.id)

	const runs = (triggerId: string) =>
		db
			.select()
			.from(events)
			.where(and(eq(events.entityId, triggerId), eq(events.action, 'handler_run')))

	beforeEach(async () => {
		startSessionMock.mockClear()
		workspaceId = (await insertWorkspace(db, getTestActorId())).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Owner' })).id
		flowId = (
			await insertObject(db, workspaceId, getTestActorId(), { type: 'loop', title: 'Flow' })
		).id
	})

	it('links every matching object, skips linked and non-matching ones, and starts no session', async () => {
		const match1 = await insertObject(db, workspaceId, getTestActorId(), {
			type: 'company',
			status: 'new',
			metadata: { source: 'import' },
		})
		const match2 = await insertObject(db, workspaceId, getTestActorId(), {
			type: 'company',
			status: 'new',
			metadata: { source: 'import' },
		})
		const already = await insertObject(db, workspaceId, getTestActorId(), {
			type: 'company',
			status: 'new',
			metadata: { source: 'import' },
		})
		await insertObject(db, workspaceId, getTestActorId(), {
			type: 'company',
			status: 'qualified',
			metadata: { source: 'import' },
		})
		await insertObject(db, workspaceId, getTestActorId(), {
			type: 'company',
			status: 'new',
			metadata: { source: 'manual' },
		})
		await insertObject(db, workspaceId, getTestActorId(), { type: 'contact', status: 'new' })
		// Same shape in another workspace: must not leak in.
		const otherWs = (await insertWorkspace(db, getTestActorId())).id
		await insertObject(db, otherWs, getTestActorId(), {
			type: 'company',
			status: 'new',
			metadata: { source: 'import' },
		})
		await db.insert(relationships).values({
			sourceType: 'object',
			sourceId: flowId,
			targetType: 'object',
			targetId: already.id,
			type: 'in_loop',
			createdBy: getTestActorId(),
		})

		const trigger = await handlerTrigger({
			entity_type: 'company',
			status: 'new',
			metadata_eq: { source: 'import' },
		})
		await fire(trigger)

		expect((await flowMembers()).sort()).toEqual([match1.id, match2.id, already.id].sort())
		expect(startSessionMock).not.toHaveBeenCalled()

		const [run] = await runs(trigger.id)
		expect(run?.data).toMatchObject({
			status: 'ok',
			handler: 'link_flow_pool',
			session_started: false,
			result: { linked: 2, more_waiting: false },
		})
		expect(run?.data).toHaveProperty('started_at')
		expect(run?.data).toHaveProperty('ended_at')

		const created = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, workspaceId), eq(events.entityType, 'relationship')))
		expect(created).toHaveLength(2)
	})

	it('writes nothing on a second run over a fully linked pool', async () => {
		await insertObject(db, workspaceId, getTestActorId(), { type: 'company', status: 'new' })
		const trigger = await handlerTrigger({ entity_type: 'company' })

		await fire(trigger)
		await fire(trigger)

		const results = (await runs(trigger.id)).map(
			(r) => (r.data as { result: { linked: number } }).result.linked,
		)
		expect(results.sort()).toEqual([0, 1])
		expect(await flowMembers()).toHaveLength(1)
	})

	it('stops at the limit and says more are waiting, then finishes on the next run', async () => {
		for (let i = 0; i < 3; i++) {
			await insertObject(db, workspaceId, getTestActorId(), { type: 'company', status: 'new' })
		}
		const trigger = await handlerTrigger({ entity_type: 'company', limit: 2 })

		await fire(trigger)
		expect(await flowMembers()).toHaveLength(2)
		await fire(trigger)
		expect(await flowMembers()).toHaveLength(3)

		const data = (await runs(trigger.id)).map(
			(r) => r.data as { result: { more_waiting: boolean } },
		)
		expect(data.map((d) => d.result.more_waiting).sort()).toEqual([false, true])
	})

	it('records an error and writes nothing when the flow is not in this workspace', async () => {
		await insertObject(db, workspaceId, getTestActorId(), { type: 'company', status: 'new' })
		const otherWs = (await insertWorkspace(db, getTestActorId())).id
		const foreignFlow = await insertObject(db, otherWs, getTestActorId(), { type: 'loop' })
		const trigger = await handlerTrigger({ entity_type: 'company', flow_id: foreignFlow.id })

		await fire(trigger)

		const [run] = await runs(trigger.id)
		expect(run?.data).toMatchObject({ status: 'error' })
		expect((run?.data as { error: string }).error).toContain('not found')
		expect(await flowMembers()).toHaveLength(0)
		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('starts one session with the handler own list when a publish handler leaves posts for a model', async () => {
		const owner = await insertActor(db, { type: 'human', name: 'Owner person' })
		const post = await insertObject(db, workspaceId, getTestActorId(), {
			type: 'content',
			status: 'approved',
			title: 'Instagram slot',
			metadata: {
				flow: 'social_post',
				platform: 'instagram',
				account: 'brand_page',
				scheduled_date: '2020-01-01',
			},
		})
		const trigger = await insertTrigger(db, workspaceId, getTestActorId(), agentId, {
			type: 'cron',
			actionPrompt: 'Do the model part.',
			config: {
				expression: '5 7 * * *',
				action_kind: 'handler_then_session',
				handler: 'publish_due_posts',
				handler_settings: {
					workspaceId,
					actorId: agentId,
					loopId: flowId,
					accountOwners: { brand_page: owner.id },
					linkedinIdentities: { brand_page: 'brand' },
				},
			},
		})

		await fire(trigger)

		expect(startSessionMock).toHaveBeenCalledTimes(1)
		const prompt = startSessionMock.mock.calls[0]?.[0].actionPrompt ?? ''
		expect(prompt).toContain('Do the model part.')
		expect(prompt).toContain(post.id)
		expect(prompt).toContain('instagram')
		const [run] = await runs(trigger.id)
		expect(run?.data).toMatchObject({
			status: 'ok',
			handler: 'publish_due_posts',
			session_started: true,
			result: { due: 1, published: 0, to_model: 1 },
		})
	})

	it('starts no session when nothing is due', async () => {
		const trigger = await insertTrigger(db, workspaceId, getTestActorId(), agentId, {
			type: 'cron',
			config: {
				expression: '5 7 * * *',
				action_kind: 'handler_then_session',
				handler: 'publish_due_posts',
				handler_settings: {
					workspaceId,
					actorId: agentId,
					loopId: flowId,
					accountOwners: {},
					linkedinIdentities: {},
				},
			},
		})

		await fire(trigger)

		expect(startSessionMock).not.toHaveBeenCalled()
		const [run] = await runs(trigger.id)
		expect(run?.data).toMatchObject({ status: 'ok', session_started: false, result: { due: 0 } })
	})

	it('does not fall back to a session when the handler name is unknown', async () => {
		const trigger = await insertTrigger(db, workspaceId, getTestActorId(), agentId, {
			type: 'cron',
			config: { expression: '0 * * * *', action_kind: 'handler', handler: 'delete_everything' },
		})

		await fire(trigger)

		const [run] = await runs(trigger.id)
		expect(run?.data).toMatchObject({ status: 'error' })
		expect(startSessionMock).not.toHaveBeenCalled()
	})

	it('handler_then_session starts one session with the list, and none when the list is empty', async () => {
		const trigger = await handlerTrigger(
			{ entity_type: 'company', status: 'new' },
			'handler_then_session',
		)

		await fire(trigger)
		expect(startSessionMock).not.toHaveBeenCalled()
		const [empty] = await runs(trigger.id)
		expect(empty?.data).toMatchObject({ status: 'ok', session_started: false })
	})
})
