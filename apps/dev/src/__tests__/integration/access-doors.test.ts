import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, integrations, workspaceMembers } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { ACCESS_CHANGE_REFUSAL } from '../../lib/mandates/access-change'
import { resolveToolAccess } from '../../lib/mandates/resolve-tool'
import {
	ACCESS_CHANGE_REFUSED_ACTION,
	setProtectionMode,
	stopAgent,
} from '../../lib/mandates/resolver'
import { decideSend } from '../../lib/send-gate'
import accessStopsRoutes from '../../routes/access-stops'
import pilotGateRoutes from '../../routes/pilot-gate'
import { insertActor, insertAgentGrant, insertWorkspace } from '../factories'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

vi.mock('../../lib/integrations/registry', async () => {
	const actual = await vi.importActual<typeof import('../../lib/integrations/registry')>(
		'../../lib/integrations/registry',
	)
	return { ...actual, getProvider: vi.fn(actual.getProvider) }
})
const { default: integrationsRoutes } = await import('../../routes/integrations')

/**
 * One test per door in lib/mandates/doors.ts that refuses, against real Postgres. The same stop is
 * pressed once and each door must answer it: the three tool doors, the send gate (which a held
 * send asks again at release) and the pilot check. The access-change refusal is checked through
 * the real route.
 */

async function setup() {
	const ws = await insertWorkspace(db, getTestActorId())
	const agent = await insertActor(db, { type: 'agent' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: ws.id, actorId: agent.id, role: 'member' })
	return { ws, agent }
}

const stop = (s: { ws: { id: string }; agent: { id: string } }) =>
	stopAgent(db as Database, {
		workspaceId: s.ws.id,
		agentId: s.agent.id,
		stoppedBy: getTestActorId(),
	})

describe('a stopped agent is refused at every tool door', () => {
	it.each(['hosted_tool', 'gateway', 'github_proxy'] as const)('%s', async (door) => {
		const s = await setup()
		const call = () =>
			resolveToolAccess({
				db: db as Database,
				workspaceId: s.ws.id,
				actorId: s.agent.id,
				integrationId: null,
				provider: 'linear',
				providerLabel: 'Linear',
				tool: 'linear__create_issue',
				name: 'create_issue',
				args: { title: 'Fix login' },
				access: 'read_write',
				sessionId: null,
				door,
			})
		expect((await call()).answer).toBe('allow')
		await stop(s)
		expect((await call()).answer).toBe('refuse')
	})
})

describe('a stopped agent is not allowed to send', () => {
	it('the send gate (and so a held send at release) no longer answers send now', async () => {
		const s = await setup()
		const [integration] = await db
			.insert(integrations)
			.values({
				workspaceId: s.ws.id,
				provider: 'slack',
				status: 'active',
				credentials: 'x',
				defaultAgentAccess: 'read',
				createdBy: getTestActorId(),
			})
			.returning()
		if (!integration) throw new Error('integration was not inserted')
		await insertAgentGrant(db, {
			workspaceId: s.ws.id,
			integrationId: integration.id,
			actorId: s.agent.id,
			access: 'read_write',
			createdBy: getTestActorId(),
		})
		const decide = () =>
			decideSend(db, {
				workspaceId: s.ws.id,
				agentId: s.agent.id,
				integrationId: integration.id,
				tool: 'slack_send_message',
				conversationId: null,
			})
		expect(await decide()).toBe('send_now')
		await stop(s)
		expect(await decide()).not.toBe('send_now')
	})
})

describe('the pilot check', () => {
	it('holds every outbound call of a stopped agent, with or without a session', async () => {
		const s = await setup()
		await stop(s)
		const app = new Hono<{ Variables: { db: Database; actorId: string; actorType: string } }>()
		app.use('*', async (c, next) => {
			c.set('db', db as Database)
			c.set('actorId', s.agent.id)
			c.set('actorType', 'agent')
			await next()
		})
		app.route('/api/pilot-gate', pilotGateRoutes)
		const res = await app.request('/api/pilot-gate/check', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-workspace-id': s.ws.id },
			body: JSON.stringify({ tool: 'slack__send_message', provider: 'slack' }),
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as { held: boolean; message?: string }
		expect(body.held).toBe(true)
		expect(body.message).toContain('stopped')
	})
})

describe('an agent changing access, through the real route', () => {
	function agentApp(agentId: string) {
		const app = new OpenAPIHono<{
			Variables: { db: Database; actorId: string; actorType: string }
		}>()
		app.use('*', async (c, next) => {
			c.set('db', db as Database)
			c.set('actorId', agentId)
			c.set('actorType', 'agent')
			await next()
		})
		app.route('/api/integrations', integrationsRoutes as never)
		return app
	}
	const connect = (app: ReturnType<typeof agentApp>, workspaceId: string) =>
		app.request('/api/integrations/slack/connect', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-workspace-id': workspaceId },
			body: JSON.stringify({ api_key: 'k' }),
		})

	it('is refused with the words and counted once the protection is on, and changes nothing', async () => {
		const s = await setup()
		const app = agentApp(s.agent.id)
		await setProtectionMode(db as Database, {
			workspaceId: s.ws.id,
			protection: 'person_only_changes',
			mode: 'on',
			setBy: getTestActorId(),
		})
		const res = await connect(app, s.ws.id)
		expect(res.status).toBe(403)
		expect(JSON.stringify(await res.json())).toContain(ACCESS_CHANGE_REFUSAL.slice(0, 40))
		const rows = await db.select().from(integrations).where(eq(integrations.workspaceId, s.ws.id))
		expect(rows).toHaveLength(0)
		const tries = await db
			.select()
			.from(events)
			.where(and(eq(events.workspaceId, s.ws.id), eq(events.action, ACCESS_CHANGE_REFUSED_ACTION)))
		expect(tries.length).toBeGreaterThan(0)
	})
})

describe('the switches page', () => {
	it('gives every shadow protection a decide-by date 30 days from its start, before anyone turns a switch', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const app = createIntegrationApp({
			path: '/api/access',
			module: accessStopsRoutes as never,
		})
		const res = await app.request('/api/access/protections', {
			headers: { 'x-workspace-id': ws.id },
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			protections: {
				protection: string
				mode: string
				shadow_started_at: string | null
				decide_by: string | null
			}[]
		}
		const shadow = body.protections.filter((p) => p.protection !== 'stopped')
		expect(shadow).toHaveLength(5)
		for (const p of shadow) {
			// The person-only rule starts on by itself when nothing was counted against it (spec 12.6).
			expect(p.mode).toBe(p.protection === 'person_only_changes' ? 'on' : 'shadow')
			expect(p.shadow_started_at).not.toBeNull()
			const days =
				(new Date(p.decide_by as string).getTime() -
					new Date(p.shadow_started_at as string).getTime()) /
				86_400_000
			expect(Math.round(days)).toBe(30)
		}
		// Reading it again does not move the dates.
		const again = (await (
			await app.request('/api/access/protections', { headers: { 'x-workspace-id': ws.id } })
		).json()) as typeof body
		expect(again.protections.map((p) => p.decide_by)).toEqual(
			body.protections.map((p) => p.decide_by),
		)
	})
})
