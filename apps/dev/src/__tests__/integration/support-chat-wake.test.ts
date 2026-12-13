import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { conversationParticipants, messages, workspaceMembers } from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { insertConversationMessage } from '../../services/conversation-messages'
import { configureSessionLifecycle } from '../../services/session-lifecycle'
import type { SessionManager } from '../../services/session-manager'
import { wakeCustomerSuccessForCopy } from '../../services/support-chat-wake'
import {
	CUSTOMER_SUCCESS_NAME,
	type TeamCopy,
	ensureSupportChatPair,
	relaySupportMessage,
} from '../../services/support-relay'
import { insertActor, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { db } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue('sent'),
}))

const { default: conversationsRoutes } = await import('../../routes/conversations')

function makeSessionManager() {
	return {
		createSession: vi.fn().mockResolvedValue({ id: crypto.randomUUID() }),
		findActiveConversationSession: vi.fn().mockResolvedValue(null),
		findConversationSessionAnyActive: vi.fn().mockResolvedValue(null),
		drainPendingConversationTurns: vi.fn().mockResolvedValue(undefined),
		writeInput: vi.fn().mockResolvedValue(undefined),
		markSessionFailedAfterContainerLoss: vi.fn().mockResolvedValue(undefined),
		stopSession: vi.fn().mockResolvedValue(undefined),
	}
}
type TestSessionManager = ReturnType<typeof makeSessionManager>

function appAs(actorId: string, sessionManager: TestSessionManager) {
	configureSessionLifecycle({ db, sessionManager: sessionManager as unknown as SessionManager })
	const app = new OpenAPIHono<{
		Variables: {
			db: Database
			actorId: string
			actorType: string
			notifyBridge: PgNotifyBridge
			sessionManager: SessionManager
		}
	}>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		c.set('notifyBridge', {} as PgNotifyBridge)
		c.set('sessionManager', sessionManager as unknown as SessionManager)
		await next()
	})
	app.route('/api/conversations', conversationsRoutes as never)
	return app
}

async function addMember(workspaceId: string, overrides: Record<string, unknown> = {}) {
	const actor = await insertActor(db, overrides)
	await db.insert(workspaceMembers).values({ workspaceId, actorId: actor.id, role: 'member' })
	return actor
}

/** Our workspace (a founder and Customer Success) and one customer workspace with one person. */
async function world() {
	const founder = await insertActor(db, { name: 'Founder One' })
	const internal = await insertWorkspace(db, founder.id, { name: 'Maskin HQ' })
	const cs = await addMember(internal.id, { type: 'agent', name: CUSTOMER_SUCCESS_NAME })
	const alice = await insertActor(db, { name: 'Alice Customer' })
	const customer = await insertWorkspace(db, alice.id, { name: 'Acme Books' })
	process.env.POSTHOG_TEAM_WORKSPACE_ID = internal.id
	const pair = await ensureSupportChatPair(db, customer.id)
	if (!pair) throw new Error('pair not made')
	return { founder, internal, cs, alice, customer, pair }
}

async function post(
	conversationId: string,
	workspaceId: string,
	actorId: string,
	content: string,
	extra: Record<string, unknown> = {},
) {
	const created = await insertConversationMessage(db, {
		conversationId,
		workspaceId,
		actorId,
		content,
		metadata: null,
		sessionId: null,
		...extra,
	})
	if (!created) throw new Error('message not saved')
	return created
}

async function allMessages(conversationId: string) {
	return db
		.select()
		.from(messages)
		.where(eq(messages.conversationId, conversationId))
		.orderBy(messages.id)
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 200))

beforeEach(() => {
	vi.clearAllMocks()
})

describe('waking Customer Success on a copied customer message', () => {
	it('starts one Customer Success session, for our copy of the chat only', async () => {
		const w = await world()
		const sessionManager = makeSessionManager()
		const res = await appAs(w.alice.id, sessionManager).request(
			jsonRequest(
				'POST',
				`/api/conversations/${w.pair.customerConversationId}/messages`,
				{ content: 'Can you help me with my invoices?' },
				{ 'x-workspace-id': w.customer.id },
			),
		)
		expect(res.status).toBe(201)

		await vi.waitFor(() => expect(sessionManager.createSession).toHaveBeenCalledTimes(1))
		await flush()
		expect(sessionManager.createSession).toHaveBeenCalledTimes(1)

		const call = JSON.stringify(sessionManager.createSession.mock.calls[0])
		// Bound to our copy (which is what the support-chat scope guard reads), never the customer's.
		expect(call).toContain(w.pair.internalConversationId)
		expect(call).not.toContain(w.pair.customerConversationId)
		expect(call).toContain(w.cs.id)
		expect(call).toContain('Can you help me with my invoices?')
		const copy = (await allMessages(w.pair.internalConversationId))[0]
		expect(copy?.actorId).toBe(w.pair.internalRelayActorId)
	})

	it('fires the hook once per fresh customer message and for nothing else', async () => {
		const w = await world()
		const wakes: TeamCopy[] = []
		const onCopiedToTeam = (copy: TeamCopy) => {
			wakes.push(copy)
		}

		// A customer message: once, with the id of the copy in our chat.
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'hello', {
			onCopiedToTeam,
		})
		const ours = await allMessages(w.pair.internalConversationId)
		expect(wakes).toEqual([
			{
				conversationId: w.pair.internalConversationId,
				workspaceId: w.internal.id,
				messageId: ours[0]?.id,
			},
		])

		// A team message and a Customer Success reply cross to the customer, and wake nobody.
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'Welcome', {
			onCopiedToTeam,
		})
		await post(w.pair.internalConversationId, w.internal.id, w.cs.id, 'Happy to help', {
			onCopiedToTeam,
		})
		expect(wakes).toHaveLength(1)

		// A customer message with a file: the "only text crosses" notice and the text copy are the
		// only writes, and only the text copy wakes.
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'see attached', {
			metadata: { attachments: [{ file_id: crypto.randomUUID(), name: 'a.pdf' }] },
			onCopiedToTeam,
		})
		expect(wakes).toHaveLength(2)
	})

	it('does not wake it a second time for a copy that was already made', async () => {
		const w = await world()
		const onCopiedToTeam = vi.fn()
		const sent = await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'once', {
			onCopiedToTeam,
		})
		expect(onCopiedToTeam).toHaveBeenCalledTimes(1)

		await relaySupportMessage(
			db,
			{
				id: sent.id,
				conversationId: w.pair.customerConversationId,
				workspaceId: w.customer.id,
				actorId: w.alice.id,
				content: 'once',
				metadata: null,
				kind: 'message',
				threadRootId: null,
			},
			{ onCopiedToTeam },
		)
		expect(await allMessages(w.pair.internalConversationId)).toHaveLength(1)
		expect(onCopiedToTeam).toHaveBeenCalledTimes(1)
	})

	it('wakes nobody and does not throw when Customer Success has left our copy', async () => {
		const w = await world()
		await db
			.update(conversationParticipants)
			.set({ leftAt: new Date() })
			.where(
				and(
					eq(conversationParticipants.conversationId, w.pair.internalConversationId),
					eq(conversationParticipants.actorId, w.cs.id),
				),
			)
		const sessionManager = makeSessionManager()
		const copy = await post(
			w.pair.customerConversationId,
			w.customer.id,
			w.alice.id,
			'anyone there?',
		).then(async () => (await allMessages(w.pair.internalConversationId))[0])
		const result = await wakeCustomerSuccessForCopy(
			{ db, sessionManager: sessionManager as unknown as SessionManager },
			{
				conversationId: w.pair.internalConversationId,
				workspaceId: w.internal.id,
				messageId: copy?.id ?? 0,
			},
		)
		expect(result).toBe('no_customer_success')
		expect(sessionManager.createSession).not.toHaveBeenCalled()
	})
})
