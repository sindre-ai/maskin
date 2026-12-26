import { conversationParticipants, conversations, messages, sessionLogs } from '@maskin/db/schema'
import { asc, eq } from 'drizzle-orm'
import { InteractiveTurnFinalizer } from '../../services/interactive-turn-finalizer'
import { insertActor, insertSession, insertWorkspace } from '../factories'
import { db, sql } from './global-setup'

/**
 * A long agent reply in a chat with two or more agents is posted as its first paragraph in the
 * chat, with the rest as a thread reply under it. Short replies, 1-1 chats and replies already in
 * a thread are posted whole.
 */

const DETAIL = 'Detail about how it was checked and what was found. '.repeat(20)

function resultLine(text: string) {
	return JSON.stringify({
		type: 'result',
		subtype: 'success',
		is_error: false,
		result: text,
		duration_ms: 1,
		total_cost_usd: 0.01,
		usage: { input_tokens: 1, output_tokens: 1 },
	})
}

describe('Group reply thread split (Integration)', () => {
	let workspaceId: string
	let agentId: string
	let otherAgentId: string
	let humanId: string
	let conversationId: string
	let finalizer: InteractiveTurnFinalizer

	async function join(actorId: string) {
		await db.insert(conversationParticipants).values({ conversationId, actorId })
	}

	async function reply(text: string) {
		const session = await insertSession(db, workspaceId, agentId, humanId, {
			interactive: true,
			conversationId,
			status: 'running',
		})
		if (!session) throw new Error('no session')
		const content = `${resultLine(text)}\n`
		const [log] = await db
			.insert(sessionLogs)
			.values({ sessionId: session.id, stream: 'stdout', content })
			.returning()
		if (!log) throw new Error('no log')
		await finalizer.onStdout(session.id, content, log.id)
	}

	const posted = () =>
		db
			.select({ id: messages.id, content: messages.content, threadRootId: messages.threadRootId })
			.from(messages)
			.where(eq(messages.conversationId, conversationId))
			.orderBy(asc(messages.id))

	beforeEach(async () => {
		await sql`TRUNCATE messages, conversations CASCADE`
		const human = await insertActor(db, { type: 'human' })
		const agent = await insertActor(db, { type: 'agent' })
		const other = await insertActor(db, { type: 'agent' })
		if (!human || !agent || !other) throw new Error('failed to seed actors')
		humanId = human.id
		agentId = agent.id
		otherAgentId = other.id
		const workspace = await insertWorkspace(db, humanId)
		if (!workspace) throw new Error('failed to seed workspace')
		workspaceId = workspace.id
		const [conversation] = await db
			.insert(conversations)
			.values({ workspaceId, title: 'Group chat', createdBy: humanId })
			.returning()
		if (!conversation) throw new Error('failed to seed conversation')
		conversationId = conversation.id
		finalizer = new InteractiveTurnFinalizer(db)
		await join(humanId)
		await join(agentId)
	})

	it('posts a short reply as one message', async () => {
		await join(otherAgentId)
		await reply('Fixed. It was the cache.')
		const rows = await posted()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.threadRootId).toBeNull()
	})

	it('puts the rest of a long reply in a thread under its first paragraph', async () => {
		await join(otherAgentId)
		await reply(`Fixed. It was the cache.\n\n${DETAIL}`)
		const rows = await posted()
		expect(rows).toHaveLength(2)
		expect(rows[0]).toMatchObject({ content: 'Fixed. It was the cache.', threadRootId: null })
		expect(rows[1]?.threadRootId).toBe(rows[0]?.id)
		expect(rows[1]?.content).toBe(DETAIL.trim())
	})

	it('cuts a long reply with no blank line after three sentences', async () => {
		await join(otherAgentId)
		await reply(`One. Two. Three. ${DETAIL}`)
		const rows = await posted()
		expect(rows).toHaveLength(2)
		expect(rows[0]?.content).toBe('One. Two. Three.')
		expect(rows[1]?.threadRootId).toBe(rows[0]?.id)
	})

	it('posts a long reply whole in a chat with one agent', async () => {
		await reply(`Fixed. It was the cache.\n\n${DETAIL}`)
		const rows = await posted()
		expect(rows).toHaveLength(1)
		expect(rows[0]?.threadRootId).toBeNull()
		expect(rows[0]?.content).toContain('Detail about')
	})
})
