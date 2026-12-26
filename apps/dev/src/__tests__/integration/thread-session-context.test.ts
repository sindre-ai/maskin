import {
	conversationParticipants,
	conversations,
	files,
	messages,
	sessionLogs,
	workspaceMembers,
} from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import { eq } from 'drizzle-orm'
import { vi } from 'vitest'
import {
	THREAD_SEED_MAX_TOKENS,
	THREAD_SEED_THREAD_REPLIES,
	THREAD_SEED_WINDOW_BEFORE,
	_resetSessionDigests,
	loadSiblingSessionsNote,
	loadThreadSeed,
	recordEditNote,
	recordReplyDigest,
	takeEditNotes,
	takeSessionDigests,
} from '../../services/chat-session-context'
import { deliverTurnToAgent, evaluateAndRespond } from '../../services/conversation-responder'
import { configureSessionLifecycle } from '../../services/session-lifecycle'
import { SessionManager } from '../../services/session-manager'
import {
	insertActor,
	insertConversation,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

// What a thread session knows about the rest of its chat: the seed it starts with, the note on its
// sibling sessions, and the one-line digest of their replies. Real Postgres and a real
// SessionManager; only the container launch is switched off (autoStart false). The old per-chat
// index is dropped for this file's database, the way the bet's index-drop release leaves production.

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

describe('thread session seed, sibling note and digest (Integration)', () => {
	let manager: SessionManager
	let personId: string
	let agentId: string
	let workspaceId: string
	let conversationId: string
	let createSession: ReturnType<typeof vi.spyOn>

	beforeEach(async () => {
		_resetSessionDigests()
		personId = getTestActorId()
		workspaceId = (await insertWorkspace(db, personId)).id
		const agent = await insertActor(db, { type: 'agent' })
		agentId = agent.id
		await db.insert(workspaceMembers).values({ workspaceId, actorId: agentId, role: 'member' })
		const conversation = await insertConversation(db, workspaceId, personId)
		conversationId = conversation.id
		await db.insert(conversationParticipants).values([
			{ conversationId, actorId: personId },
			{ conversationId, actorId: agentId },
		])
		manager = new SessionManager(db, stubStorage())
		const original = manager.createSession.bind(manager)
		createSession = vi
			.spyOn(manager, 'createSession')
			.mockImplementation((ws, params) => original(ws, { ...params, autoStart: false }))
		configureSessionLifecycle({ db, sessionManager: manager })
	})

	afterEach(async () => {
		await manager.stop()
	})

	async function post(actorId: string, content: string, threadRootId?: number) {
		const [row] = await db
			.insert(messages)
			.values({ conversationId, actorId, content, threadRootId: threadRootId ?? null })
			.returning()
		if (!row) throw new Error('failed to insert message')
		return row.id
	}

	const liveChatSession = async (threadRootId: number | null) => {
		const row = await insertSession(db, workspaceId, agentId, personId, {
			status: 'running',
			conversationId,
			interactive: true,
			threadRootId,
		})
		if (!row) throw new Error('failed to insert session')
		return row
	}

	const respond = (messageId: number) =>
		evaluateAndRespond({ db, sessionManager: manager, workspaceId, conversationId, messageId })

	/** The seed prompt of the nth session the responder started. */
	const seedPrompt = (n = 0) => {
		const params = createSession.mock.calls[n]?.[1] as { actionPrompt: string } | undefined
		if (!params) throw new Error('no session was started')
		return params.actionPrompt
	}

	describe('seed', () => {
		const seedOf = (threadRootId: number, excludeMessageId?: number, reservedChars?: number) =>
			loadThreadSeed(db, {
				conversationId,
				workspaceId,
				threadRootId,
				excludeMessageId,
				reservedChars,
			})

		it('is the thread first, then links, then a window of 8 before and 2 after the parent', async () => {
			for (let i = 1; i <= 12; i++) await post(personId, `before ${i}`)
			const rootId = await post(personId, 'root of the old thread')
			for (let i = 1; i <= 25; i++) await post(personId, `after ${i}`)
			await post(personId, 'a thread reply', rootId)
			const replyId = await post(personId, 'the newest thread reply', rootId)

			const seed = await seedOf(rootId, replyId)

			expect(seed.root?.content).toBe('root of the old thread')
			expect(seed.replies.map((m) => m.content)).toEqual(['a thread reply'])
			expect(seed.windowBefore.map((m) => m.content)).toEqual(
				Array.from({ length: THREAD_SEED_WINDOW_BEFORE }, (_, i) => `before ${i + 5}`),
			)
			expect(seed.windowAfter.map((m) => m.content)).toEqual(['after 1', 'after 2'])

			await respond(replyId)

			const prompt = seedPrompt()
			expect(prompt).toContain('before 12')
			expect(prompt).toContain('before 5')
			expect(prompt).not.toContain('before 4')
			expect(prompt).toContain('after 2')
			expect(prompt).not.toContain('after 3')
			// The thread (parent, then replies) comes before the window, which is marked background.
			const parentAt = prompt.indexOf('root of the old thread\n')
			const replyAt = prompt.indexOf('a thread reply')
			const windowAt = prompt.indexOf('before 12')
			expect(prompt).toContain('THE THREAD YOU ARE ANSWERING IN')
			expect(prompt).toContain('background only')
			expect(parentAt).toBeGreaterThan(-1)
			expect(replyAt).toBeGreaterThan(parentAt)
			expect(windowAt).toBeGreaterThan(replyAt)
			// The parent sits between the messages before it and the ones after it.
			expect(prompt.indexOf('[the parent message of your thread sits here]')).toBeGreaterThan(
				windowAt,
			)
			expect(prompt.indexOf('after 1')).toBeGreaterThan(
				prompt.indexOf('[the parent message of your thread sits here]'),
			)
			// The hint names the parent message. The woken message is in the prompt once.
			expect(prompt).toContain('the thread under the message from')
			expect(prompt.match(/the newest thread reply/g)).toHaveLength(1)
		})

		it('answers a reply under the older topic from the older topic (replay of the Graph chat)', async () => {
			// Two topics: the search research first, the playbook bet later. A reply under the older
			// topic's message must get the older topic, whatever the newest topic in the chat is.
			await post(personId, 'earlier chatter about the roadmap')
			const searchId = await post(personId, 'Search research: which engine do we use for Graph?')
			await post(agentId, 'Search research: two engines compared in the doc')
			for (let i = 1; i <= 15; i++) await post(personId, `playbook bet ${i}`)
			const replyId = await post(personId, 'Can you list the tradeoffs?', searchId)

			await respond(replyId)

			const prompt = seedPrompt()
			const hintAt = prompt.indexOf('the thread under the message from')
			expect(hintAt).toBeGreaterThan(-1)
			expect(prompt.slice(hintAt, hintAt + 200)).toContain('Search research')
			const threadAt = prompt.indexOf('THE THREAD YOU ARE ANSWERING IN')
			const parentAt = prompt.indexOf('Search research: which engine', threadAt)
			expect(parentAt).toBeGreaterThan(threadAt)
			// The window follows the older topic, not the newest messages of the chat.
			expect(prompt).toContain('two engines compared in the doc')
			expect(prompt).toContain('playbook bet 1')
			expect(prompt).not.toContain('playbook bet 2')
			expect(prompt).not.toContain('playbook bet 15')
			// The new message is passed once, as the new message.
			expect(prompt.match(/Can you list the tradeoffs\?/g)).toHaveLength(1)
		})

		it('keeps the root out of the window', async () => {
			for (let i = 1; i <= 3; i++) await post(personId, `main ${i}`)
			const rootId = await post(personId, 'the root')
			await post(personId, 'main after')

			const seed = await seedOf(rootId)

			expect(seed.root?.content).toBe('the root')
			expect(seed.windowBefore.map((m) => m.content)).toEqual(['main 1', 'main 2', 'main 3'])
			expect(seed.windowAfter.map((m) => m.content)).toEqual(['main after'])
		})

		it('still resolves a parent that was deleted', async () => {
			await post(personId, 'what led to it')
			const rootId = await post(personId, 'the root')
			await post(personId, 'a reply', rootId)
			await db
				.update(messages)
				.set({ content: '', metadata: null, deletedAt: new Date() })
				.where(eq(messages.id, rootId))

			const seed = await seedOf(rootId)

			expect(seed.root?.content).toBe('(this message was deleted)')
			expect(seed.replies.map((m) => m.content)).toEqual(['a reply'])
			expect(seed.windowBefore.map((m) => m.content)).toEqual(['what led to it'])
		})

		it('lists the chat subject and the links in the parent, replies and window, as title and link', async () => {
			const subject = await insertObject(db, workspaceId, personId, { title: 'Graph feature bet' })
			if (!subject) throw new Error('failed to insert object')
			await db
				.update(conversations)
				.set({ subjectType: 'object', subjectId: subject.id })
				.where(eq(conversations.id, conversationId))
			await post(personId, 'see [Window doc](https://example.test/window)')
			const rootId = await post(
				personId,
				'start from [Parent doc](https://example.test/parent) and [Parent doc again](https://example.test/parent)',
			)
			await post(personId, 'also [Reply doc](https://example.test/reply)', rootId)

			const seed = await seedOf(rootId)

			expect(seed.links[0]).toEqual({
				title: 'Graph feature bet',
				url: expect.stringContaining(`/${workspaceId}/objects/${subject.id}`),
			})
			expect(seed.links.slice(1)).toEqual([
				{ title: 'Parent doc', url: 'https://example.test/parent' },
				{ title: 'Reply doc', url: 'https://example.test/reply' },
				{ title: 'Window doc', url: 'https://example.test/window' },
			])
		})

		it('has no subject link for a chat without a subject', async () => {
			const rootId = await post(personId, 'the root, no links')

			const seed = await seedOf(rootId)

			expect(seed.links).toEqual([])
		})

		it('says how many old replies were left out of a long thread', async () => {
			const rootId = await post(personId, 'the root')
			for (let i = 1; i <= 35; i++) await post(personId, `reply ${i}`, rootId)

			const seed = await seedOf(rootId)

			expect(seed.replies).toHaveLength(THREAD_SEED_THREAD_REPLIES)
			expect(seed.replies[0]?.content).toBe('reply 6')
			expect(seed.replies.at(-1)?.content).toBe('reply 35')
			expect(seed.omittedReplies).toBe(5)

			const replyId = await post(personId, 'the newest reply', rootId)
			await respond(replyId)
			expect(seedPrompt()).toMatch(/\d+ older replies are left out/)
		})

		it('stays under about 4,000 tokens, dropping the oldest replies and the farthest window messages', async () => {
			for (let i = 1; i <= 8; i++) await post(personId, `before ${i} ${'b'.repeat(1900)}`)
			const rootId = await post(personId, `root ${'r'.repeat(1900)}`)
			for (let i = 1; i <= 30; i++) await post(personId, `reply ${i} ${'y'.repeat(1900)}`, rootId)
			await post(personId, `after 1 ${'a'.repeat(1900)}`)

			const seed = await seedOf(rootId)

			expect(seed.approxTokens).toBeLessThanOrEqual(THREAD_SEED_MAX_TOKENS)
			expect(seed.root?.content.startsWith('root ')).toBe(true)
			expect(seed.omittedReplies).toBeGreaterThan(0)
			// The newest replies are the ones kept.
			expect(seed.replies.at(-1)?.content.startsWith('reply 30 ')).toBe(true)
			expect(seed.replies[0]?.content.startsWith('reply 1 ')).toBe(false)
		})

		it('counts the files list against the cap', async () => {
			const rootId = await post(personId, `root ${'r'.repeat(1900)}`)
			for (let i = 1; i <= 10; i++) await post(personId, `reply ${i} ${'y'.repeat(1900)}`, rootId)

			const seed = await seedOf(rootId, undefined, 8000)

			expect(seed.approxTokens).toBeLessThanOrEqual(THREAD_SEED_MAX_TOKENS)
			expect(seed.replies.length).toBeLessThan(10)
		})

		it('cuts a very long message and reports a rough size', async () => {
			const rootId = await post(personId, 'x'.repeat(10_000))

			const seed = await seedOf(rootId)

			expect(seed.root?.content.length).toBeLessThan(2100)
			expect(seed.approxTokens).toBeGreaterThan(0)
			expect(seed.approxTokens).toBeLessThan(700)
		})

		it('does not change the seed of a main-chat session', async () => {
			for (let i = 1; i <= 20; i++) await post(personId, `main ${i}`)
			const id = await post(personId, 'hello agent')

			await respond(id)

			// The responder's own history: the last 15 messages, not the thread seed.
			const prompt = seedPrompt()
			expect(prompt).toContain('main 7')
			expect(prompt).not.toContain('main 6')
			expect(prompt).not.toContain('Your other live sessions')
		})
	})

	describe('sibling note', () => {
		it('tells a new thread session about the main-chat session', async () => {
			const rootId = await post(personId, 'the root')
			const replyId = await post(personId, 'a reply', rootId)
			await liveChatSession(null)

			await respond(replyId)

			expect(seedPrompt()).toContain('Your other live sessions in this chat')
			expect(seedPrompt()).toContain('the main chat')
		})

		it('names the other threads by their root message', async () => {
			const a = await post(personId, 'budget question')
			const b = await post(personId, 'launch plan')
			await post(personId, 'a reply', b)
			await liveChatSession(a)

			const note = await loadSiblingSessionsNote(db, {
				conversationId,
				agentId,
				threadRootId: b,
			})

			expect(note).toContain('the thread "budget question"')
			expect(note).not.toContain('launch plan')
		})

		it('is left out when the agent has no other live session', async () => {
			const rootId = await post(personId, 'the root')
			const replyId = await post(personId, 'a reply', rootId)

			await respond(replyId)

			expect(seedPrompt()).not.toContain('Your other live sessions')
		})
	})

	describe('digest', () => {
		it('goes to the agent’s other live sessions in the chat, not to the one that replied', async () => {
			const rootId = await post(personId, 'budget question')
			const main = await liveChatSession(null)
			const thread = await liveChatSession(rootId)

			await recordReplyDigest(db, {
				conversationId,
				agentId,
				sessionId: thread.id,
				sessionThreadRootId: rootId,
				content: 'The budget is\n 12 000, signed off.',
			})

			const forMain = takeSessionDigests(main.id)
			expect(forMain).toContain('the thread "budget question"')
			expect(forMain).toContain('The budget is 12 000, signed off.')
			expect(takeSessionDigests(thread.id)).toBe('')
			// Taken once: a digest is handed over a single time.
			expect(takeSessionDigests(main.id)).toBe('')
		})

		it('is one line per reply and capped, oldest first out', async () => {
			const rootId = await post(personId, 'the root')
			const main = await liveChatSession(null)
			const thread = await liveChatSession(rootId)

			for (let i = 1; i <= 7; i++) {
				await recordReplyDigest(db, {
					conversationId,
					agentId,
					sessionId: thread.id,
					sessionThreadRootId: rootId,
					content: `reply ${i} ${'y'.repeat(400)}`,
				})
			}

			const digest = takeSessionDigests(main.id)
			const lines = digest.split('\n').filter((l) => l.startsWith('- '))
			expect(lines).toHaveLength(5)
			expect(lines[0]).toContain('reply 3 ')
			expect(lines[4]).toContain('reply 7 ')
			for (const l of lines) expect(l.length).toBeLessThan(220)
		})

		it('is not shared by a session that is not one of the agent’s chat sessions', async () => {
			const main = await liveChatSession(null)
			const helper = await insertSession(db, workspaceId, agentId, personId, {
				status: 'running',
				conversationId: null,
				interactive: true,
			})
			if (!helper) throw new Error('failed to insert session')

			await recordReplyDigest(db, {
				conversationId,
				agentId,
				sessionId: helper.id,
				sessionThreadRootId: null,
				content: 'a helper posted',
			})
			expect(takeSessionDigests(main.id)).toBe('')
		})

		it('never starts a reply: a session that only received a digest posts nothing', async () => {
			const rootId = await post(personId, 'the root')
			const main = await liveChatSession(null)
			const thread = await liveChatSession(rootId)
			const writeInput = vi.spyOn(manager, 'writeInput').mockResolvedValue()
			const messagesBefore = await db
				.select({ id: messages.id })
				.from(messages)
				.where(eq(messages.conversationId, conversationId))
			const logsBefore = await db
				.select({ id: sessionLogs.id })
				.from(sessionLogs)
				.where(eq(sessionLogs.sessionId, main.id))

			await recordReplyDigest(db, {
				conversationId,
				agentId,
				sessionId: thread.id,
				sessionThreadRootId: rootId,
				content: 'the thread session answered',
			})

			// Nothing was written to the receiving session, no session was started, no message posted.
			expect(writeInput).not.toHaveBeenCalled()
			expect(createSession).not.toHaveBeenCalled()
			const messagesAfter = await db
				.select({ id: messages.id })
				.from(messages)
				.where(eq(messages.conversationId, conversationId))
			expect(messagesAfter).toHaveLength(messagesBefore.length)
			const logsAfter = await db
				.select({ id: sessionLogs.id })
				.from(sessionLogs)
				.where(eq(sessionLogs.sessionId, main.id))
			expect(logsAfter).toHaveLength(logsBefore.length)
		})

		it('rides on the receiver’s next turn, marked as context only', async () => {
			const rootId = await post(personId, 'the root')
			const main = await liveChatSession(null)
			const thread = await liveChatSession(rootId)
			const writeInput = vi.spyOn(manager, 'writeInput').mockResolvedValue()
			await recordReplyDigest(db, {
				conversationId,
				agentId,
				sessionId: thread.id,
				sessionThreadRootId: rootId,
				content: 'the thread session answered',
			})
			const messageId = await post(personId, 'a new main chat message')

			await deliverTurnToAgent({
				db,
				sessionManager: manager,
				workspaceId,
				conversationId,
				messageId,
				threadRootId: null,
				agentId,
				message: {
					actorId: personId,
					authorName: 'Person',
					authorType: 'human',
					content: 'a new main chat message',
				},
				conversationHistory: [],
				isDirectConversation: true,
				wakeReason: 'legacy',
			})

			expect(writeInput).toHaveBeenCalledTimes(1)
			const [sessionId, payload] = writeInput.mock.calls[0] as [
				string,
				{ message: { content: string } },
			]
			expect(sessionId).toBe(main.id)
			expect(payload.message.content).toContain('a new main chat message')
			expect(payload.message.content).toContain('do not answer this part')
			expect(payload.message.content).toContain('the thread session answered')
			expect(takeSessionDigests(main.id)).toBe('')
		})
	})
	describe('edited messages', () => {
		it('marks an edited message in the history and keeps its chips and files', async () => {
			const [file] = await db
				.insert(files)
				.values({
					workspaceId,
					name: 'notes.pdf',
					mimeType: 'application/pdf',
					sizeBytes: 1,
					storageKey: 'test/notes.pdf',
					createdBy: personId,
				})
				.returning()
			if (!file) throw new Error('failed to insert file')
			await db.insert(messages).values({
				conversationId,
				actorId: personId,
				content: 'the corrected text',
				editedAt: new Date(),
			})
			await db.insert(messages).values({
				conversationId,
				actorId: personId,
				content: '',
				metadata: {
					context_objects: [{ id: 'obj-1', title: 'Launch plan', type: 'bet' }],
					attachments: [{ file_id: file.id, name: 'notes.pdf' }],
				},
				editedAt: new Date(),
			})
			const newest = await post(personId, 'look at it again')

			await respond(newest)

			const prompt = seedPrompt()
			expect(prompt).toContain('[edited] the corrected text')
			expect(prompt).toContain('Launch plan (bet)')
			expect(prompt).toContain('notes.pdf')
			expect(prompt).toContain(`file id: ${file.id}`)
			// A message nobody edited carries no marker.
			expect(prompt).not.toContain('[edited] look at it again')
		})

		it('leaves a deleted file and another workspace file out of the history', async () => {
			const otherWorkspaceId = (await insertWorkspace(db, personId)).id
			const [foreign] = await db
				.insert(files)
				.values({
					workspaceId: otherWorkspaceId,
					name: 'foreign.pdf',
					mimeType: 'application/pdf',
					sizeBytes: 1,
					storageKey: 'test/foreign.pdf',
					createdBy: personId,
				})
				.returning()
			if (!foreign) throw new Error('failed to insert file')
			await db.insert(messages).values({
				conversationId,
				actorId: personId,
				content: 'two files',
				metadata: {
					attachments: [
						{ file_id: foreign.id, name: 'foreign.pdf' },
						{ file_id: '00000000-0000-4000-8000-000000000001', name: 'gone.pdf' },
					],
				},
			})
			const newest = await post(personId, 'look at it again')

			await respond(newest)

			const prompt = seedPrompt()
			expect(prompt).toContain('two files')
			expect(prompt).not.toContain('foreign.pdf')
			expect(prompt).not.toContain('gone.pdf')
		})

		it('tells a live session about an edit on its next turn, once', async () => {
			const main = await liveChatSession(null)

			await recordEditNote(db, {
				conversationId,
				authorName: 'Magnus',
				content: 'the new wording',
			})

			const notes = takeEditNotes(main.id)
			expect(notes).toContain('Magnus edited an earlier message')
			expect(notes).toContain('the new wording')
			expect(takeEditNotes(main.id)).toBe('')
		})

		it('leaves a session that is no longer live without a note', async () => {
			const done = await insertSession(db, workspaceId, agentId, personId, {
				status: 'completed',
				conversationId,
				interactive: true,
				threadRootId: null,
			})
			await recordEditNote(db, { conversationId, authorName: 'Magnus', content: 'x' })
			expect(takeEditNotes(done?.id ?? '')).toBe('')
		})
	})
})
