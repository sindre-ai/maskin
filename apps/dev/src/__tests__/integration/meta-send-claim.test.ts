import { events, integrations, objects, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MetaCredentials } from '../../lib/integrations/providers/meta/credentials'
import { createMetaMcpServer } from '../../lib/integrations/providers/meta/mcp-server'
import {
	META_SEND_RELEASED,
	META_SEND_UNKNOWN,
	claimMetaSend,
	metaClaimKey,
} from '../../lib/integrations/providers/meta/send-claim'
import { AUTO_SENT_ACTION, recordObjectApproval } from '../../lib/object-delivery'
import { buildObjectPreview } from '../../lib/object-preview'
import { insertActor, insertAgentGrant, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))

/**
 * One approval is one Meta reply. Messenger, Instagram and WhatsApp have no idempotency key, so
 * the claim in meta/send-claim.ts is what stops two overlapping calls, or a retry after a
 * timeout, sending the customer the same reply twice. It has to be proven against real Postgres
 * with calls that overlap; Meta itself is a stubbed fetch here.
 */

const PAGE = '1234567'
const credentials: MetaCredentials = {
	appId: '111',
	appSecret: 'app-secret-value',
	verifyToken: 'v',
	system: { token: 'SYSTEM-TOKEN-SECRET-VALUE-0001', expiresAt: null, checkedAt: Date.now() },
	admin: { token: 'ADMIN-TOKEN-SECRET-VALUE-0002', expiresAt: null, checkedAt: Date.now() },
}

const answer = (body: unknown, status = 200) =>
	({ ok: status < 400, status, json: async () => body }) as Response
let sends: ReturnType<typeof vi.fn>
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
	// Slow enough that overlapping calls are all past their checks before the first one finishes.
	sends = vi
		.fn()
		.mockImplementation(
			() =>
				new Promise<Response>((resolve) =>
					setTimeout(() => resolve(answer({ message_id: 'm_1' })), 60),
				),
		)
	fetchMock = vi.fn().mockImplementation((url: URL, init?: RequestInit) => {
		if (init?.method === 'POST') return sends(url, init)
		return Promise.resolve(answer({ access_token: 'PAGE-TOKEN' }))
	})
})

afterEach(() => {
	vi.unstubAllGlobals()
})

type Result = { isError?: boolean; content: Array<{ text: string }> }

/** The level the agent has on Meta: Full sends as given, Draft sends only a draft a person approved. */
async function setup(mode: 'always_allow' | 'ask_first' = 'ask_first') {
	const actorId = getTestActorId()
	const ws = await insertWorkspace(db, actorId)
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'meta',
			status: 'active',
			externalId: 'meta-test',
			credentials: 'unused',
			createdBy: actorId,
		})
		.returning()
	if (!integration) throw new Error('meta integration was not inserted')
	await insertAgentGrant(db, {
		workspaceId: ws.id,
		integrationId: integration.id,
		actorId: agent.id,
		access: mode === 'always_allow' ? 'read_write' : 'draft',
	})
	const object = await insertObject(db, ws.id, actorId, {
		type: 'task',
		content: 'Hej, tak for din besked.',
		metadata: { kind: 'meta_dm', channel: 'messenger', recipient: 'PSID9', account_id: PAGE },
	})
	const server = createMetaMcpServer({
		db,
		workspaceId: ws.id,
		actorId: agent.id,
		integrationId: integration.id,
		loadCredentials: async () => credentials,
		fetchImpl: fetchMock as unknown as typeof fetch,
		lastCustomerMessage: async () => new Date(Date.now() - 60 * 60 * 1000),
	})
	const tools = (
		server as unknown as {
			_registeredTools: Record<
				string,
				{ handler: (args: unknown, extra: unknown) => Promise<unknown> }
			>
		}
	)._registeredTools
	const call = (args: Record<string, unknown>) =>
		tools.messenger_reply.handler(args, {}).then(
			(r) => r as Result,
			(e: Error) => ({ isError: true, content: [{ text: e.message }] }) as Result,
		)
	const approve = async () => {
		const preview = buildObjectPreview(object)
		if (!preview) throw new Error('not a draft')
		await recordObjectApproval(db, {
			workspaceId: ws.id,
			actorId,
			objectId: object.id,
			objectType: object.type,
			preview,
			via: 'approval',
		})
	}
	const rows = (action: string) =>
		db
			.select()
			.from(events)
			.where(
				and(
					eq(events.workspaceId, ws.id),
					eq(events.entityId, object.id),
					eq(events.action, action),
				),
			)
	return { actorId, agentId: agent.id, ws, object, call, approve, rows }
}

describe('meta reply once-only claim', () => {
	it('sends once when many calls send one approved draft at the same time', async () => {
		const { call, approve, object } = await setup()
		await approve()

		const results = await Promise.all(
			Array.from({ length: 6 }, () => call({ object_id: object.id })),
		)

		expect(sends).toHaveBeenCalledTimes(1)
		expect(results.filter((r) => !r.isError)).toHaveLength(1)
	})

	it('sends once when many calls send one unapproved draft on always allow', async () => {
		const { call, object } = await setup('always_allow')

		await Promise.all(Array.from({ length: 6 }, () => call({ object_id: object.id })))

		expect(sends).toHaveBeenCalledTimes(1)
	})

	it('records one auto-sent audit row for many overlapping calls on always allow', async () => {
		const { call, object, rows } = await setup('always_allow')

		await Promise.all(Array.from({ length: 6 }, () => call({ object_id: object.id })))

		expect(await rows(AUTO_SENT_ACTION)).toHaveLength(1)
	})

	it('writes no auto-sent audit row when another call already holds the claim', async () => {
		const { call, agentId, object, rows } = await setup('always_allow')
		const preview = buildObjectPreview(object)
		if (!preview) throw new Error('not a draft')
		await claimMetaSend(db, {
			workspaceId: object.workspaceId,
			actorId: agentId,
			object: { id: object.id, type: object.type },
			key: metaClaimKey({ approval: null, contentHash: preview.content_hash }),
		})

		const refused = await call({ object_id: object.id })

		expect(refused.isError).toBe(true)
		expect(sends).not.toHaveBeenCalled()
		expect(await rows(AUTO_SENT_ACTION)).toHaveLength(0)
	})

	it('keeps the approval locked when Meta timed out, so a retry does not send twice', async () => {
		const { call, approve, object, rows } = await setup()
		await approve()
		sends.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))

		const first = await call({ object_id: object.id })
		const retry = await call({ object_id: object.id })

		expect(first.isError).toBe(true)
		expect(retry.isError).toBe(true)
		expect(retry.content[0].text).toMatch(/may or may not have reached Meta/)
		expect(sends).toHaveBeenCalledTimes(1)
		expect(await rows(META_SEND_UNKNOWN)).toHaveLength(1)
	})

	it('keeps the approval locked after a Meta server error', async () => {
		const { call, approve, object } = await setup()
		await approve()
		sends.mockResolvedValueOnce(answer({ error: { code: 2, message: 'busy' } }, 503))

		await call({ object_id: object.id })
		const retry = await call({ object_id: object.id })

		expect(retry.isError).toBe(true)
		expect(sends).toHaveBeenCalledTimes(1)
	})

	it('frees the approval when Meta refused the request, and sends on the retry', async () => {
		const { call, approve, object, rows } = await setup()
		await approve()
		sends.mockResolvedValueOnce(answer({ error: { code: 100, message: 'bad recipient' } }, 400))

		const refused = await call({ object_id: object.id })
		const retry = await call({ object_id: object.id })

		expect(refused.isError).toBe(true)
		expect(await rows(META_SEND_RELEASED)).toHaveLength(1)
		expect(retry.isError).toBeUndefined()
		expect(sends).toHaveBeenCalledTimes(2)
	})

	it('claims again after the text is edited and approved anew', async () => {
		const { call, approve, object, ws } = await setup()
		await approve()
		sends.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
		await call({ object_id: object.id })

		const [edited] = await db
			.update(objects)
			.set({ content: 'Hej, tak for din besked. Vi vender tilbage i morgen.' })
			.where(and(eq(objects.id, object.id), eq(objects.workspaceId, ws.id)))
			.returning()
		const preview = buildObjectPreview(edited)
		if (!preview) throw new Error('not a draft')
		await recordObjectApproval(db, {
			workspaceId: ws.id,
			actorId: getTestActorId(),
			objectId: object.id,
			objectType: object.type,
			preview,
			via: 'approval',
		})
		const again = await call({ object_id: object.id })

		expect(again.isError).toBeUndefined()
		expect(sends).toHaveBeenCalledTimes(2)
	})
})
