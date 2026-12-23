// A failed attempt goes again on the item it failed on, with the failure and its progress note in
// front, only when work_judge is at enforce. Against real Postgres: the claim, the attempt count and
// the note read are DB semantics.

import { sessions, workItemClaims, workItems, workspaces } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { planRetry } from '../../services/retry-prompt'
import type { SettleDependencies, SettleOutcome } from '../../services/session-lifecycle'
import { settleSession } from '../../services/session-lifecycle'
import { SessionManager } from '../../services/session-manager'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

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

const FAIL: SettleOutcome = {
	kind: 'fail',
	classification: 'unknown',
	source: 'sandbox-exit',
} as SettleOutcome

const failure = { reasonCode: 'timeout', reasonLine: 'The run hit its time limit.' }

describe('retry on the same claim (Integration)', () => {
	let manager: SessionManager
	let workspaceId: string
	let human: string
	let developer: string
	let researcher: string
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
		human = getTestActorId()
		workspaceId = (await insertWorkspace(db, human)).id
		developer = (await insertActor(db, { type: 'agent', name: 'Developer' })).id
		researcher = (await insertActor(db, { type: 'agent', name: 'Researcher' })).id
		await ensureWorkspaceMember(db, workspaceId, developer)
		await ensureWorkspaceMember(db, workspaceId, researcher)
		task = (await insertObject(db, workspaceId, human, { type: 'task', title: 'one' })).id
		manager = new SessionManager(db, storage)
		await setSettings({ work_items_mode: 'shadow', work_judge: 'enforce' })
	})

	function start(actorId: string, retryOfWorkItemId?: string) {
		seq += 1
		return manager.createSession(workspaceId, {
			actorId,
			actionPrompt: `start ${seq}`,
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: task,
			workItem: {
				cause: 'manual',
				dedupKey: `start:${seq}:${Math.random()}`,
				parentSessionId: retryOfWorkItemId ? 'snapshot-of-the-failed-run' : undefined,
				retryOfWorkItemId,
			},
		})
	}

	async function failed(actorId: string) {
		const first = await start(actorId)
		await db.update(sessions).set({ status: 'running' }).where(eq(sessions.id, first.id))
		await settleSession(first.id, FAIL, deps)
		const [row] = await db.select().from(sessions).where(eq(sessions.id, first.id))
		return row
	}

	const itemOf = async (id: string | null) =>
		(
			await db
				.select()
				.from(workItems)
				.where(eq(workItems.id, id as string))
		)[0]

	it('reopens the failed item: same claim, one more attempt, counted once', async () => {
		const first = await failed(developer)
		const item = await itemOf(first.workItemId)
		expect(item).toMatchObject({ state: 'failed', attemptCount: 1 })

		const retry = await start(developer, first.workItemId as string)

		const [row] = await db.select().from(sessions).where(eq(sessions.id, retry.id))
		expect(row.workItemId).toBe(first.workItemId)
		expect(row.attempt).toBe(2)
		expect(await itemOf(first.workItemId)).toMatchObject({
			state: 'running',
			attemptCount: 2,
			closedAt: null,
		})
		expect(
			await db.select().from(workItems).where(eq(workItems.workspaceId, workspaceId)),
		).toHaveLength(1)
		const claims = await db
			.select()
			.from(workItemClaims)
			.where(eq(workItemClaims.workItemId, first.workItemId as string))
		expect(claims.map((c) => c.claimKey)).toEqual([`${developer}:${task}`])
	})

	it('records a new item when work_judge is not at enforce', async () => {
		const first = await failed(developer)
		await setSettings({ work_judge: 'shadow' })

		const retry = await start(developer, first.workItemId as string)

		const [row] = await db.select().from(sessions).where(eq(sessions.id, retry.id))
		expect(row.workItemId).not.toBe(first.workItemId)
		expect(await itemOf(first.workItemId)).toMatchObject({ state: 'failed', attemptCount: 1 })
	})

	it('records a new item when a live item already holds the claim', async () => {
		const first = await failed(developer)
		const live = await start(developer)
		const liveItem = await itemOf(
			(await db.select().from(sessions).where(eq(sessions.id, live.id)))[0].workItemId,
		)
		expect(liveItem.state).toBe('running')

		const retry = await start(developer, first.workItemId as string)

		expect(retry.startDeduped).toBe(true)
		expect(await itemOf(first.workItemId)).toMatchObject({ state: 'failed', attemptCount: 1 })
	})

	describe('planRetry', () => {
		const plan = (sessionId: string, actorId = developer, coding?: boolean) =>
			planRetry(db, {
				sessionId,
				workspaceId,
				actorId,
				actionPrompt: 'Drive the task',
				failure,
				coding,
			})

		it('leaves the prompt alone and starts a new item with work_judge off', async () => {
			const first = await failed(developer)
			await setSettings({ work_judge: 'off' })
			expect(await plan(first.id)).toEqual({ actionPrompt: 'Drive the task' })
		})

		it('puts the failure and no-note line in front of a coding retry on the same claim', async () => {
			const first = await failed(developer)
			const result = await plan(first.id)
			expect(result.retryOfWorkItemId).toBe(first.workItemId)
			expect(result.actionPrompt).toContain(
				'What went wrong (timeout): The run hit its time limit.',
			)
			expect(result.actionPrompt).toContain('The earlier attempt left no progress note.')
			expect(result.actionPrompt.endsWith('Drive the task')).toBe(true)
		})

		it('carries the progress note the attempt wrote', async () => {
			const first = await failed(developer)
			await db
				.update(workItems)
				.set({
					progress: {
						done: 'Wrote the helper',
						left: 'Wire the button',
						branch: 'feat/task-1-x',
						files: ['a.ts'],
						self_report: 'continue',
						updated_at: new Date().toISOString(),
					},
				})
				.where(eq(workItems.id, first.workItemId as string))
			const { actionPrompt } = await plan(first.id)
			expect(actionPrompt).toContain('Done so far: Wrote the helper')
			expect(actionPrompt).toContain('Still left: Wire the button')
			expect(actionPrompt).toContain('Branch: feat/task-1-x')
		})

		it('leaves another agent without a note exactly as before', async () => {
			const first = await failed(researcher)
			expect(await plan(first.id, researcher)).toEqual({ actionPrompt: 'Drive the task' })
		})

		it('does not go again on the claim when the verdict was done', async () => {
			const first = await failed(developer)
			const item = await itemOf(first.workItemId)
			await db
				.update(workItems)
				.set({ lastOutcome: { ...(item.lastOutcome as object), judge_label: 'done' } as never })
				.where(eq(workItems.id, item.id))
			const result = await plan(first.id)
			expect(result.retryOfWorkItemId).toBeUndefined()
		})
	})
})
