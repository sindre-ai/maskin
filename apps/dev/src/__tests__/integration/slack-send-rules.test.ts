import { events, heldSends, integrations, mandates, objects } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSlackMcpServer } from '../../lib/integrations/providers/slack/mcp-server'
import { AUTO_SENT_ACTION, DELIVERED_ACTION, recordObjectApproval } from '../../lib/object-delivery'
import { buildObjectPreview } from '../../lib/object-preview'
import { insertAgentGrant, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))

/**
 * The mandate rules on the Slack send and edit tools. The rules apply only to a send that goes out
 * with no person's yes on the exact text, and only once the workspace has a row. A workspace with
 * no rows keeps today's behaviour (before and after test per workspace). Slack itself is a stubbed
 * fetch here.
 */

const CHANNEL_ID = 'C0123456789'

let fetchMock: ReturnType<typeof vi.fn>
/** Whether the channel read answers as a Slack Connect channel, which reaches outside. */
let channelShared = false

beforeEach(() => {
	channelShared = false
	fetchMock = vi.fn(async (input: unknown) => {
		const url = String(input)
		if (url.includes('/conversations.info')) {
			return {
				ok: true,
				json: async () => ({
					ok: true,
					channel: {
						id: CHANNEL_ID,
						is_shared: channelShared,
						is_ext_shared: false,
						is_org_shared: false,
						is_pending_ext_shared: false,
					},
				}),
			} as Response
		}
		return {
			ok: true,
			json: async () => ({ ok: true, ts: '1717000000.000100', channel: CHANNEL_ID }),
		} as Response
	})
	vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
	vi.unstubAllGlobals()
})

/** The calls that actually post or edit, so the channel-audience read is not counted as a send. */
const chatCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).includes('/chat.'))

type Handler = (args: unknown, extra: unknown) => Promise<unknown>
type Result = { isError?: boolean; content: Array<{ text: string }> }

async function setup(withRow: boolean, tier: 'ask' | 'do_and_tell' | 'check_then_do' = 'ask') {
	const actorId = getTestActorId()
	const ws = await insertWorkspace(db, actorId)
	// The agent has Full on Slack, so a direct post goes out as given and only the rules can hold it.
	const [integration] = await db
		.insert(integrations)
		.values({
			workspaceId: ws.id,
			provider: 'slack',
			status: 'active',
			externalId: 'T0123',
			credentials: 'unused',
			createdBy: actorId,
		})
		.returning()
	if (!integration) throw new Error('slack integration was not inserted')
	await insertAgentGrant(db, {
		workspaceId: ws.id,
		integrationId: integration.id,
		actorId,
		access: 'read_write',
	})
	if (withRow) {
		await db
			.insert(mandates)
			.values({ workspaceId: ws.id, kind: 'slack_message', tier, source: 'person' })
	}
	const object = await insertObject(db, ws.id, actorId, {
		type: 'task',
		content: 'Release 4.2 is out.',
		metadata: { kind: 'slack_message', channel: CHANNEL_ID },
	})
	const server = createSlackMcpServer({
		botToken: 'xoxb-test-token',
		integrationId: integration.id,
		agentLabel: 'Test agent · in test-workspace',
		workspaceId: ws.id,
		actorId,
		db,
	})
	const tools = (server as unknown as { _registeredTools: Record<string, { handler: Handler }> })
		._registeredTools
	const call = (name: string, args: Record<string, unknown>) =>
		tools[name]?.handler(args, {}) as Promise<Result>
	return { actorId, ws, object, call }
}

describe('Slack sends with the mandate rules', () => {
	it('posts a direct call as today when the workspace has no rows', async () => {
		const { call } = await setup(false)
		const result = await call('slack_send_message', { channel: CHANNEL_ID, text: 'main is red' })
		expect(result.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('holds a direct call from the first row on, and names the cause', async () => {
		const { call } = await setup(true)
		const result = await call('slack_send_message', { channel: CHANNEL_ID, text: 'main is red' })
		expect(result.isError).toBe(true)
		expect(result.content[0]?.text).toContain('Not sent.')
		// A regular channel of this workspace is internal, so the row causes the ask, not the floor.
		expect(result.content[0]?.text).toContain('The rule for Slack message is Ask')
		expect(chatCalls()).toHaveLength(0)
	})

	it('holds a Full agent on a Check row for the check, and names the checker tool and the chat yes', async () => {
		const { call, object } = await setup(true, 'check_then_do')
		const result = await call('slack_send_message', { object_id: object.id })
		expect(result.isError).toBe(true)
		const text = result.content[0]?.text ?? ''
		expect(text).toContain('Not sent.')
		expect(text).toContain('No checker has read this text yet')
		expect(text).toContain('submit_check_result')
		expect(text).toContain('approve_draft_from_chat')
		// Full on Slack: the save-a-draft next step and the Draft access wording do not apply.
		expect(text).not.toContain('Draft access')
		expect(text).not.toContain('Save the exact text as an object')
		expect(chatCalls()).toHaveLength(0)
	})

	it('holds an unapproved draft from the first row on, and does not log it as sent', async () => {
		const { call, object, ws } = await setup(true)
		const result = await call('slack_send_message', { object_id: object.id })
		expect(result.isError).toBe(true)
		expect(result.content[0]?.text).toContain('Not sent.')
		expect(chatCalls()).toHaveLength(0)
		const logged = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, object.id), eq(events.workspaceId, ws.id)))
		expect(logged.some((e) => e.action === DELIVERED_ACTION)).toBe(false)
		expect(logged.some((e) => e.action === AUTO_SENT_ACTION)).toBe(false)
	})

	it('posts a draft a person approved, whatever the rows say', async () => {
		const { call, object, ws, actorId } = await setup(true)
		const [row] = await db.select().from(objects).where(eq(objects.id, object.id))
		const preview = buildObjectPreview(row as typeof objects.$inferSelect)
		if (!preview) throw new Error('not a draft')
		await recordObjectApproval(db, {
			workspaceId: ws.id,
			actorId,
			objectId: object.id,
			objectType: 'task',
			preview,
			via: 'approval',
		})
		const result = await call('slack_send_message', { object_id: object.id })
		expect(result.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('holds a direct edit from the first row on', async () => {
		const { call } = await setup(true)
		const result = await call('slack_update_message', {
			channel: CHANNEL_ID,
			ts: '1717000000.000100',
			text: 'fixed',
		})
		expect(result.isError).toBe(true)
		expect(result.content[0]?.text).toContain('Not sent.')
		expect(chatCalls()).toHaveLength(0)
	})

	it('asks on a shared channel even with a Do and tell row, and holds nothing', async () => {
		channelShared = true
		const { call, object, ws } = await setup(true, 'do_and_tell')
		const result = await call('slack_send_message', { object_id: object.id })
		// A Slack Connect channel reaches outside, so first contact is a hard floor: no row holds it.
		expect(result.isError).toBe(true)
		expect(result.content[0]?.text).toContain('First contact')
		expect(chatCalls()).toHaveLength(0)
		expect(await db.select().from(heldSends).where(eq(heldSends.workspaceId, ws.id))).toHaveLength(
			0,
		)
	})
})
