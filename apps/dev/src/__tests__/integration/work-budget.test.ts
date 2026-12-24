// The budget of one piece of work across its attempts, against real Postgres: counting sessions
// through their work items, the blocked item that holds the claim, the one decision comment, and
// the rule that only a person's comment lifts the block.

import { events, workItemClaims, workItems, workspaces } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { postComment } from '../../lib/comments'
import { SessionNotAdmittedError, admitSessionStart } from '../../services/self-start-limits'
import {
	BUDGET_ALLOW_LABEL,
	BUDGET_HARD_TOKENS,
	BUDGET_KEEP_LABEL,
	BUDGET_RESET_AFTER_MS,
	BUDGET_SOFT_TOKENS,
	WORK_BUDGET_HIT_EVENT,
} from '../../services/work-budget'
import { reconcileWorkItems } from '../../services/work-service'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => undefined),
}))

describe('work budget', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string
	let taskId: string
	let claimKey: string

	beforeEach(async () => {
		humanId = (await insertActor(db, { type: 'human' })).id
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Budget agent' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
		taskId = (await insertObject(db, workspaceId, humanId, { type: 'task', status: 'in_progress' }))
			.id
		claimKey = `${agentId}:${taskId}`
	})

	const setMode = (mode: 'off' | 'shadow' | 'enforce') =>
		db
			.update(workspaces)
			.set({ settings: { work_judge: mode } })
			.where(eq(workspaces.id, workspaceId))

	// One finished attempt: its own work item on the claim, and a session that spent `tokens`.
	let n = 0
	async function attempt(tokens: number) {
		n++
		const [item] = await db
			.insert(workItems)
			.values({
				workspaceId,
				objectId: taskId,
				assigneeActorId: agentId,
				cause: 'trigger_cron',
				dedupKey: `test:${claimKey}:${n}`,
				claimKey,
				mode: 'shadow',
				state: 'done',
				closedAt: new Date(),
			})
			.returning({ id: workItems.id })
		await insertSession(db, workspaceId, agentId, humanId, {
			status: 'completed',
			config: { start_reason: 'trigger_cron' },
			initiatedFromObjectId: taskId,
			workItemId: item?.id,
			inputTokens: tokens,
		})
	}

	const admit = (now: Date = new Date()) =>
		admitSessionStart(
			db,
			{
				workspaceId,
				actorId: agentId,
				callerKind: 'trigger',
				hasChat: false,
				createdBy: humanId,
				initiatedFromObjectId: taskId,
				triggerType: 'cron',
			},
			{},
			now,
		)

	const hitCount = async (severity: string) => {
		const rows = await db
			.select({ data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, workspaceId),
					eq(events.entityId, taskId),
					eq(events.action, WORK_BUDGET_HIT_EVENT),
				),
			)
		return rows.filter((r) => (r.data as { severity?: string }).severity === severity).length
	}

	const decisionComments = async () => {
		const rows = await db
			.select({ id: events.id, data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, workspaceId),
					eq(events.entityId, taskId),
					eq(events.action, 'commented'),
				),
			)
		return rows.filter((r) => (r.data as { decision?: unknown }).decision)
	}

	const blockedItems = () =>
		db
			.select()
			.from(workItems)
			.where(
				and(
					eq(workItems.workspaceId, workspaceId),
					eq(workItems.claimKey, claimKey),
					eq(workItems.blockedReason, 'budget'),
				),
			)

	it('admits and writes nothing while the work is under the soft line', async () => {
		await setMode('enforce')
		await attempt(1000)
		await admit()
		expect(await hitCount('soft')).toBe(0)
		expect(await blockedItems()).toHaveLength(0)
	})

	it('notes the soft line once and still admits', async () => {
		await setMode('enforce')
		await attempt(BUDGET_SOFT_TOKENS + 1)
		await admit()
		await admit()
		expect(await hitCount('soft')).toBe(1)
		expect(await blockedItems()).toHaveLength(0)
	})

	it('counts tokens across every attempt on the claim, not per run', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS / 2)
		await attempt(BUDGET_HARD_TOKENS / 2)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)
	})

	it('refuses the next start at the hard line, blocks the item and asks once', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS + 1)
		await expect(admit()).rejects.toMatchObject({ refusal: 'budget', decision: 'blocked' })
		await expect(admit()).rejects.toMatchObject({ refusal: 'budget' })

		const blocked = await blockedItems()
		expect(blocked).toHaveLength(1)
		expect(blocked[0]?.state).toBe('blocked')
		const claims = await db
			.select()
			.from(workItemClaims)
			.where(eq(workItemClaims.claimKey, claimKey))
		expect(claims).toHaveLength(1)
		expect(await hitCount('hard')).toBe(1)
		expect(await decisionComments()).toHaveLength(1)
	})

	it('counts and logs but blocks nothing when the judge is off or in shadow', async () => {
		for (const mode of ['off', 'shadow'] as const) {
			await setMode(mode)
			await attempt(BUDGET_HARD_TOKENS + 1)
			await expect(admit()).resolves.toBeDefined()
		}
		expect(await hitCount('hard')).toBe(1)
		expect(await blockedItems()).toHaveLength(0)
		expect(await decisionComments()).toHaveLength(0)
	})

	it('blocks once and asks once when the workspace moves from shadow to enforce after a hard hit', async () => {
		await setMode('shadow')
		await attempt(BUDGET_HARD_TOKENS + 1)
		await expect(admit()).resolves.toBeDefined()
		expect(await hitCount('hard')).toBe(1)
		expect(await blockedItems()).toHaveLength(0)

		await setMode('enforce')
		await expect(admit()).rejects.toMatchObject({ refusal: 'budget' })
		await expect(admit()).rejects.toMatchObject({ refusal: 'budget' })
		expect(await blockedItems()).toHaveLength(1)
		expect(await decisionComments()).toHaveLength(1)

		await postComment(db, {
			workspaceId,
			actorId: humanId,
			entityId: taskId,
			content: 'Go on, one more window',
			mentions: [agentId],
		})
		await expect(admit()).resolves.toBeDefined()
	})

	it('does not stop attempts that are many and cheap', async () => {
		await setMode('enforce')
		for (let i = 0; i < 200; i++) await attempt(1)
		await expect(admit()).resolves.toBeDefined()
		expect(await blockedItems()).toHaveLength(0)
	})

	it('releases a block when the judge is turned off', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS + 1)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		await setMode('off')
		await expect(admit()).resolves.toBeDefined()
		const [item] = await blockedItems()
		expect(item?.state).toBe('cancelled')
		const claims = await db
			.select()
			.from(workItemClaims)
			.where(eq(workItemClaims.claimKey, claimKey))
		expect(claims).toHaveLength(0)
	})

	it('ignores an agent comment and lifts the block on a person comment that mentions the agent', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS + 1)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		await postComment(db, {
			workspaceId,
			actorId: agentId,
			entityId: taskId,
			content: 'Please continue',
			mentions: [agentId],
		})
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		// A person's comment that does not mention the agent changes nothing either.
		await postComment(db, {
			workspaceId,
			actorId: humanId,
			entityId: taskId,
			content: 'Thinking about it',
		})
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		await postComment(db, {
			workspaceId,
			actorId: humanId,
			entityId: taskId,
			content: 'Go on, one more window',
			mentions: [agentId],
		})
		await expect(admit()).resolves.toBeDefined()

		const [item] = await blockedItems()
		expect(item?.state).toBe('cancelled')
		const claims = await db
			.select()
			.from(workItemClaims)
			.where(eq(workItemClaims.claimKey, claimKey))
		expect(claims).toHaveLength(0)
	})

	it('keeps a block when the reconcile job runs on an item with no session', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS + 1)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		await reconcileWorkItems(db, new Date(Date.now() + 10 * 60_000))

		const [item] = await blockedItems()
		expect(item?.state).toBe('blocked')
		await expect(admit()).rejects.toMatchObject({ refusal: 'budget' })
	})

	// A person's tap on one of the card's options: a reply under the card whose text is the label.
	// The tap carries no mention.
	async function answerCard(label: string, mentions?: string[]) {
		const [card] = await decisionComments()
		await postComment(db, {
			workspaceId,
			actorId: humanId,
			entityId: taskId,
			content: label,
			parentEventId: Number(card?.id),
			mentions,
		})
	}

	it('keeps the block when a person picks Leave it stopped, even with a mention', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS + 1)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		await answerCard(BUDGET_KEEP_LABEL)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)
		await answerCard(BUDGET_KEEP_LABEL, [agentId])
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		const [item] = await blockedItems()
		expect(item?.state).toBe('blocked')
		const claims = await db
			.select()
			.from(workItemClaims)
			.where(eq(workItemClaims.claimKey, claimKey))
		expect(claims).toHaveLength(1)
	})

	it('lifts the block when a person picks Allow one more window', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS + 1)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		await answerCard(BUDGET_ALLOW_LABEL)
		await expect(admit()).resolves.toBeDefined()

		const [item] = await blockedItems()
		expect(item?.state).toBe('cancelled')
	})

	it('lifts the block on a mention after a Leave it stopped reply', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS + 1)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		await answerCard(BUDGET_KEEP_LABEL)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)
		await postComment(db, {
			workspaceId,
			actorId: humanId,
			entityId: taskId,
			content: 'Changed my mind, go on',
			mentions: [agentId],
		})
		await expect(admit()).resolves.toBeDefined()
	})

	it('ignores an Allow reply that is not under the budget card', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS + 1)
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)

		await postComment(db, {
			workspaceId,
			actorId: humanId,
			entityId: taskId,
			content: BUDGET_ALLOW_LABEL,
		})
		await expect(admit()).rejects.toBeInstanceOf(SessionNotAdmittedError)
	})

	it('opens the next window by itself once the reset time has passed', async () => {
		await setMode('enforce')
		await attempt(BUDGET_HARD_TOKENS + 1)
		const now = new Date()
		await expect(admit(now)).rejects.toBeInstanceOf(SessionNotAdmittedError)
		const later = new Date(now.getTime() + BUDGET_RESET_AFTER_MS + 60_000)
		await expect(admit(later)).resolves.toBeDefined()
	})
})
