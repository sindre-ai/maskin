import { events, integrations, objects, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSlackMcpServer } from '../../lib/integrations/providers/slack/mcp-server'
import {
	SLACK_SEND_RELEASED,
	SLACK_SEND_UNKNOWN,
	claimSlackSend,
	slackClaimKey,
} from '../../lib/integrations/providers/slack/send-claim'
import { AUTO_SENT_ACTION, recordObjectApproval } from '../../lib/object-delivery'
import { buildObjectPreview } from '../../lib/object-preview'
import { insertActor, insertAgentGrant, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

vi.mock('../../lib/analytics/posthog', () => ({
	capturePosthogEvent: vi.fn().mockResolvedValue(undefined),
}))

/**
 * One approval is one Slack post (or edit). Slack has no idempotency key, so the claim in
 * slack/send-claim.ts is what stops two overlapping calls both posting. It has to be proven
 * against real Postgres with calls that overlap; Slack itself is a stubbed fetch here.
 */

const CHANNEL_ID = 'C0123456789'
const TS = '1717000000.000100'

let fetchMock: ReturnType<typeof vi.fn>

const slackAnswers = (json: unknown = { ok: true, ts: TS, channel: CHANNEL_ID }) =>
	({ ok: true, status: 200, json: async () => json }) as Response
// Slow enough that overlapping calls are all past their checks before the first one finishes.
const slowOk = () =>
	new Promise<Response>((resolve) => setTimeout(() => resolve(slackAnswers()), 60))

beforeEach(() => {
	fetchMock = vi.fn().mockImplementation(slowOk)
	vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
	vi.unstubAllGlobals()
})

type Result = { isError?: boolean; content: Array<{ text: string }> }

/** The level the agent has on Slack: Full posts as given, Draft posts only a draft a person approved. */
async function setup(mode: 'always_allow' | 'ask_first' = 'ask_first') {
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
		access: mode === 'always_allow' ? 'read_write' : 'draft',
	})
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
		actorId: agent.id,
		db,
	})
	const tools = (
		server as unknown as {
			_registeredTools: Record<
				string,
				{ handler: (args: unknown, extra: unknown) => Promise<unknown> }
			>
		}
	)._registeredTools
	const call = (name: string, args: Record<string, unknown>) =>
		tools[name].handler(args, {}).then(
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
	const claimEvents = (action: string) =>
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
	return { actorId, agentId: agent.id, ws, object, call, approve, claimEvents }
}

describe('slack_send_message once-only claim', () => {
	it('posts once when many calls send one approved draft at the same time', async () => {
		const { call, approve, object } = await setup()
		await approve()

		const results = await Promise.all(
			Array.from({ length: 6 }, () => call('slack_send_message', { object_id: object.id })),
		)

		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(results.filter((r) => !r.isError)).toHaveLength(1)
	})

	it('posts once when many calls send one unapproved draft on always allow', async () => {
		const { call, object } = await setup('always_allow')

		await Promise.all(
			Array.from({ length: 6 }, () => call('slack_send_message', { object_id: object.id })),
		)

		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('records one auto-sent audit row for many overlapping calls on always allow', async () => {
		const { call, object, claimEvents } = await setup('always_allow')

		await Promise.all(
			Array.from({ length: 6 }, () => call('slack_send_message', { object_id: object.id })),
		)

		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(await claimEvents(AUTO_SENT_ACTION)).toHaveLength(1)
	})

	it('writes no auto-sent audit row when another call already holds the claim', async () => {
		const { call, agentId, object, claimEvents } = await setup('always_allow')
		const preview = buildObjectPreview(object)
		if (!preview) throw new Error('not a draft')
		// Another caller owns this draft's claim, so this call never reaches Slack. It must not
		// record an auto-send, because nothing went out.
		await claimSlackSend(db, {
			workspaceId: object.workspaceId,
			actorId: agentId,
			object: { id: object.id, type: object.type },
			key: slackClaimKey({ approval: null, contentHash: preview.content_hash }),
		})

		const refused = await call('slack_send_message', { object_id: object.id })

		expect(refused.isError).toBe(true)
		expect(fetchMock).not.toHaveBeenCalled()
		expect(await claimEvents(AUTO_SENT_ACTION)).toHaveLength(0)
	})

	it('keeps the approval locked when Slack timed out, so a retry does not post twice', async () => {
		const { call, approve, object, claimEvents } = await setup()
		await approve()
		fetchMock.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))

		const first = await call('slack_send_message', { object_id: object.id })
		const retry = await call('slack_send_message', { object_id: object.id })

		expect(first.isError).toBe(true)
		expect(retry.isError).toBe(true)
		expect(retry.content[0].text).toMatch(/may or may not have reached Slack/)
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(await claimEvents('slack_send_unknown')).toHaveLength(1)
	})

	it('keeps the approval locked after a Slack server error', async () => {
		const { call, approve, object } = await setup()
		await approve()
		fetchMock.mockResolvedValueOnce({
			ok: false,
			status: 502,
			text: async () => 'Bad gateway',
		} as unknown as Response)

		await call('slack_send_message', { object_id: object.id })
		const retry = await call('slack_send_message', { object_id: object.id })

		expect(retry.isError).toBe(true)
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('frees the approval when Slack refused the post, and posts on the retry', async () => {
		const { call, approve, object, claimEvents } = await setup()
		await approve()
		fetchMock.mockResolvedValueOnce(slackAnswers({ ok: false, error: 'channel_not_found' }))

		const refused = await call('slack_send_message', { object_id: object.id })
		const retry = await call('slack_send_message', { object_id: object.id })

		expect(refused.isError).toBe(true)
		expect(await claimEvents(SLACK_SEND_RELEASED)).toHaveLength(1)
		expect(retry.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	it('claims again after the text is edited and approved anew', async () => {
		const { call, approve, object, ws } = await setup()
		await approve()
		fetchMock.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
		await call('slack_send_message', { object_id: object.id })

		const [edited] = await db
			.update(objects)
			.set({ content: 'Release 4.2 is out, for real.' })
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
		const again = await call('slack_send_message', { object_id: object.id })

		expect(again.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})
})

describe('slack_update_message once-only claim', () => {
	it('edits once when many calls use one approved draft at the same time', async () => {
		const { call, approve, object } = await setup()
		await approve()

		await Promise.all(
			Array.from({ length: 6 }, () =>
				call('slack_update_message', { object_id: object.id, ts: TS }),
			),
		)

		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(fetchMock.mock.calls[0]?.[0]).toBe('https://slack.com/api/chat.update')
	})

	it('keeps the approval locked when the edit timed out', async () => {
		const { call, approve, object } = await setup()
		await approve()
		fetchMock.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))

		const first = await call('slack_update_message', { object_id: object.id, ts: TS })
		const retry = await call('slack_update_message', { object_id: object.id, ts: TS })

		expect(first.isError).toBe(true)
		expect(retry.content[0].text).toMatch(/may or may not have reached Slack/)
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})

	it('frees the approval when Slack refused the edit for a missing scope, and edits on the retry', async () => {
		const { call, approve, object, claimEvents } = await setup()
		await approve()
		// Slack clearly refused: nothing reached the message, so the approval must stay usable.
		fetchMock.mockResolvedValueOnce(
			slackAnswers({ ok: false, error: 'missing_scope', needed: 'chat:write' }),
		)

		const refused = await call('slack_update_message', { object_id: object.id, ts: TS })
		const retry = await call('slack_update_message', { object_id: object.id, ts: TS })

		expect(refused.isError).toBe(true)
		expect(refused.content[0]?.text).toContain('Reconnect Slack')
		expect(await claimEvents(SLACK_SEND_RELEASED)).toHaveLength(1)
		expect(await claimEvents(SLACK_SEND_UNKNOWN)).toHaveLength(0)
		expect(retry.isError).toBeUndefined()
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})
})
