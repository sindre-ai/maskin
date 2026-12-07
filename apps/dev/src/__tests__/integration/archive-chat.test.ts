import { conversationParticipants, messages } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { insertActor, insertConversation, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: conversationsRoutes } = await import('../../routes/conversations')

/**
 * POST /api/conversations/:id/archive: the caller archives a chat they are in, refused while the
 * newest message is from a person with no reply, and undone with archived: false. The test caller
 * is a person, so the "person's message" case is the caller's own message.
 */
describe('Archive chat (Integration)', () => {
	let workspaceId: string
	let agentId: string
	let app: ReturnType<typeof createIntegrationApp>

	beforeEach(async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		workspaceId = ws.id
		agentId = (
			await insertActor(db, { type: 'agent', name: 'Helper', createdBy: getTestActorId() })
		).id
		app = createIntegrationApp({ path: '/api/conversations', module: conversationsRoutes })
	})

	async function chatWith(...authors: string[]) {
		const chat = await insertConversation(db, workspaceId, getTestActorId())
		await db.insert(conversationParticipants).values([
			{ conversationId: chat.id, actorId: getTestActorId() },
			{ conversationId: chat.id, actorId: agentId },
		])
		for (const actorId of authors) {
			await db.insert(messages).values({ conversationId: chat.id, actorId, content: 'hi' })
		}
		return chat.id
	}

	const archive = (id: string, body: unknown = {}) =>
		app.request(
			jsonRequest('POST', `/api/conversations/${id}/archive`, body, {
				'x-workspace-id': workspaceId,
			}),
		)

	async function isArchived(id: string) {
		const [row] = await db
			.select({ archived: conversationParticipants.archived })
			.from(conversationParticipants)
			.where(
				and(
					eq(conversationParticipants.conversationId, id),
					eq(conversationParticipants.actorId, getTestActorId()),
				),
			)
		return row?.archived
	}

	it('archives a chat whose newest message is from an agent, and undoes it', async () => {
		const id = await chatWith(getTestActorId(), agentId)
		const res = await archive(id)
		expect(res.status).toBe(200)
		expect(await isArchived(id)).toBe(true)

		const undo = await archive(id, { archived: false })
		expect(undo.status).toBe(200)
		expect(await isArchived(id)).toBe(false)
	})

	it('refuses while the newest message is from a person nobody answered', async () => {
		const id = await chatWith(agentId, getTestActorId())
		const res = await archive(id)
		expect(res.status).toBe(409)
		expect(await isArchived(id)).toBe(false)
	})

	it('lets unarchive through even when the newest message is from a person', async () => {
		const id = await chatWith(agentId, getTestActorId())
		const res = await archive(id, { archived: false })
		expect(res.status).toBe(200)
	})

	it('returns 404 for a chat the caller is not in', async () => {
		const chat = await insertConversation(db, workspaceId, agentId)
		const res = await archive(chat.id)
		expect(res.status).toBe(404)
	})
})
