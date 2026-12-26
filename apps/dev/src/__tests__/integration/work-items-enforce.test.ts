import { sessions, workItemClaims, workItems, workspaces } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, inArray } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	configureSessionLifecycle,
	dispatchWorkFollowUp,
	settleSession,
} from '../../services/session-lifecycle'
import type { SettleDependencies, SettleOutcome } from '../../services/session-lifecycle'
import { SessionManager } from '../../services/session-manager'
import {
	HumanAssigneeStartError,
	type PendingCause,
	backfillLiveSessions,
	reconcileWorkItems,
} from '../../services/work-service'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// The follow-up queue (work_items_mode enforce) against real Postgres: the claim index, the row
// lock that makes a start and a settle take turns, and the follow-up written inside the settle
// transaction are DB semantics a mock cannot show.

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => undefined),
}))

// settleSession starts the follow-up in the background as soon as the run closes. These tests look
// at the follow-up while it is still queued and start it themselves, so by default the background
// start finds nothing to take. Only the explicit dispatch below lets the take through.
const followUpGate = vi.hoisted(() => ({ hold: true }))

vi.mock('../../services/work-service', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../services/work-service')>()
	return {
		...actual,
		takeFollowUpForDispatch: (...args: Parameters<typeof actual.takeFollowUpForDispatch>) =>
			followUpGate.hold ? Promise.resolve(null) : actual.takeFollowUpForDispatch(...args),
	}
})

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

describe('work items, enforce (Integration)', () => {
	let manager: SessionManager
	let workspaceId: string
	let human: string
	let agentA: string
	let task: string
	let seq = 0

	async function setMode(mode: string) {
		const [ws] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
		const settings = { ...(ws.settings as Record<string, unknown>), work_items_mode: mode }
		await db.update(workspaces).set({ settings }).where(eq(workspaces.id, workspaceId))
	}

	beforeEach(async () => {
		followUpGate.hold = true
		human = getTestActorId()
		workspaceId = (await insertWorkspace(db, human)).id
		const agent = await insertActor(db, { type: 'agent' })
		await ensureWorkspaceMember(db, workspaceId, agent.id)
		agentA = agent.id
		task = (await insertObject(db, workspaceId, human, { type: 'task', title: 'one' })).id
		manager = new SessionManager(db, stubStorage())
		// The follow-up start goes through startSession, which launches nothing in a test.
		vi.spyOn(manager, 'startSession').mockResolvedValue(undefined as never)
		configureSessionLifecycle({ db, sessionManager: manager })
		await setMode('enforce')
	})

	function start(
		actorId: string,
		objectId: string | null,
		opts: {
			dedupKey?: string
			prompt?: string
			cause?: 'mention' | 'trigger_event' | 'manual' | 'human_comment'
			commentEventId?: number
			config?: Record<string, unknown>
		} = {},
	) {
		seq += 1
		return manager.createSession(workspaceId, {
			actorId,
			actionPrompt: opts.prompt ?? `start ${seq}`,
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: objectId,
			sourceCommentEventId: opts.commentEventId,
			config: opts.config,
			workItem: {
				cause: opts.cause ?? 'manual',
				dedupKey: opts.dedupKey ?? `start:${seq}:${Math.random()}`,
				sourceCommentEventId: opts.commentEventId,
				callerKind: 'rest',
			},
		})
	}

	async function itemById(id: string) {
		const [item] = await db.select().from(workItems).where(eq(workItems.id, id))
		return item
	}

	async function itemOfSession(sessionId: string) {
		const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId))
		return itemById(session.workItemId as string)
	}

	async function run(sessionId: string) {
		await db.update(sessions).set({ status: 'running' }).where(eq(sessions.id, sessionId))
	}

	// Starts a queued follow-up now, the way the settle does in the background.
	async function dispatch(followUpId: string) {
		followUpGate.hold = false
		try {
			return await dispatchWorkFollowUp(db, followUpId)
		} finally {
			followUpGate.hold = true
		}
	}

	async function followUpsOf(parentId: string) {
		return db.select().from(workItems).where(eq(workItems.parentWorkItemId, parentId))
	}

	it('a second start on an active claim starts no session and is kept on the first record', async () => {
		const first = await start(agentA, task, { prompt: 'first' })
		const second = await start(agentA, task, { prompt: 'second', cause: 'mention' })

		expect(second.startDeduped).toBe(true)
		expect(second.id).toBe(first.id)
		expect(
			await db.select().from(sessions).where(eq(sessions.initiatedFromObjectId, task)),
		).toHaveLength(1)
		const firstItem = await itemOfSession(first.id)
		const kept = firstItem.pendingCauses as PendingCause[]
		expect(kept).toHaveLength(1)
		expect(kept[0]).toMatchObject({ cause: 'mention', prompt: 'second', caller_kind: 'rest' })
		expect(second.droppedWork?.coalescedInto).toBe(firstItem.id)
	})

	it('three comments in a row give one follow-up that carries all three causes', async () => {
		const first = await start(agentA, task, { prompt: 'first' })
		await start(agentA, task, { prompt: 'c1', cause: 'human_comment', commentEventId: 101 })
		await start(agentA, task, { prompt: 'c2', cause: 'human_comment', commentEventId: 102 })
		await start(agentA, task, { prompt: 'c3', cause: 'human_comment', commentEventId: 103 })
		const firstItem = await itemOfSession(first.id)
		expect(firstItem.pendingCauses as PendingCause[]).toHaveLength(3)

		await run(first.id)
		await settleSession(first.id, COMPLETE, deps)

		const followUps = await followUpsOf(firstItem.id)
		expect(followUps).toHaveLength(1)
		expect(followUps[0]).toMatchObject({
			state: 'queued',
			parentWorkItemId: firstItem.id,
			claimKey: `${agentA}:${task}`,
		})
		expect((followUps[0].pendingCauses as PendingCause[]).map((c) => c.prompt)).toEqual([
			'c1',
			'c2',
			'c3',
		])
		// The follow-up takes over the claim, so a start in the gap is kept on it, not run beside it.
		const claims = await db
			.select()
			.from(workItemClaims)
			.where(eq(workItemClaims.workItemId, followUps[0].id))
		expect(claims.map((c) => c.claimKey)).toEqual([`${agentA}:${task}`])
	})

	it('one event delivered twice gives one record and no extra kept start', async () => {
		const first = await start(agentA, task)
		await start(agentA, task, { dedupKey: 'comment:55:a', cause: 'mention', commentEventId: 55 })
		await start(agentA, task, { dedupKey: 'comment:55:a', cause: 'mention', commentEventId: 55 })

		const firstItem = await itemOfSession(first.id)
		expect(firstItem.pendingCauses as PendingCause[]).toHaveLength(1)
		expect(
			await db
				.select()
				.from(workItems)
				.where(and(eq(workItems.workspaceId, workspaceId), eq(workItems.dedupKey, 'comment:55:a'))),
		).toHaveLength(1)
		await run(first.id)
		await settleSession(first.id, COMPLETE, deps)
		expect(await followUpsOf(firstItem.id)).toHaveLength(1)
	})

	it('a replay of a start that already finished runs nothing', async () => {
		const first = await start(agentA, null, { dedupKey: 'cron:t:2026-12-23T10:00' })
		await run(first.id)
		await settleSession(first.id, COMPLETE, deps)

		const replay = await start(agentA, null, { dedupKey: 'cron:t:2026-12-23T10:00' })

		expect(replay.startDeduped).toBe(true)
		expect(replay.id).toBe(first.id)
		expect(
			await db.select().from(sessions).where(eq(sessions.workspaceId, workspaceId)),
		).toHaveLength(1)
	})

	it('a kept start delivered again after the first run ended runs nothing', async () => {
		const first = await start(agentA, task, { prompt: 'first' })
		const key = 'comment:77:a'
		await start(agentA, task, { dedupKey: key, cause: 'mention', commentEventId: 77 })
		const firstItem = await itemOfSession(first.id)
		await run(first.id)
		await settleSession(first.id, COMPLETE, deps)
		expect(await followUpsOf(firstItem.id)).toHaveLength(1)

		const redelivered = await start(agentA, task, {
			dedupKey: key,
			cause: 'mention',
			commentEventId: 77,
		})

		// It reports the run it was kept on and starts no session beside the follow-up.
		expect(redelivered.startDeduped).toBe(true)
		expect(redelivered.id).toBe(first.id)
		expect(
			await db.select().from(sessions).where(eq(sessions.initiatedFromObjectId, task)),
		).toHaveLength(1)
		expect(await followUpsOf(firstItem.id)).toHaveLength(1)
	})

	// The three agents named in the spec's section 6: each is a separate claim, each takes three
	// comments in a row while its run is live, and each ends with exactly one follow-up.
	for (const name of ['Writer', 'SEO Builder', 'Code Reviewer']) {
		it(`${name}: three comments while a run is live give one follow-up, and a redelivery adds nothing`, async () => {
			const agent = await insertActor(db, { type: 'agent', name })
			await ensureWorkspaceMember(db, workspaceId, agent.id)
			const obj = (await insertObject(db, workspaceId, human, { type: 'task', title: name })).id
			const first = await start(agent.id, obj, { prompt: 'first' })
			for (const id of [201, 202, 203]) {
				await start(agent.id, obj, {
					dedupKey: `comment:${id}:${name}`,
					prompt: `c${id}`,
					cause: 'human_comment',
					commentEventId: id,
				})
			}
			const firstItem = await itemOfSession(first.id)
			await run(first.id)
			await settleSession(first.id, COMPLETE, deps)

			const followUps = await followUpsOf(firstItem.id)
			expect(followUps).toHaveLength(1)
			expect((followUps[0].pendingCauses as PendingCause[]).map((c) => c.prompt)).toEqual([
				'c201',
				'c202',
				'c203',
			])

			const again = await start(agent.id, obj, {
				dedupKey: `comment:203:${name}`,
				cause: 'human_comment',
				commentEventId: 203,
			})
			expect(again.startDeduped).toBe(true)
			expect(
				await db.select().from(sessions).where(eq(sessions.initiatedFromObjectId, obj)),
			).toHaveLength(1)
			expect(await followUpsOf(firstItem.id)).toHaveLength(1)
		})
	}

	it('a close with nothing kept makes no follow-up', async () => {
		const first = await start(agentA, task)
		await run(first.id)
		await settleSession(first.id, COMPLETE, deps)

		const item = await itemOfSession(first.id)
		expect(item.state).toBe('done')
		expect(await followUpsOf(item.id)).toEqual([])
	})

	it('a start arriving as the run settles is never lost', async () => {
		for (let round = 0; round < 6; round++) {
			const obj = (await insertObject(db, workspaceId, human, { type: 'task', title: `r${round}` }))
				.id
			const first = await start(agentA, obj, { prompt: 'first' })
			await run(first.id)
			const firstItem = await itemOfSession(first.id)

			const [, second] = await Promise.all([
				settleSession(first.id, COMPLETE, deps),
				start(agentA, obj, { prompt: 'late', cause: 'mention' }),
			])

			const followUps = await followUpsOf(firstItem.id)
			if (second.startDeduped) {
				// Kept before the close: exactly one follow-up carries it.
				expect(followUps).toHaveLength(1)
				expect((followUps[0].pendingCauses as PendingCause[]).map((c) => c.prompt)).toEqual([
					'late',
				])
			} else {
				// The close won: the late start ran as a normal session and no follow-up is owed.
				expect(followUps).toEqual([])
				expect(second.id).not.toBe(first.id)
			}
		}
	})

	it('concurrent starts on one claim leave one session and keep the rest', async () => {
		const results = await Promise.all([
			start(agentA, task),
			start(agentA, task),
			start(agentA, task),
			start(agentA, task),
		])

		expect(new Set(results.map((r) => r.id)).size).toBe(1)
		const item = await itemOfSession(results[0].id)
		expect(item.state).toBe('running')
		expect(item.pendingCauses as PendingCause[]).toHaveLength(3)
	})

	it('a start for a person becomes a blocked record and no session', async () => {
		const person = await insertActor(db, { type: 'human' })
		await ensureWorkspaceMember(db, workspaceId, person.id)

		await expect(start(person.id, task, { prompt: 'for you' })).rejects.toBeInstanceOf(
			HumanAssigneeStartError,
		)

		expect(await db.select().from(sessions).where(eq(sessions.actorId, person.id))).toEqual([])
		const [item] = await db.select().from(workItems).where(eq(workItems.assigneeActorId, person.id))
		expect(item).toMatchObject({
			state: 'blocked',
			blockedOnActorId: person.id,
			blockedReason: 'human_assignee',
		})
		expect(
			await db.select().from(workItemClaims).where(eq(workItemClaims.workItemId, item.id)),
		).toEqual([])
	})

	it('two starts with no object never coalesce', async () => {
		const a = await start(agentA, null)
		const b = await start(agentA, null)

		expect(b.startDeduped).toBeUndefined()
		expect(b.id).not.toBe(a.id)
	})

	it('a follow-up that keeps producing follow-ups stops at the attempt cap', async () => {
		const first = await start(agentA, task)
		await start(agentA, task, { prompt: 'kept' })
		const item = await itemOfSession(first.id)
		await db.update(workItems).set({ attemptCount: 3 }).where(eq(workItems.id, item.id))
		await run(first.id)

		await settleSession(first.id, COMPLETE, deps)

		const followUps = await followUpsOf(item.id)
		expect(followUps).toHaveLength(1)
		expect(followUps[0]).toMatchObject({ state: 'failed' })
		expect(followUps[0].lastOutcome).toMatchObject({ reason_code: 'max_attempts' })
		expect(
			await db.select().from(workItemClaims).where(eq(workItemClaims.workspaceId, workspaceId)),
		).toEqual([])
	})

	describe('dispatching the follow-up', () => {
		it('starts one session that carries every kept prompt and links the follow-up item', async () => {
			const first = await start(agentA, task, { prompt: 'first' })
			await start(agentA, task, { prompt: 'second', cause: 'mention' })
			await start(agentA, task, { prompt: 'third', cause: 'mention' })
			const firstItem = await itemOfSession(first.id)
			await run(first.id)
			await settleSession(first.id, COMPLETE, deps)
			const [followUp] = await followUpsOf(firstItem.id)

			const started = await dispatch(followUp.id)

			expect(started).toBe(true)
			const linked = await db.select().from(sessions).where(eq(sessions.workItemId, followUp.id))
			expect(linked).toHaveLength(1)
			expect(linked[0].actionPrompt).toContain('second')
			expect(linked[0].actionPrompt).toContain('third')
			const after = await itemById(followUp.id)
			expect(after.state).toBe('running')
			expect(after.pendingCauses).toEqual([])
			// A second dispatch of the same item starts nothing.
			expect(await dispatch(followUp.id)).toBe(false)
			expect(
				await db.select().from(sessions).where(eq(sessions.workItemId, followUp.id)),
			).toHaveLength(1)
		})

		it('a start kept on the follow-up while it is queued rides in the same run', async () => {
			const first = await start(agentA, task)
			await start(agentA, task, { prompt: 'kept one' })
			const firstItem = await itemOfSession(first.id)
			await run(first.id)
			await settleSession(first.id, COMPLETE, deps)
			const [followUp] = await followUpsOf(firstItem.id)

			// The run just ended, the follow-up has not started yet: this start is kept on it.
			const gap = await start(agentA, task, { prompt: 'kept two' })
			expect(gap.startDeduped).toBe(true)
			await dispatch(followUp.id)

			const [session] = await db.select().from(sessions).where(eq(sessions.workItemId, followUp.id))
			expect(session.actionPrompt).toContain('kept one')
			expect(session.actionPrompt).toContain('kept two')
		})
	})

	describe('reconcile', () => {
		it('closes a running item whose session is gone and hands its kept starts to a follow-up', async () => {
			const first = await start(agentA, task)
			await start(agentA, task, { prompt: 'kept' })
			const item = await itemOfSession(first.id)
			await db.delete(sessions).where(eq(sessions.id, first.id))
			await db
				.update(workItems)
				.set({ updatedAt: new Date(Date.now() - 3_600_000) })
				.where(eq(workItems.id, item.id))

			expect(await reconcileWorkItems(db)).toBe(1)

			expect((await itemById(item.id)).state).toBe('failed')
			const followUps = await followUpsOf(item.id)
			expect(followUps).toHaveLength(1)
			expect(followUps[0].state).toBe('queued')
		})

		it('leaves a blocked item and a waiting follow-up alone', async () => {
			const person = await insertActor(db, { type: 'human' })
			await ensureWorkspaceMember(db, workspaceId, person.id)
			await start(person.id, task).catch(() => undefined)
			const first = await start(agentA, task)
			await start(agentA, task, { prompt: 'kept' })
			const item = await itemOfSession(first.id)
			await run(first.id)
			await settleSession(first.id, COMPLETE, deps)
			const [followUp] = await followUpsOf(item.id)
			const old = new Date(Date.now() - 3_600_000)
			await db
				.update(workItems)
				.set({ updatedAt: old })
				.where(eq(workItems.workspaceId, workspaceId))

			expect(await reconcileWorkItems(db)).toBe(0)

			expect((await itemById(followUp.id)).state).toBe('queued')
			const blocked = await db
				.select()
				.from(workItems)
				.where(and(eq(workItems.workspaceId, workspaceId), eq(workItems.state, 'blocked')))
			expect(blocked).toHaveLength(1)
		})
	})

	describe('switching on', () => {
		it('gives a session that is already live one record so its claim holds', async () => {
			await setMode('off')
			const live = await start(agentA, task)
			expect(live.workItemId).toBeNull()
			await setMode('enforce')

			const linked = await backfillLiveSessions(db, workspaceId, 'enforce')
			const kept = await start(agentA, task, { prompt: 'after switch' })

			expect(linked).toBe(1)
			const [row] = await db.select().from(sessions).where(eq(sessions.id, live.id))
			const item = await itemById(row.workItemId as string)
			expect(item).toMatchObject({ cause: 'backfill', state: 'running', mode: 'enforce' })
			expect(kept.startDeduped).toBe(true)
			expect((await itemById(item.id)).pendingCauses as PendingCause[]).toHaveLength(1)
			// Running it twice links nothing more.
			expect(await backfillLiveSessions(db, workspaceId, 'enforce')).toBe(0)
		})
	})

	it('shadow still starts every start and keeps nothing', async () => {
		await setMode('shadow')
		const first = await start(agentA, task)
		const second = await start(agentA, task)

		expect(second.startDeduped).toBe(true)
		expect((await itemOfSession(first.id)).pendingCauses).toEqual([])
		expect(
			await db
				.select()
				.from(workItems)
				.where(and(eq(workItems.workspaceId, workspaceId), inArray(workItems.state, ['queued']))),
		).toEqual([])
	})
})
