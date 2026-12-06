import { events, mandates, relationships } from '@maskin/db/schema'
import { GATE_DECISION_ACTION, GATE_FOLLOW_UP_ACTION } from '@maskin/shared'
import { and, count, eq } from 'drizzle-orm'
import { decideAction } from '../../lib/mandates/decide'
import { resolveInitiator } from '../../lib/mandates/initiator'
import { recordGateDecision, recordGateFollowUp } from '../../lib/mandates/record'
import { replayStoredDecision } from '../../lib/mandates/replay'
import { loadMandateRows, setMandateRow } from '../../lib/mandates/rows'
import type { ActionDescription } from '../../lib/mandates/types'
import { listGateDecisions, loadWhy } from '../../lib/mandates/why'
import {
	ensureWorkspaceMember,
	insertActor,
	insertConversation,
	insertObject,
	insertSession,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: routes } = await import('../../routes/gate-records')

function buildApp() {
	return createIntegrationApp({ path: '/api/gate-records', module: routes as never })
}

function get(workspaceId: string, path: string) {
	return new Request(`http://localhost/api/gate-records${path}`, {
		headers: { 'X-Workspace-Id': workspaceId },
	})
}

async function setup() {
	const ownerId = getTestActorId()
	const ws = await insertWorkspace(db, ownerId)
	const agent = await insertActor(db, { type: 'agent' })
	await ensureWorkspaceMember(db, ws.id, agent.id)
	return { ownerId, ws, agent }
}

function describeSend(
	agentId: string,
	overrides: Partial<ActionDescription> = {},
): ActionDescription {
	return {
		agentId,
		kind: 'email',
		write: true,
		audience: 'existing_thread',
		initiator: 'person',
		ownWork: false,
		floor: null,
		viaDraft: true,
		approvalPath: true,
		...overrides,
	}
}

async function eventCount(workspaceId: string) {
	const [r] = await db
		.select({ n: count() })
		.from(events)
		.where(eq(events.workspaceId, workspaceId))
	return r?.n ?? 0
}

describe('resolveInitiator', () => {
	it('reads routine from a cron trigger and agent from a spawning session, never from the caller', async () => {
		const { ownerId, ws, agent } = await setup()
		const cron = await insertTrigger(db, ws.id, ownerId, agent.id, { type: 'cron', config: {} })
		const routineSession = await insertSession(db, ws.id, agent.id, ownerId, { triggerId: cron.id })
		expect(await resolveInitiator(db, routineSession.id)).toBe('routine')

		const spawned = await insertSession(db, ws.id, agent.id, ownerId, {
			spawnedBySessionId: routineSession.id,
		})
		expect(await resolveInitiator(db, spawned.id)).toBe('agent')
	})

	it('reads person from the chat message that started the session', async () => {
		const { ownerId, ws, agent } = await setup()
		const conversation = await insertConversation(db, ws.id, ownerId)
		const session = await insertSession(db, ws.id, agent.id, ownerId, {
			conversationId: conversation.id,
		})
		const { messages } = await import('@maskin/db/schema')
		const [message] = await db
			.insert(messages)
			.values({ conversationId: conversation.id, actorId: ownerId, content: 'Please reply' })
			.returning()
		await db.insert(relationships).values({
			sourceType: 'conversation',
			sourceId: conversation.id,
			targetType: 'session',
			targetId: session.id,
			type: 'spawned',
			metadata: { messageId: message?.id } as never,
			createdBy: agent.id,
		})
		expect(await resolveInitiator(db, session.id)).toBe('person')
	})

	it('is unknown for a session with no trigger, spawner or chat, and for no session', async () => {
		const { ownerId, ws, agent } = await setup()
		const bare = await insertSession(db, ws.id, agent.id, ownerId)
		expect(await resolveInitiator(db, bare.id)).toBe('unknown')
		expect(await resolveInitiator(db, null)).toBe('unknown')
		const event = await insertTrigger(db, ws.id, ownerId, agent.id, { type: 'event' })
		const viaEvent = await insertSession(db, ws.id, agent.id, ownerId, { triggerId: event.id })
		expect(await resolveInitiator(db, viaEvent.id)).toBe('unknown')
	})
})

describe('recordGateDecision', () => {
	it('writes one record under the object, with the same wording the agent is given', async () => {
		const { ownerId, ws, agent } = await setup()
		const draft = await insertObject(db, ws.id, ownerId)
		const session = await insertSession(db, ws.id, agent.id, ownerId)
		const description = describeSend(agent.id, { initiator: 'unknown' })
		const decision = decideAction(description, [], 'draft')

		const recorded = await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: session.id,
			description,
			decision,
			kindLabel: 'email',
			objectId: draft.id,
		})

		const rows = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, draft.id), eq(events.action, GATE_DECISION_ACTION)))
		expect(rows).toHaveLength(1)
		const data = rows[0]?.data as Record<string, unknown>
		expect(rows[0]?.entityType).toBe('object')
		expect(data.wording).toEqual(recorded.wording)
		expect(data.outcome).toBe('ask')
		expect(data.inputs).toMatchObject({ level: 'draft', rowId: null, initiator: 'unknown' })
		// The record holds the structured description and never any message text.
		expect(Object.keys(data.description as object).sort()).toEqual(
			[
				'agentId',
				'approvalPath',
				'audience',
				'floor',
				'initiator',
				'kind',
				'ownWork',
				'viaDraft',
				'write',
			].sort(),
		)
	})

	it('writes the initiator from the server records, not from the description it was given', async () => {
		const { ownerId, ws, agent } = await setup()
		const cron = await insertTrigger(db, ws.id, ownerId, agent.id, { type: 'cron', config: {} })
		const session = await insertSession(db, ws.id, agent.id, ownerId, { triggerId: cron.id })
		// The caller claims a person started the run.
		const description = describeSend(agent.id, { initiator: 'person' })
		const decision = decideAction(description, [], 'full')

		const recorded = await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: session.id,
			description,
			decision,
		})
		expect(recorded.initiator).toBe('routine')
		const why = await loadWhy(db, ws.id, session.id)
		expect(why.decisions[0]).toMatchObject({ initiator: 'routine', nobodyWatching: true })
		const [row] = await db.select().from(events).where(eq(events.id, recorded.eventId))
		expect((row?.data as { inputs: { initiator: string } }).inputs.initiator).toBe('routine')
	})

	it('points the record at the event that started the session, and says not recorded where it is missing', async () => {
		const { ownerId, ws, agent } = await setup()
		const session = await insertSession(db, ws.id, agent.id, ownerId)
		const [started] = await db
			.insert(events)
			.values({
				workspaceId: ws.id,
				actorId: agent.id,
				action: 'session_created',
				entityType: 'session',
				entityId: session.id,
			})
			.returning()
		const description = describeSend(agent.id, { initiator: 'unknown' })
		await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: session.id,
			description,
			decision: decideAction(description, [], 'full'),
		})
		const why = await loadWhy(db, ws.id, session.id)
		expect(why.decisions[0]?.startedBy).toEqual({
			recorded: true,
			value: expect.objectContaining({ eventId: started?.id, action: 'session_created' }),
		})

		// A call outside any session has no session, no model, no start and no result on record.
		const loose = await insertObject(db, ws.id, ownerId)
		await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: null,
			description,
			decision: decideAction(description, [], 'full'),
			objectId: loose.id,
		})
		const bare = (await loadWhy(db, ws.id, loose.id)).decisions[0]
		expect(bare).toMatchObject({
			startedBy: { recorded: false },
			session: { recorded: false },
			model: { recorded: false },
			check: { recorded: false },
			shadow: { recorded: false },
			result: { recorded: false },
			decidedBy: { recorded: true, value: 'gate' },
		})
	})

	it('records a refusal with the cause wording, and an ask as not decided by the gate', async () => {
		const { ownerId, ws, agent } = await setup()
		const draft = await insertObject(db, ws.id, ownerId)
		const description = describeSend(agent.id, { initiator: 'unknown' })
		const refusal = decideAction(description, [], 'read')
		const recorded = await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: null,
			description,
			decision: refusal,
			objectId: draft.id,
		})
		expect(refusal.outcome).toBe('refuse')
		expect(recorded.wording.text).toMatch(/^Refused, nothing was done\./)
		const why = (await loadWhy(db, ws.id, draft.id)).decisions[0]
		expect(why?.wording).toEqual(recorded.wording)
		expect(why?.rule).toEqual({
			recorded: true,
			value: { rule: 'read', rowId: null, tier: null, floorId: null },
		})

		const asked = await insertObject(db, ws.id, ownerId)
		await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: null,
			description,
			decision: decideAction(description, [], 'draft'),
			objectId: asked.id,
		})
		expect((await loadWhy(db, ws.id, asked.id)).decisions[0]?.decidedBy).toEqual({
			recorded: false,
		})
	})

	it('keeps the floor in the record', async () => {
		const { ownerId, ws, agent } = await setup()
		const draft = await insertObject(db, ws.id, ownerId)
		const description = describeSend(agent.id, { floor: 'price', initiator: 'unknown' })
		await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: null,
			description,
			decision: decideAction(description, [], 'full'),
			objectId: draft.id,
		})
		const why = (await loadWhy(db, ws.id, draft.id)).decisions[0]
		expect(why?.rule).toMatchObject({ recorded: true, value: { rule: 'floor', floorId: 'price' } })
	})
})

describe('follow-ups', () => {
	it('folds an outcome, a shadow verdict and a row drop into the chain, and never edits the decision', async () => {
		const { ownerId, ws, agent } = await setup()
		const draft = await insertObject(db, ws.id, ownerId)
		const description = describeSend(agent.id, { initiator: 'unknown' })
		const recorded = await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: null,
			description,
			decision: decideAction(description, [], 'full'),
			objectId: draft.id,
		})
		const [before] = await db.select().from(events).where(eq(events.id, recorded.eventId))

		const input = { workspaceId: ws.id, actorId: agent.id, decisionEventId: recorded.eventId }
		await recordGateFollowUp(db, {
			...input,
			payload: { kind: 'outcome', outcome: 'sent', done: 'confirmed', reference: 'msg-1' },
		})
		await recordGateFollowUp(db, {
			...input,
			payload: { kind: 'outcome', outcome: 'reply', done: 'reported' },
		})
		await recordGateFollowUp(db, { ...input, payload: { kind: 'shadow', verdict: 'pass' } })
		await recordGateFollowUp(db, {
			...input,
			payload: {
				kind: 'row_dropped',
				rowId: 'row-1',
				from: 'check_then_do',
				to: 'ask',
				cause: 'cancelled as wrong',
			},
		})

		const why = (await loadWhy(db, ws.id, draft.id)).decisions[0]
		expect(why?.outcomes.map((o) => o.outcome)).toEqual(['sent', 'reply'])
		expect(why?.outcomes[0]).toMatchObject({ done: 'confirmed', reference: 'msg-1' })
		expect(why?.result).toMatchObject({ recorded: true, value: { outcome: 'reply' } })
		expect(why?.shadow).toEqual({ recorded: true, value: 'pass' })
		expect(why?.rowChanges).toHaveLength(1)
		expect(why?.rowChanges[0]).toMatchObject({ kind: 'dropped', rowId: 'row-1' })

		const [after] = await db.select().from(events).where(eq(events.id, recorded.eventId))
		expect(after?.data).toEqual(before?.data)
		const followUps = await db
			.select()
			.from(events)
			.where(and(eq(events.entityId, draft.id), eq(events.action, GATE_FOLLOW_UP_ACTION)))
		expect(followUps).toHaveLength(4)
	})

	it('refuses a follow-up for a decision that is not in this workspace', async () => {
		const { ownerId, ws, agent } = await setup()
		const other = await insertWorkspace(db, ownerId)
		const description = describeSend(agent.id, { initiator: 'unknown' })
		const recorded = await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: null,
			description,
			decision: decideAction(description, [], 'full'),
		})
		const result = await recordGateFollowUp(db, {
			workspaceId: other.id,
			actorId: agent.id,
			decisionEventId: recorded.eventId,
			payload: { kind: 'shadow', verdict: 'pass' },
		})
		expect(result).toBeNull()
	})
})

describe('the Replay', () => {
	async function recordUnder(workspaceId: string, agentId: string, ownerId: string) {
		const row = await setMandateRow(db, {
			workspaceId,
			actorId: ownerId,
			agentId: null,
			kind: 'email',
			audience: null,
			initiator: null,
			tier: 'check_then_do',
		})
		const rows = await loadMandateRows(db, workspaceId)
		const draft = await insertObject(db, workspaceId, ownerId)
		const description = describeSend(agentId, { initiator: 'unknown' })
		const recorded = await recordGateDecision(db, {
			workspaceId,
			agentId,
			sessionId: null,
			description,
			decision: decideAction(description, rows, 'full'),
			objectId: draft.id,
		})
		return { rowId: row, draft, eventId: recorded.eventId }
	}

	it('gives the same outcome when no rule has changed since', async () => {
		const { ownerId, ws, agent } = await setup()
		const { eventId } = await recordUnder(ws.id, agent.id, ownerId)
		const result = await replayStoredDecision(db, { workspaceId: ws.id, decisionEventId: eventId })
		expect(result).toMatchObject({
			status: 'ok',
			thenOutcome: 'check',
			nowOutcome: 'check',
			changed: false,
		})
	})

	it('shows what changed after the owner edits the row, one row per control', async () => {
		const { ownerId, ws, agent } = await setup()
		const { eventId } = await recordUnder(ws.id, agent.id, ownerId)
		await setMandateRow(db, {
			workspaceId: ws.id,
			actorId: ownerId,
			agentId: null,
			kind: 'email',
			audience: null,
			initiator: null,
			tier: 'ask',
		})
		const result = await replayStoredDecision(db, { workspaceId: ws.id, decisionEventId: eventId })
		if (result?.status !== 'ok') throw new Error('expected a replay')
		expect(result.changed).toBe(true)
		expect(result.nowOutcome).toBe('ask')
		expect(result.rows).toHaveLength(7)
		expect(result.rows.filter((r) => r.differs).map((r) => r.control)).toEqual(['row'])
	})

	it('reads only: no record, row or follow-up is written, and a shadow pass releases nothing', async () => {
		const { ownerId, ws, agent } = await setup()
		const { eventId } = await recordUnder(ws.id, agent.id, ownerId)
		await recordGateFollowUp(db, {
			workspaceId: ws.id,
			actorId: agent.id,
			decisionEventId: eventId,
			payload: { kind: 'shadow', verdict: 'pass' },
		})
		const eventsBefore = await eventCount(ws.id)
		const rowsBefore = await db.select().from(mandates).where(eq(mandates.workspaceId, ws.id))

		const result = await replayStoredDecision(db, { workspaceId: ws.id, decisionEventId: eventId })

		expect(await eventCount(ws.id)).toBe(eventsBefore)
		expect(await db.select().from(mandates).where(eq(mandates.workspaceId, ws.id))).toEqual(
			rowsBefore,
		)
		// The shadow verdict is its own field: the outcome stays what the rules say.
		expect(result).toMatchObject({ status: 'ok', nowOutcome: 'check' })
	})

	it('says inputs not recorded for a record without stored inputs, and finds nothing for another workspace', async () => {
		const { ownerId, ws, agent } = await setup()
		const [old] = await db
			.insert(events)
			.values({
				workspaceId: ws.id,
				actorId: agent.id,
				action: GATE_DECISION_ACTION,
				entityType: 'actor',
				entityId: agent.id,
				data: { outcome: 'allow' } as never,
			})
			.returning()
		const result = await replayStoredDecision(db, {
			workspaceId: ws.id,
			decisionEventId: old?.id ?? 0,
		})
		expect(result?.status).toBe('inputs_not_recorded')
		expect((await loadWhy(db, ws.id, agent.id)).decisions[0]?.replayable).toBe(false)

		const other = await insertWorkspace(db, ownerId)
		expect(
			await replayStoredDecision(db, { workspaceId: other.id, decisionEventId: old?.id ?? 0 }),
		).toBeNull()
	})
})

describe('the Nobody watching filter and the routes', () => {
	it('lists only routine, agent and unknown runs when asked, through the route', async () => {
		const { ownerId, ws, agent } = await setup()
		const cron = await insertTrigger(db, ws.id, ownerId, agent.id, { type: 'cron', config: {} })
		const routine = await insertSession(db, ws.id, agent.id, ownerId, { triggerId: cron.id })
		const bare = await insertSession(db, ws.id, agent.id, ownerId)
		const conversation = await insertConversation(db, ws.id, ownerId)
		const chat = await insertSession(db, ws.id, agent.id, ownerId, {
			conversationId: conversation.id,
		})
		const { messages } = await import('@maskin/db/schema')
		const [message] = await db
			.insert(messages)
			.values({ conversationId: conversation.id, actorId: ownerId, content: 'Go' })
			.returning()
		await db.insert(relationships).values({
			sourceType: 'conversation',
			sourceId: conversation.id,
			targetType: 'session',
			targetId: chat.id,
			type: 'spawned',
			metadata: { messageId: message?.id } as never,
			createdBy: agent.id,
		})
		for (const session of [routine, bare, chat]) {
			const description = describeSend(agent.id)
			await recordGateDecision(db, {
				workspaceId: ws.id,
				agentId: agent.id,
				sessionId: session.id,
				description,
				decision: decideAction(description, [], 'full'),
			})
		}

		const app = buildApp()
		const all = await (await app.request(get(ws.id, ''))).json()
		expect(all.items).toHaveLength(3)
		const quiet = await (await app.request(get(ws.id, '?nobody_watching=true'))).json()
		expect(quiet.items.map((i: { initiator: string }) => i.initiator).sort()).toEqual([
			'routine',
			'unknown',
		])
		expect(quiet.items.every((i: { nobodyWatching: boolean }) => i.nobodyWatching)).toBe(true)
		expect((await listGateDecisions(db, ws.id, { nobodyWatching: true })).items).toHaveLength(2)
	})

	it('serves the Why chain and the Replay, and refuses a bad id', async () => {
		const { ownerId, ws, agent } = await setup()
		const draft = await insertObject(db, ws.id, ownerId)
		const description = describeSend(agent.id, { initiator: 'unknown' })
		const recorded = await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: null,
			description,
			decision: decideAction(description, [], 'full'),
			objectId: draft.id,
		})
		const app = buildApp()
		const why = await app.request(get(ws.id, `/why/${draft.id}`))
		expect(why.status).toBe(200)
		expect((await why.json()).decisions).toHaveLength(1)
		const replay = await app.request(get(ws.id, `/${recorded.eventId}/replay`))
		expect(replay.status).toBe(200)
		expect(await replay.json()).toMatchObject({ status: 'ok', changed: false })
		expect((await app.request(get(ws.id, '/why/not-an-id'))).status).toBe(400)
		expect((await app.request(get(ws.id, '/999999999/replay'))).status).toBe(404)
		const noHeader = await app.request(new Request('http://localhost/api/gate-records'))
		expect(noHeader.status).toBe(400)
	})

	it('shows another workspace nothing', async () => {
		const { ownerId, ws, agent } = await setup()
		const other = await insertWorkspace(db, ownerId)
		const draft = await insertObject(db, ws.id, ownerId)
		const description = describeSend(agent.id, { initiator: 'unknown' })
		await recordGateDecision(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: null,
			description,
			decision: decideAction(description, [], 'full'),
			objectId: draft.id,
		})
		expect((await loadWhy(db, other.id, draft.id)).decisions).toEqual([])
		expect((await listGateDecisions(db, other.id, {})).items).toEqual([])
	})
})
