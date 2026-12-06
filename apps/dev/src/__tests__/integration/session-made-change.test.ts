import { events, messages } from '@maskin/db/schema'
import { sessionMadeChange } from '../../lib/session-made-change'
import {
	insertActor,
	insertConversation,
	insertObject,
	insertRelationship,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

// made_change on agent_session_completed is read from writes the platform already records.
// Real Postgres, because the comment match reads a JSON field of the event row.
describe('sessionMadeChange (integration)', () => {
	async function setup() {
		const human = getTestActorId()
		const ws = await insertWorkspace(db, human)
		const agent = await insertActor(db, { type: 'agent' })
		const session = await insertSession(db, ws.id, agent.id, human)
		return { human, ws, agent, session }
	}

	it('is false for a session that wrote nothing', async () => {
		const { session } = await setup()
		expect(await sessionMadeChange(db, session)).toBe(false)
	})

	it('is true when the session produced an object', async () => {
		const { human, ws, session } = await setup()
		const obj = await insertObject(db, ws.id, human, { type: 'task' })
		await insertRelationship(db, human, {
			sourceType: 'session',
			sourceId: session.id,
			targetType: 'object',
			targetId: obj.id,
			type: 'produced_by',
		})
		expect(await sessionMadeChange(db, session)).toBe(true)
	})

	it('is true when the session posted a chat message', async () => {
		const { human, ws, agent, session } = await setup()
		const chat = await insertConversation(db, ws.id, human)
		await db.insert(messages).values({
			conversationId: chat.id,
			actorId: agent.id,
			content: 'hello',
			sessionId: session.id,
		})
		expect(await sessionMadeChange(db, session)).toBe(true)
	})

	it('is true when the session commented, and not for a comment by another session', async () => {
		const { human, ws, agent, session } = await setup()
		const obj = await insertObject(db, ws.id, human, { type: 'task' })
		const comment = (authorSessionId: string) => ({
			workspaceId: ws.id,
			actorId: agent.id,
			action: 'commented',
			entityType: 'object',
			entityId: obj.id,
			data: { content: 'hi', authorSessionId },
		})
		await db.insert(events).values(comment('00000000-0000-4000-8000-000000000001'))
		expect(await sessionMadeChange(db, session)).toBe(false)
		await db.insert(events).values(comment(session.id))
		expect(await sessionMadeChange(db, session)).toBe(true)
	})
})
