import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { conversations, integrations, workspaceMembers } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encrypt } from '../../lib/crypto'
import { parseEndStateCheck, parseEndStateChecks } from '../../lib/end-state-check'
import { readGmailInboxCount } from '../../lib/end-state-read'
import {
	insertActor,
	insertAgentGrant,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

const { default: gmailRoutes } = await import('../../routes/integrations-gmail')

/**
 * Registering the inbox count a chat was asked to reach, and reading it back for the end-of-turn
 * check. Gmail is stubbed at `fetch`: this proves our rules (who may read, which chat the check is
 * stored on, what is refused), not that Gmail behaves as assumed.
 */

const fetchMock = vi.fn()

beforeEach(() => {
	vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
	fetchMock.mockReset()
	vi.unstubAllGlobals()
})

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	})

/** Answers the INBOX label read with this count and records each call. */
function stubInbox(threadsTotal: number | undefined) {
	const calls: Array<{ url: string; token: string }> = []
	fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
		const headers = (init?.headers ?? {}) as Record<string, string>
		calls.push({ url: String(input), token: headers.Authorization ?? '' })
		if (String(input).includes('/labels/INBOX')) {
			return json(200, { id: 'INBOX', ...(threadsTotal === undefined ? {} : { threadsTotal }) })
		}
		return json(404, { error: { message: 'Not Found' } })
	})
	return calls
}

const ADDRESS = 'sender@example.com'

async function setup(access: 'read' | 'read_write' | null) {
	const workspace = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: agent.id, role: 'member' })
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: workspace.id,
			provider: 'gmail',
			status: 'active',
			externalId: ADDRESS,
			credentials: encrypt(
				JSON.stringify({ accessToken: 'tok-1', expiresAt: Date.now() + 60 * 60 * 1000 }),
			),
			createdBy: getTestActorId(),
			defaultAgentAccess: 'none' as const,
		})
		.returning()
	if (!integration) throw new Error('gmail integration was not inserted')
	if (access) {
		await insertAgentGrant(db, {
			workspaceId: workspace.id,
			integrationId: integration.id,
			actorId: agent.id,
			access,
		})
	}
	const [conversation] = await db
		.insert(conversations)
		.values({ workspaceId: workspace.id, title: 'Clean up', createdBy: getTestActorId() })
		.returning()
	if (!conversation) throw new Error('conversation was not inserted')
	const session = await insertSession(db, workspace.id, agent.id, getTestActorId(), {
		interactive: true,
		conversationId: conversation.id,
		status: 'running',
	})
	if (!session) throw new Error('session was not inserted')

	const app = new OpenAPIHono<{ Variables: { db: Database; actorId: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', agent.id)
		await next()
	})
	app.route('/api/integrations/gmail', gmailRoutes as never)

	const register = (body: Record<string, unknown>, sessionId: string | null = session.id) =>
		app.request('/api/integrations/gmail/end-state', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-Workspace-Id': workspace.id,
				...(sessionId ? { 'X-Maskin-Session-Id': sessionId } : {}),
			},
			body: JSON.stringify(body),
		})
	const stored = async () => {
		const [row] = await db
			.select({ check: conversations.endStateCheck })
			.from(conversations)
			.where(eq(conversations.id, conversation.id))
		return row?.check ?? null
	}
	return { register, stored, workspaceId: workspace.id, agentId: agent.id }
}

describe('POST /api/integrations/gmail/end-state', () => {
	it('stores the check on the calling chat and reports where the count stands', async () => {
		const calls = stubInbox(90)
		const { register, stored } = await setup('read')

		const res = await register({ account: ADDRESS, target: 0 })

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			account: ADDRESS,
			target: 0,
			current_count: 90,
			reached: false,
		})
		expect(parseEndStateCheck(await stored())).toMatchObject({
			kind: 'gmail_inbox_count',
			account: ADDRESS,
			target: 0,
		})
		// One read of the INBOX label, with the account's own token. Nothing else was touched.
		expect(calls).toHaveLength(1)
		expect(calls[0]?.url).toContain('/labels/INBOX')
		expect(calls[0]?.token).toBe('Bearer tok-1')
	})

	it('defaults the target to zero and says reached when the inbox is already at it', async () => {
		stubInbox(undefined)
		const { register, stored } = await setup('read')

		const res = await register({ account: ADDRESS })

		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ target: 0, current_count: 0, reached: true })
		expect(parseEndStateCheck(await stored())?.target).toBe(0)
	})

	it('replaces an earlier check on the same chat', async () => {
		stubInbox(90)
		const { register, stored } = await setup('read')

		await register({ account: ADDRESS, target: 0 })
		await register({ account: ADDRESS, target: 10 })

		expect(parseEndStateCheck(await stored())?.target).toBe(10)
	})

	it('refuses an agent with no Gmail access, and stores nothing', async () => {
		const calls = stubInbox(90)
		const { register, stored } = await setup(null)

		const res = await register({ account: ADDRESS })

		expect(res.status).toBe(404)
		expect(calls).toHaveLength(0)
		expect(await stored()).toBeNull()
	})

	it('refuses an account that is not connected', async () => {
		stubInbox(90)
		const { register, stored } = await setup('read')

		const res = await register({ account: 'someone-else@example.com' })

		expect(res.status).toBe(404)
		expect(await stored()).toBeNull()
	})

	it('refuses a call that does not come from a chat session', async () => {
		stubInbox(90)
		const { register, stored } = await setup('read')

		const res = await register({ account: ADDRESS }, null)

		expect(res.status).toBe(400)
		expect(await stored()).toBeNull()
	})

	it('refuses a negative target', async () => {
		stubInbox(90)
		const { register } = await setup('read')

		const res = await register({ account: ADDRESS, target: -1 })

		expect(res.status).toBe(400)
	})

	it('stores nothing when Gmail refuses the count', async () => {
		fetchMock.mockImplementation(async () => json(401, { error: { message: 'Invalid' } }))
		const { register, stored } = await setup('read')

		const res = await register({ account: ADDRESS })

		expect(res.status).toBe(409)
		expect(await stored()).toBeNull()
	})
})

describe('POST /api/integrations/gmail/end-state, other kinds', () => {
	const items = [
		{ text: 'File the March receipts', state: 'open' },
		{ text: 'Pick the supplier', state: 'needs_person', person: 'Magnus' },
		{ text: 'Archive the old mail', state: 'done' },
	]

	it('stores a work list, and reports what is open and who it waits on', async () => {
		const calls = stubInbox(90)
		// A list reads nothing from Gmail, so an agent with no Gmail access can register one.
		const { register, stored } = await setup(null)

		const res = await register({ kind: 'work_list', items })

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			kind: 'work_list',
			items: 3,
			open: 1,
			done: 1,
			waiting_on: [{ text: 'Pick the supplier', person: 'Magnus' }],
		})
		expect(parseEndStateChecks(await stored())).toMatchObject([{ kind: 'work_list', items }])
		expect(calls).toHaveLength(0)
	})

	it('adds a check next to the others, and replaces the list when it is sent again', async () => {
		stubInbox(90)
		const { register, stored } = await setup('read')

		await register({ account: ADDRESS, target: 0 })
		await register({ kind: 'work_list', items })
		await register({
			kind: 'work_list',
			items: [{ text: 'File the March receipts', state: 'done' }],
		})

		const checks = parseEndStateChecks(await stored())
		expect(checks.map((c) => c.kind)).toEqual(['gmail_inbox_count', 'work_list'])
		expect(checks[1]).toMatchObject({ items: [{ state: 'done' }] })
	})

	it('refuses an item that needs a person without naming one, and a list with no items', async () => {
		const { register, stored } = await setup('read')

		const bad = await register({
			kind: 'work_list',
			items: [{ text: 'Pick the supplier', state: 'needs_person' }],
		})
		const empty = await register({ kind: 'work_list' })

		expect(bad.status).toBe(400)
		expect(empty.status).toBe(400)
		expect(await stored()).toBeNull()
	})

	it('stores an object count, resolving self to the calling agent, and reports the count', async () => {
		const { register, stored, workspaceId, agentId } = await setup(null)
		await insertObject(db, workspaceId, agentId, { type: 'task', status: 'todo', driver: agentId })
		await insertObject(db, workspaceId, agentId, { type: 'task', status: 'done', driver: agentId })

		const res = await register({
			kind: 'objects_count',
			object_type: 'task',
			statuses: ['todo', 'in_progress'],
			driver: 'self',
		})

		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({
			kind: 'objects_count',
			comparison: 'at_most',
			target: 0,
			current_count: 1,
			reached: false,
		})
		expect(parseEndStateChecks(await stored())).toMatchObject([
			{ kind: 'objects_count', driver: agentId, statuses: ['todo', 'in_progress'] },
		])
	})

	it('says which field an object count is missing', async () => {
		const { register, stored } = await setup(null)

		const res = await register({ kind: 'objects_count', statuses: ['todo'] })

		expect(res.status).toBe(400)
		expect(JSON.stringify(await res.json())).toContain('object_type')
		expect(await stored()).toBeNull()
	})

	it('refuses a sixth check and keeps the five', async () => {
		stubInbox(90)
		const { register, stored } = await setup(null)
		for (let i = 0; i < 5; i++) {
			const res = await register({
				kind: 'objects_count',
				object_type: 'task',
				statuses: [`status_${i}`],
			})
			expect(res.status).toBe(200)
		}

		const res = await register({ kind: 'work_list', items })

		expect(res.status).toBe(409)
		expect(parseEndStateChecks(await stored())).toHaveLength(5)
	})

	it('refuses a work list from a call that is not in a chat', async () => {
		const { register, stored } = await setup(null)

		const res = await register({ kind: 'work_list', items }, null)

		expect(res.status).toBe(400)
		expect(await stored()).toBeNull()
	})
})

describe('readGmailInboxCount', () => {
	it('reads the count as the agent, through the same gate as the search tool', async () => {
		stubInbox(31)
		const { workspaceId, agentId } = await setup('read')

		expect(await readGmailInboxCount(db, { workspaceId, actorId: agentId, account: ADDRESS })).toBe(
			31,
		)
	})

	it('throws when the agent has no access, so the check never reads a mailbox it may not', async () => {
		const calls = stubInbox(31)
		const { workspaceId, agentId } = await setup(null)

		await expect(
			readGmailInboxCount(db, { workspaceId, actorId: agentId, account: ADDRESS }),
		).rejects.toThrow()
		expect(calls).toHaveLength(0)
	})
})
