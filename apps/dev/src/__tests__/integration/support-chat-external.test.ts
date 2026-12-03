import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	conversationParticipants,
	conversations,
	messages,
	notifications,
	supportRelayPairs,
	workspaceMembers,
} from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { and, sql as dsql, eq, inArray } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { insertConversationMessage } from '../../services/conversation-messages'
import type { SessionManager } from '../../services/session-manager'
import {
	SupportChatEmailScheduler,
	buildSupportChatEmail,
	findDueSupportEmails,
} from '../../services/support-chat-email-scheduler'
import {
	CUSTOMER_SUCCESS_NAME,
	backfillSupportChatPairs,
	ensureSupportChatPair,
} from '../../services/support-relay'
import { insertActor, insertWorkspace } from '../factories'
import { jsonGet } from '../helpers'
import { db } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue('sent'),
}))

const { default: conversationsRoutes } = await import('../../routes/conversations')
const { capturePosthogEvent } = await import('../../lib/analytics/posthog')
const captured = vi.mocked(capturePosthogEvent)

function appAs(actorId: string) {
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
		c.set('sessionManager', {
			stopSession: async () => {},
			createSession: async () => ({}),
		} as unknown as SessionManager)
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

/** Our workspace (a founder, a second Maskin person and Customer Success) and a customer workspace of three. */
async function world() {
	const founder = await insertActor(db, { name: 'Founder One' })
	const internal = await insertWorkspace(db, founder.id, { name: 'Maskin HQ' })
	const second = await addMember(internal.id, { name: 'Second Maskin' })
	const cs = await addMember(internal.id, { type: 'agent', name: CUSTOMER_SUCCESS_NAME })
	const alice = await insertActor(db, { name: 'Alice Customer', email: 'alice@example.test' })
	const customer = await insertWorkspace(db, alice.id, { name: 'Acme Books' })
	const bob = await addMember(customer.id, { name: 'Bob Customer', email: 'bob@example.test' })
	const carol = await addMember(customer.id, {
		name: 'Carol Customer',
		email: 'carol@example.test',
	})
	process.env.POSTHOG_TEAM_WORKSPACE_ID = internal.id
	const pair = await ensureSupportChatPair(db, customer.id)
	if (!pair) throw new Error('pair not made')
	return { founder, second, internal, cs, alice, bob, carol, customer, pair }
}

async function post(
	conversationId: string,
	workspaceId: string,
	actorId: string,
	content: string,
	metadata: Record<string, unknown> | null = null,
) {
	const created = await insertConversationMessage(db, {
		conversationId,
		workspaceId,
		actorId,
		content,
		metadata: metadata as never,
		sessionId: null,
	})
	if (!created) throw new Error('message not saved')
	return created
}

async function pushRows(workspaceId: string) {
	return db.select().from(notifications).where(eq(notifications.workspaceId, workspaceId))
}

beforeEach(() => {
	captured.mockClear()
})

describe('a customer chat names its side and stays out of the way until it has a message', () => {
	it('shows the customer copy at once and our copy only after a message, each marked', async () => {
		const w = await world()
		const customerList = await appAs(w.alice.id).request(
			jsonGet('/api/conversations', { 'x-workspace-id': w.customer.id }),
		)
		const mine = (await customerList.json()).conversations.find(
			(c: { id: string }) => c.id === w.pair.customerConversationId,
		)
		expect(mine.external).toBe('customer')
		expect(mine.title).toBe('Talk to the Maskin team')

		const founderApp = appAs(w.founder.id)
		const before = await founderApp.request(
			jsonGet('/api/conversations', { 'x-workspace-id': w.internal.id }),
		)
		const beforeIds = (await before.json()).conversations.map((c: { id: string }) => c.id)
		expect(beforeIds).not.toContain(w.pair.internalConversationId)

		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'Hello Maskin')
		const after = await founderApp.request(
			jsonGet('/api/conversations', { 'x-workspace-id': w.internal.id }),
		)
		const row = (await after.json()).conversations.find(
			(c: { id: string }) => c.id === w.pair.internalConversationId,
		)
		expect(row.external).toBe('team')
		expect(row.unread_count).toBe(1)
		expect(row.snippet_actor_name).toBe('Alice Customer')

		const onlyExternal = await founderApp.request(
			jsonGet('/api/conversations?external=true', { 'x-workspace-id': w.internal.id }),
		)
		expect((await onlyExternal.json()).conversations).toHaveLength(1)
		const detail = await founderApp.request(
			jsonGet(`/api/conversations/${w.pair.internalConversationId}`, {
				'x-workspace-id': w.internal.id,
			}),
		)
		expect((await detail.json()).external).toBe('team')
	})

	it('marks no other chat', async () => {
		const w = await world()
		const res = await appAs(w.bob.id).request(
			jsonGet('/api/conversations?external=true', { 'x-workspace-id': w.customer.id }),
		)
		const ids = (await res.json()).conversations.map((c: { id: string }) => c.id)
		expect(ids).toEqual([w.pair.customerConversationId])
	})
})

describe('who is pushed', () => {
	it('pushes every customer person, three of them, when a Maskin person writes, and not the sender', async () => {
		const w = await world()
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'We can help with that')
		const rows = (await pushRows(w.customer.id)).filter(
			(r) => (r.metadata as { support_chat?: boolean } | null)?.support_chat === true,
		)
		expect(rows.map((r) => r.targetActorId).sort()).toEqual(
			[w.alice.id, w.bob.id, w.carol.id].sort(),
		)
		for (const r of rows) {
			expect(r.title).toBe('Founder One')
			expect(r.targetActorId).not.toBe(w.pair.customerRelayActorId)
		}
		expect(
			captured.mock.calls.filter(
				([name, , p]) => name === 'support_chat_notified' && p?.channel === 'in_app',
			),
		).toHaveLength(3)
	})

	it('pushes the customer for a Customer Success reply too, under its own name', async () => {
		const w = await world()
		await post(w.pair.internalConversationId, w.internal.id, w.cs.id, 'Happy to help')
		const rows = await pushRows(w.customer.id)
		expect(rows.map((r) => r.title)).toEqual([
			CUSTOMER_SUCCESS_NAME,
			CUSTOMER_SUCCESS_NAME,
			CUSTOMER_SUCCESS_NAME,
		])
	})

	it('does not push our people for a customer message, a lone customer included', async () => {
		const w = await world()
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'Anyone there?')
		expect(await pushRows(w.internal.id)).toHaveLength(0)
		// A customer's own message in a group chat pushes no other customer either.
		expect(await pushRows(w.customer.id)).toHaveLength(0)
	})

	it('keeps Customer Success quiet in our copy unless it @mentions a person', async () => {
		const w = await world()
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'Need a hand')
		const final = { source: 'final_output', final_output: {} }
		await post(w.pair.internalConversationId, w.internal.id, w.cs.id, 'Answered', final)
		expect(await pushRows(w.internal.id)).toHaveLength(0)

		await post(w.pair.internalConversationId, w.internal.id, w.cs.id, 'Needs a person', {
			...final,
			mentions: [w.second.id],
		})
		const rows = await pushRows(w.internal.id)
		expect(rows.map((r) => r.targetActorId)).toEqual([w.second.id])
	})
})

describe('chats for new and existing workspaces', () => {
	it('backfills a workspace that has none, once, and leaves ours alone', async () => {
		const w = await world()
		const dana = await insertActor(db, { name: 'Dana Late' })
		const late = await insertWorkspace(db, dana.id, { name: 'Late Co' })
		const dry = await backfillSupportChatPairs(db, { apply: false, workspaceId: late.id })
		expect(dry).toMatchObject({ missing: 1, made: 0 })
		expect(
			await db
				.select()
				.from(supportRelayPairs)
				.where(eq(supportRelayPairs.customerWorkspaceId, late.id)),
		).toHaveLength(0)

		const run = await backfillSupportChatPairs(db, { apply: true, workspaceId: late.id })
		expect(run).toMatchObject({ missing: 1, made: 1, failed: 0 })
		const again = await backfillSupportChatPairs(db, { apply: true, workspaceId: late.id })
		expect(again.missing).toBe(0)

		const ours = await backfillSupportChatPairs(db, { apply: true, workspaceId: w.internal.id })
		expect(ours.missing).toBe(0)
		const pairs = await db
			.select()
			.from(supportRelayPairs)
			.where(inArray(supportRelayPairs.customerWorkspaceId, [late.id, w.internal.id]))
		expect(pairs.map((p) => p.customerWorkspaceId)).toEqual([late.id])
	})
})

describe('the email after 15 minutes', () => {
	async function age(conversationId: string, minutes: number) {
		await db
			.update(messages)
			.set({ createdAt: dsql`now() - make_interval(mins => ${minutes})` })
			.where(eq(messages.conversationId, conversationId))
		await db
			.update(conversations)
			.set({ lastMessageAt: new Date() })
			.where(eq(conversations.id, conversationId))
	}

	function scheduler(send = vi.fn().mockResolvedValue(true)) {
		return {
			send,
			run: () =>
				new SupportChatEmailScheduler(db, { NODE_ENV: 'test' } as NodeJS.ProcessEnv, send).tick(),
		}
	}

	it('mails each unread customer person once a message is 15 minutes old, not before', async () => {
		const w = await world()
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'Quick question')
		const s = scheduler()
		expect(await s.run()).toBe(0)
		expect(s.send).not.toHaveBeenCalled()

		await age(w.pair.customerConversationId, 16)
		expect(await s.run()).toBe(3)
		const to = s.send.mock.calls.map(([m]) => m.to).sort()
		expect(to).toEqual(['alice@example.test', 'bob@example.test', 'carol@example.test'])
		expect(s.send.mock.calls[0]?.[0].subject).toBe('Founder One from Maskin wrote to you')
		expect(
			captured.mock.calls.filter(
				([name, , p]) => name === 'support_chat_notified' && p?.channel === 'email',
			),
		).toHaveLength(3)
	})

	it('sends one mail per person per chat per hour, and never for something already read', async () => {
		const w = await world()
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'First')
		await age(w.pair.customerConversationId, 20)
		const s = scheduler()
		// Bob has read it.
		const copy = await db
			.select({ id: messages.id })
			.from(messages)
			.where(eq(messages.conversationId, w.pair.customerConversationId))
		await db
			.update(conversationParticipants)
			.set({ lastReadMessageId: copy[0]?.id })
			.where(
				and(
					eq(conversationParticipants.conversationId, w.pair.customerConversationId),
					eq(conversationParticipants.actorId, w.bob.id),
				),
			)
		expect(await s.run()).toBe(2)
		expect(s.send.mock.calls.map(([m]) => m.to)).not.toContain('bob@example.test')

		// A second message, also old enough. Alice and Carol were mailed minutes ago, so the hour cap
		// holds them back; Bob was not mailed (he had read the first one) and is now due.
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'Second')
		await age(w.pair.customerConversationId, 20)
		expect(await s.run()).toBe(1)
		expect(s.send.mock.calls.at(-1)?.[0].to).toBe('bob@example.test')
		// And asking twice at once cannot send twice.
		expect(await findDueSupportEmails(db)).toHaveLength(0)
	})

	it('puts a failed send back so the next tick tries again', async () => {
		const w = await world()
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'Hello')
		await age(w.pair.customerConversationId, 20)
		const s = scheduler(vi.fn().mockRejectedValue(new Error('provider down')))
		expect(await s.run()).toBe(0)
		expect(await findDueSupportEmails(db)).toHaveLength(3)
	})

	it('builds a short mail that links to the chat and keeps the words as sent', () => {
		const mail = buildSupportChatEmail({
			firstName: 'Bob',
			senderName: 'Founder One',
			preview: 'We can help with that',
			chatUrl: 'https://app.example.test/w/chats/c',
		})
		expect(mail.text).toContain('Hey Bob,')
		expect(mail.text).toContain('"We can help with that"')
		expect(mail.text).toContain('https://app.example.test/w/chats/c')
		expect(mail.html).toContain('Open the chat')
	})
})
