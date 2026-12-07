// A chat session that ends on a usage limit gets its "tried again at" note the moment it
// settles, and its answer lands in the same chat once the reset has passed.

import { messages, sessions } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { settleSession } from '../../services/session-lifecycle'
import { SessionRetryScheduler } from '../../services/session-retry-scheduler'
import { insertConversation, insertSession, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { startSessionMock } = vi.hoisted(() => ({
	// Replaced in beforeEach with one that inserts a real row: retried_session_id is a foreign key.
	startSessionMock: vi.fn(async (_input: { conversationId?: string; retryOf?: string }) => ({
		sessionId: '',
		state: 'queued',
		createdAt: new Date(),
	})),
}))

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => undefined),
}))

vi.mock('../../services/session-lifecycle', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/session-lifecycle')>()),
	startSession: startSessionMock,
}))

// db is a live binding set in global-setup beforeAll, so read it when settling, not at import.
const makeDeps = () => ({
	db,
	stopSandbox: async () => 'local' as const,
	pushAgentFiles: async () => 'ok' as const,
})

describe('limit hit in a chat: notice at settle, answer after the reset', () => {
	let workspaceId: string
	let actorId: string

	beforeEach(async () => {
		startSessionMock.mockClear()
		actorId = getTestActorId()
		workspaceId = (await insertWorkspace(db, actorId)).id
		startSessionMock.mockImplementation(async () => {
			const retried = await insertSession(db, workspaceId, actorId, actorId, { status: 'running' })
			return { sessionId: retried.id, state: 'queued', createdAt: new Date() }
		})
	})

	it('posts the note as a system message right away, then reruns into the same conversation', async () => {
		const conversation = await insertConversation(db, workspaceId, actorId)
		const session = await insertSession(db, workspaceId, actorId, actorId, {
			status: 'running',
			conversationId: conversation.id,
		})
		const retryAt = new Date(Date.now() + 2 * 60 * 60_000)

		await settleSession(
			session.id,
			{ kind: 'fail', classification: 'credit_exhaustion', source: 'sandbox-exit', retryAt },
			makeDeps(),
		)

		const posted = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, conversation.id))
		expect(posted).toHaveLength(1)
		expect(posted[0].kind).toBe('system')
		expect(posted[0].content).toContain(retryAt.toISOString().slice(11, 16))
		expect(startSessionMock).not.toHaveBeenCalled()

		// Nothing is rerun before the reset...
		const scheduler = new SessionRetryScheduler(db, {} as NodeJS.ProcessEnv)
		await scheduler.tick(new Date(retryAt.getTime() - 60_000))
		expect(startSessionMock).not.toHaveBeenCalled()

		// ...and once it has passed, the rerun answers in the same chat.
		await scheduler.tick(new Date(retryAt.getTime() + 60_000))
		expect(startSessionMock).toHaveBeenCalledTimes(1)
		const call = startSessionMock.mock.calls[0][0]
		expect(call.conversationId).toBe(conversation.id)
		expect(call.retryOf).toBe(session.id)

		const [row] = await db.select().from(sessions).where(eq(sessions.id, session.id))
		const retried = await startSessionMock.mock.results[0].value
		expect(row.retriedSessionId).toBe(retried.sessionId)
	})

	it('words the note for a start that never ran, not as a usage limit', async () => {
		const conversation = await insertConversation(db, workspaceId, actorId)
		const session = await insertSession(db, workspaceId, actorId, actorId, {
			status: 'running',
			conversationId: conversation.id,
		})

		await settleSession(
			session.id,
			{
				kind: 'fail',
				classification: 'dispatch_failure',
				source: 'dispatch-queue',
				failureReason: {
					provider: 'agent-server',
					reason_code: 'dispatch_failed',
					human_message: 'no agent server accepted it',
					http_status: null,
					reset_at: null,
					verbatim_output: null,
				},
				retryAt: new Date(Date.now() + 10 * 60_000),
			},
			makeDeps(),
		)

		const posted = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, conversation.id))
		expect(posted).toHaveLength(1)
		expect(posted[0].content).toContain('could not be started')
		expect(posted[0].content).not.toContain('usage limit')
	})

	it('words the note for a reaper-closed stalled start, not as a usage limit', async () => {
		const conversation = await insertConversation(db, workspaceId, actorId)
		const session = await insertSession(db, workspaceId, actorId, actorId, {
			status: 'starting',
			conversationId: conversation.id,
		})

		await settleSession(
			session.id,
			{
				kind: 'fail',
				classification: 'startup_stalled',
				source: 'reaper',
				failureReason: {
					provider: 'maskin',
					reason_code: 'startup_stalled',
					human_message: 'the launch stalled before anything ran',
					http_status: null,
					reset_at: null,
					verbatim_output: null,
				},
				retryAt: new Date(Date.now() + 10 * 60_000),
			},
			makeDeps(),
		)

		const posted = await db
			.select()
			.from(messages)
			.where(eq(messages.conversationId, conversation.id))
		expect(posted).toHaveLength(1)
		expect(posted[0].content).toContain('could not be started')
		expect(posted[0].content).not.toContain('usage limit')
	})

	it('posts nothing for a limit hit with no chat', async () => {
		const session = await insertSession(db, workspaceId, actorId, actorId, { status: 'running' })
		await settleSession(
			session.id,
			{
				kind: 'fail',
				classification: 'credit_exhaustion',
				source: 'sandbox-exit',
				retryAt: new Date(Date.now() + 60 * 60_000),
			},
			makeDeps(),
		)
		expect(await db.select().from(messages)).toHaveLength(0)
	})
})
