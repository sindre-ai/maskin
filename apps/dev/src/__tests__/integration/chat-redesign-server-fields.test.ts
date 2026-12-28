import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	conversationParticipants,
	conversations,
	messageThreadReads,
	messages,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { loadChatsWithOpenAsk } from '../../services/chat-attention'
import { findOrCreateDirectChat } from '../../services/direct-chat'
import { insertActor, insertConversation, insertSession, insertWorkspace } from '../factories'
import { db } from './global-setup'

const { default: conversationsRoutes } = await import('../../routes/conversations')

/**
 * Server fields behind the chat redesign: a pinned message, a mute per person, real Unread and
 * Archived counts, a per-chat count of new thread replies, a card answer that posts no message, and
 * a soft delete an admin can restore. Real Postgres, so "no message", "the row stays" and "the pair
 * is free again" are reads of the tables and the unique indexes.
 */

function appAs(actorId: string, sessionManager: unknown = {}) {
	const app = new OpenAPIHono<{
		Variables: { db: Database; actorId: string; actorType: string; sessionManager: unknown }
	}>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		c.set('sessionManager', sessionManager)
		await next()
	})
	app.route('/api/conversations', conversationsRoutes as never)
	return app
}

async function setup() {
	const alice = await insertActor(db, { type: 'human', name: 'Alice' })
	const bob = await insertActor(db, { type: 'human', name: 'Bob' })
	const agent = await insertActor(db, { type: 'agent', name: 'Helper' })
	const workspace = await insertWorkspace(db, alice.id)
	await db.insert(workspaceMembers).values([
		{ workspaceId: workspace.id, actorId: bob.id, role: 'member' },
		{ workspaceId: workspace.id, actorId: agent.id, role: 'member' },
	])
	return { alice, bob, agent, workspace }
}
type World = Awaited<ReturnType<typeof setup>>

async function chat(w: World, who: string[], overrides: Record<string, unknown> = {}) {
	const conversation = await insertConversation(db, w.workspace.id, who[0] as string, overrides)
	await db
		.insert(conversationParticipants)
		.values(who.map((actorId) => ({ conversationId: conversation.id, actorId })))
	return conversation
}

async function say(conversationId: string, actorId: string, extra: Record<string, unknown> = {}) {
	const [row] = await db
		.insert(messages)
		.values({ conversationId, actorId, content: 'hello', ...extra })
		.returning()
	if (!row) throw new Error('message was not inserted')
	await db
		.update(conversations)
		.set({ lastMessageAt: new Date() })
		.where(eq(conversations.id, conversationId))
	return row
}

const call = (
	w: World,
	as: string,
	method: string,
	path: string,
	body?: unknown,
	sessionManager?: unknown,
) =>
	appAs(as, sessionManager).request(`/api/conversations${path}`, {
		method,
		headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': w.workspace.id },
		body: body === undefined ? undefined : JSON.stringify(body),
	})

const json = async <T>(res: Response) => (await res.json()) as T
const countMessages = async (conversationId: string) =>
	(await db.select().from(messages).where(eq(messages.conversationId, conversationId))).length

describe('pinned message', () => {
	it('is shared by everyone in the chat and cleared by unpinning or deleting the message', async () => {
		const w = await setup()
		const c = await chat(w, [w.alice.id, w.bob.id])
		const m = await say(c.id, w.alice.id)

		const set = await call(w, w.bob.id, 'PATCH', `/${c.id}`, { pinned_message_id: m.id })
		expect(set.status).toBe(200)
		const seenByAlice = await json<{ pinnedMessageId: number | null }>(
			await call(w, w.alice.id, 'GET', `/${c.id}`),
		)
		expect(seenByAlice.pinnedMessageId).toBe(m.id)

		// Pinning another replaces the first.
		const m2 = await say(c.id, w.bob.id)
		await call(w, w.alice.id, 'PATCH', `/${c.id}`, { pinned_message_id: m2.id })
		expect(
			(await json<{ pinnedMessageId: number }>(await call(w, w.bob.id, 'GET', `/${c.id}`)))
				.pinnedMessageId,
		).toBe(m2.id)

		// Deleting the pinned message takes the pin with it.
		const del = await call(w, w.bob.id, 'DELETE', `/${c.id}/messages/${m2.id}`)
		expect(del.status).toBe(200)
		expect(
			(await json<{ pinnedMessageId: number | null }>(await call(w, w.alice.id, 'GET', `/${c.id}`)))
				.pinnedMessageId,
		).toBeNull()

		await call(w, w.alice.id, 'PATCH', `/${c.id}`, { pinned_message_id: m.id })
		await call(w, w.alice.id, 'PATCH', `/${c.id}`, { pinned_message_id: null })
		const [row] = await db.select().from(conversations).where(eq(conversations.id, c.id))
		expect(row?.pinnedMessageId).toBeNull()
	})

	it('refuses a message from another chat, a deleted message and a non-member', async () => {
		const w = await setup()
		const c = await chat(w, [w.alice.id])
		const other = await chat(w, [w.alice.id])
		const foreign = await say(other.id, w.alice.id)
		const gone = await say(c.id, w.alice.id, { deletedAt: new Date(), content: '' })

		expect(
			(await call(w, w.alice.id, 'PATCH', `/${c.id}`, { pinned_message_id: foreign.id })).status,
		).toBe(404)
		expect(
			(await call(w, w.alice.id, 'PATCH', `/${c.id}`, { pinned_message_id: gone.id })).status,
		).toBe(404)
		// Bob is not in the chat.
		const live = await say(c.id, w.alice.id)
		expect(
			(await call(w, w.bob.id, 'PATCH', `/${c.id}`, { pinned_message_id: live.id })).status,
		).toBe(404)
	})
})

describe('mute', () => {
	it('is the caller own mark and nobody else sees it', async () => {
		const w = await setup()
		const c = await chat(w, [w.alice.id, w.bob.id])

		const res = await call(w, w.alice.id, 'PATCH', `/${c.id}/me`, { muted: true })
		expect(res.status).toBe(200)
		expect((await json<{ muted: boolean }>(res)).muted).toBe(true)

		const aliceList = await json<{ conversations: { id: string; muted: boolean }[] }>(
			await call(w, w.alice.id, 'GET', ''),
		)
		const bobList = await json<{ conversations: { id: string; muted: boolean }[] }>(
			await call(w, w.bob.id, 'GET', ''),
		)
		expect(aliceList.conversations.find((x) => x.id === c.id)?.muted).toBe(true)
		expect(bobList.conversations.find((x) => x.id === c.id)?.muted).toBe(false)
		expect((await json<{ muted: boolean }>(await call(w, w.bob.id, 'GET', `/${c.id}`))).muted).toBe(
			false,
		)

		const off = await call(w, w.alice.id, 'PATCH', `/${c.id}/me`, { muted: false })
		expect((await json<{ muted: boolean }>(off)).muted).toBe(false)
		const [mine] = await db
			.select()
			.from(conversationParticipants)
			.where(
				and(
					eq(conversationParticipants.conversationId, c.id),
					eq(conversationParticipants.actorId, w.alice.id),
				),
			)
		expect(mine?.mutedAt).toBeNull()
	})
})

describe('counts', () => {
	it('count every chat of the caller, not only a loaded page', async () => {
		const w = await setup()
		// Three chats with news from Bob, one the caller read, one archived, one on Later.
		const unreadChats = [
			await chat(w, [w.alice.id, w.bob.id]),
			await chat(w, [w.alice.id, w.bob.id]),
		]
		const third = await chat(w, [w.alice.id, w.bob.id])
		for (const c of [...unreadChats, third]) await say(c.id, w.bob.id)
		const readChat = await chat(w, [w.alice.id, w.bob.id])
		const read = await say(readChat.id, w.bob.id)
		await db
			.update(conversationParticipants)
			.set({ lastReadMessageId: read.id })
			.where(
				and(
					eq(conversationParticipants.conversationId, readChat.id),
					eq(conversationParticipants.actorId, w.alice.id),
				),
			)
		const archived = await chat(w, [w.alice.id, w.bob.id])
		await say(archived.id, w.bob.id)
		await call(w, w.alice.id, 'PATCH', `/${archived.id}/me`, { archived: true })
		const later = await chat(w, [w.alice.id, w.bob.id])
		await say(later.id, w.bob.id)
		await call(w, w.alice.id, 'PATCH', `/${later.id}/me`, { later: true })

		const counts = await json<{ unread: number; archived: number }>(
			await call(w, w.alice.id, 'GET', '/counts'),
		)
		// Three unread chats; the archived and the Later one are not in the Unread tab.
		expect(counts).toEqual({ unread: 3, archived: 1 })

		// The same answer when the list is read one row at a time.
		const page = await json<{ conversations: unknown[]; has_more: boolean }>(
			await call(w, w.alice.id, 'GET', '?limit=1&unread_only=true'),
		)
		expect(page.conversations).toHaveLength(1)
		expect(page.has_more).toBe(true)

		// A chat that was deleted is no longer counted.
		await call(w, w.alice.id, 'DELETE', `/${third.id}`)
		expect(
			(await json<{ unread: number }>(await call(w, w.alice.id, 'GET', '/counts'))).unread,
		).toBe(2)
	})
})

describe('new thread replies', () => {
	it('count per person per chat and clear when that person opens the thread', async () => {
		const w = await setup()
		const c = await chat(w, [w.alice.id, w.bob.id])
		const root = await say(c.id, w.alice.id)
		await say(c.id, w.bob.id, { threadRootId: root.id })
		await say(c.id, w.bob.id, { threadRootId: root.id })
		// A reply from the caller never counts as new for the caller.
		await say(c.id, w.alice.id, { threadRootId: root.id })

		const rowFor = async (who: string) =>
			(
				await json<{ conversations: { id: string; unread_thread_replies: number }[] }>(
					await call(w, who, 'GET', ''),
				)
			).conversations.find((x) => x.id === c.id)
		expect((await rowFor(w.alice.id))?.unread_thread_replies).toBe(2)
		// Bob has not opened the thread either: Alice's one reply is new to him.
		expect((await rowFor(w.bob.id))?.unread_thread_replies).toBe(1)

		const lastReply = await db.select().from(messages).where(eq(messages.threadRootId, root.id))
		const newest = Math.max(...lastReply.map((r) => r.id))
		const read = await call(w, w.alice.id, 'PUT', `/${c.id}/messages/${root.id}/thread/read`, {
			last_read_message_id: newest,
		})
		expect(read.status).toBe(200)

		expect((await rowFor(w.alice.id))?.unread_thread_replies).toBe(0)
		expect((await rowFor(w.bob.id))?.unread_thread_replies).toBe(1)
		const reads = await db.select().from(messageThreadReads)
		expect(reads.filter((r) => r.actorId === w.alice.id)).toHaveLength(1)
	})

	it('count only threads the person joined: wrote the root, replied, or was mentioned', async () => {
		const w = await setup()
		const carol = await insertActor(db, { type: 'human', name: 'Carol' })
		await db
			.insert(workspaceMembers)
			.values({ workspaceId: w.workspace.id, actorId: carol.id, role: 'member' })
		const c = await chat(w, [w.alice.id, w.bob.id, carol.id])

		// Joined by writing the root: Bob's reply is new to Alice.
		const started = await say(c.id, w.alice.id)
		await say(c.id, w.bob.id, { threadRootId: started.id })
		// Joined by replying: Carol wrote Bob's root, Alice replied, so Carol's later reply is new.
		const repliedIn = await say(c.id, w.bob.id)
		await say(c.id, w.alice.id, { threadRootId: repliedIn.id })
		await say(c.id, carol.id, { threadRootId: repliedIn.id })
		// Joined by being mentioned in a reply: Bob and Carol talk, Alice is named once.
		const mentionedIn = await say(c.id, w.bob.id)
		await say(c.id, carol.id, {
			threadRootId: mentionedIn.id,
			metadata: { mentions: [w.alice.id] },
		})
		await say(c.id, carol.id, { threadRootId: mentionedIn.id })
		// Never joined: two replies between Bob and Carol, Alice is not in it.
		const neverJoined = await say(c.id, w.bob.id)
		await say(c.id, carol.id, { threadRootId: neverJoined.id })
		await say(c.id, w.bob.id, { threadRootId: neverJoined.id })

		const rowFor = async (who: string) =>
			(
				await json<{ conversations: { id: string; unread_thread_replies: number }[] }>(
					await call(w, who, 'GET', ''),
				)
			).conversations.find((x) => x.id === c.id)
		// 1 (started) + 1 (replied in, Carol's reply) + 2 (mentioned in) + 0 (never joined).
		expect((await rowFor(w.alice.id))?.unread_thread_replies).toBe(4)

		const detail = await json<{ unread_thread_replies: number }>(
			await call(w, w.alice.id, 'GET', `/${c.id}`),
		)
		expect(detail.unread_thread_replies).toBe(4)

		// Carol joined three threads (repliedIn, mentionedIn, neverJoined) and not Alice's: Alice's reply
		// and Bob's second reply are new to her, and Alice's thread adds nothing.
		expect((await rowFor(carol.id))?.unread_thread_replies).toBe(2)
	})

	it('list the threads of one chat only', async () => {
		const w = await setup()
		const a = await chat(w, [w.alice.id, w.bob.id])
		const b = await chat(w, [w.alice.id, w.bob.id])
		const ra = await say(a.id, w.alice.id)
		const rb = await say(b.id, w.alice.id)
		await say(a.id, w.bob.id, { threadRootId: ra.id })
		await say(b.id, w.bob.id, { threadRootId: rb.id })

		const all = await json<{ threads: { conversationId: string }[] }>(
			await call(w, w.alice.id, 'GET', '/threads'),
		)
		expect(all.threads.map((t) => t.conversationId).sort()).toEqual([a.id, b.id].sort())
		const one = await json<{ threads: { conversationId: string }[] }>(
			await call(w, w.alice.id, 'GET', `/threads?conversation_id=${a.id}`),
		)
		expect(one.threads.map((t) => t.conversationId)).toEqual([a.id])
		// A chat the caller is not in answers like one that does not exist.
		const solo = await chat(w, [w.alice.id])
		expect((await call(w, w.bob.id, 'GET', `/threads?conversation_id=${solo.id}`)).status).toBe(404)
	})
})

describe('answering a question card', () => {
	async function question(w: World, extra: Record<string, unknown> = {}) {
		const c = await chat(w, [w.alice.id, w.agent.id])
		const session = await insertSession(db, w.workspace.id, w.agent.id, w.alice.id, {
			status: 'running',
			interactive: true,
			conversationId: c.id,
		})
		const card = await say(c.id, w.agent.id, {
			content: 'Which color?',
			metadata: {
				question: {
					session_id: session?.id,
					questions: [
						{
							question: 'Which color?',
							header: 'Color',
							multi_select: false,
							options: [{ label: 'Red' }, { label: 'Blue' }],
						},
					],
					...extra,
				},
			},
		})
		const sessionManager = {
			findConversationSessionAnyActive: vi.fn().mockResolvedValue(session),
			findActiveConversationSession: vi.fn().mockResolvedValue(session),
			drainPendingConversationTurns: vi.fn().mockResolvedValue(undefined),
			writeInput: vi.fn().mockResolvedValue(undefined),
		}
		return { c, card, session, sessionManager }
	}

	it('saves the answer on the card, tells the agent and posts no message', async () => {
		const w = await setup()
		const q = await question(w)
		const before = await countMessages(q.c.id)
		expect((await loadChatsWithOpenAsk(db, w.alice.id, [q.c.id])).has(q.c.id)).toBe(true)

		const res = await call(
			w,
			w.alice.id,
			'POST',
			`/${q.c.id}/messages/${q.card.id}/answer`,
			{ answers: [{ header: 'Color', selected: ['Blue'] }] },
			q.sessionManager,
		)
		expect(res.status).toBe(200)
		const body = await json<{
			delivered: boolean
			question_answered: { by_actor_id: string; answers: unknown[] }
		}>(res)
		expect(body.delivered).toBe(true)
		expect(body.question_answered.by_actor_id).toBe(w.alice.id)

		// Nothing was posted, and the card remembers who picked what.
		expect(await countMessages(q.c.id)).toBe(before)
		const [stored] = await db.select().from(messages).where(eq(messages.id, q.card.id))
		const stamp = (stored?.metadata as { question_answered?: { answers: unknown } })
			.question_answered
		expect(stamp?.answers).toEqual([{ header: 'Color', selected: ['Blue'] }])

		// The agent got the answer as a turn in its own session.
		await vi.waitFor(() => expect(q.sessionManager.writeInput).toHaveBeenCalledTimes(1))
		const turn = q.sessionManager.writeInput.mock.calls[0] as unknown as [
			string,
			{ message: { content: string } },
		]
		expect(turn[0]).toBe(q.session?.id)
		expect(turn[1].message.content).toContain('Color: Blue')

		// The chat no longer waits on the person.
		expect((await loadChatsWithOpenAsk(db, w.alice.id, [q.c.id])).has(q.c.id)).toBe(false)
	})

	it('lets the first answer win, and refuses an option the card did not offer', async () => {
		const w = await setup()
		const q = await question(w)
		const path = `/${q.c.id}/messages/${q.card.id}/answer`

		const bad = await call(
			w,
			w.alice.id,
			'POST',
			path,
			{
				answers: [{ header: 'Color', selected: ['Green'] }],
			},
			q.sessionManager,
		)
		expect(bad.status).toBe(400)
		const two = await call(
			w,
			w.alice.id,
			'POST',
			path,
			{
				answers: [{ header: 'Color', selected: ['Red', 'Blue'] }],
			},
			q.sessionManager,
		)
		expect(two.status).toBe(400)
		expect(q.sessionManager.writeInput).not.toHaveBeenCalled()

		const first = await call(
			w,
			w.alice.id,
			'POST',
			path,
			{
				answers: [{ header: 'Color', selected: ['Red'] }],
			},
			q.sessionManager,
		)
		expect(first.status).toBe(200)
		const second = await call(
			w,
			w.alice.id,
			'POST',
			path,
			{
				answers: [{ header: 'Color', selected: ['Blue'] }],
			},
			q.sessionManager,
		)
		expect(second.status).toBe(409)
		const [stored] = await db.select().from(messages).where(eq(messages.id, q.card.id))
		expect(
			(stored?.metadata as { question_answered: { answers: { selected: string[] }[] } })
				.question_answered.answers[0]?.selected,
		).toEqual(['Red'])
	})

	it('is only for a member, and only for a question', async () => {
		const w = await setup()
		const q = await question(w)
		const answer = { answers: [{ header: 'Color', selected: ['Red'] }] }
		expect(
			(await call(w, w.bob.id, 'POST', `/${q.c.id}/messages/${q.card.id}/answer`, answer)).status,
		).toBe(404)
		const plain = await say(q.c.id, w.agent.id)
		expect(
			(await call(w, w.alice.id, 'POST', `/${q.c.id}/messages/${plain.id}/answer`, answer)).status,
		).toBe(404)
	})
})

describe('deleting a chat', () => {
	it('keeps the row and its messages, hides it everywhere and frees the pair', async () => {
		const w = await setup()
		const dm = await findOrCreateDirectChat(db, {
			workspaceId: w.workspace.id,
			humanId: w.alice.id,
			agentId: w.agent.id,
			title: 'Helper',
			createdBy: w.alice.id,
		})
		await say(dm.id, w.alice.id)

		expect((await call(w, w.alice.id, 'DELETE', `/${dm.id}`)).status).toBe(204)

		// The row and the message stay, marked deleted.
		const [row] = await db.select().from(conversations).where(eq(conversations.id, dm.id))
		expect(row?.deletedAt).not.toBeNull()
		expect(row?.deletedBy).toBe(w.alice.id)
		expect(await countMessages(dm.id)).toBe(1)

		// Hidden from the list, the detail and a second delete.
		const list = await json<{ conversations: { id: string }[] }>(
			await call(w, w.alice.id, 'GET', ''),
		)
		expect(list.conversations.map((x) => x.id)).not.toContain(dm.id)
		expect((await call(w, w.alice.id, 'GET', `/${dm.id}`)).status).toBe(404)
		expect((await call(w, w.alice.id, 'DELETE', `/${dm.id}`)).status).toBe(404)

		// The pair gets a fresh DM instead of being blocked by the deleted one.
		const again = await findOrCreateDirectChat(db, {
			workspaceId: w.workspace.id,
			humanId: w.alice.id,
			agentId: w.agent.id,
			title: 'Helper',
			createdBy: w.alice.id,
		})
		expect(again.created).toBe(true)
		expect(again.id).not.toBe(dm.id)
	})

	it('frees a subject chat the same way', async () => {
		const w = await setup()
		const subjectId = crypto.randomUUID()
		const first = await chat(w, [w.alice.id], { subjectType: 'object', subjectId })
		await call(w, w.alice.id, 'DELETE', `/${first.id}`)
		const second = await chat(w, [w.alice.id], { subjectType: 'object', subjectId })
		expect(second.id).not.toBe(first.id)
	})

	it('with several people, only the creator or an admin deletes for everyone', async () => {
		const w = await setup()
		const c = await chat(w, [w.alice.id, w.bob.id, w.agent.id])

		// Bob did not start it and is not an admin: he leaves instead.
		const refused = await call(w, w.bob.id, 'DELETE', `/${c.id}`)
		expect(refused.status).toBe(403)
		const [stillThere] = await db.select().from(conversations).where(eq(conversations.id, c.id))
		expect(stillThere?.deletedAt).toBeNull()

		// An admin who is in the chat may.
		await db
			.update(workspaceMembers)
			.set({ role: 'admin' })
			.where(
				and(
					eq(workspaceMembers.workspaceId, w.workspace.id),
					eq(workspaceMembers.actorId, w.bob.id),
				),
			)
		expect((await call(w, w.bob.id, 'DELETE', `/${c.id}`)).status).toBe(204)

		// The creator may too.
		const mine = await chat(w, [w.alice.id, w.bob.id])
		expect((await call(w, w.alice.id, 'DELETE', `/${mine.id}`)).status).toBe(204)
	})

	it('lets an admin restore within 30 days, and nobody else', async () => {
		const w = await setup()
		const c = await chat(w, [w.alice.id, w.bob.id])
		await say(c.id, w.alice.id)
		await call(w, w.alice.id, 'DELETE', `/${c.id}`)

		// Bob is a plain member.
		expect((await call(w, w.bob.id, 'POST', `/${c.id}/restore`)).status).toBe(403)
		expect((await call(w, w.bob.id, 'GET', '/deleted')).status).toBe(403)

		// Alice owns the workspace.
		const deleted = await json<{ conversations: { id: string; restorable_until: string }[] }>(
			await call(w, w.alice.id, 'GET', '/deleted'),
		)
		expect(deleted.conversations.map((x) => x.id)).toContain(c.id)
		expect((await call(w, w.alice.id, 'POST', `/${c.id}/restore`)).status).toBe(200)
		expect((await call(w, w.bob.id, 'GET', `/${c.id}`)).status).toBe(200)
		expect(await countMessages(c.id)).toBe(1)
		// Restoring a chat that is not deleted is a not found.
		expect((await call(w, w.alice.id, 'POST', `/${c.id}/restore`)).status).toBe(404)
	})

	it('does not restore after 30 days, or over a chat that took its place', async () => {
		const w = await setup()
		const old = await chat(w, [w.alice.id, w.bob.id])
		await call(w, w.alice.id, 'DELETE', `/${old.id}`)
		await db
			.update(conversations)
			.set({ deletedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
			.where(eq(conversations.id, old.id))
		expect((await call(w, w.alice.id, 'POST', `/${old.id}/restore`)).status).toBe(404)

		const dm = await findOrCreateDirectChat(db, {
			workspaceId: w.workspace.id,
			humanId: w.alice.id,
			agentId: w.agent.id,
			title: 'Helper',
			createdBy: w.alice.id,
		})
		await call(w, w.alice.id, 'DELETE', `/${dm.id}`)
		await findOrCreateDirectChat(db, {
			workspaceId: w.workspace.id,
			humanId: w.alice.id,
			agentId: w.agent.id,
			title: 'Helper',
			createdBy: w.alice.id,
		})
		expect((await call(w, w.alice.id, 'POST', `/${dm.id}/restore`)).status).toBe(409)
	})
})

describe('dismissing or answering by message', () => {
	const dismissal = (questionMessageId: number) => ({
		content: 'I dismissed this question. No answer needed, carry on with your best judgement.',
		metadata: {
			hidden_from_chat: true,
			question_answer: {
				question_message_id: questionMessageId,
				answers: [{ header: 'Color', selected: ['Dismissed'] }],
			},
		},
	})
	const askCard = (conversationId: string, agentId: string, extra: Record<string, unknown> = {}) =>
		say(conversationId, agentId, {
			content: 'Which color?',
			metadata: {
				...extra,
				question: {
					questions: [
						{
							question: 'Which color?',
							header: 'Color',
							multi_select: false,
							options: [{ label: 'Red' }, { label: 'Blue' }],
						},
					],
				},
			},
		})

	it('refuses an id that is not a question in this chat', async () => {
		const w = await setup()
		const c = await chat(w, [w.alice.id, w.agent.id])
		const other = await chat(w, [w.alice.id, w.agent.id])
		const plain = await say(c.id, w.agent.id)
		const elsewhere = await askCard(other.id, w.agent.id)
		const before = await countMessages(c.id)

		for (const id of [plain.id, elsewhere.id, 999_999_999]) {
			const res = await call(w, w.alice.id, 'POST', `/${c.id}/messages`, dismissal(id))
			expect(res.status).toBe(404)
		}
		expect(await countMessages(c.id)).toBe(before)
	})

	it('refuses a question that already has an answer', async () => {
		const w = await setup()
		const c = await chat(w, [w.alice.id, w.agent.id])
		const tapped = await askCard(c.id, w.agent.id, {
			question_answered: {
				by_actor_id: w.alice.id,
				at: new Date().toISOString(),
				answers: [{ header: 'Color', selected: ['Blue'] }],
			},
		})
		const picked = await askCard(c.id, w.agent.id)
		await say(c.id, w.alice.id, {
			metadata: {
				question_answer: {
					question_message_id: picked.id,
					answers: [{ header: 'Color', selected: ['Red'] }],
				},
			},
		})
		const before = await countMessages(c.id)

		for (const id of [tapped.id, picked.id]) {
			const res = await call(w, w.alice.id, 'POST', `/${c.id}/messages`, dismissal(id))
			expect(res.status).toBe(409)
		}
		expect(await countMessages(c.id)).toBe(before)
	})
})
