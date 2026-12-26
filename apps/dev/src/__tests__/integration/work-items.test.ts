import { sessions, workItemClaims, workItems, workspaces } from '@maskin/db/schema'
import { workspaceSettingsSchema } from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, inArray } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SettleDependencies, SettleOutcome } from '../../services/session-lifecycle'
import { settleSession } from '../../services/session-lifecycle'
import { SessionManager } from '../../services/session-manager'
import { reconcileWorkItems } from '../../services/work-service'
import {
	ensureWorkspaceMember,
	insertActor,
	insertConversation,
	insertObject,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

// The attempt record against real Postgres: the unique claim index, the transaction that writes the
// record with the session row, and the close inside the settle transaction are DB semantics.

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => undefined),
}))

function stubStorage(): StorageProvider {
	return {
		put: async () => {},
		get: async () => Buffer.from(''),
		list: async () => [],
		delete: async () => {},
		exists: async () => false,
		ensureBucket: async () => {},
	}
}

// `db` is assigned in the global beforeAll, so read it through a getter at call time.
const deps: SettleDependencies = {
	get db() {
		return db
	},
	stopSandbox: async () => 'local',
	pushAgentFiles: async () => 'ok',
}

const COMPLETE: SettleOutcome = {
	kind: 'complete',
	classification: 'agent_completed',
	source: 'sandbox-exit',
}

describe('work items (Integration)', () => {
	let manager: SessionManager
	let workspaceId: string
	let human: string
	let agentA: string
	let agentB: string
	let task: string
	let otherTask: string
	let seq = 0

	async function setMode(mode: string | null) {
		const [ws] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
		const settings = { ...(ws.settings as Record<string, unknown>) }
		if (mode === null) settings.work_items_mode = undefined
		else settings.work_items_mode = mode
		await db.update(workspaces).set({ settings }).where(eq(workspaces.id, workspaceId))
	}

	beforeEach(async () => {
		human = getTestActorId()
		workspaceId = (await insertWorkspace(db, human)).id
		const mk = async () => {
			const agent = await insertActor(db, { type: 'agent' })
			await ensureWorkspaceMember(db, workspaceId, agent.id)
			return agent.id
		}
		agentA = await mk()
		agentB = await mk()
		task = (await insertObject(db, workspaceId, human, { type: 'task', title: 'one' })).id
		otherTask = (await insertObject(db, workspaceId, human, { type: 'task', title: 'two' })).id
		manager = new SessionManager(db, stubStorage())
		await setMode('shadow')
	})

	function start(
		actorId: string,
		objectId: string | null,
		opts: {
			dedupKey?: string
			triggerId?: string
			cause?: 'mention' | 'trigger_event' | 'manual'
			config?: Record<string, unknown>
		} = {},
	) {
		seq += 1
		return manager.createSession(workspaceId, {
			actorId,
			actionPrompt: `start ${seq}`,
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: objectId,
			config: opts.config,
			workItem: {
				cause: opts.cause ?? 'manual',
				dedupKey: opts.dedupKey ?? `start:${seq}:${Math.random()}`,
				triggerId: opts.triggerId,
			},
		})
	}

	async function itemOf(sessionId: string) {
		const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId))
		if (!session.workItemId) return { session, item: undefined }
		const [item] = await db.select().from(workItems).where(eq(workItems.id, session.workItemId))
		return { session, item }
	}

	it('writes the record with the session row and links the two', async () => {
		const session = await start(agentA, task, { cause: 'mention' })

		const { session: row, item } = await itemOf(session.id)
		expect(item).toBeDefined()
		expect(row.workItemId).toBe(item?.id)
		expect(row.attempt).toBe(1)
		expect(item).toMatchObject({
			workspaceId,
			objectId: task,
			assigneeActorId: agentA,
			cause: 'mention',
			state: 'running',
			mode: 'shadow',
			claimKey: `${agentA}:${task}`,
		})
		const claims = await db
			.select()
			.from(workItemClaims)
			.where(eq(workItemClaims.workItemId, item?.id as string))
		expect(claims.map((c) => c.claimKey)).toEqual([`${agentA}:${task}`])
	})

	it('writes nothing when the mode is off or absent', async () => {
		await setMode('off')
		const off = await start(agentA, task)
		await setMode(null)
		const absent = await start(agentB, task)

		expect((await itemOf(off.id)).item).toBeUndefined()
		expect((await itemOf(absent.id)).item).toBeUndefined()
		expect(await db.select().from(workItems).where(eq(workItems.workspaceId, workspaceId))).toEqual(
			[],
		)
	})

	it('carries no record for a chat session', async () => {
		const conversation = await insertConversation(db, workspaceId, human)
		const session = await start(agentA, null, {
			config: { interactive: true, conversation: { conversation_id: conversation.id } },
		})

		expect((await itemOf(session.id)).item).toBeUndefined()
	})

	it('a start the lock drops is kept as a coalesced record with no session', async () => {
		const first = await start(agentA, task, { cause: 'mention', dedupKey: 'comment:1:a' })
		const second = await start(agentA, task, {
			cause: 'trigger_event',
			dedupKey: 'trigger:t:event:2',
		})

		expect(second.startDeduped).toBe(true)
		const { item: firstItem } = await itemOf(first.id)
		// The start call is told which record kept the dropped start and what it waits behind.
		expect(second.droppedWork?.coalescedInto).toBe(firstItem?.id)
		expect(second.droppedWork?.workItemId).toBeTruthy()
		const kept = await db
			.select()
			.from(workItems)
			.where(
				and(eq(workItems.workspaceId, workspaceId), eq(workItems.dedupKey, 'trigger:t:event:2')),
			)
		expect(kept).toHaveLength(1)
		expect(kept[0]).toMatchObject({
			state: 'coalesced',
			coalescedInto: firstItem?.id,
			cause: 'trigger_event',
		})
		expect(
			await db.select().from(sessions).where(eq(sessions.initiatedFromObjectId, task)),
		).toHaveLength(1)
	})

	it('one claim row per covered object, and only one live holder per claim', async () => {
		const first = await start(agentA, task, { config: { covers_object_ids: [otherTask] } })
		const { item } = await itemOf(first.id)
		const claims = await db
			.select({ key: workItemClaims.claimKey })
			.from(workItemClaims)
			.where(eq(workItemClaims.workItemId, item?.id as string))
		expect(claims.map((c) => c.key).sort()).toEqual(
			[`${agentA}:${task}`, `${agentA}:${otherTask}`].sort(),
		)

		// The claim index refuses a second holder of the same key outright.
		await expect(
			db.insert(workItemClaims).values({
				workItemId: item?.id as string,
				workspaceId,
				claimKey: `${agentA}:${task}`,
			}),
		).rejects.toThrow()
	})

	it('concurrent starts for the same agent and object leave one live holder', async () => {
		const results = await Promise.all([
			start(agentA, task),
			start(agentA, task),
			start(agentA, task),
			start(agentA, task),
		])

		expect(new Set(results.map((r) => r.id)).size).toBe(1)
		const live = await db
			.select()
			.from(workItems)
			.where(and(eq(workItems.workspaceId, workspaceId), eq(workItems.state, 'running')))
		expect(live).toHaveLength(1)
		const coalesced = await db
			.select()
			.from(workItems)
			.where(and(eq(workItems.workspaceId, workspaceId), eq(workItems.state, 'coalesced')))
		expect(coalesced).toHaveLength(3)
	})

	it('a different agent or a different object gets its own record', async () => {
		const a = await start(agentA, task)
		const b = await start(agentB, task)
		const c = await start(agentA, otherTask)
		const d = await start(agentA, null)
		const e = await start(agentA, null)

		const ids = await Promise.all([a, b, c, d, e].map(async (s) => (await itemOf(s.id)).item?.id))
		expect(ids.every(Boolean)).toBe(true)
		expect(new Set(ids).size).toBe(5)
	})

	it('the same dedup key twice reuses the record and counts a second attempt', async () => {
		const first = await start(agentA, null, {
			dedupKey: 'cron:t:2026-12-23T10:00',
			triggerId: undefined,
		})
		await db.update(sessions).set({ status: 'completed' }).where(eq(sessions.id, first.id))
		const second = await start(agentA, null, { dedupKey: 'cron:t:2026-12-23T10:00' })

		const a = await itemOf(first.id)
		const b = await itemOf(second.id)
		expect(b.item?.id).toBe(a.item?.id)
		expect(b.session.attempt).toBe(2)
		expect(
			await db
				.select()
				.from(workItems)
				.where(
					and(
						eq(workItems.workspaceId, workspaceId),
						eq(workItems.dedupKey, 'cron:t:2026-12-23T10:00'),
					),
				),
		).toHaveLength(1)
	})

	it('a start with no object claims its trigger, and two crons of one agent never coalesce', async () => {
		const first = await start(agentA, null, { cause: 'manual' })
		const second = await start(agentA, null, { cause: 'manual' })

		expect((await itemOf(first.id)).item?.state).toBe('running')
		expect((await itemOf(second.id)).item?.state).toBe('running')
	})

	it('a held start is deferred with the time it waits for', async () => {
		const until = new Date(Date.now() + 3_600_000).toISOString()
		const session = await start(agentA, task, {
			config: { held: { importance: 'low', held_at: new Date().toISOString(), until } },
		})

		const { item } = await itemOf(session.id)
		expect(item?.state).toBe('deferred')
		expect(item?.deferredReason).toBe('daily_budget')
		expect(item?.deferredUntil?.toISOString()).toBe(until)
	})

	it('a failed record write leaves the session started with no record', async () => {
		// A cause outside the check constraint makes the insert fail inside the savepoint.
		seq += 1
		const session = await manager.createSession(workspaceId, {
			actorId: agentA,
			actionPrompt: 'bad',
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: task,
			workItem: { cause: 'not_a_cause' as never, dedupKey: `bad:${seq}` },
		})

		expect(session.id).toBeDefined()
		expect((await itemOf(session.id)).item).toBeUndefined()
	})

	describe('closing', () => {
		it.each([
			['complete', 'completed', 'done'],
			['fail', 'failed', 'failed'],
			['timeout', 'timeout', 'failed'],
			['stop', 'user_stopped', 'cancelled'],
		] as const)(
			'settling a session with %s closes its record as %s',
			async (kind, status, state) => {
				const session = await start(agentA, task)
				await db.update(sessions).set({ status: 'running' }).where(eq(sessions.id, session.id))

				await settleSession(
					session.id,
					{ ...COMPLETE, kind, classification: 'unknown' } as SettleOutcome,
					deps,
				)

				const { item } = await itemOf(session.id)
				expect(item?.state).toBe(state)
				expect(item?.closedAt).toBeInstanceOf(Date)
				expect(item?.lastOutcome).toMatchObject({ status, reported_by: 'platform' })
				expect(
					await db
						.select()
						.from(workItemClaims)
						.where(eq(workItemClaims.workItemId, item?.id as string)),
				).toEqual([])
			},
		)

		it('frees the claim so the next start for the same work is recorded as its own live item', async () => {
			const first = await start(agentA, task)
			await db.update(sessions).set({ status: 'running' }).where(eq(sessions.id, first.id))
			await settleSession(first.id, COMPLETE, deps)

			const second = await start(agentA, task)

			expect(second.startDeduped).toBeUndefined()
			const { item } = await itemOf(second.id)
			expect(item?.state).toBe('running')
			expect(item?.id).not.toBe((await itemOf(first.id)).item?.id)
		})

		it('a pause leaves the record open', async () => {
			const session = await start(agentA, task)
			await db.update(sessions).set({ status: 'running' }).where(eq(sessions.id, session.id))

			await settleSession(
				session.id,
				{
					kind: 'pause',
					classification: 'idle_timeout',
					source: 'sandbox-exit',
					snapshotKey: 's3://snapshot/work',
				},
				deps,
			)

			const { item } = await itemOf(session.id)
			expect(item?.state).toBe('running')
			expect(item?.closedAt).toBeNull()
		})

		it('a settle that loses the race to another writer leaves the record as it was', async () => {
			const session = await start(agentA, task)
			await db.update(sessions).set({ status: 'completed' }).where(eq(sessions.id, session.id))

			await settleSession(session.id, { ...COMPLETE, kind: 'fail' }, deps)

			expect((await itemOf(session.id)).item?.state).toBe('running')
		})
	})

	describe('reconcileWorkItems', () => {
		it('closes a live item whose session row is gone, and leaves one with a live session', async () => {
			const kept = await start(agentA, task)
			const orphan = await start(agentB, task)
			const orphanItem = (await itemOf(orphan.id)).item
			await db.delete(sessions).where(eq(sessions.id, orphan.id))
			const old = new Date(Date.now() - 3_600_000)
			await db
				.update(workItems)
				.set({ updatedAt: old })
				.where(
					inArray(workItems.id, [
						orphanItem?.id as string,
						(await itemOf(kept.id)).item?.id as string,
					]),
				)

			const closed = await reconcileWorkItems(db)

			expect(closed).toBe(1)
			const [row] = await db
				.select()
				.from(workItems)
				.where(eq(workItems.id, orphanItem?.id as string))
			expect(row.state).toBe('failed')
			expect(row.lastOutcome).toMatchObject({ reason_code: 'reconciled' })
			expect((await itemOf(kept.id)).item?.state).toBe('running')
		})
	})

	it('keeps work_items_mode parseable by the workspace settings schema', async () => {
		const [ws] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))

		const parsed = workspaceSettingsSchema.partial().safeParse(ws.settings)

		expect(parsed.success).toBe(true)
		expect(parsed.success && parsed.data.work_items_mode).toBe('shadow')
	})
})
