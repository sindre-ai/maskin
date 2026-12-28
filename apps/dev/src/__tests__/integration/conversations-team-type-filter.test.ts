import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	conversationParticipants,
	conversations,
	messages,
	workspaceMembers,
} from '@maskin/db/schema'
import { CHAT_TYPES, chatType } from '@maskin/shared'
import { eq, sql } from 'drizzle-orm'
import { createApiError, formatZodError } from '../../lib/errors'
import { insertActor, insertConversation, insertWorkspace } from '../factories'
import { jsonGet } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: conversationsRoutes } = await import('../../routes/conversations')

/**
 * GET /api/conversations?team=...&type=... narrows the list on the server.
 * Team: a chat matches when at least one active agent in it is on a selected team, a team being the
 * agent's first tag A to Z. Type: direct, topic or group, from the same rule as the shared chatType.
 */

type Env = { Variables: { db: Database; actorId: string; actorType: string } }

function createApp(actorId: string) {
	const app = new OpenAPIHono<Env>({
		defaultHook: (result, c) => {
			if (!result.success) {
				return c.json(
					createApiError(
						'VALIDATION_ERROR',
						'Request validation failed',
						formatZodError(result.error),
					),
					400,
				)
			}
			return undefined
		},
	})
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		await next()
	})
	app.route('/api/conversations', conversationsRoutes)
	return app
}

describe('GET /api/conversations team and type filters', () => {
	let workspaceId: string
	let humanId: string
	let salesAgent: string
	let opsAgent: string
	let twoTagAgent: string
	let untaggedAgent: string
	let otherHuman: string
	// The list also holds the direct messages between people that it creates itself, so the
	// assertions look only at the chats this test seeded.
	let seeded: string[]

	async function member(actorId: string) {
		await db.insert(workspaceMembers).values({ workspaceId, actorId, role: 'member' })
	}

	beforeEach(async () => {
		seeded = []
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		const agent = async (tags?: string[]) =>
			(await insertActor(db, { type: 'agent', metadata: tags ? { tags } : {} })).id
		salesAgent = await agent(['Sales'])
		opsAgent = await agent(['Ops'])
		// Sorted A to Z the first tag is Ops, so this agent is on Ops, not Sales.
		twoTagAgent = await agent(['Sales', 'Ops'])
		untaggedAgent = await agent()
		otherHuman = (await insertActor(db, { type: 'human' })).id
		for (const id of [salesAgent, opsAgent, twoTagAgent, untaggedAgent, otherHuman]) {
			await member(id)
		}
	})

	async function seedChat(
		label: string,
		others: string[],
		opts: { subject?: boolean; left?: string[]; unreadFrom?: string } = {},
	) {
		seeded.push(label)
		const chat = await insertConversation(db, workspaceId, humanId, {
			title: label,
			...(opts.subject ? { subjectType: 'object', subjectId: crypto.randomUUID() } : {}),
		})
		await db.insert(conversationParticipants).values([
			{ conversationId: chat.id, actorId: humanId },
			...others.map((actorId) => ({
				conversationId: chat.id,
				actorId,
				leftAt: opts.left?.includes(actorId) ? new Date() : null,
			})),
		])
		if (opts.unreadFrom) {
			await db
				.insert(messages)
				.values({ conversationId: chat.id, actorId: opts.unreadFrom, content: `${label} hi` })
		}
		return chat.id
	}

	async function titles(query: string) {
		const res = await createApp(humanId).request(
			jsonGet(`/api/conversations?limit=100&${query}`, { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as { conversations: Array<{ title: string }> }
		return body.conversations
			.map((c) => c.title)
			.filter((t) => seeded.includes(t))
			.sort()
	}

	describe('team', () => {
		it('keeps a chat with an agent on a selected team and drops the rest', async () => {
			await seedChat('with sales', [salesAgent])
			await seedChat('with ops', [opsAgent])
			await seedChat('with untagged', [untaggedAgent])
			expect(await titles('team=Sales')).toEqual(['with sales'])
			expect(await titles('team=Ops')).toEqual(['with ops'])
		})

		it('matches several teams with OR and ignores case', async () => {
			await seedChat('with sales', [salesAgent])
			await seedChat('with ops', [opsAgent])
			await seedChat('with untagged', [untaggedAgent])
			expect(await titles('team=sales,OPS')).toEqual(['with ops', 'with sales'])
		})

		it('returns nothing for a team no agent is on', async () => {
			await seedChat('with sales', [salesAgent])
			expect(await titles('team=Legal')).toEqual([])
		})

		it('counts only an agent first tag A to Z', async () => {
			await seedChat('two tags', [twoTagAgent])
			expect(await titles('team=Sales')).toEqual([])
			expect(await titles('team=Ops')).toEqual(['two tags'])
		})

		it('ignores an agent that has left the chat', async () => {
			await seedChat('sales left', [salesAgent, otherHuman], { left: [salesAgent] })
			expect(await titles('team=Sales')).toEqual([])
		})

		it('combines with has_human', async () => {
			await seedChat('sales alone', [salesAgent])
			await seedChat('sales with a person', [salesAgent, otherHuman])
			expect(await titles('team=Sales')).toEqual(['sales alone', 'sales with a person'])
			expect(await titles('team=Sales&has_human=true')).toEqual([
				'sales alone',
				'sales with a person',
			])
			expect(await titles('team=Sales&has_human=true&type=group')).toEqual(['sales with a person'])
		})
	})

	describe('type', () => {
		beforeEach(async () => {
			await seedChat('direct chat', [salesAgent])
			await seedChat('only me', [])
			await seedChat('group chat', [salesAgent, opsAgent])
			await seedChat('topic chat', [salesAgent], { subject: true })
			await seedChat('big topic chat', [salesAgent, opsAgent, untaggedAgent], { subject: true })
		})

		it('direct: no subject and 2 or fewer active participants, a chat with only the caller included', async () => {
			expect(await titles('type=direct')).toEqual(['direct chat', 'only me'])
		})

		it('topic: the chat has a subject, whatever its size', async () => {
			expect(await titles('type=topic')).toEqual(['big topic chat', 'topic chat'])
		})

		it('group: no subject and 3 or more active participants', async () => {
			expect(await titles('type=group')).toEqual(['group chat'])
		})

		it('matches several types with OR', async () => {
			expect(await titles('type=direct,group')).toEqual(['direct chat', 'group chat', 'only me'])
		})

		it('does not count a person who left', async () => {
			await seedChat('left group', [salesAgent, opsAgent], { left: [opsAgent] })
			expect(await titles('type=direct')).toContain('left group')
			expect(await titles('type=group')).not.toContain('left group')
		})

		it('combines with team and unread_only', async () => {
			await seedChat('unread sales dm', [salesAgent], { unreadFrom: salesAgent })
			expect(await titles('type=direct&team=Sales')).toEqual(['direct chat', 'unread sales dm'])
			expect(await titles('type=direct&team=Sales&unread_only=true')).toEqual(['unread sales dm'])
			expect(await titles('type=topic&team=Ops')).toEqual(['big topic chat'])
		})

		it('refuses a type it does not know', async () => {
			const res = await createApp(humanId).request(
				jsonGet('/api/conversations?type=loud', { 'x-workspace-id': workspaceId }),
			)
			expect(res.status).toBe(400)
		})

		it('agrees with the shared chatType on one chat of each type', async () => {
			const rows = await db
				.select({
					id: conversations.id,
					title: conversations.title,
					subjectType: conversations.subjectType,
					subjectId: conversations.subjectId,
					count: sql<number>`(
						SELECT count(*)::int FROM conversation_participants cpx
						WHERE cpx.conversation_id = conversations.id AND cpx.left_at IS NULL
					)`,
				})
				.from(conversations)
				.where(eq(conversations.workspaceId, workspaceId))
			const own = rows.filter((r) => seeded.includes(r.title ?? ''))
			expect(own.length).toBe(seeded.length)
			for (const type of CHAT_TYPES) {
				const expected = own
					.filter(
						(r) =>
							chatType({
								subjectType: r.subjectType,
								subjectId: r.subjectId,
								activeParticipantCount: r.count,
							}) === type,
					)
					.map((r) => r.title)
					.sort()
				expect(expected.length).toBeGreaterThan(0)
				expect(await titles(`type=${type}`)).toEqual(expected)
			}
		})
	})
})
