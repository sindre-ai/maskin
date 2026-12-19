import { sessions } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { configureSessionLifecycle, startSession } from '../../services/session-lifecycle'
import { SessionManager } from '../../services/session-manager'
import { loadTasksNamedInComment } from '../../services/trigger-runner'
import {
	ensureWorkspaceMember,
	insertActor,
	insertConversation,
	insertObject,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

// One live session per agent and object, against real Postgres: the guard is a lock plus a
// check-then-insert inside one transaction, which only a real database can show holding.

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

describe('SessionManager.createSession: one live session per agent and object (Integration)', () => {
	let manager: SessionManager
	let workspaceId: string
	let human: string
	let agentA: string
	let agentB: string
	let task: string
	let otherTask: string

	beforeEach(async () => {
		human = getTestActorId()
		const ws = await insertWorkspace(db, human)
		workspaceId = ws.id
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
	})

	function start(
		actorId: string,
		objectId: string | null,
		triggerSource: string,
		extra: Record<string, unknown> = {},
	) {
		return manager.createSession(workspaceId, {
			actorId,
			actionPrompt: triggerSource,
			createdBy: human,
			autoStart: false,
			initiatedFromObjectId: objectId,
			triggerSource,
			...extra,
		})
	}

	async function rowsFor(actorId: string, objectId: string) {
		return db
			.select()
			.from(sessions)
			.where(and(eq(sessions.actorId, actorId), eq(sessions.initiatedFromObjectId, objectId)))
	}

	it('a mention start then a driver-wake start for the same agent and object gives one session', async () => {
		const first = await start(agentA, task, 'comment_fallback')
		const second = await start(agentA, task, 'driver_wake')

		expect(first.startDeduped).toBeUndefined()
		expect(second.startDeduped).toBe(true)
		expect(second.id).toBe(first.id)
		expect(await rowsFor(agentA, task)).toHaveLength(1)
	})

	it('the driver wake first and the mention second gives one session', async () => {
		const first = await start(agentA, task, 'driver_wake')
		const second = await start(agentA, task, 'comment_fallback')

		expect(second.startDeduped).toBe(true)
		expect(second.id).toBe(first.id)
		expect(await rowsFor(agentA, task)).toHaveLength(1)
	})

	it('two starts at the same moment still give one session', async () => {
		const results = await Promise.all([
			start(agentA, task, 'comment_fallback'),
			start(agentA, task, 'driver_wake'),
			start(agentA, task, 'comment_fallback'),
		])

		expect(new Set(results.map((r) => r.id)).size).toBe(1)
		expect(results.filter((r) => r.startDeduped)).toHaveLength(2)
		expect(await rowsFor(agentA, task)).toHaveLength(1)
	})

	it.each(['pending', 'starting', 'queued', 'running'])(
		'a live session in status %s blocks a second start',
		async (status) => {
			const first = await start(agentA, task, 'driver_wake')
			await db.update(sessions).set({ status }).where(eq(sessions.id, first.id))

			const second = await start(agentA, task, 'comment_fallback')

			expect(second.startDeduped).toBe(true)
			expect(second.id).toBe(first.id)
		},
	)

	it('a different agent or a different object still starts', async () => {
		const first = await start(agentA, task, 'driver_wake')
		const otherAgent = await start(agentB, task, 'driver_wake')
		const otherObject = await start(agentA, otherTask, 'driver_wake')
		const noObject = await start(agentA, null, 'cron')
		const noObjectAgain = await start(agentA, null, 'cron')

		for (const s of [otherAgent, otherObject, noObject, noObjectAgain]) {
			expect(s.startDeduped).toBeUndefined()
			expect(s.id).not.toBe(first.id)
		}
		expect(
			new Set([first, otherAgent, otherObject, noObject, noObjectAgain].map((s) => s.id)).size,
		).toBe(5)
	})

	it.each(['completed', 'failed', 'timeout', 'paused'])(
		'a start works once the first session is %s',
		async (status) => {
			const first = await start(agentA, task, 'driver_wake')
			await db.update(sessions).set({ status }).where(eq(sessions.id, first.id))

			const second = await start(agentA, task, 'comment_fallback')

			expect(second.startDeduped).toBeUndefined()
			expect(second.id).not.toBe(first.id)
			expect(await rowsFor(agentA, task)).toHaveLength(2)
		},
	)

	it('chat sessions are unaffected, in both directions', async () => {
		const conversation = await insertConversation(db, workspaceId, human)
		const chatConfig = () => ({
			interactive: true,
			conversation: { conversation_id: conversation.id },
		})

		// A chat session on the object does not block the object's own run.
		const chat = await start(agentA, task, 'chat', { config: chatConfig() })
		const run = await start(agentA, task, 'driver_wake')
		expect(run.startDeduped).toBeUndefined()
		expect(run.id).not.toBe(chat.id)

		// And the object's own run never swallows a chat start for the same agent and object.
		const conversation2 = await insertConversation(db, workspaceId, human)
		const chat2 = await start(agentA, task, 'chat', {
			config: { interactive: true, conversation: { conversation_id: conversation2.id } },
		})
		expect(chat2.startDeduped).toBeUndefined()
		expect(chat2.id).not.toBe(run.id)
	})

	describe('a mention on the parent that names the task, and a wake from the task', () => {
		let bet: string
		let ownedTask: string

		beforeEach(async () => {
			bet = (await insertObject(db, workspaceId, human, { type: 'bet', title: 'parent' })).id
			ownedTask = (
				await insertObject(db, workspaceId, human, {
					type: 'task',
					title: 'write it',
					status: 'todo',
					driver: agentA,
				})
			).id
		})

		const mention = (actorId: string) =>
			start(actorId, bet, 'comment_fallback', {
				config: { covers_object_ids: [ownedTask] },
			})

		it('the mention first and the created-at-todo wake second gives one session', async () => {
			const first = await mention(agentA)
			const second = await start(agentA, ownedTask, 'driver_wake')

			expect(first.startDeduped).toBeUndefined()
			expect(second.startDeduped).toBe(true)
			expect(second.id).toBe(first.id)
			expect(await rowsFor(agentA, ownedTask)).toHaveLength(0)
		})

		it('the wake first and the mention second gives one session', async () => {
			const first = await start(agentA, ownedTask, 'driver_wake')
			const second = await mention(agentA)

			expect(second.startDeduped).toBe(true)
			expect(second.id).toBe(first.id)
			expect(await rowsFor(agentA, bet)).toHaveLength(0)
		})

		it('both starts at the same moment still give one session', async () => {
			const results = await Promise.all([
				mention(agentA),
				start(agentA, ownedTask, 'driver_wake'),
				mention(agentA),
				start(agentA, ownedTask, 'driver_wake'),
			])

			expect(new Set(results.map((r) => r.id)).size).toBe(1)
			expect(results.filter((r) => r.startDeduped)).toHaveLength(3)
		})

		it('a mention session that has ended no longer blocks the wake', async () => {
			const first = await mention(agentA)
			await db.update(sessions).set({ status: 'completed' }).where(eq(sessions.id, first.id))

			const second = await start(agentA, ownedTask, 'driver_wake')

			expect(second.startDeduped).toBeUndefined()
			expect(second.id).not.toBe(first.id)
		})

		it('another agent, or a task the mention did not name, still starts', async () => {
			const first = await mention(agentA)
			const otherAgent = await start(agentB, ownedTask, 'driver_wake')
			const otherTask = await start(agentA, task, 'driver_wake')

			for (const s of [otherAgent, otherTask]) {
				expect(s.startDeduped).toBeUndefined()
				expect(s.id).not.toBe(first.id)
			}
		})

		it("loadTasksNamedInComment keeps only the mentioned agent's own tasks the comment links", async () => {
			const othersTask = (
				await insertObject(db, workspaceId, human, {
					type: 'task',
					title: 'theirs',
					driver: agentB,
				})
			).id
			const content = [
				`Content writer, please take https://maskin.io/${workspaceId}/objects/${ownedTask.toUpperCase()}`,
				`and not https://maskin.io/${workspaceId}/objects/${othersTask}`,
				`or the bet itself ${bet}, or ${task}, or a made-up id 11111111-1111-4111-8111-111111111111`,
			].join('\n')

			const covered = await loadTasksNamedInComment(db, {
				workspaceId,
				agentId: agentA,
				commentObjectId: bet,
				content,
			})

			expect(covered).toEqual([ownedTask])
		})
	})

	it('startSession hands back the live session instead of making a second', async () => {
		configureSessionLifecycle({ db, sessionManager: manager })
		const input = {
			workspaceId,
			actorId: agentA,
			callerKind: 'trigger' as const,
			actionPrompt: 'work the task',
			initiatedFromObjectId: task,
			autoStart: false,
			createdBy: human,
		}

		const first = await startSession({ ...input, triggerSource: 'driver_wake' })
		const second = await startSession({ ...input, triggerSource: 'comment_fallback' })

		expect(second.sessionId).toBe(first.sessionId)
		expect(await rowsFor(agentA, task)).toHaveLength(1)
	})
})
