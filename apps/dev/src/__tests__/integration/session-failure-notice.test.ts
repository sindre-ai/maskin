// A chat session that fails with no retry coming tells the person in the chat, once, and tells the
// workspace owners once per reason per day. A session with no chat posts nothing in any chat.

import { messages, notifications } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { settleSession } from '../../services/session-lifecycle'
import {
	ensureWorkspaceMember,
	insertActor,
	insertConversation,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn(async () => undefined),
}))

const makeDeps = () => ({
	db,
	stopSandbox: async () => 'local' as const,
	pushAgentFiles: async () => 'ok' as const,
})

const NO_LOGIN =
	'No Claude login is connected to this workspace. Connect one in Settings, then try again.'

const noCredentials = {
	kind: 'fail' as const,
	classification: 'dispatch_failure' as const,
	source: 'dispatch-queue' as const,
	failureReason: {
		provider: 'maskin',
		reason_code: 'not_logged_in' as const,
		human_message: NO_LOGIN,
		http_status: null,
		reset_at: null,
		verbatim_output: null,
	},
}

async function setup() {
	const owner = await insertActor(db, { type: 'human' })
	const ownerId = owner?.id as string
	const workspaceId = (await insertWorkspace(db, ownerId)).id
	const agent = await insertActor(db, { type: 'agent', name: 'Researcher' })
	const agentId = agent?.id as string
	await ensureWorkspaceMember(db, workspaceId, agentId)
	return { ownerId, workspaceId, agentId }
}

const chatMessages = (conversationId: string) =>
	db.select().from(messages).where(eq(messages.conversationId, conversationId))

const ownerCards = (workspaceId: string) =>
	db
		.select()
		.from(notifications)
		.where(
			and(
				eq(notifications.workspaceId, workspaceId),
				sql`${notifications.metadata}->>'cause_key' like 'chat_failed:%'`,
			),
		)

describe('chat session that fails with no retry', () => {
	it('posts the failure into the chat as a failed turn, and not twice for the same session', async () => {
		const { workspaceId, agentId } = await setup()
		const conversation = await insertConversation(db, workspaceId, agentId)
		const session = await insertSession(db, workspaceId, agentId, agentId, {
			status: 'starting',
			conversationId: conversation.id,
		})

		await settleSession(session.id, noCredentials, makeDeps())
		await settleSession(session.id, noCredentials, makeDeps())

		const posted = await chatMessages(conversation.id)
		expect(posted).toHaveLength(1)
		expect(posted[0].actorId).toBe(agentId)
		expect(posted[0].content).toContain('did not answer')
		expect(posted[0].content).toContain(NO_LOGIN)
		expect(posted[0].metadata).toMatchObject({
			source: 'final_output',
			final_output: { is_error: true },
		})
	})

	it('posts nothing in a chat when the session has no chat', async () => {
		const { workspaceId, agentId } = await setup()
		const conversation = await insertConversation(db, workspaceId, agentId)
		const session = await insertSession(db, workspaceId, agentId, agentId, { status: 'starting' })

		await settleSession(session.id, noCredentials, makeDeps())

		expect(await chatMessages(conversation.id)).toHaveLength(0)
		expect(await ownerCards(workspaceId)).toHaveLength(0)
	})

	it('posts nothing when MASKIN_CHAT_FAILURE_NOTICE is off', async () => {
		const { workspaceId, agentId } = await setup()
		const conversation = await insertConversation(db, workspaceId, agentId)
		const session = await insertSession(db, workspaceId, agentId, agentId, {
			status: 'starting',
			conversationId: conversation.id,
		})

		vi.stubEnv('MASKIN_CHAT_FAILURE_NOTICE', 'off')
		try {
			await settleSession(session.id, noCredentials, makeDeps())
		} finally {
			vi.unstubAllEnvs()
		}

		expect(await chatMessages(conversation.id)).toHaveLength(0)
		expect(await ownerCards(workspaceId)).toHaveLength(0)
	})

	it('leaves the retry note alone when a retry is scheduled', async () => {
		const { workspaceId, agentId } = await setup()
		const conversation = await insertConversation(db, workspaceId, agentId)
		const session = await insertSession(db, workspaceId, agentId, agentId, {
			status: 'running',
			conversationId: conversation.id,
		})

		await settleSession(
			session.id,
			{
				kind: 'fail',
				classification: 'credit_exhaustion',
				source: 'sandbox-exit',
				retryAt: new Date(Date.now() + 2 * 60 * 60_000),
			},
			makeDeps(),
		)

		const posted = await chatMessages(conversation.id)
		expect(posted).toHaveLength(1)
		expect(posted[0].kind).toBe('system')
		expect(await ownerCards(workspaceId)).toHaveLength(0)
	})

	it('tells the owners once per workspace and reason per day, and again for another reason', async () => {
		const { ownerId, workspaceId, agentId } = await setup()
		for (let i = 0; i < 2; i++) {
			const conversation = await insertConversation(db, workspaceId, agentId)
			const session = await insertSession(db, workspaceId, agentId, agentId, {
				status: 'starting',
				conversationId: conversation.id,
			})
			await settleSession(session.id, noCredentials, makeDeps())
			// Each chat still hears about its own failure.
			expect(await chatMessages(conversation.id)).toHaveLength(1)
		}

		const cards = await ownerCards(workspaceId)
		expect(cards).toHaveLength(1)
		expect(cards[0]).toMatchObject({ targetActorId: ownerId, status: 'pending' })
		expect(cards[0].content).toContain(NO_LOGIN)

		const conversation = await insertConversation(db, workspaceId, agentId)
		const other = await insertSession(db, workspaceId, agentId, agentId, {
			status: 'starting',
			conversationId: conversation.id,
		})
		await settleSession(
			other.id,
			{
				...noCredentials,
				failureReason: { ...noCredentials.failureReason, reason_code: 'credit_balance_low' },
			},
			makeDeps(),
		)
		expect(await ownerCards(workspaceId)).toHaveLength(2)
	})
})
