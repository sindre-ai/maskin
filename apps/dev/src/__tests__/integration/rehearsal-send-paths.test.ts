import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	checkEvalCases,
	integrations,
	objects,
	triggers,
	workspaceMembers,
} from '@maskin/db/schema'
import { GATE_DECISION_ACTION } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encrypt } from '../../lib/crypto'
import {
	buildTrigger,
	insertActor,
	insertAgentGrant,
	insertObject,
	insertSession,
	insertWorkspace,
} from '../factories'
import { db, getTestActorId } from './global-setup'

const { default: gmailRoutes } = await import('../../routes/integrations-gmail')
const { default: gatewayRoutes } = await import('../../routes/integrations-gateway')
const { default: pilotGateRoutes } = await import('../../routes/pilot-gate')

/**
 * Rehearsal capture at the three send paths the hosted tool gate test does not cover: the Gmail
 * send route, the provider gateway and the pilot gate the GitHub relay calls. Each runs the real
 * route against real Postgres with the real capture module, so a write under a rehearsing flow is
 * proven to be recorded, not executed, and never forwarded upstream.
 */

const fetchMock = vi.fn()

beforeEach(() => {
	vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
	fetchMock.mockReset()
	vi.unstubAllGlobals()
})

/** A workspace, an agent and a flow switched to rehearse, with a session the flow started. */
async function setupFlow() {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: agent.id, role: 'member' })
	const [trigger] = await db
		.insert(triggers)
		.values(
			buildTrigger({ workspaceId: workspace.id, targetActorId: agent.id, createdBy: agent.id }),
		)
		.returning()
	if (!trigger) throw new Error('trigger was not inserted')
	const flow = await insertObject(db, workspace.id, human, {
		type: 'loop',
		title: 'Weekly outreach',
		status: 'active',
		metadata: { trigger_ids: [trigger.id], rehearsal: true },
	})
	const session = await insertSession(db, workspace.id, agent.id, agent.id, {
		triggerId: trigger.id,
		status: 'running',
	})
	return { human, workspace, agent, flow, session }
}

type FlowSetup = Awaited<ReturnType<typeof setupFlow>>

async function connectGmail(s: FlowSetup, access: 'draft' | 'read_write') {
	const [gmail] = await db
		.insert(integrations)
		.values({
			workspaceId: s.workspace.id,
			provider: 'gmail',
			status: 'active',
			externalId: 'sender@example.com',
			credentials: encrypt(
				JSON.stringify({ accessToken: 'live-token', expiresAt: Date.now() + 60 * 60 * 1000 }),
			),
			createdBy: s.human,
		})
		.returning()
	if (!gmail) throw new Error('gmail integration was not inserted')
	await insertAgentGrant(db, {
		workspaceId: s.workspace.id,
		integrationId: gmail.id,
		actorId: s.agent.id,
		access,
	})
	return gmail
}

function gmailApp(s: FlowSetup) {
	const app = new OpenAPIHono<{
		Variables: { db: Database; actorId: string; maskinSessionId?: string }
	}>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', s.agent.id)
		c.set('maskinSessionId', s.session.id)
		await next()
	})
	app.route('/api/integrations/gmail', gmailRoutes as never)
	return app
}

function postGmail(s: FlowSetup, body: Record<string, unknown>) {
	return gmailApp(s).request('/api/integrations/gmail/send', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-Workspace-Id': s.workspace.id },
		body: JSON.stringify(body),
	})
}

describe('a rehearsing flow on the Gmail send route', () => {
	it('records an unapproved object draft instead of asking a person to approve it', async () => {
		const s = await setupFlow()
		await connectGmail(s, 'draft')
		const draft = await insertObject(db, s.workspace.id, s.agent.id, {
			type: 'task',
			status: 'todo',
			content: 'Hi Ada, Thursday works.',
			metadata: { kind: 'email', to: 'ada@example.com', subject: 'Thursday' },
		})
		const res = await postGmail(s, { object_id: draft.id })

		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ recorded: true })
		expect(fetchMock).not.toHaveBeenCalled()
		const [caseRow] = await db
			.select()
			.from(checkEvalCases)
			.where(
				and(eq(checkEvalCases.workspaceId, s.workspace.id), eq(checkEvalCases.source, 'rehearsal')),
			)
		expect(caseRow?.tool).toBe('gmail_send_email')
		expect(caseRow?.proposedText).toContain('Thursday works.')
		expect(caseRow?.flowId).toBe(s.flow.id)
		expect(caseRow?.personVerdict).toBe('pending')
	})

	it('records a direct send with no object draft instead of sending it', async () => {
		const s = await setupFlow()
		await connectGmail(s, 'read_write')
		const res = await postGmail(s, { to: 'ada@example.com', subject: 'Intro', body: 'Hi Ada' })

		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ recorded: true })
		expect(fetchMock).not.toHaveBeenCalled()
		const [caseRow] = await db
			.select()
			.from(checkEvalCases)
			.where(
				and(eq(checkEvalCases.workspaceId, s.workspace.id), eq(checkEvalCases.source, 'rehearsal')),
			)
		expect(caseRow?.tool).toBe('gmail_send_email')
		expect(caseRow?.proposedText).toContain('Hi Ada')
		expect(caseRow?.personVerdict).toBe('pending')
	})
})

describe('a rehearsing flow on the provider gateway', () => {
	it('returns recorded, not sent for a write and never forwards it upstream', async () => {
		const s = await setupFlow()
		const [linear] = await db
			.insert(integrations)
			.values({
				workspaceId: s.workspace.id,
				provider: 'linear',
				status: 'active',
				credentials: encrypt(JSON.stringify({ accessToken: 'fake-linear-token' })),
				createdBy: s.human,
			})
			.returning()
		if (!linear) throw new Error('linear integration was not inserted')
		await insertAgentGrant(db, {
			workspaceId: s.workspace.id,
			integrationId: linear.id,
			actorId: s.agent.id,
			access: 'read_write',
		})
		const app = new Hono<{
			Variables: { db: Database; actorId: string; maskinSessionId?: string }
		}>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', s.agent.id)
			c.set('maskinSessionId', s.session.id)
			await next()
		})
		app.route('/api/integrations', gatewayRoutes)

		const res = await app.request('/api/integrations/linear/gateway', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				'x-workspace-id': s.workspace.id,
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name: 'create_issue', arguments: { title: 'Fix login' } },
			}),
		})

		expect(res.status).toBe(200)
		const body = (await res.json()) as { result?: { content?: Array<{ text?: string }> } }
		expect(body.result?.content?.[0]?.text).toContain('Recorded, not sent')
		expect(fetchMock).not.toHaveBeenCalled()
		const [caseRow] = await db
			.select()
			.from(checkEvalCases)
			.where(
				and(eq(checkEvalCases.workspaceId, s.workspace.id), eq(checkEvalCases.source, 'rehearsal')),
			)
		expect(caseRow?.tool).toBe('create_issue')
		expect(caseRow?.proposedText).toBe(JSON.stringify({ title: 'Fix login' }, null, 2))
		expect(caseRow?.flowId).toBe(s.flow.id)
		expect(caseRow?.personVerdict).toBe('pending')
	})
})

describe('a rehearsing flow on the pilot gate', () => {
	/** The pilot gate as the GitHub relay calls it, for one agent session under a flow. */
	function pilotGate(s: FlowSetup) {
		const app = new Hono<{
			Variables: { db: Database; actorId: string; actorType?: string; maskinSessionId?: string }
		}>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', s.agent.id)
			c.set('actorType', 'agent')
			c.set('maskinSessionId', s.session.id)
			await next()
		})
		app.route('/api/pilot-gate', pilotGateRoutes)
		return app
	}

	const write = (s: FlowSetup, app: ReturnType<typeof pilotGate>) =>
		app.request('/api/pilot-gate/check', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-workspace-id': s.workspace.id },
			body: JSON.stringify({
				provider: 'github',
				tool: 'github__create_pull_request',
				arguments: { title: 'Ship it' },
			}),
		})

	it('records a write instead of letting it out, and stores the exact call', async () => {
		const s = await setupFlow()
		const res = await write(s, pilotGate(s))

		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ held: false, recorded: true })
		const [caseRow] = await db
			.select()
			.from(checkEvalCases)
			.where(
				and(eq(checkEvalCases.workspaceId, s.workspace.id), eq(checkEvalCases.source, 'rehearsal')),
			)
		expect(caseRow?.tool).toBe('create_pull_request')
		expect(caseRow?.proposedText).toContain('Ship it')
		expect(caseRow?.flowId).toBe(s.flow.id)
		expect(caseRow?.personVerdict).toBe('pending')

		const [decision] = await db
			.select({ data: events.data })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, s.workspace.id),
					eq(events.action, GATE_DECISION_ACTION),
					eq(events.actorId, s.agent.id),
				),
			)
		expect((decision?.data as { rehearsed?: boolean }).rehearsed).toBe(true)
	})

	it('answers the same call as before when the flow is not rehearsing', async () => {
		const s = await setupFlow()
		const app = pilotGate(s)
		// Turn the switch off the way a person does: the flow's metadata, not the session.
		await db
			.update(objects)
			.set({ metadata: { trigger_ids: [s.session.triggerId], rehearsal: false } })
			.where(eq(objects.id, s.flow.id))

		const res = await write(s, app)

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ held: false })
		const cases = await db
			.select()
			.from(checkEvalCases)
			.where(eq(checkEvalCases.workspaceId, s.workspace.id))
		expect(cases).toHaveLength(0)
	})
})
