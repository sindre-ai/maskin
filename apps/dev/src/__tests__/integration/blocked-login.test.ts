import { conversations, messages, notifications, sessionLogs, sessions } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { resumeBlockedChats } from '../../services/blocked-login'
import { InteractiveTurnFinalizer } from '../../services/interactive-turn-finalizer'
import { insertActor, insertSession, insertWorkspace } from '../factories'
import { db } from './global-setup'

/**
 * Chats that die because the Claude subscription is blocked (a payment past due), against real
 * Postgres. Two chats failing the same way give the owners ONE card; once Claude works again each
 * waiting chat is picked up once, and a chat that already has a live session is left alone.
 */

const PAST_DUE =
	'Your Claude subscription cannot be used with Claude Code, usually because a payment is past due. Visit https://claude.ai/settings/billing'

const userTurnLine = (messageId: number) =>
	JSON.stringify({
		type: 'user',
		message: { role: 'user', content: 'hello' },
		maskin_message_id: messageId,
	})

// A real result line carries the session's own id, so two chats never share one. Without it the
// finalizer would treat the second chat's failure as a replay of the first and skip it.
const failedResultLine = (text: string, sessionId: string) =>
	JSON.stringify({
		type: 'result',
		subtype: 'success',
		is_error: true,
		result: text,
		session_id: sessionId,
	})

describe('Blocked Claude login', () => {
	let workspaceId: string
	let ownerId: string
	let agentId: string
	let finalizer: InteractiveTurnFinalizer

	async function seedChat(title: string) {
		const [conversation] = await db
			.insert(conversations)
			.values({ workspaceId, title, createdBy: ownerId })
			.returning()
		if (!conversation) throw new Error('failed to seed conversation')
		const [asked] = await db
			.insert(messages)
			.values({
				conversationId: conversation.id,
				actorId: ownerId,
				content: 'What are the balances?',
			})
			.returning()
		if (!asked) throw new Error('failed to seed message')
		return { conversationId: conversation.id, askedId: asked.id }
	}

	async function failChat(conversationId: string) {
		const session = await insertSession(db, workspaceId, agentId, ownerId, {
			interactive: true,
			conversationId,
			status: 'running',
		})
		if (!session) throw new Error('no session')
		for (const line of [`${userTurnLine(1)}\n`, `${failedResultLine(PAST_DUE, session.id)}\n`]) {
			const [log] = await db
				.insert(sessionLogs)
				.values({ sessionId: session.id, stream: 'stdout', content: line })
				.returning()
			if (!log) throw new Error('failed to insert log')
			await finalizer.onStdout(session.id, line, log.id)
		}
		await finalizer.settlePendingRetries()
		return session
	}

	async function cards() {
		return db
			.select()
			.from(notifications)
			.where(
				and(
					eq(notifications.workspaceId, workspaceId),
					sql`${notifications.metadata}->>'source' = 'blocked_login_alert'`,
				),
			)
	}

	beforeEach(async () => {
		const owner = await insertActor(db, { type: 'human' })
		const agent = await insertActor(db, { type: 'agent' })
		if (!owner || !agent) throw new Error('failed to seed actors')
		ownerId = owner.id
		agentId = agent.id
		const workspace = await insertWorkspace(db, ownerId)
		if (!workspace) throw new Error('failed to seed workspace')
		workspaceId = workspace.id
		finalizer = new InteractiveTurnFinalizer(db)
	})

	// Same hold as the final-output suite: the posted message's follow-up writes must land before
	// the file's teardown truncates the tables.
	afterEach(async () => {
		await new Promise((resolve) => setTimeout(resolve, 200))
	})

	it('says it in plain words, tells the owners once, and re-dispatches each waiting chat once', async () => {
		const a = await seedChat('Chat A')
		const b = await seedChat('Chat B')

		await failChat(a.conversationId)
		const failedB = await failChat(b.conversationId)

		// The chat line names the cause and promises the retry.
		const [failureA] = await db
			.select()
			.from(messages)
			.where(and(eq(messages.conversationId, a.conversationId), eq(messages.actorId, agentId)))
		expect(failureA?.content).toContain('Claude subscription is blocked')
		expect(failureA?.content).toContain('pick your message back up')
		expect(failureA?.content).not.toContain('Nothing was created')

		// Two failing chats, one cause: one card for the one owner, updated to count both chats.
		const open = await cards()
		expect(open).toHaveLength(1)
		expect(open[0]).toMatchObject({
			targetActorId: ownerId,
			type: 'needs_input',
			status: 'pending',
		})
		expect(open[0]?.content).toContain('claude.ai/settings/billing')
		expect(open[0]?.content).toContain('2 chats are waiting')

		// Chat B already has a live session again, chat A has none. The dead session is stopped
		// first, as the real stop does, so only one session is active on the chat.
		await db.update(sessions).set({ status: 'completed' }).where(eq(sessions.id, failedB.id))
		await insertSession(db, workspaceId, agentId, ownerId, {
			interactive: true,
			conversationId: b.conversationId,
			status: 'running',
		})

		const resumed: string[] = []
		const resume = async (args: { conversationId: string }) => {
			resumed.push(args.conversationId)
		}
		const later = new Date(Date.now() + 60_000)
		expect(await resumeBlockedChats(db, workspaceId, resume, later)).toBe(1)
		expect(resumed).toEqual([a.conversationId])

		// The card is closed, and asking again re-dispatches nothing.
		expect((await cards())[0]?.status).toBe('resolved')
		expect(await resumeBlockedChats(db, workspaceId, resume, later)).toBe(0)
		expect(resumed).toHaveLength(1)
	})

	it('leaves a chat alone when the person already sent the message again by hand', async () => {
		const a = await seedChat('Chat A')
		await failChat(a.conversationId)
		// The person did not wait: a newer message now follows the failure notice.
		await db.insert(messages).values({
			conversationId: a.conversationId,
			actorId: ownerId,
			content: 'Sending this again',
		})

		const resumed: string[] = []
		const resume = async (args: { conversationId: string }) => {
			resumed.push(args.conversationId)
		}
		expect(await resumeBlockedChats(db, workspaceId, resume, new Date(Date.now() + 60_000))).toBe(0)
		expect(resumed).toEqual([])
		// Nothing is left waiting, so the owners' card closes.
		expect((await cards())[0]?.status).toBe('resolved')
	})

	it('keeps the card open and tries again later when a re-dispatch fails', async () => {
		const a = await seedChat('Chat A')
		await failChat(a.conversationId)
		const later = new Date(Date.now() + 60_000)

		const broken = async () => {
			throw new Error('responder down')
		}
		expect(await resumeBlockedChats(db, workspaceId, broken, later)).toBe(0)
		expect((await cards())[0]?.status).toBe('pending')

		const resumed: string[] = []
		const resume = async (args: { conversationId: string }) => {
			resumed.push(args.conversationId)
		}
		expect(await resumeBlockedChats(db, workspaceId, resume, later)).toBe(1)
		expect(resumed).toEqual([a.conversationId])
		expect((await cards())[0]?.status).toBe('resolved')
	})

	it('does not clear the cause for a session that started before the failure', async () => {
		const a = await seedChat('Chat A')
		await failChat(a.conversationId)

		const resume = async () => {
			throw new Error('must not be called')
		}
		expect(
			await resumeBlockedChats(db, workspaceId, resume, new Date(Date.now() - 3_600_000)),
		).toBe(0)
		expect((await cards())[0]?.status).toBe('pending')
	})
})
