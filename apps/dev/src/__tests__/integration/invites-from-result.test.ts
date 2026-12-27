// Send this to a colleague: POST /api/invites/from-result sends the live email invite as a viewer
// and names the chat that holds the result, so the person who accepts can open it.

import { randomUUID } from 'node:crypto'
import { generateApiKey } from '@maskin/auth'
import {
	events,
	conversationParticipants,
	workspaceInvitations,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { insertActor, insertConversation, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { sendInviteEmailMock } = vi.hoisted(() => ({
	sendInviteEmailMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@maskin/email', async (importOriginal) => ({
	...(await importOriginal<typeof import('@maskin/email')>()),
	sendInviteEmail: sendInviteEmailMock,
}))

const { default: workspaceInvitationsRoutes, _resetInviteAttemptLimiter } = await import(
	'../../routes/workspace-invitations'
)

const uniqueEmail = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}@example.com`

function app() {
	return createIntegrationApp({ path: '/api/invites', module: workspaceInvitationsRoutes })
}

function send(body: Record<string, unknown>) {
	return jsonRequest('POST', '/api/invites/from-result', body)
}

/** The raw token the invite email carried, read from the mocked send. */
function lastToken(): string {
	const call = sendInviteEmailMock.mock.calls.at(-1)?.[0] as { acceptUrl: string }
	return new URL(call.acceptUrl).searchParams.get('token') as string
}

describe('POST /api/invites/from-result (integration)', () => {
	let ownerId: string
	let workspaceId: string
	let conversationId: string

	beforeEach(async () => {
		_resetInviteAttemptLimiter()
		sendInviteEmailMock.mockClear()
		ownerId = getTestActorId()
		const ws = await insertWorkspace(db, ownerId)
		workspaceId = ws.id
		const chat = await insertConversation(db, workspaceId, ownerId)
		conversationId = chat.id
		await db.insert(conversationParticipants).values({ conversationId, actorId: ownerId })
	})

	it('sends a viewer invite that names the result chat', async () => {
		const email = uniqueEmail('viewer')
		const res = await app().request(send({ workspaceId, email, conversationId }))
		expect(res.status).toBe(201)
		const body = await res.json()
		expect(body.invite.role).toBe('viewer')
		expect(sendInviteEmailMock).toHaveBeenCalledOnce()
		expect(sendInviteEmailMock.mock.calls[0]?.[0]).toMatchObject({ to: email, role: 'viewer' })

		const [row] = await db
			.select()
			.from(workspaceInvitations)
			.where(eq(workspaceInvitations.id, body.invite.id))
		expect(row?.role).toBe('viewer')
		expect(row?.metadata).toEqual({ result_conversation_id: conversationId })
	})

	it('ignores a role in the body: the invite is a viewer invite, never member or admin', async () => {
		for (const role of ['member', 'admin', 'owner']) {
			const res = await app().request(
				send({ workspaceId, email: uniqueEmail(role), conversationId, role }),
			)
			expect(res.status).toBe(201)
			expect((await res.json()).invite.role).toBe('viewer')
		}
	})

	it('refuses a chat the sender is not in', async () => {
		const stranger = await insertActor(db, { type: 'human' })
		const theirChat = await insertConversation(db, workspaceId, stranger.id)
		await db
			.insert(conversationParticipants)
			.values({ conversationId: theirChat.id, actorId: stranger.id })
		const res = await app().request(
			send({ workspaceId, email: uniqueEmail('nope'), conversationId: theirChat.id }),
		)
		expect(res.status).toBe(404)
		expect(sendInviteEmailMock).not.toHaveBeenCalled()
	})

	it('refuses a chat from another workspace', async () => {
		const other = await insertWorkspace(db, ownerId)
		const otherChat = await insertConversation(db, other.id, ownerId)
		await db
			.insert(conversationParticipants)
			.values({ conversationId: otherChat.id, actorId: ownerId })
		const res = await app().request(
			send({ workspaceId, email: uniqueEmail('nope'), conversationId: otherChat.id }),
		)
		expect(res.status).toBe(404)
	})

	it('refuses a caller who is not an owner or admin of the workspace', async () => {
		const outsiderWs = await insertWorkspace(db, (await insertActor(db, { type: 'human' })).id)
		const res = await app().request(
			send({ workspaceId: outsiderWs.id, email: uniqueEmail('x'), conversationId }),
		)
		expect(res.status).toBe(403)
		expect(sendInviteEmailMock).not.toHaveBeenCalled()
	})

	it('rejects a missing chat id and a bad email', async () => {
		expect((await app().request(send({ workspaceId, email: uniqueEmail('a') }))).status).toBe(400)
		expect(
			(await app().request(send({ workspaceId, email: 'not-an-email', conversationId }))).status,
		).toBe(400)
	})

	it('a second send to the same colleague returns the same invite and sends no second email', async () => {
		const email = uniqueEmail('twice')
		const first = await (await app().request(send({ workspaceId, email, conversationId }))).json()
		const res = await app().request(send({ workspaceId, email, conversationId }))
		expect(res.status).toBe(200)
		expect((await res.json()).invite.id).toBe(first.invite.id)
		expect(sendInviteEmailMock).toHaveBeenCalledOnce()
	})

	it('names the result chat on a viewer invite that already exists', async () => {
		const email = uniqueEmail('earlier')
		const earlier = await (
			await app().request(
				jsonRequest('POST', '/api/invites', { workspaceId, email, role: 'viewer' }),
			)
		).json()
		const res = await app().request(send({ workspaceId, email, conversationId }))
		expect(res.status).toBe(200)
		const [row] = await db
			.select()
			.from(workspaceInvitations)
			.where(eq(workspaceInvitations.id, earlier.invite.id))
		expect(row?.metadata).toMatchObject({ result_conversation_id: conversationId })
	})

	it('does not narrow or rewrite a member invite that already exists', async () => {
		const email = uniqueEmail('member')
		const earlier = await (
			await app().request(
				jsonRequest('POST', '/api/invites', { workspaceId, email, role: 'member' }),
			)
		).json()
		const res = await app().request(send({ workspaceId, email, conversationId }))
		expect(res.status).toBe(409)
		const [row] = await db
			.select()
			.from(workspaceInvitations)
			.where(eq(workspaceInvitations.id, earlier.invite.id))
		expect(row?.role).toBe('member')
		expect(row?.metadata).toEqual({})
	})

	it('the plain invite route still sends no chat id', async () => {
		const res = await app().request(
			jsonRequest('POST', '/api/invites', {
				workspaceId,
				email: uniqueEmail('plain'),
				role: 'member',
			}),
		)
		const body = await res.json()
		const [row] = await db
			.select()
			.from(workspaceInvitations)
			.where(eq(workspaceInvitations.id, body.invite.id))
		expect(row?.metadata).toEqual({})
	})

	describe('accepting it', () => {
		async function chatMembers() {
			return db
				.select({ actorId: conversationParticipants.actorId })
				.from(conversationParticipants)
				.where(eq(conversationParticipants.conversationId, conversationId))
		}

		it('a new person joins as a viewer, is added to the result chat and is the actor on the join event', async () => {
			const email = uniqueEmail('signup')
			await app().request(send({ workspaceId, email, conversationId }))
			const res = await app().request(
				jsonRequest('POST', `/api/invites/${lastToken()}/accept`, {
					email,
					password: 'correct-horse-9',
					name: 'Colleague',
				}),
			)
			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.workspaceId).toBe(workspaceId)
			expect(body.conversationId).toBe(conversationId)

			const [member] = await db
				.select()
				.from(workspaceMembers)
				.where(
					and(
						eq(workspaceMembers.workspaceId, workspaceId),
						eq(workspaceMembers.actorId, body.actor.id),
					),
				)
			expect(member?.role).toBe('viewer')
			expect((await chatMembers()).map((m) => m.actorId)).toContain(body.actor.id)

			const [joined] = await db
				.select()
				.from(events)
				.where(and(eq(events.entityType, 'workspace_member'), eq(events.entityId, body.actor.id)))
			// The invited person is recorded as joined, not the owner who sent the invite.
			expect(joined?.actorId).toBe(body.actor.id)
			expect(joined?.actorId).not.toBe(ownerId)
			expect(joined?.data).toMatchObject({ role: 'viewer', from_invite: true })
		})

		it('an existing account joins as a viewer and is added to the result chat', async () => {
			const email = uniqueEmail('existing')
			const existing = await insertActor(db, { email, apiKey: generateApiKey().key })
			await app().request(send({ workspaceId, email, conversationId }))
			const res = await app().request(
				jsonRequest('POST', `/api/invites/${lastToken()}/accept`, undefined, {
					Authorization: `Bearer ${existing.apiKey}`,
				}),
			)
			expect(res.status).toBe(200)
			expect((await res.json()).conversationId).toBe(conversationId)
			expect((await chatMembers()).map((m) => m.actorId)).toContain(existing.id)
		})

		it('an invite that names no chat returns no chat id', async () => {
			const email = uniqueEmail('plainaccept')
			await app().request(
				jsonRequest('POST', '/api/invites', { workspaceId, email, role: 'viewer' }),
			)
			const res = await app().request(
				jsonRequest('POST', `/api/invites/${lastToken()}/accept`, {
					email,
					password: 'correct-horse-9',
				}),
			)
			expect(res.status).toBe(201)
			expect((await res.json()).conversationId).toBeUndefined()
		})
	})
})
