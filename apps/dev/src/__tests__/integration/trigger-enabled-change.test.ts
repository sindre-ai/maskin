import { randomUUID } from 'node:crypto'
import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, triggers as triggersTable, workspaces } from '@maskin/db/schema'
import { LOOP_STATUSES } from '@maskin/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { default: objectsRoutes } = await import('../../routes/objects')
const { default: triggersRoutes } = await import('../../routes/triggers')

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		maskinSessionId?: string
	}
}

type Stamp = { at: string; batch_id?: string; session_id?: string }
type TriggerMeta = { last_enabled_change: Stamp; slack_setup?: unknown; auto_paused?: unknown }

function makeApp(actor: { id: string; type: string; sessionId?: string }) {
	const app = new OpenAPIHono<Env>({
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
		c.set('db', db)
		c.set('actorId', actor.id)
		c.set('actorType', actor.type)
		if (actor.sessionId) c.set('maskinSessionId', actor.sessionId)
		await next()
	})
	app.route('/api/objects', objectsRoutes)
	app.route('/api/triggers', triggersRoutes)
	return app
}

describe('Who last switched a trigger on or off', () => {
	let workspaceId: string
	let personId: string
	let agentId: string

	beforeEach(async () => {
		personId = getTestActorId()
		const ws = await insertWorkspace(db, personId)
		workspaceId = ws.id
		await db
			.update(workspaces)
			.set({
				settings: {
					...(ws.settings as Record<string, unknown>),
					statuses: {
						...((ws.settings as { statuses?: Record<string, string[]> }).statuses ?? {}),
						loop: [...LOOP_STATUSES],
					},
				},
			})
			.where(eq(workspaces.id, workspaceId))
		const agent = await insertActor(db, { type: 'agent' })
		agentId = agent.id
		await ensureWorkspaceMember(db, workspaceId, agentId)
	})

	async function patchTrigger(
		actor: { id: string; type: string; sessionId?: string },
		triggerId: string,
		body: Record<string, unknown>,
	) {
		const res = await makeApp(actor).request(
			jsonRequest('PATCH', `/api/triggers/${triggerId}`, body, { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		return res.json()
	}

	async function readTrigger(id: string) {
		const [row] = await db.select().from(triggersTable).where(eq(triggersTable.id, id))
		if (!row) throw new Error(`trigger ${id} not found`)
		return row
	}

	async function updatedEvents(triggerId: string) {
		return db
			.select()
			.from(events)
			.where(
				and(
					eq(events.entityType, 'trigger'),
					eq(events.entityId, triggerId),
					eq(events.action, 'updated'),
				),
			)
	}

	describe('PATCH /api/triggers/:id', () => {
		it('stamps a person who switches a trigger off', async () => {
			const trigger = await insertTrigger(db, workspaceId, personId, agentId, { enabled: true })
			const body = await patchTrigger({ id: personId, type: 'human' }, trigger.id, {
				enabled: false,
			})

			const stamp = (await readTrigger(trigger.id)).metadata as TriggerMeta
			expect(stamp.last_enabled_change).toMatchObject({
				actor_id: personId,
				actor_type: 'human',
				from: true,
				to: false,
				via: 'trigger_patch',
			})
			expect(new Date(stamp.last_enabled_change.at).getTime()).not.toBeNaN()
			expect(stamp.last_enabled_change.session_id).toBeUndefined()
			expect(body.metadata.last_enabled_change.actor_id).toBe(personId)

			const rows = await updatedEvents(trigger.id)
			expect(rows).toHaveLength(1)
			expect(rows[0]?.actorId).toBe(personId)
			expect(rows[0]?.data).toMatchObject({
				enabled: { from: true, to: false },
				via: 'trigger_patch',
			})
		})

		it('stamps an agent with its session when it switches a trigger back on', async () => {
			const trigger = await insertTrigger(db, workspaceId, personId, agentId, { enabled: false })
			const sessionId = randomUUID()
			await patchTrigger({ id: agentId, type: 'agent', sessionId }, trigger.id, { enabled: true })

			const stamp = (await readTrigger(trigger.id)).metadata as TriggerMeta
			expect(stamp.last_enabled_change).toMatchObject({
				actor_id: agentId,
				actor_type: 'agent',
				from: false,
				to: true,
				via: 'trigger_patch',
				session_id: sessionId,
			})
			const rows = await updatedEvents(trigger.id)
			expect(rows[0]?.data).toMatchObject({ session_id: sessionId })
		})

		it('does not stamp when enabled is unchanged', async () => {
			const trigger = await insertTrigger(db, workspaceId, personId, agentId, { enabled: true })
			await patchTrigger({ id: personId, type: 'human' }, trigger.id, {
				enabled: true,
				name: 'Renamed',
			})

			const row = await readTrigger(trigger.id)
			expect(row?.name).toBe('Renamed')
			expect((row?.metadata ?? {}) as Record<string, unknown>).not.toHaveProperty(
				'last_enabled_change',
			)
			const rows = await updatedEvents(trigger.id)
			expect(rows).toHaveLength(1)
			expect(rows[0]?.data).not.toHaveProperty('enabled')
		})

		it('does not stamp a PATCH that leaves enabled out', async () => {
			const trigger = await insertTrigger(db, workspaceId, personId, agentId, { enabled: false })
			await patchTrigger({ id: personId, type: 'human' }, trigger.id, { name: 'Renamed' })
			expect((await readTrigger(trigger.id))?.metadata ?? {}).not.toHaveProperty(
				'last_enabled_change',
			)
		})

		it('keeps sibling metadata keys', async () => {
			const trigger = await insertTrigger(db, workspaceId, personId, agentId, {
				enabled: false,
				metadata: {
					slack_setup: { channel_ids: ['C1'] },
					auto_paused: { reason: 'bot_removed' },
				},
			})
			await patchTrigger({ id: personId, type: 'human' }, trigger.id, { enabled: true })

			const meta = (await readTrigger(trigger.id))?.metadata as TriggerMeta
			expect(meta.slack_setup).toEqual({ channel_ids: ['C1'] })
			expect(meta.auto_paused).toEqual({ reason: 'bot_removed' })
			expect(meta.last_enabled_change.to).toBe(true)
		})

		it('keeps slack_setup when a resume also clears auto_paused', async () => {
			const trigger = await insertTrigger(db, workspaceId, personId, agentId, {
				enabled: false,
				metadata: {
					slack_setup: { channel_ids: ['C1'] },
					auto_paused: { reason: 'bot_removed' },
				},
			})
			await patchTrigger({ id: personId, type: 'human' }, trigger.id, {
				enabled: true,
				clear_auto_paused: true,
			})

			const meta = (await readTrigger(trigger.id))?.metadata as TriggerMeta
			expect(meta.slack_setup).toEqual({ channel_ids: ['C1'] })
			expect(meta).not.toHaveProperty('auto_paused')
			expect(meta.last_enabled_change).toMatchObject({ from: false, to: true })
		})
	})

	describe('a flow status change', () => {
		async function flowWithTriggers(status: string, enabled: boolean[]) {
			const rows = []
			for (const value of enabled) {
				rows.push(
					await insertTrigger(db, workspaceId, personId, agentId, {
						enabled: value,
						metadata: { slack_setup: { channel_ids: ['C1'] } },
					}),
				)
			}
			const flow = await insertObject(db, workspaceId, personId, {
				type: 'loop',
				status,
				metadata: { trigger_ids: rows.map((r) => r.id) },
			})
			return { flow, triggerIds: rows.map((r) => r.id) }
		}

		async function setFlowStatus(
			actor: { id: string; type: string; sessionId?: string },
			flowId: string,
			status: string,
		) {
			const res = await makeApp(actor).request(
				jsonRequest(
					'PATCH',
					`/api/objects/${flowId}`,
					{ status },
					{ 'x-workspace-id': workspaceId },
				),
			)
			expect(res.status).toBe(200)
		}

		it('stamps every trigger it switches with the flow and one shared batch key', async () => {
			const { flow, triggerIds } = await flowWithTriggers('live', [true, true, true])
			const sessionId = randomUUID()
			await setFlowStatus({ id: agentId, type: 'agent', sessionId }, flow.id, 'paused')

			const rows = await db
				.select()
				.from(triggersTable)
				.where(inArray(triggersTable.id, triggerIds))
			const stamps = rows.map((r) => (r.metadata as TriggerMeta).last_enabled_change as Stamp)
			for (const stamp of stamps) {
				expect(stamp).toMatchObject({
					actor_id: agentId,
					actor_type: 'agent',
					from: true,
					to: false,
					via: 'flow_status',
					flow_id: flow.id,
					flow_status: 'paused',
					session_id: sessionId,
				})
			}
			const batchIds = new Set(stamps.map((s) => s.batch_id))
			expect(batchIds.size).toBe(1)
			expect([...batchIds][0]).toBeTruthy()
			for (const r of rows) {
				expect(r.enabled).toBe(false)
				expect((r.metadata as TriggerMeta).slack_setup).toEqual({ channel_ids: ['C1'] })
			}

			for (const id of triggerIds) {
				const evs = await updatedEvents(id)
				expect(evs).toHaveLength(1)
				expect(evs[0]?.actorId).toBe(agentId)
				expect(evs[0]?.data).toMatchObject({
					enabled: { from: true, to: false },
					via: 'flow_status',
					flow_id: flow.id,
					batch_id: [...batchIds][0],
				})
			}
		})

		it('stamps only the triggers whose value really changes', async () => {
			const { flow, triggerIds } = await flowWithTriggers('live', [true, false])
			await setFlowStatus({ id: personId, type: 'human' }, flow.id, 'paused')

			const [changed, alreadyOff] = await Promise.all(triggerIds.map(readTrigger))
			expect((changed?.metadata as TriggerMeta).last_enabled_change).toMatchObject({
				actor_id: personId,
				actor_type: 'human',
				via: 'flow_status',
			})
			expect(alreadyOff?.metadata as Record<string, unknown>).not.toHaveProperty(
				'last_enabled_change',
			)
			expect(await updatedEvents(triggerIds[1] as string)).toHaveLength(0)
		})

		it('stamps the resume the same way', async () => {
			const { flow, triggerIds } = await flowWithTriggers('paused', [false, false])
			await setFlowStatus({ id: personId, type: 'human' }, flow.id, 'live')
			for (const id of triggerIds) {
				const meta = (await readTrigger(id))?.metadata as TriggerMeta
				expect(meta.last_enabled_change).toMatchObject({
					from: false,
					to: true,
					via: 'flow_status',
					flow_id: flow.id,
					flow_status: 'live',
				})
			}
		})

		it('gives two separate pauses two different batch keys', async () => {
			const first = await flowWithTriggers('live', [true])
			const second = await flowWithTriggers('live', [true])
			await setFlowStatus({ id: personId, type: 'human' }, first.flow.id, 'paused')
			await setFlowStatus({ id: personId, type: 'human' }, second.flow.id, 'paused')
			const a = (await readTrigger(first.triggerIds[0] as string))?.metadata as TriggerMeta
			const b = (await readTrigger(second.triggerIds[0] as string))?.metadata as TriggerMeta
			expect(a.last_enabled_change.batch_id).not.toBe(b.last_enabled_change.batch_id)
		})
	})
})
