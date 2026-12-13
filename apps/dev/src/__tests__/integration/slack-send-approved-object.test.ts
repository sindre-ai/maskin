import { events, integrations, objects, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSlackMcpServer } from '../../lib/integrations/providers/slack/mcp-server'
import { DELIVERED_ACTION, recordObjectApproval } from '../../lib/object-delivery'
import { buildObjectPreview } from '../../lib/object-preview'
import { insertActor, insertAgentGrant, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))

/**
 * slack_send_message follows the agent's level on Slack: Full posts the call as given, Draft
 * posts only a draft a person approved, Read refuses. The level, the approval and the once-only
 * rule live in rows and events (bound to a content hash), so they can only be proven against
 * real Postgres. Slack itself is a stubbed fetch here, which says
 * nothing about what Slack does with the call.
 */

const OTHER_CHANNEL_ID = 'C0123456789'
const DM_ID = 'D0123456789'

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
	fetchMock = vi.fn().mockResolvedValue({
		ok: true,
		json: async () => ({ ok: true, ts: '1717000000.000100', channel: OTHER_CHANNEL_ID }),
	} as Response)
	vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
	vi.unstubAllGlobals()
})

/** Shorthand for the level the agent has: always_allow is Full, ask_first is Draft, deny is Read. */
const LEVEL_OF_MODE = { always_allow: 'read_write', ask_first: 'draft', deny: 'read' } as const

async function setup(
	overrides: Record<string, unknown> = {},
	mode: 'always_allow' | 'ask_first' | 'deny' = 'ask_first',
) {
	// The person approves and owns the draft; the agent sends it.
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
		actorId: agent.id,
		access: LEVEL_OF_MODE[mode],
	})
	const object = await insertObject(db, ws.id, actorId, {
		type: 'task',
		content: 'Release 4.2 is out.',
		metadata: { kind: 'slack_message', channel: OTHER_CHANNEL_ID },
		...overrides,
	})
	const server = createSlackMcpServer({
		botToken: 'xoxb-test-token',
		integrationId: integration.id,
		agentLabel: 'Test agent · in test-workspace',
		workspaceId: ws.id,
		actorId: agent.id,
		db,
	})
	const tool = (
		server as unknown as {
			_registeredTools: Record<
				string,
				{ handler: (args: unknown, extra: unknown) => Promise<unknown> }
			>
		}
	)._registeredTools.slack_send_message
	const send = (args: Record<string, unknown>) =>
		tool.handler(args, {}) as Promise<{
			isError?: boolean
			content: Array<{ text: string }>
		}>
	return { actorId, agentId: agent.id, integration, ws, object, send }
}

async function approve(wsId: string, actorId: string, object: typeof objects.$inferSelect) {
	const preview = buildObjectPreview(object)
	if (!preview) throw new Error('not a draft')
	await recordObjectApproval(db, {
		workspaceId: wsId,
		actorId,
		objectId: object.id,
		objectType: object.type,
		preview,
		via: 'approval',
	})
}

describe('slack_send_message follows the level', () => {
	it('posts a call with a channel and text when the agent is on Full', async () => {
		const { send } = await setup({}, 'always_allow')
		const result = await send({ channel: OTHER_CHANNEL_ID, text: 'main is red' })
		expect(result.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(1)
		const body = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string)
		expect(body.channel).toBe(OTHER_CHANNEL_ID)
		expect(body.text).toBe('main is red')
	})

	it('posts to a direct message when the agent is on Full', async () => {
		const { send } = await setup({}, 'always_allow')
		const result = await send({ channel: DM_ID, text: 'hello' })
		expect(result.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('posts a draft nobody approved when the agent is on Full, and records it', async () => {
		const { send, object, ws } = await setup({}, 'always_allow')
		const result = await send({ object_id: object.id })
		expect(result.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(1)
		const delivered = await db
			.select()
			.from(events)
			.where(
				and(
					eq(events.entityId, object.id),
					eq(events.action, DELIVERED_ACTION),
					eq(events.workspaceId, ws.id),
				),
			)
		expect(delivered).toHaveLength(1)
		// One draft is one post, with or without an approval.
		const again = await send({ object_id: object.id })
		expect(again.isError).toBe(true)
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('refuses a call with a channel and text when the agent is on Draft, and posts nothing', async () => {
		const { send } = await setup()
		const result = await send({ channel: OTHER_CHANNEL_ID, text: 'hello' })
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toMatch(/wait for a person/)
		expect(result.content[0].text).toMatch(/approve_draft_from_chat/)
		expect(result.content[0].text).toMatch(/object_id/)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('refuses every call when the agent is on Read, even an approved draft', async () => {
		const { send, object, ws, actorId } = await setup({}, 'deny')
		await approve(ws.id, actorId, object)
		const direct = await send({ channel: OTHER_CHANNEL_ID, text: 'hello' })
		const draft = await send({ object_id: object.id })
		expect(direct.isError).toBe(true)
		expect(draft.isError).toBe(true)
		expect(draft.content[0].text).toMatch(/only has Read/)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('refuses a draft nobody approved, and posts nothing', async () => {
		const { send, object } = await setup()
		const result = await send({ object_id: object.id })
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toMatch(/No person has approved/)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('refuses an object that is not a Slack message draft', async () => {
		const { send, object } = await setup({ metadata: { kind: 'email', to: 'a@example.com' } })
		const result = await send({ object_id: object.id })
		expect(result.isError).toBe(true)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('posts the approved text to the filed channel, once, and records the delivery', async () => {
		const { send, object, ws, actorId } = await setup()
		await approve(ws.id, actorId, object)

		const result = await send({ object_id: object.id })

		expect(result.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(1)
		const body = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string)
		expect(body.channel).toBe(OTHER_CHANNEL_ID)
		expect(body.text).toBe('Release 4.2 is out.')
		const delivered = await db
			.select()
			.from(events)
			.where(
				and(
					eq(events.entityId, object.id),
					eq(events.action, DELIVERED_ACTION),
					eq(events.workspaceId, ws.id),
				),
			)
		expect(delivered).toHaveLength(1)
		expect(delivered[0].data).toMatchObject({
			provider: 'slack',
			content_hash: buildObjectPreview(object)?.content_hash,
		})

		const again = await send({ object_id: object.id })
		expect(again.isError).toBe(true)
		expect(again.content[0].text).toMatch(/already been posted/)
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('ignores text and channel passed alongside an approved draft', async () => {
		const { send, object, ws, actorId } = await setup()
		await approve(ws.id, actorId, object)
		await send({ object_id: object.id, channel: 'C0999999999', text: 'something else' })
		const body = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string)
		expect(body.channel).toBe(OTHER_CHANNEL_ID)
		expect(body.text).toBe('Release 4.2 is out.')
	})

	it('withdraws the approval when the text is edited afterwards', async () => {
		const { send, object, ws, actorId } = await setup()
		await approve(ws.id, actorId, object)
		await db
			.update(objects)
			.set({ content: 'Release 4.2 is out, and so is 4.3.' })
			.where(eq(objects.id, object.id))

		const result = await send({ object_id: object.id })
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toMatch(/No person has approved/)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('withdraws the approval when the channel is changed afterwards', async () => {
		const { send, object, ws, actorId } = await setup()
		await approve(ws.id, actorId, object)
		await db
			.update(objects)
			.set({ metadata: { kind: 'slack_message', channel: 'C0888888888' } })
			.where(eq(objects.id, object.id))

		const result = await send({ object_id: object.id })
		expect(result.isError).toBe(true)
		expect(fetchMock).not.toHaveBeenCalled()
	})
})

describe('slack_update_message follows the level', () => {
	const TS = '1717000000.000100'

	async function setupUpdate(
		overrides: Record<string, unknown> = {},
		mode: 'always_allow' | 'ask_first' | 'deny' = 'ask_first',
	) {
		const base = await setup({ content: 'Release 4.2 is out (fixed link).', ...overrides }, mode)
		const server = createSlackMcpServer({
			botToken: 'xoxb-test-token',
			integrationId: base.integration.id,
			agentLabel: 'Test agent · in test-workspace',
			workspaceId: base.ws.id,
			actorId: base.agentId,
			db,
		})
		const tool = (
			server as unknown as {
				_registeredTools: Record<
					string,
					{ handler: (args: unknown, extra: unknown) => Promise<unknown> }
				>
			}
		)._registeredTools.slack_update_message
		const update = (args: Record<string, unknown>) =>
			tool.handler(args, {}) as Promise<{
				isError?: boolean
				content: Array<{ text: string }>
			}>
		return { ...base, update }
	}

	function sentToSlack() {
		return fetchMock.mock.calls.map((c) => ({
			url: c[0] as string,
			body: JSON.parse((c[1] as RequestInit).body as string),
		}))
	}

	it('refuses a direct edit with a channel and text when the agent is on Draft', async () => {
		const { update } = await setupUpdate()
		const result = await update({ channel: OTHER_CHANNEL_ID, ts: TS, text: 'rewritten' })
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toMatch(/wait for a person/)
		expect(result.content[0].text).toMatch(/object_id/)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('edits directly in any channel when the agent is on Full', async () => {
		const { update } = await setupUpdate({}, 'always_allow')
		const result = await update({ channel: OTHER_CHANNEL_ID, ts: TS, text: 'main is green' })
		expect(result.isError).toBeUndefined()
		const [call] = sentToSlack()
		expect(call.url).toBe('https://slack.com/api/chat.update')
		expect(call.body).toMatchObject({ channel: OTHER_CHANNEL_ID, ts: TS, text: 'main is green' })
	})

	it('refuses an edit when the agent is on Read', async () => {
		const { update } = await setupUpdate({}, 'deny')
		const result = await update({ channel: OTHER_CHANNEL_ID, ts: TS, text: 'rewritten' })
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toMatch(/only has Read/)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('refuses a draft nobody approved, and changes nothing', async () => {
		const { update, object } = await setupUpdate()
		const result = await update({ object_id: object.id, ts: TS })
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toMatch(/No person has approved/)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('applies the approved text to the filed channel, once, and records it', async () => {
		const { update, object, ws, actorId } = await setupUpdate()
		await approve(ws.id, actorId, object)

		const result = await update({ object_id: object.id, ts: TS })

		expect(result.isError).toBeUndefined()
		const calls = sentToSlack()
		expect(calls).toHaveLength(1)
		expect(calls[0].url).toBe('https://slack.com/api/chat.update')
		expect(calls[0].body).toEqual({
			channel: OTHER_CHANNEL_ID,
			ts: TS,
			text: 'Release 4.2 is out (fixed link).',
		})
		const delivered = await db
			.select()
			.from(events)
			.where(
				and(
					eq(events.entityId, object.id),
					eq(events.action, DELIVERED_ACTION),
					eq(events.workspaceId, ws.id),
				),
			)
		expect(delivered).toHaveLength(1)
		expect(delivered[0].data).toMatchObject({ provider: 'slack', ts: TS })

		const again = await update({ object_id: object.id, ts: TS })
		expect(again.isError).toBe(true)
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('ignores channel and text passed alongside an approved draft', async () => {
		const { update, object, ws, actorId } = await setupUpdate()
		await approve(ws.id, actorId, object)
		await update({ object_id: object.id, ts: TS, channel: 'C0999999999', text: 'something else' })
		expect(sentToSlack()[0].body).toMatchObject({
			channel: OTHER_CHANNEL_ID,
			text: 'Release 4.2 is out (fixed link).',
		})
	})

	it('withdraws the approval when the text is edited afterwards', async () => {
		const { update, object, ws, actorId } = await setupUpdate()
		await approve(ws.id, actorId, object)
		await db
			.update(objects)
			.set({ content: 'Something nobody approved.' })
			.where(eq(objects.id, object.id))

		const result = await update({ object_id: object.id, ts: TS })
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toMatch(/No person has approved/)
		expect(fetchMock).not.toHaveBeenCalled()
	})
})
