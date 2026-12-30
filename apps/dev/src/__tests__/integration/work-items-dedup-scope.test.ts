import { sessions, triggers, workItemClaims, workItems, workspaces } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { configureSessionLifecycle } from '../../services/session-lifecycle'
import { SessionManager } from '../../services/session-manager'
import type { PendingCause } from '../../services/work-service'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

// dedup_scope = 'trigger' against real Postgres: two different jobs for one agent on one object
// must run as two sessions with two claims, and a repeat of the same job must still be kept.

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

describe('work items, dedup scope (Integration)', () => {
	let manager: SessionManager
	let workspaceId: string
	let human: string
	let agent: string
	let task: string
	let triggerA: string
	let triggerB: string
	let seq = 0

	async function setMode(mode: string) {
		const [ws] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
		const settings = { ...(ws.settings as Record<string, unknown>), work_items_mode: mode }
		await db.update(workspaces).set({ settings }).where(eq(workspaces.id, workspaceId))
	}

	async function setScope(triggerId: string, scope: string | null) {
		await db.update(triggers).set({ dedupScope: scope }).where(eq(triggers.id, triggerId))
	}

	beforeEach(async () => {
		human = getTestActorId()
		workspaceId = (await insertWorkspace(db, human)).id
		const a = await insertActor(db, { type: 'agent' })
		await ensureWorkspaceMember(db, workspaceId, a.id)
		agent = a.id
		task = (await insertObject(db, workspaceId, human, { type: 'task', title: 'one' })).id
		triggerA = (await insertTrigger(db, workspaceId, human, agent)).id
		triggerB = (await insertTrigger(db, workspaceId, human, agent)).id
		manager = new SessionManager(db, stubStorage())
		vi.spyOn(manager, 'startSession').mockResolvedValue(undefined as never)
		configureSessionLifecycle({ db, sessionManager: manager })
		await setMode('enforce')
	})

	// One event, one transition: the same event id wakes both triggers.
	function fire(triggerId: string | undefined, eventId = 9001) {
		seq += 1
		return manager.createSession(workspaceId, {
			actorId: agent,
			actionPrompt: `start ${seq}`,
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: task,
			triggerId,
			triggerType: triggerId ? 'event' : undefined,
			workItem: {
				cause: triggerId ? 'trigger_event' : 'mention',
				dedupKey: triggerId ? `trigger:${triggerId}:event:${eventId}` : `start:${seq}`,
				triggerId,
				sourceEventId: triggerId ? eventId : undefined,
				callerKind: 'rest',
			},
		})
	}

	async function claimKeysOfWorkspace() {
		const rows = await db
			.select({ claimKey: workItemClaims.claimKey })
			.from(workItemClaims)
			.where(eq(workItemClaims.workspaceId, workspaceId))
		return rows.map((r) => r.claimKey).sort()
	}

	async function sessionsOnTask() {
		return db.select().from(sessions).where(eq(sessions.initiatedFromObjectId, task))
	}

	it('two triggers on scope trigger give two sessions and two claims, nothing kept', async () => {
		await setScope(triggerA, 'trigger')
		await setScope(triggerB, 'trigger')

		const first = await fire(triggerA)
		const second = await fire(triggerB)

		expect(first.startDeduped).toBeUndefined()
		expect(second.startDeduped).toBeUndefined()
		expect(second.id).not.toBe(first.id)
		expect(first.workItemId).not.toBe(second.workItemId)
		expect(await sessionsOnTask()).toHaveLength(2)
		expect(await claimKeysOfWorkspace()).toEqual(
			[`${agent}:${task}:${triggerA}`, `${agent}:${task}:${triggerB}`].sort(),
		)
		const items = await db.select().from(workItems).where(eq(workItems.workspaceId, workspaceId))
		expect(items.map((i) => i.state).sort()).toEqual(['running', 'running'])
		expect(items.every((i) => (i.pendingCauses as PendingCause[]).length === 0)).toBe(true)
	})

	it('two triggers off scope give one session and one kept start', async () => {
		const first = await fire(triggerA)
		const second = await fire(triggerB)

		expect(second.startDeduped).toBe(true)
		expect(second.id).toBe(first.id)
		expect(await sessionsOnTask()).toHaveLength(1)
		expect(await claimKeysOfWorkspace()).toEqual([`${agent}:${task}`])
		const [item] = await db
			.select()
			.from(workItems)
			.where(eq(workItems.id, first.workItemId as string))
		const kept = item.pendingCauses as PendingCause[]
		expect(kept).toHaveLength(1)
		expect(kept[0]?.trigger_id).toBe(triggerB)
	})

	it('a repeat of the same job on scope trigger is still kept, not run beside itself', async () => {
		await setScope(triggerA, 'trigger')
		const first = await fire(triggerA, 9001)
		const again = await fire(triggerA, 9002)

		expect(again.startDeduped).toBe(true)
		expect(again.id).toBe(first.id)
		expect(await sessionsOnTask()).toHaveLength(1)
		expect(await claimKeysOfWorkspace()).toEqual([`${agent}:${task}:${triggerA}`])
	})

	it('a trigger on scope trigger does not run beside a mention or a trigger left on the default', async () => {
		await setScope(triggerA, 'trigger')
		await fire(undefined)
		const withTrigger = await fire(triggerA)
		expect(withTrigger.startDeduped).toBe(true)

		// The other way round: the scoped trigger's live run blocks a default-scope trigger.
		const t2 = (await insertTrigger(db, workspaceId, human, agent)).id
		const task2 = (await insertObject(db, workspaceId, human, { type: 'task', title: 'two' })).id
		await manager.createSession(workspaceId, {
			actorId: agent,
			actionPrompt: 'scoped first',
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: task2,
			triggerId: triggerA,
			triggerType: 'event',
			workItem: {
				cause: 'trigger_event',
				dedupKey: 'k-scoped',
				triggerId: triggerA,
				callerKind: 'rest',
			},
		})
		const plain = await manager.createSession(workspaceId, {
			actorId: agent,
			actionPrompt: 'default second',
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: task2,
			triggerId: t2,
			triggerType: 'event',
			workItem: { cause: 'trigger_event', dedupKey: 'k-plain', triggerId: t2, callerKind: 'rest' },
		})
		expect(plain.startDeduped).toBe(true)
	})

	it('shadow keeps the lock as it was: the second job is still dropped, and the claim key carries the trigger', async () => {
		await setMode('shadow')
		await setScope(triggerA, 'trigger')
		await setScope(triggerB, 'trigger')

		const first = await fire(triggerA)
		const second = await fire(triggerB)

		expect(second.startDeduped).toBe(true)
		expect(second.id).toBe(first.id)
		expect(await claimKeysOfWorkspace()).toEqual([`${agent}:${task}:${triggerA}`])
	})
})
