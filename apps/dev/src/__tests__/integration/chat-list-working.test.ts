import { conversationParticipants, messages, workspaceMembers } from '@maskin/db/schema'
import { hasAnsweredSincePerson, loadWorkingByConversation } from '../../services/chat-list-rows'
import {
	insertActor,
	insertConversation,
	insertSession,
	insertSessionLog,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The chat list says an agent is working only while its turn is open, it has logged something in
 * the last 2 minutes, and it has not posted a message newer than the last one from a person.
 */
describe('loadWorkingByConversation', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string
	let conversationId: string

	beforeEach(async () => {
		humanId = getTestActorId()
		const ws = await insertWorkspace(db, humanId)
		if (!ws) throw new Error('failed to seed workspace')
		workspaceId = ws.id
		const agent = await insertActor(db, { type: 'agent' })
		if (!agent) throw new Error('failed to seed agent')
		agentId = agent.id
		await db.insert(workspaceMembers).values({ workspaceId, actorId: agentId, role: 'member' })
		const conversation = await insertConversation(db, workspaceId, humanId, { title: 'chat' })
		if (!conversation) throw new Error('failed to seed conversation')
		conversationId = conversation.id
		await db.insert(conversationParticipants).values([
			{ conversationId, actorId: humanId },
			{ conversationId, actorId: agentId },
		])
	})

	async function openTurn(logAgeMs = 0) {
		const session = await insertSession(db, workspaceId, agentId, humanId, {
			conversationId,
			status: 'running',
			interactive: true,
		})
		await insertSessionLog(db, session.id, {
			content: '{"type":"assistant","message":{}}',
			createdAt: new Date(Date.now() - logAgeMs),
		})
		return session
	}

	async function say(actorId: string, content: string, metadata?: Record<string, unknown>) {
		await db.insert(messages).values({ conversationId, actorId, content, metadata })
	}

	async function workingIds() {
		const map = await loadWorkingByConversation(db, [conversationId])
		return (map.get(conversationId) ?? []).map((w) => w.agent_id)
	}

	it('shows the agent while its turn is open after the person wrote', async () => {
		await say(agentId, 'earlier answer')
		await say(humanId, 'and another thing')
		await openTurn()
		expect(await workingIds()).toEqual([agentId])
	})

	it('clears the line once the agent has posted a message newer than the person', async () => {
		await say(humanId, 'question')
		await openTurn()
		expect(await workingIds()).toEqual([agentId])
		await say(agentId, 'here is the answer')
		expect(await workingIds()).toEqual([])
	})

	it('counts a question card as the answer', async () => {
		await say(humanId, 'do the thing')
		await openTurn()
		await say(agentId, 'Which option?', { question: { options: ['a', 'b'] } })
		expect(await workingIds()).toEqual([])
	})

	it('does not count a hidden helper result or card nudge as an answer', async () => {
		await say(humanId, 'do the thing')
		await openTurn()
		await say(agentId, 'helper result', { helper_return: 'x' })
		await say(agentId, 'nudge', { hidden_from_chat: 'true' })
		expect(await workingIds()).toEqual([agentId])
	})

	it('keeps another agent working when only the first one has answered', async () => {
		const other = await insertActor(db, { type: 'agent' })
		if (!other) throw new Error('failed to seed agent')
		await db.insert(workspaceMembers).values({ workspaceId, actorId: other.id, role: 'member' })
		await say(humanId, 'both of you please')
		await openTurn()
		const second = await insertSession(db, workspaceId, other.id, humanId, {
			conversationId,
			status: 'running',
			interactive: true,
		})
		await insertSessionLog(db, second.id, { content: '{"type":"assistant","message":{}}' })
		await say(agentId, 'done on my side')
		expect(await workingIds()).toEqual([other.id])
	})

	it('stops showing a turn that has logged nothing for 2 minutes', async () => {
		await say(humanId, 'question')
		await openTurn(3 * 60 * 1000)
		expect(await workingIds()).toEqual([])
	})

	it('still shows a turn that logged within the last 2 minutes', async () => {
		await say(humanId, 'question')
		await openTurn(60 * 1000)
		expect(await workingIds()).toEqual([agentId])
	})

	it('has nothing to compare with when no person has written, so only the turn rules apply', async () => {
		await say(agentId, 'I started this chat')
		await openTurn()
		expect(await workingIds()).toEqual([agentId])
	})
})

describe('hasAnsweredSincePerson', () => {
	it('is true only when the agent message is newer than the person message', () => {
		expect(hasAnsweredSincePerson(5, 3)).toBe(true)
		expect(hasAnsweredSincePerson(3, 5)).toBe(false)
		expect(hasAnsweredSincePerson(null, 5)).toBe(false)
		expect(hasAnsweredSincePerson(5, null)).toBe(false)
		// bigint columns can come back as strings from raw SQL
		expect(hasAnsweredSincePerson('12', '9')).toBe(true)
	})
})
