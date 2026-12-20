import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, checkEvalCases, objects, triggers } from '@maskin/db/schema'
import { GATE_DECISION_ACTION } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import {
	DEFAULT_DAILY_REHEARSAL_CAP,
	RehearsalCapped,
	rehearseSend,
	rehearsedToday,
} from '../../lib/rehearsal/capture'
import { rehearsalModeOf } from '../../lib/rehearsal/switch'
import { recordRehearsalVerdict, rehearsalSummary } from '../../lib/rehearsal/verdict'
import {
	buildTrigger,
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: rehearsalRoutes } = await import('../../routes/rehearsal')

function appAs(actorId: string, actorType: string, workspaceRole = 'owner') {
	const app = new OpenAPIHono<{ Variables: Record<string, unknown> }>({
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
		c.set('db', db as Database)
		c.set('actorId', actorId)
		c.set('actorType', actorType)
		c.set('workspaceRole', workspaceRole)
		c.set('notifyBridge', {})
		await next()
	})
	app.route('/api/rehearsal', rehearsalRoutes as never)
	return app
}

/** A workspace with one agent, one flow set to rehearse, and one session under it. */
async function setupFlow(rehearsal = true) {
	const ws = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent', name: 'Rehearsal agent' })
	await ensureWorkspaceMember(db, ws.id, agent.id)
	const [trigger] = await db
		.insert(triggers)
		.values(buildTrigger({ workspaceId: ws.id, targetActorId: agent.id, createdBy: agent.id }))
		.returning()
	const flow = await insertObject(db, ws.id, getTestActorId(), {
		type: 'loop',
		title: 'Weekly outreach',
		status: 'active',
		metadata: { trigger_ids: [trigger.id], rehearsal },
	})
	const session = await insertSession(db, ws.id, agent.id, agent.id, {
		triggerId: trigger.id,
		status: 'running',
	})
	return { ws, agent, flow, session }
}

describe('rehearsalModeOf', () => {
	it('is on for a session under a flow whose switch is on', async () => {
		const { agent, flow, session } = await setupFlow(true)
		expect(
			await rehearsalModeOf(db, {
				workspaceId: flow.workspaceId,
				agentId: agent.id,
				sessionId: session.id,
			}),
		).toEqual({ on: true, flowId: flow.id })
	})

	it('is off for the same flow with the switch off', async () => {
		const { agent, flow, session } = await setupFlow(false)
		expect(
			await rehearsalModeOf(db, {
				workspaceId: flow.workspaceId,
				agentId: agent.id,
				sessionId: session.id,
			}),
		).toEqual({ on: false, flowId: null })
	})

	it('is off with no session, whatever the flow says', async () => {
		const { agent, flow } = await setupFlow(true)
		expect(await rehearsalModeOf(db, { workspaceId: flow.workspaceId, agentId: agent.id })).toEqual(
			{ on: false, flowId: null },
		)
	})
})

describe('rehearseSend', () => {
	it('captures the send and marks the record rehearsed, keyed to a pending eval case', async () => {
		const { ws, agent, flow, session } = await setupFlow(true)
		const answer = await rehearseSend(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: session.id,
			kind: 'email',
			tool: 'gmail_send_email',
			mode: 'always_allow',
			facts: {},
			text: 'Subject: Hello\nBody',
			viaDraft: false,
		})
		expect(answer.recorded).toBe(true)
		const [record] = await db
			.select({ data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, ws.id),
					eq(events.action, GATE_DECISION_ACTION),
					eq(events.actorId, agent.id),
				),
			)
		expect((record?.data as { rehearsed?: boolean }).rehearsed).toBe(true)
		const [caseRow] = await db
			.select()
			.from(checkEvalCases)
			.where(and(eq(checkEvalCases.workspaceId, ws.id), eq(checkEvalCases.source, 'rehearsal')))
		expect(caseRow?.personVerdict).toBe('pending')
		expect(caseRow?.objectId).toBeNull()
		expect(caseRow?.decisionEventId).not.toBeNull()
		expect(caseRow?.flowId).toBe(flow.id)
		expect(caseRow?.proposedText).toBe('Subject: Hello\nBody')
	})

	it('does nothing when the flow is not rehearsing', async () => {
		const { ws, agent, session } = await setupFlow(false)
		const answer = await rehearseSend(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: session.id,
			kind: 'email',
			tool: 'gmail_send_email',
			mode: 'always_allow',
			facts: {},
			text: 'Hi',
			viaDraft: false,
		})
		expect(answer.recorded).toBe(false)
	})

	it('captures a floor action and still says the floor stays', async () => {
		const { ws, agent, session } = await setupFlow(true)
		// A first contact is a hard floor: captured like any write, never released by a verdict.
		const answer = await rehearseSend(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: session.id,
			kind: 'email',
			tool: 'gmail_send_email',
			mode: 'ask_first',
			facts: {},
			text: 'Hello there',
			viaDraft: false,
		})
		expect(answer.recorded).toBe(true)
		if (answer.recorded) expect(answer.message).toContain('fixed rule')
	})

	it('fails closed at the daily cap', async () => {
		const { ws, agent, session } = await setupFlow(true)
		await db.insert(events).values(
			Array.from({ length: DEFAULT_DAILY_REHEARSAL_CAP }, () => ({
				workspaceId: ws.id,
				actorId: agent.id,
				action: GATE_DECISION_ACTION,
				entityType: 'actor',
				entityId: agent.id,
				data: { rehearsed: true },
			})),
		)
		expect(
			await rehearsedToday(db, { workspaceId: ws.id, agentId: agent.id }),
		).toBeGreaterThanOrEqual(DEFAULT_DAILY_REHEARSAL_CAP)
		await expect(
			rehearseSend(db, {
				workspaceId: ws.id,
				agentId: agent.id,
				sessionId: session.id,
				kind: 'email',
				tool: 'gmail_send_email',
				mode: 'always_allow',
				facts: {},
				text: 'Hi',
				viaDraft: false,
			}),
		).rejects.toBeInstanceOf(RehearsalCapped)
	})
})

describe('the owner verdict', () => {
	it('stores good, edit and reject in the same shape as an Ask answer', async () => {
		const { ws, agent, session } = await setupFlow(true)
		const recorded = await rehearseSend(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: session.id,
			kind: 'email',
			tool: 'gmail_send_email',
			mode: 'always_allow',
			facts: {},
			text: 'Draft text',
			viaDraft: false,
		})
		expect(recorded.recorded).toBe(true)
		if (!recorded.recorded) return
		const [row] = await db
			.select({ id: checkEvalCases.id, eventId: checkEvalCases.decisionEventId })
			.from(checkEvalCases)
			.where(eq(checkEvalCases.workspaceId, ws.id))
			.limit(1)
		const caseId = await recordRehearsalVerdict(db, {
			workspaceId: ws.id,
			decisionEventId: row?.eventId ?? 0,
			actorId: getTestActorId(),
			verdict: 'edit',
			editedText: 'Better draft text',
		})
		expect(caseId).toBe(row?.id)
		const [updated] = await db
			.select()
			.from(checkEvalCases)
			.where(eq(checkEvalCases.id, row?.id ?? ''))
		expect(updated?.personVerdict).toBe('edited')
		expect(updated?.finalText).toBe('Better draft text')
		// A verdict is given once: a second tap finds no pending case.
		expect(
			await recordRehearsalVerdict(db, {
				workspaceId: ws.id,
				decisionEventId: row?.eventId ?? 0,
				actorId: getTestActorId(),
				verdict: 'good',
			}),
		).toBeNull()
	})

	it('counts a pending case apart and scores only judged ones', async () => {
		const { ws, agent, session } = await setupFlow(true)
		for (const text of ['one', 'two']) {
			await rehearseSend(db, {
				workspaceId: ws.id,
				agentId: agent.id,
				sessionId: session.id,
				kind: 'email',
				tool: 'gmail_send_email',
				mode: 'always_allow',
				facts: {},
				text,
				viaDraft: false,
			})
		}
		const [first] = await db
			.select({ eventId: checkEvalCases.decisionEventId })
			.from(checkEvalCases)
			.where(eq(checkEvalCases.workspaceId, ws.id))
			.limit(1)
		await recordRehearsalVerdict(db, {
			workspaceId: ws.id,
			decisionEventId: first?.eventId ?? 0,
			actorId: getTestActorId(),
			verdict: 'reject',
			reason: 'Wrong tone',
		})
		const summary = await rehearsalSummary(db, { workspaceId: ws.id })
		expect(summary).toHaveLength(1)
		expect(summary[0]?.pending).toBe(1)
		expect(summary[0]?.cases).toBe(1)
		expect(summary[0]?.hardCases).toBe(1)
	})
})

describe('the rehearsal switch route', () => {
	it('lets a person turn it on and off, and stores it on the flow', async () => {
		const { ws, flow } = await setupFlow(false)
		const app = appAs(getTestActorId(), 'human')
		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/rehearsal/switch',
				{ flow_id: flow.id, on: true },
				{
					'X-Workspace-Id': ws.id,
				},
			),
		)
		expect(res.status).toBe(200)
		const [after] = await db
			.select({ metadata: objects.metadata })
			.from(objects)
			.where(eq(objects.id, flow.id))
		expect((after?.metadata as { rehearsal?: boolean }).rehearsal).toBe(true)
	})

	it('refuses an agent that tries to turn its own flow into rehearsal', async () => {
		const { ws, flow, agent } = await setupFlow(false)
		const app = appAs(agent.id, 'agent')
		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/rehearsal/switch',
				{ flow_id: flow.id, on: true },
				{
					'X-Workspace-Id': ws.id,
				},
			),
		)
		expect(res.status).toBe(403)
		const [after] = await db
			.select({ metadata: objects.metadata })
			.from(objects)
			.where(eq(objects.id, flow.id))
		expect((after?.metadata as { rehearsal?: boolean }).rehearsal).toBe(false)
	})

	it('refuses an agent that gives the verdict', async () => {
		const { ws, agent } = await setupFlow(true)
		const app = appAs(agent.id, 'agent')
		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/rehearsal/verdict',
				{ decision_event_id: 1, verdict: 'good' },
				{
					'X-Workspace-Id': ws.id,
				},
			),
		)
		expect(res.status).toBe(403)
	})
})

describe('the verdict role', () => {
	for (const role of ['viewer', 'member'] as const) {
		it(`refuses a ${role} who tries to judge a rehearsed run`, async () => {
			const { ws } = await setupFlow(true)
			const app = appAs(getTestActorId(), 'human', role)
			const res = await app.request(
				jsonRequest(
					'POST',
					'/api/rehearsal/verdict',
					{ decision_event_id: 1, verdict: 'good' },
					{
						'X-Workspace-Id': ws.id,
					},
				),
			)
			expect(res.status).toBe(403)
		})
	}

	it('lets an owner judge a pending rehearsal case', async () => {
		const { ws, agent, session } = await setupFlow(true)
		await rehearseSend(db, {
			workspaceId: ws.id,
			agentId: agent.id,
			sessionId: session.id,
			kind: 'email',
			tool: 'gmail_send_email',
			mode: 'always_allow',
			facts: {},
			text: 'Subject: Hello\nBody',
			viaDraft: false,
		})
		const [caseRow] = await db
			.select({ decisionEventId: checkEvalCases.decisionEventId })
			.from(checkEvalCases)
			.where(and(eq(checkEvalCases.workspaceId, ws.id), eq(checkEvalCases.source, 'rehearsal')))
		const app = appAs(getTestActorId(), 'human', 'owner')
		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/rehearsal/verdict',
				{ decision_event_id: caseRow?.decisionEventId, verdict: 'good' },
				{
					'X-Workspace-Id': ws.id,
				},
			),
		)
		expect(res.status).toBe(200)
	})
})
