// The verdict acts: continue starts the next attempt on the same item inside the budget, a second
// identical continue or the attempt cap asks a person instead, a blocked verdict asks one question
// and a person's reply wakes the same item. Against real Postgres: the claim, the attempt count,
// the blocked state and the one decision comment are DB semantics. Only enforce acts.

import { events, sessions, workItemClaims, workItems, workspaces } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	type SettleDependencies,
	type SettleOutcome,
	configureSessionLifecycle,
	settleSession,
	startSession,
} from '../../services/session-lifecycle'
import { SessionManager } from '../../services/session-manager'
import { BUDGET_HARD_TOKENS } from '../../services/work-budget'
import { WORK_BLOCKED_CARD_TITLE, actOnVerdict, factsSignature } from '../../services/work-continue'
import type { JudgeDecision, PendingJudge } from '../../services/work-judge'
import { HUMAN_BLOCK_REASON, reconcileWorkItems } from '../../services/work-service'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { db } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => undefined),
}))

const storage: StorageProvider = {
	put: async () => {},
	get: async () => Buffer.from(''),
	list: async () => [],
	delete: async () => {},
	exists: async () => false,
	ensureBucket: async () => {},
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
} as SettleOutcome

const NOTE = {
	done: 'Wrote the helper',
	left: 'Wire the button',
	branch: 'feat/task-1-x',
	files: ['a.ts'],
	self_report: 'continue' as const,
	updated_at: '2026-12-24T10:00:00.000Z',
}

describe('the verdict acts (Integration)', () => {
	let manager: SessionManager
	let workspaceId: string
	let human: string
	let agent: string
	let task: string
	let seq = 0

	async function setSettings(patch: Record<string, unknown>) {
		const [ws] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
		await db
			.update(workspaces)
			.set({ settings: { ...(ws.settings as Record<string, unknown>), ...patch } })
			.where(eq(workspaces.id, workspaceId))
	}

	beforeEach(async () => {
		human = (await insertActor(db, { type: 'human' })).id
		workspaceId = (await insertWorkspace(db, human)).id
		agent = (await insertActor(db, { type: 'agent', name: 'Worker' })).id
		await ensureWorkspaceMember(db, workspaceId, agent)
		task = (await insertObject(db, workspaceId, human, { type: 'task', title: 'one' })).id
		manager = new SessionManager(db, storage)
		configureSessionLifecycle({ db, sessionManager: manager })
		// The judge is off while attempts settle, so settling never acts by itself: each test
		// turns it to enforce and hands actOnVerdict the verdict it wants to see.
		await setSettings({ work_items_mode: 'shadow', work_judge: 'off' })
	})

	/** One finished attempt on a new item: a completed session whose item is closed (done). */
	async function finishedAttempt() {
		seq += 1
		const created = await manager.createSession(workspaceId, {
			actorId: agent,
			actionPrompt: 'Drive the task',
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: task,
			workItem: { cause: 'manual', dedupKey: `start:${seq}:${Math.random()}` },
		})
		await db.update(sessions).set({ status: 'running' }).where(eq(sessions.id, created.id))
		await settleSession(created.id, COMPLETE, deps)
		const [row] = await db.select().from(sessions).where(eq(sessions.id, created.id))
		return { sessionId: row.id, workItemId: row.workItemId as string }
	}

	/** Ends the session the continue started, the way a real run would. */
	async function settleLatest(workItemId: string) {
		const [latest] = await db
			.select()
			.from(sessions)
			.where(eq(sessions.workItemId, workItemId))
			.orderBy(sql`${sessions.createdAt} desc`)
			.limit(1)
		await db.update(sessions).set({ status: 'running' }).where(eq(sessions.id, latest.id))
		// Settling hands the real verdict to actOnVerdict. With the judge on, the real judge would
		// start a run of its own before the test's act() call, so it is off while the run settles.
		await setSettings({ work_judge: 'off' })
		try {
			await settleSession(latest.id, COMPLETE, deps)
		} finally {
			await setSettings({ work_judge: 'enforce' })
		}
		return latest.id
	}

	function verdict(
		attempt: { sessionId: string; workItemId: string },
		label: JudgeDecision['label'],
		over: { reason?: JudgeDecision['reason']; progress?: PendingJudge['progress'] } = {},
	) {
		const decision: JudgeDecision = {
			label,
			reason: over.reason ?? 'self_report_agrees',
			source: 'facts',
		}
		const pending: PendingJudge = {
			input: {
				workspaceId,
				sessionId: attempt.sessionId,
				workItemId: attempt.workItemId,
				actorId: agent,
				sessionStartedAt: null,
				status: 'completed',
				finalText: 'Stopped here.',
			},
			facts: {
				sessionStatus: 'completed',
				statusReached: false,
				producedCount: 0,
				selfReport: label === 'blocked' ? 'blocked' : 'continue',
			},
			progress: over.progress === undefined ? NOTE : over.progress,
			decision,
		}
		return { pending, decision }
	}

	const act = (v: ReturnType<typeof verdict>) =>
		actOnVerdict(db, v, { start: (input) => startSession({ ...input, autoStart: false }) })

	const itemOf = async (id: string) =>
		(await db.select().from(workItems).where(eq(workItems.id, id)))[0]
	const sessionsOf = (id: string) => db.select().from(sessions).where(eq(sessions.workItemId, id))
	const cards = async () => {
		const rows = await db
			.select({ data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, workspaceId),
					eq(events.entityId, task),
					eq(events.action, 'commented'),
				),
			)
		return rows.filter((r) => (r.data as { decision?: unknown }).decision)
	}

	describe('continue', () => {
		it('starts the next attempt on the same item, told what was done and what is left', async () => {
			const first = await finishedAttempt()
			await db.update(workItems).set({ progress: NOTE }).where(eq(workItems.id, first.workItemId))
			await setSettings({ work_judge: 'enforce' })

			await act(verdict(first, 'continue'))

			const all = await sessionsOf(first.workItemId)
			expect(all).toHaveLength(2)
			const next = all.find((s) => s.id !== first.sessionId)
			expect(next).toMatchObject({ attempt: 2 })
			expect(next?.actionPrompt).toContain('Done so far: Wrote the helper')
			expect(next?.actionPrompt).toContain('Still left: Wire the button')
			expect(next?.actionPrompt.endsWith('Drive the task')).toBe(true)
			expect((next?.config as { start_reason?: string }).start_reason).toBe('continue')
			expect(next?.sourceSessionId).toBe(first.sessionId)
			expect(await itemOf(first.workItemId)).toMatchObject({
				state: 'running',
				cause: 'continue',
				attemptCount: 2,
				closedAt: null,
			})
			expect(
				await db.select().from(workItems).where(eq(workItems.workspaceId, workspaceId)),
			).toHaveLength(1)
			const claims = await db
				.select()
				.from(workItemClaims)
				.where(eq(workItemClaims.workItemId, first.workItemId))
			expect(claims.map((c) => c.claimKey)).toEqual([`${agent}:${task}`])
		})

		it('stops at the budget: no run starts and the work is blocked on the budget, not a person', async () => {
			const first = await finishedAttempt()
			await db
				.update(sessions)
				.set({ inputTokens: BUDGET_HARD_TOKENS })
				.where(eq(sessions.id, first.sessionId))
			await setSettings({ work_judge: 'enforce' })

			await act(verdict(first, 'continue'))

			expect(await sessionsOf(first.workItemId)).toHaveLength(1)
			expect(await itemOf(first.workItemId)).toMatchObject({ state: 'done' })
			const budgetBlock = await db
				.select()
				.from(workItems)
				.where(and(eq(workItems.workspaceId, workspaceId), eq(workItems.blockedReason, 'budget')))
			expect(budgetBlock).toHaveLength(1)
		})

		it('stops at the attempt cap and asks a person once', async () => {
			const first = await finishedAttempt()
			await db.update(workItems).set({ maxAttempts: 1 }).where(eq(workItems.id, first.workItemId))
			await setSettings({ work_judge: 'enforce' })

			await act(verdict(first, 'continue'))

			expect(await sessionsOf(first.workItemId)).toHaveLength(1)
			const item = await itemOf(first.workItemId)
			expect(item).toMatchObject({ state: 'blocked', blockedReason: HUMAN_BLOCK_REASON })
			expect(item.blockedQuestion).toContain('1 attempts')
			expect(await cards()).toHaveLength(1)
		})

		it('blocks instead of a third run when two continues in a row change nothing', async () => {
			const first = await finishedAttempt()
			await setSettings({ work_judge: 'enforce' })

			await act(verdict(first, 'continue'))
			expect(await sessionsOf(first.workItemId)).toHaveLength(2)

			const secondId = await settleLatest(first.workItemId)
			await act(verdict({ sessionId: secondId, workItemId: first.workItemId }, 'continue'))

			expect(await sessionsOf(first.workItemId)).toHaveLength(2)
			const item = await itemOf(first.workItemId)
			expect(item).toMatchObject({ state: 'blocked', blockedReason: HUMAN_BLOCK_REASON })
			expect(item.blockedQuestion).toContain('changed nothing')
			expect(await cards()).toHaveLength(1)
		})

		it('keeps going when the facts changed between two continues', async () => {
			const first = await finishedAttempt()
			await setSettings({ work_judge: 'enforce' })
			await act(verdict(first, 'continue'))

			const secondId = await settleLatest(first.workItemId)
			await act(
				verdict({ sessionId: secondId, workItemId: first.workItemId }, 'continue', {
					progress: { ...NOTE, done: 'Wired the button', left: 'Write the test' },
				}),
			)

			expect(await sessionsOf(first.workItemId)).toHaveLength(3)
			expect(await itemOf(first.workItemId)).toMatchObject({ state: 'running', attemptCount: 3 })
		})

		it('stores the fingerprint of the facts that led to the run', async () => {
			const first = await finishedAttempt()
			await setSettings({ work_judge: 'enforce' })
			const v = verdict(first, 'continue')

			await act(v)

			expect((await itemOf(first.workItemId)).continueSig).toBe(
				factsSignature(v.pending.facts, v.pending.progress),
			)
		})
	})

	describe('human wait and wake', () => {
		it('puts the item in blocked(human) with the question and one decision comment', async () => {
			const first = await finishedAttempt()
			await setSettings({ work_judge: 'enforce' })

			await act(verdict(first, 'blocked'))
			// A second call for the same verdict asks nothing more.
			await act(verdict(first, 'blocked'))

			const item = await itemOf(first.workItemId)
			expect(item).toMatchObject({
				state: 'blocked',
				blockedReason: HUMAN_BLOCK_REASON,
				blockedQuestion: 'Wire the button',
				blockedOnActorId: human,
				blockedOnObjectId: task,
				closedAt: null,
			})
			const claims = await db
				.select()
				.from(workItemClaims)
				.where(eq(workItemClaims.workItemId, first.workItemId))
			expect(claims).toHaveLength(1)
			const asked = await cards()
			expect(asked).toHaveLength(1)
			const data = asked[0].data as { mentions?: string[]; decision?: { title?: string } }
			expect(data.mentions).toEqual([human])
			expect(data.decision?.title).toBe(WORK_BLOCKED_CARD_TITLE)
			expect(await sessionsOf(first.workItemId)).toHaveLength(1)
		})

		it('does not ask a person about a run that a person stopped', async () => {
			const first = await finishedAttempt()
			await setSettings({ work_judge: 'enforce' })

			await act(verdict(first, 'blocked', { reason: 'stopped_by_person' }))

			expect(await itemOf(first.workItemId)).toMatchObject({ state: 'done' })
			expect(await cards()).toHaveLength(0)
		})

		it('is not reconciled away while it waits for a person', async () => {
			const first = await finishedAttempt()
			await setSettings({ work_judge: 'enforce' })
			await act(verdict(first, 'blocked'))
			await db
				.update(workItems)
				.set({ updatedAt: new Date(Date.now() - 60 * 60_000) })
				.where(eq(workItems.id, first.workItemId))

			await reconcileWorkItems(db)

			expect((await itemOf(first.workItemId)).state).toBe('blocked')
		})

		function reply(cause: 'human_comment' | 'mention', n: number) {
			return manager.createSession(workspaceId, {
				actorId: agent,
				actionPrompt: 'A person replied',
				createdBy: human,
				autoStart: false,
				initiatedFromObjectId: task,
				workItem: { cause, dedupKey: `comment:${n}:${agent}`, sourceCommentEventId: n },
			})
		}

		it("wakes the same item on a person's reply and starts one session", async () => {
			const first = await finishedAttempt()
			await setSettings({ work_judge: 'enforce' })
			await act(verdict(first, 'blocked'))

			const woken = await reply('human_comment', 9001)

			const [row] = await db.select().from(sessions).where(eq(sessions.id, woken.id))
			expect(row.workItemId).toBe(first.workItemId)
			expect(row.attempt).toBe(2)
			expect(await itemOf(first.workItemId)).toMatchObject({
				state: 'running',
				attemptCount: 2,
				blockedReason: null,
				blockedQuestion: null,
				closedAt: null,
			})
			expect(
				await db.select().from(workItems).where(eq(workItems.workspaceId, workspaceId)),
			).toHaveLength(1)
			expect(await sessionsOf(first.workItemId)).toHaveLength(2)
		})

		it('does not wake on a reply from another agent', async () => {
			const first = await finishedAttempt()
			await setSettings({ work_judge: 'enforce' })
			await act(verdict(first, 'blocked'))

			await reply('mention', 9002)

			expect(await itemOf(first.workItemId)).toMatchObject({ state: 'blocked' })
		})
	})

	describe('shadow', () => {
		it('starts nothing and asks nobody', async () => {
			const first = await finishedAttempt()
			await setSettings({ work_judge: 'shadow' })

			await act(verdict(first, 'continue'))
			await act(verdict(first, 'blocked'))

			expect(await sessionsOf(first.workItemId)).toHaveLength(1)
			expect(await itemOf(first.workItemId)).toMatchObject({ state: 'done' })
			expect(await cards()).toHaveLength(0)
		})
	})
})
