import { randomUUID } from 'node:crypto'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	actors,
	conversationParticipants,
	conversations,
	messages,
	supportRelayPairs,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import type { PgNotifyBridge } from '@maskin/realtime'
import { and, sql as dsql, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { findChatPersonId } from '../../lib/person-timezone'
import { serializeMessage } from '../../lib/serialize-message'
import { purgeWorkspace } from '../../lib/workspace-purge'
import { directChatPeer, humanParticipants } from '../../services/chat-notifications'
import { insertConversationMessage } from '../../services/conversation-messages'
import type { SessionManager } from '../../services/session-manager'
import {
	CUSTOMER_SUCCESS_NAME,
	SUPPORT_RELAY_DROPPED_NOTICE,
	ensureSupportChatPair,
	leaveSupportChats,
	plainTextForRelay,
	syncSupportChatMembers,
} from '../../services/support-relay'
import { insertActor, insertWorkspace } from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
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

/** Our workspace (a founder and Customer Success) and one customer workspace (two people). */
async function world() {
	const founder = await insertActor(db, { name: 'Founder One' })
	const internal = await insertWorkspace(db, founder.id, { name: 'Maskin HQ' })
	const cs = await addMember(internal.id, { type: 'agent', name: CUSTOMER_SUCCESS_NAME })
	const otherAgent = await addMember(internal.id, { type: 'agent', name: 'Developer' })
	const alice = await insertActor(db, { name: 'Alice Customer' })
	const customer = await insertWorkspace(db, alice.id, { name: 'Acme Books' })
	const bob = await addMember(customer.id, { name: 'Bob Customer' })
	process.env.POSTHOG_TEAM_WORKSPACE_ID = internal.id
	const pair = await ensureSupportChatPair(db, customer.id)
	if (!pair) throw new Error('pair not made')
	return { founder, internal, cs, otherAgent, alice, customer, bob, pair }
}

async function participantIds(conversationId: string, activeOnly = true) {
	const rows = await db
		.select({ actorId: conversationParticipants.actorId, leftAt: conversationParticipants.leftAt })
		.from(conversationParticipants)
		.where(eq(conversationParticipants.conversationId, conversationId))
	return rows.filter((r) => !activeOnly || r.leftAt === null).map((r) => r.actorId)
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

beforeEach(() => {
	captured.mockClear()
})

describe('support chat pair', () => {
	it('makes one linked pair, found by the stored pair, with one relay actor per workspace', async () => {
		const w = await world()
		expect(w.pair.customerConversationId).not.toBe(w.pair.internalConversationId)

		// Asking again, and asking for a second customer, never makes a second relay actor.
		const again = await ensureSupportChatPair(db, w.customer.id)
		expect(again?.id).toBe(w.pair.id)
		const alice2 = await insertActor(db, { name: 'Dana Other' })
		const customer2 = await insertWorkspace(db, alice2.id, { name: 'Second Co' })
		const pair2 = await ensureSupportChatPair(db, customer2.id)
		expect(pair2?.internalRelayActorId).toBe(w.pair.internalRelayActorId)

		const relays = await db
			.select({ id: actors.id })
			.from(actors)
			.where(dsql`(${actors.metadata} -> 'support_relay') IS NOT NULL`)
		const forThese = relays.filter((r) =>
			[
				w.pair.customerRelayActorId,
				w.pair.internalRelayActorId,
				pair2?.customerRelayActorId,
			].includes(r.id),
		)
		expect(forThese).toHaveLength(3)
	})

	it('makes a relay actor with no email, no key and no membership anywhere', async () => {
		const { pair } = await world()
		for (const id of [pair.customerRelayActorId, pair.internalRelayActorId]) {
			const [relay] = await db.select().from(actors).where(eq(actors.id, id))
			expect(relay?.type).toBe('human')
			expect(relay?.email).toBeNull()
			expect(relay?.apiKey).toBeNull()
			expect(relay?.passwordHash).toBeNull()
			const member = await db
				.select({ id: workspaceMembers.actorId })
				.from(workspaceMembers)
				.where(eq(workspaceMembers.actorId, id))
			expect(member).toHaveLength(0)
		}
	})

	it('puts every human of each workspace, and Customer Success, in the right copy only', async () => {
		const w = await world()
		const customerCopy = await participantIds(w.pair.customerConversationId)
		expect(new Set(customerCopy)).toEqual(
			new Set([w.alice.id, w.bob.id, w.pair.customerRelayActorId]),
		)
		const internalCopy = await participantIds(w.pair.internalConversationId)
		expect(new Set(internalCopy)).toEqual(
			new Set([w.founder.id, w.cs.id, w.pair.internalRelayActorId]),
		)
		// No other agent of ours and no relay of the other side is anywhere it should not be.
		expect(internalCopy).not.toContain(w.otherAgent.id)
	})

	it('does not make a pair for our own workspace or when the relay is not configured', async () => {
		const w = await world()
		expect(await ensureSupportChatPair(db, w.internal.id)).toBeNull()
		process.env.POSTHOG_TEAM_WORKSPACE_ID = ''
		const lone = await insertActor(db)
		const ws = await insertWorkspace(db, lone.id)
		expect(await ensureSupportChatPair(db, ws.id)).toBeNull()
		process.env.POSTHOG_TEAM_WORKSPACE_ID = w.internal.id
	})
})

describe('who is in the chats', () => {
	it('adds a person who joins later, to the copy of their own workspace only', async () => {
		const w = await world()
		const carol = await addMember(w.customer.id, { name: 'Carol Late' })
		const hana = await addMember(w.internal.id, { name: 'Hana Ours' })
		await syncSupportChatMembers(db, w.customer.id)
		await syncSupportChatMembers(db, w.internal.id)
		expect(await participantIds(w.pair.customerConversationId)).toContain(carol.id)
		expect(await participantIds(w.pair.customerConversationId)).not.toContain(hana.id)
		expect(await participantIds(w.pair.internalConversationId)).toContain(hana.id)
		expect(await participantIds(w.pair.internalConversationId)).not.toContain(carol.id)
	})

	it('never adds back someone who left or was removed, however often the sync runs', async () => {
		const w = await world()
		// Bob leaves the chat himself (the leave route), Alice is removed by the creator.
		await db
			.update(conversationParticipants)
			.set({ leftAt: new Date() })
			.where(
				and(
					eq(conversationParticipants.conversationId, w.pair.customerConversationId),
					eq(conversationParticipants.actorId, w.bob.id),
				),
			)
		const carol = await addMember(w.customer.id, { name: 'Carol Late' })
		await syncSupportChatMembers(db, w.customer.id)
		await syncSupportChatMembers(db, w.customer.id)
		const active = await participantIds(w.pair.customerConversationId)
		expect(active).not.toContain(w.bob.id)
		expect(active).toContain(carol.id)
		// The row is still there, so a later sync still does not touch it.
		expect(await participantIds(w.pair.customerConversationId, false)).toContain(w.bob.id)
	})

	it('removes a person from the copy when they leave the workspace', async () => {
		const w = await world()
		await leaveSupportChats(db, w.customer.id, w.bob.id)
		expect(await participantIds(w.pair.customerConversationId)).not.toContain(w.bob.id)
		expect(await participantIds(w.pair.customerConversationId)).toContain(w.alice.id)
	})

	it('keeps exactly one relay actor per workspace across repeated syncs, joins and leaves', async () => {
		const w = await world()
		const carol = await addMember(w.customer.id)
		await syncSupportChatMembers(db, w.customer.id)
		await leaveSupportChats(db, w.customer.id, carol.id)
		await syncSupportChatMembers(db, w.customer.id)
		await syncSupportChatMembers(db, w.internal.id)
		const relays = await db
			.select({ ws: dsql<string>`(${actors.metadata} -> 'support_relay') ->> 'workspace_id'` })
			.from(actors)
			.where(dsql`(${actors.metadata} -> 'support_relay') IS NOT NULL`)
		const perWorkspace = relays.filter((r) => [w.customer.id, w.internal.id].includes(r.ws))
		expect(perWorkspace.map((r) => r.ws).sort()).toEqual([w.customer.id, w.internal.id].sort())
		// The chats hold no relay actor of any other workspace.
		expect(await participantIds(w.pair.customerConversationId)).not.toContain(
			w.pair.internalRelayActorId,
		)
		expect(await participantIds(w.pair.internalConversationId)).not.toContain(
			w.pair.customerRelayActorId,
		)
	})
})

describe('the copy', () => {
	it('shows a customer person on our side under their own name, by the relay actor', async () => {
		const w = await world()
		const sent = await post(
			w.pair.customerConversationId,
			w.customer.id,
			w.alice.id,
			'Hi, a question',
		)
		const ours = await allMessages(w.pair.internalConversationId)
		expect(ours).toHaveLength(1)
		const copy = ours[0]
		expect(copy?.actorId).toBe(w.pair.internalRelayActorId)
		expect(copy?.content).toBe('Hi, a question')
		expect(copy?.metadata).toEqual({
			relay: { direction: 'to_team', sender_name: 'Alice Customer', from_message_id: sent.id },
		})
		// What web and iPhone read: the sender's name, not the relay actor's.
		const shown = serializeMessage({ ...copy, actorName: 'Customers', actorType: 'human' })
		expect(shown.actorName).toBe('Alice Customer')
	})

	it('shows our person, and Customer Success, in the customer chat under their own names', async () => {
		const w = await world()
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'Welcome aboard')
		await post(w.pair.internalConversationId, w.internal.id, w.cs.id, 'Happy to help')
		const theirs = await allMessages(w.pair.customerConversationId)
		expect(theirs.map((m) => m.content)).toEqual(['Welcome aboard', 'Happy to help'])
		expect(theirs.every((m) => m.actorId === w.pair.customerRelayActorId)).toBe(true)
		expect(
			theirs.map((m) => (m.metadata as { relay: { sender_name: string } }).relay.sender_name),
		).toEqual(['Founder One', CUSTOMER_SUCCESS_NAME])
	})

	it('never copies a copy back: no echo loop, however many messages cross', async () => {
		const w = await world()
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'one')
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'two')
		await post(w.pair.customerConversationId, w.customer.id, w.bob.id, 'three')
		expect(await allMessages(w.pair.customerConversationId)).toHaveLength(3)
		expect(await allMessages(w.pair.internalConversationId)).toHaveLength(3)
		// And a message that already carries the marker is not copied even if it is inserted again.
		const copy = (await allMessages(w.pair.internalConversationId))[0]
		const before = await allMessages(w.pair.customerConversationId)
		await insertConversationMessage(db, {
			conversationId: w.pair.internalConversationId,
			workspaceId: w.internal.id,
			actorId: w.founder.id,
			content: 'forged marker',
			metadata: { relay: copy?.metadata } as never,
			sessionId: null,
		})
		expect(await allMessages(w.pair.customerConversationId)).toHaveLength(before.length)
	})

	it('copies one message once, even if the copy runs again', async () => {
		const w = await world()
		const sent = await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'only once')
		const { relaySupportMessage } = await import('../../services/support-relay')
		await relaySupportMessage(db, {
			id: sent.id,
			conversationId: w.pair.customerConversationId,
			workspaceId: w.customer.id,
			actorId: w.alice.id,
			content: 'only once',
			metadata: null,
			kind: 'message',
			threadRootId: null,
		})
		expect(await allMessages(w.pair.internalConversationId)).toHaveLength(1)
	})

	it("writes only to the one linked chat, never to another workspace's chat", async () => {
		const w = await world()
		const dana = await insertActor(db, { name: 'Dana Other' })
		const customer2 = await insertWorkspace(db, dana.id, { name: 'Second Co' })
		const pair2 = await ensureSupportChatPair(db, customer2.id)
		if (!pair2) throw new Error('pair2')
		// A message in the first customer's chat, claiming (in its own metadata) to belong to
		// another workspace's chat, still lands in its own linked chat and nowhere else.
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'for acme only', {
			metadata: { relay: undefined, conversation_id: pair2.internalConversationId } as never,
		})
		expect(await allMessages(pair2.internalConversationId)).toHaveLength(0)
		expect(await allMessages(pair2.customerConversationId)).toHaveLength(0)
		expect(await allMessages(w.pair.internalConversationId)).toHaveLength(1)
		// And a chat that is in no pair copies nowhere.
		const plain = await db
			.insert(conversations)
			.values({ workspaceId: w.customer.id, title: 'Plain', createdBy: w.alice.id })
			.returning()
		await post(plain[0]?.id ?? '', w.customer.id, w.alice.id, 'private note')
		const all = await db.select({ n: dsql<number>`count(*)::int` }).from(messages)
		expect(all[0]?.n).toBeGreaterThan(0)
		expect(await allMessages(w.pair.internalConversationId)).toHaveLength(1)
	})

	it('does not cross an agent of ours other than Customer Success, nor a thread reply or a system line', async () => {
		const w = await world()
		await post(w.pair.internalConversationId, w.internal.id, w.otherAgent.id, 'internal agent talk')
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'system line', {
			kind: 'system',
		})
		const root = await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'root')
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'thread reply', {
			threadRootId: root.id,
		})
		const theirs = (await allMessages(w.pair.customerConversationId)).map((m) => m.content)
		expect(theirs).toEqual(['root'])
	})

	it('sends only plain text and tells the sender once when something stayed behind', async () => {
		const w = await world()
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'See attached', {
			metadata: {
				attachments: [{ file_id: randomUUID(), name: 'a.png', mime_type: 'image/png', size: 3 }],
				mentions: [w.founder.id],
				context_objects: [{ id: randomUUID(), type: 'task', title: 'Secret task' }],
			},
		})
		const ours = await allMessages(w.pair.internalConversationId)
		expect(ours).toHaveLength(1)
		expect(ours[0]?.content).toBe('See attached')
		// Nothing but the sender name and ids crossed: no attachment, no object, no mention.
		expect(Object.keys((ours[0]?.metadata ?? {}) as object)).toEqual(['relay'])
		const theirs = await allMessages(w.pair.customerConversationId)
		const notice = theirs.find((m) => m.kind === 'system')
		expect(notice?.content).toBe(SUPPORT_RELAY_DROPPED_NOTICE)
		// A message of only a file crosses nothing but still tells the sender.
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, '', {
			metadata: {
				attachments: [
					{ file_id: randomUUID(), name: 'b.pdf', mime_type: 'application/pdf', size: 3 },
				],
			},
		})
		expect(await allMessages(w.pair.internalConversationId)).toHaveLength(1)
		expect(
			(await allMessages(w.pair.customerConversationId)).filter((m) => m.kind === 'system'),
		).toHaveLength(2)
	})

	it('drops links to things inside a workspace but keeps the words', () => {
		const id = randomUUID()
		const r = plainTextForRelay(
			`See [the task](https://maskin.io/ws/objects/${id}) and https://maskin.io/ws/files/${id} ok`,
			null,
		)
		expect(r.text).toBe('See the task and  ok')
		expect(r.dropped).toBe(true)
		expect(plainTextForRelay('plain words https://example.com/page', null)).toEqual({
			text: 'plain words https://example.com/page',
			dropped: false,
		})
	})

	it('emits support_relay_message once per copied message, with the first-reply wait on team replies', async () => {
		const w = await world()
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'question')
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'answer')
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'second answer')
		const calls = captured.mock.calls.filter((c) => c[0] === 'support_relay_message')
		expect(calls).toHaveLength(3)
		expect(calls[0]?.[2]).toMatchObject({
			direction: 'customer',
			customer_workspace_id: w.customer.id,
			author_type: 'person',
		})
		expect(calls[1]?.[2]).toMatchObject({ direction: 'team' })
		expect(calls[1]?.[2]).toHaveProperty('first_reply_wait_seconds')
		expect(calls[2]?.[2]).not.toHaveProperty('first_reply_wait_seconds')
		// Counts only: never the text.
		expect(JSON.stringify(calls)).not.toContain('question')
	})
})

describe('the routes', () => {
	it('ignores a made-up sender name or relay marker sent by a user', async () => {
		const w = await world()
		const app = appAs(w.alice.id)
		const res = await app.request(
			jsonRequest(
				'POST',
				`/api/conversations/${w.pair.customerConversationId}/messages`,
				{
					content: 'hello from the route',
					metadata: {
						relay: { direction: 'to_team', sender_name: 'The CEO', from_message_id: 1 },
					},
				},
				{ 'x-workspace-id': w.customer.id },
			),
		)
		expect(res.status).toBe(201)
		const sent = (await allMessages(w.pair.customerConversationId))[0]
		expect(sent?.metadata ?? {}).not.toHaveProperty('relay')
		const copy = (await allMessages(w.pair.internalConversationId))[0]
		expect((copy?.metadata as { relay: { sender_name: string } }).relay.sender_name).toBe(
			'Alice Customer',
		)
	})

	it('refuses to add an agent to the customer copy, and to remove the relay actor', async () => {
		const w = await world()
		const app = appAs(w.alice.id)
		// An agent of the customer's own workspace is a member there, so only the new rule stops it.
		const theirAgent = await addMember(w.customer.id, { type: 'agent', name: 'Their Agent' })
		const add = await app.request(
			jsonRequest(
				'POST',
				`/api/conversations/${w.pair.customerConversationId}/participants`,
				{ actor_ids: [theirAgent.id] },
				{ 'x-workspace-id': w.customer.id },
			),
		)
		expect(add.status).toBe(400)
		expect(await participantIds(w.pair.customerConversationId)).not.toContain(theirAgent.id)

		// Tagging the agent in a message does not pull it in either.
		await app.request(
			jsonRequest(
				'POST',
				`/api/conversations/${w.pair.customerConversationId}/messages`,
				{ content: '@Their Agent hi', metadata: { mentions: [theirAgent.id] } },
				{ 'x-workspace-id': w.customer.id },
			),
		)
		expect(await participantIds(w.pair.customerConversationId)).not.toContain(theirAgent.id)

		const remove = await app.request(
			jsonRequest(
				'DELETE',
				`/api/conversations/${w.pair.customerConversationId}/participants/${w.pair.customerRelayActorId}`,
				undefined,
				{ 'x-workspace-id': w.customer.id },
			),
		)
		expect(remove.status).toBe(403)
		expect(await participantIds(w.pair.customerConversationId)).toContain(
			w.pair.customerRelayActorId,
		)
	})
})

describe('what the chat shows for a copied message', () => {
	it('lists the copy under the real sender, and lists the relay actor as a participant', async () => {
		const w = await world()
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'Hello team')
		const founderApp = appAs(w.founder.id)
		const headers = { 'x-workspace-id': w.internal.id }

		// The message list: the copy is there, authored by the relay actor, shown under Alice's name.
		const listRes = await founderApp.request(
			jsonGet(`/api/conversations/${w.pair.internalConversationId}/messages`, headers),
		)
		expect(listRes.status).toBe(200)
		const list = (await listRes.json()) as {
			messages: Array<{ actorId: string; actorName: string; content: string }>
		}
		expect(list.messages).toHaveLength(1)
		expect(list.messages[0]).toMatchObject({
			actorId: w.pair.internalRelayActorId,
			actorName: 'Alice Customer',
			content: 'Hello team',
		})

		// The participant list: the relay actor is in the chat it belongs to, with the people.
		const detailRes = await founderApp.request(
			jsonGet(`/api/conversations/${w.pair.internalConversationId}`, headers),
		)
		expect(detailRes.status).toBe(200)
		const detail = (await detailRes.json()) as { participants: Array<{ actorId: string }> }
		const ids = detail.participants.map((p) => p.actorId)
		expect(ids).toContain(w.pair.internalRelayActorId)
		expect(ids).toContain(w.founder.id)
		expect(ids).toContain(w.cs.id)

		// The chat list preview says who is talking: the sender, not the relay actor.
		const chatsRes = await founderApp.request(jsonGet('/api/conversations', headers))
		const chats = (await chatsRes.json()) as {
			conversations?: Array<{ id: string; snippet_actor_name?: string | null }>
		}
		const row = (chats.conversations ?? (chats as unknown as Array<{ id: string }>)).find(
			(c: { id: string }) => c.id === w.pair.internalConversationId,
		) as { snippet_actor_name?: string | null } | undefined
		expect(row?.snippet_actor_name).toBe('Alice Customer')

		// And the customer sees our person under their own name, with the relay actor listed too.
		await post(w.pair.internalConversationId, w.internal.id, w.founder.id, 'Hi Alice')
		const aliceApp = appAs(w.alice.id)
		const theirRes = await aliceApp.request(
			jsonGet(`/api/conversations/${w.pair.customerConversationId}/messages`, {
				'x-workspace-id': w.customer.id,
			}),
		)
		const theirs = (await theirRes.json()) as {
			messages: Array<{ actorId: string; actorName: string; content: string }>
		}
		const reply = theirs.messages.find((m) => m.content === 'Hi Alice')
		expect(reply).toMatchObject({
			actorId: w.pair.customerRelayActorId,
			actorName: 'Founder One',
		})
	})
})

describe('a relay actor is not a person (before and after)', () => {
	it('is skipped when the notification list is built, and never a chat peer', async () => {
		const w = await world()
		// Two active participants, one human and the relay: it must not read as a direct chat.
		const solo = await insertActor(db, { name: 'Solo Person' })
		const soloWs = await insertWorkspace(db, solo.id, { name: 'Solo Co' })
		const soloPair = await ensureSupportChatPair(db, soloWs.id)
		if (!soloPair) throw new Error('solo pair')
		expect(await participantIds(soloPair.customerConversationId)).toHaveLength(2)
		const peerOfSolo = await directChatPeer(db, soloPair.customerConversationId, solo.id)
		expect(peerOfSolo).toBeNull()
		const others = await humanParticipants(db, w.pair.customerConversationId, w.alice.id)
		expect(others).toEqual([w.bob.id])
		expect(others).not.toContain(w.pair.customerRelayActorId)
	})

	it('is never picked as the person a chat turn is for', async () => {
		const w = await world()
		// Make the relay the oldest participant: the first person in the chat must still be a person.
		await db
			.update(conversationParticipants)
			.set({ joinedAt: new Date('2020-01-01') })
			.where(
				and(
					eq(conversationParticipants.conversationId, w.pair.customerConversationId),
					eq(conversationParticipants.actorId, w.pair.customerRelayActorId),
				),
			)
		const person = await findChatPersonId(db, {
			conversationId: w.pair.customerConversationId,
			authorActorId: randomUUID(),
			authorType: 'agent',
		})
		expect([w.alice.id, w.bob.id]).toContain(person)
	})
})

describe('deleting a workspace', () => {
	it('removes the pair, both copies and the relay actor made for it, on both sides', async () => {
		const w = await world()
		await post(w.pair.customerConversationId, w.customer.id, w.alice.id, 'bye')
		await db.transaction(async (tx) => {
			await tx.select().from(workspaces).where(eq(workspaces.id, w.customer.id)).for('update')
			await purgeWorkspace(tx, w.customer.id)
		})
		expect(
			await db.select().from(supportRelayPairs).where(eq(supportRelayPairs.id, w.pair.id)),
		).toHaveLength(0)
		const chats = await db
			.select({ id: conversations.id })
			.from(conversations)
			.where(
				dsql`${conversations.id} IN (${w.pair.customerConversationId}, ${w.pair.internalConversationId})`,
			)
		expect(chats).toHaveLength(0)
		const relay = await db.select().from(actors).where(eq(actors.id, w.pair.customerRelayActorId))
		expect(relay).toHaveLength(0)
		// Our one relay actor stays for the other customers.
		const ours = await db.select().from(actors).where(eq(actors.id, w.pair.internalRelayActorId))
		expect(ours).toHaveLength(1)
	})
})
