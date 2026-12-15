import { heldSends, integrations, mandates } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encrypt } from '../../lib/crypto'
import { releaseDueSends, unregisterHeldSendSender } from '../../lib/held-sends/release'
import { registerHeldSendSenders } from '../../lib/held-sends/senders'
import { createSlackMcpServer } from '../../lib/integrations/providers/slack/mcp-server'
import { setMandateRow } from '../../lib/mandates/rows'
import {
	ensureWorkspaceMember,
	insertActor,
	insertAgentGrant,
	insertObject,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))

/**
 * The Slack send tool with a Do and tell row, end to end: the tool holds instead of posting, and the
 * released row goes out through the real Slack sender. A thread reply's parent ts is named in the
 * call rather than written on the draft, so this also proves the hold carries it and the release
 * replays it. Without the hold the fetch below would fire on the first call.
 */

const CHANNEL_ID = 'C0123456789'
const THREAD_TS = '1717000000.000100'
const MESSAGE_TS = '1717000000.000300'

/** Every kind registerHeldSendSenders writes, so one test cannot leak a sender into the next. */
const KINDS = [
	'email',
	'agent_email',
	'slack_message',
	'slack_edit',
	'linkedin_message',
	'linkedin_inmail',
	'linkedin_connection_request',
	'linkedin_post',
	'linkedin_comment',
	'linkedin_comment_reply',
	'linkedin_post_edit',
]

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
	fetchMock = vi.fn(async (input: unknown) => {
		const url = String(input)
		// A regular channel of this workspace is internal, so a Do and tell row can hold it.
		if (url.includes('/conversations.info')) {
			return {
				ok: true,
				json: async () => ({
					ok: true,
					channel: {
						id: CHANNEL_ID,
						is_shared: false,
						is_ext_shared: false,
						is_org_shared: false,
						is_pending_ext_shared: false,
					},
				}),
			} as Response
		}
		return {
			ok: true,
			json: async () => ({ ok: true, ts: '1717000001.000200', channel: CHANNEL_ID }),
		} as Response
	})
	vi.stubGlobal('fetch', fetchMock)
})

/** The calls that actually post or edit, so the channel-audience read is not counted as a send. */
const chatCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).includes('/chat.'))

afterEach(() => {
	vi.unstubAllGlobals()
	for (const kind of KINDS) unregisterHeldSendSender(kind)
})

type Handler = (args: unknown, extra: unknown) => Promise<unknown>
type Result = { isError?: boolean; content: Array<{ text: string }> }

async function setup() {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent', name: 'Slack sender test agent' })
	await ensureWorkspaceMember(db, ws.id, agent.id)
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'slack',
			status: 'active',
			externalId: 'T0123',
			credentials: encrypt(JSON.stringify({ accessToken: 'xoxb-test-token' })),
			createdBy: human,
		})
		.returning()
	if (!integration) throw new Error('slack integration was not inserted')
	// Full on Slack: the level alone would send at once, so only a row can hold this.
	await insertAgentGrant(db, {
		workspaceId: ws.id,
		integrationId: integration.id,
		actorId: agent.id,
		access: 'read_write',
	})
	const draft = await insertObject(db, ws.id, agent.id, {
		type: 'task',
		status: 'todo',
		content: 'Release 4.2 is out.',
		metadata: { kind: 'slack_message', channel: CHANNEL_ID },
	})
	if (!draft) throw new Error('draft was not inserted')
	const server = createSlackMcpServer({
		botToken: 'xoxb-test-token',
		integrationId: integration.id,
		agentLabel: 'Slack sender · AI agent · in test-workspace',
		workspaceId: ws.id,
		actorId: agent.id,
		db,
	})
	const tools = (server as unknown as { _registeredTools: Record<string, { handler: Handler }> })
		._registeredTools
	const call = (name: string, args: Record<string, unknown>) =>
		tools[name]?.handler(args, {}) as Promise<Result>
	return { human, ws, agent, integration, draft, call }
}
type Setup = Awaited<ReturnType<typeof setup>>

const heldRows = (s: Setup) => db.select().from(heldSends).where(eq(heldSends.workspaceId, s.ws.id))

async function setRow(s: Setup): Promise<string> {
	return setMandateRow(db, {
		workspaceId: s.ws.id,
		actorId: s.human,
		agentId: null,
		kind: 'slack_message',
		audience: null,
		initiator: null,
		tier: 'do_and_tell',
	})
}

async function windowPasses(id: string) {
	await db
		.update(heldSends)
		.set({ releaseAt: sql`now() - interval '1 second'` })
		.where(eq(heldSends.id, id))
}

describe('the Slack send tool with a Do and tell row', () => {
	it('holds a draft reply instead of posting it, and keeps its thread on the hold', async () => {
		const s = await setup()
		const mandateId = await setRow(s)
		const result = await s.call('slack_send_message', {
			object_id: s.draft.id,
			thread_ts: THREAD_TS,
		})
		expect(result.isError).toBeUndefined()
		expect(result.content[0]?.text).toContain('Held for 15 minutes')
		expect(chatCalls()).toHaveLength(0)

		const rows = await heldRows(s)
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			kind: 'slack_message',
			objectId: s.draft.id,
			agentId: s.agent.id,
			integrationId: s.integration.id,
			mandateId,
			tier: 'do_and_tell',
			target: THREAD_TS,
			status: 'held',
		})
	})

	it('releases the reply into its thread through the real Slack sender', async () => {
		const s = await setup()
		await setRow(s)
		await s.call('slack_send_message', { object_id: s.draft.id, thread_ts: THREAD_TS })
		const [held] = await heldRows(s)
		if (!held) throw new Error('the send was not held')

		registerHeldSendSenders()
		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 1 })

		expect(chatCalls()).toHaveLength(1)
		const [, init] = chatCalls()[0] as [string, { body: string }]
		expect(JSON.parse(init.body)).toMatchObject({
			channel: CHANNEL_ID,
			text: 'Release 4.2 is out.',
			thread_ts: THREAD_TS,
		})
		expect((await heldRows(s))[0]).toMatchObject({ status: 'released' })
	})

	it('posts at once when the workspace has no row', async () => {
		const s = await setup()
		const result = await s.call('slack_send_message', { object_id: s.draft.id })
		expect(result.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(await heldRows(s)).toHaveLength(0)
		expect(await db.select().from(mandates).where(eq(mandates.workspaceId, s.ws.id))).toHaveLength(
			0,
		)
	})
})

describe('the Slack edit tool with a Do and tell row', () => {
	it('holds the edit instead of changing the message, and records the message to edit', async () => {
		const s = await setup()
		const mandateId = await setRow(s)
		const result = await s.call('slack_update_message', {
			object_id: s.draft.id,
			ts: MESSAGE_TS,
		})
		expect(result.isError).toBeUndefined()
		expect(result.content[0]?.text).toContain('Held for 15 minutes')
		expect(chatCalls()).toHaveLength(0)

		const rows = await heldRows(s)
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			kind: 'slack_edit',
			objectId: s.draft.id,
			agentId: s.agent.id,
			integrationId: s.integration.id,
			mandateId,
			tier: 'do_and_tell',
			target: MESSAGE_TS,
			status: 'held',
		})
	})

	it('releases the edit through the real Slack sender as a chat.update', async () => {
		const s = await setup()
		await setRow(s)
		await s.call('slack_update_message', { object_id: s.draft.id, ts: MESSAGE_TS })
		const [held] = await heldRows(s)
		if (!held) throw new Error('the edit was not held')

		registerHeldSendSenders()
		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 1 })

		expect(chatCalls()).toHaveLength(1)
		const [url, init] = chatCalls()[0] as [string, { body: string }]
		expect(url).toContain('/chat.update')
		expect(JSON.parse(init.body)).toMatchObject({
			channel: CHANNEL_ID,
			ts: MESSAGE_TS,
			text: 'Release 4.2 is out.',
		})
		expect((await heldRows(s))[0]).toMatchObject({ status: 'released' })
	})

	it('edits at once when the workspace has no row', async () => {
		const s = await setup()
		const result = await s.call('slack_update_message', {
			object_id: s.draft.id,
			ts: MESSAGE_TS,
		})
		expect(result.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(await heldRows(s)).toHaveLength(0)
	})
})
