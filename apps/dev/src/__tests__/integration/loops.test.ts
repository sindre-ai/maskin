import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { events, objects, triggers as triggersTable } from '@maskin/db/schema'
import { and, sql as drizzleSql, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApiError, formatZodError } from '../../lib/errors'
import { applyLiveTargets } from '../../lib/loop-metrics'
import { recordReading } from '../../lib/readings'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertRelationship,
	insertSession,
	insertTrigger,
	insertWorkspace,
} from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId, sql } from './global-setup'

// Load the routes lazily so vitest doesn't pull them in at module resolution
// time (mirrors the pattern used in subscriptions.test.ts).
const { default: loopsRoutes } = await import('../../routes/loops')
const { default: objectsRoutes } = await import('../../routes/objects')

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
	}
}

function makeApp(actorId: string) {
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
		c.set('actorId', actorId)
		c.set('actorType', 'human')
		await next()
	})
	app.route('/api/loops', loopsRoutes)
	return app
}

describe('Loops read API integration', () => {
	let workspaceId: string
	let actorId: string

	beforeEach(async () => {
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId)
		workspaceId = ws.id
	})

	it('returns an empty list — not a 404 — when the workspace has no loops', async () => {
		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		expect(res.status).toBe(200)
		const body = (await res.json()) as { loops: unknown[] }
		expect(body.loops).toEqual([])
	})

	it('returns metadata.tags as clean labels, and [] when a loop has none', async () => {
		const tagged = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Outbound',
			// Padded, duplicated (case-insensitively), empty and non-string entries are
			// all tolerated: a hand-edited metadata blob must not 500 the list.
			metadata: { tags: [' Sales ', 'EMEA', 'sales', '', 42, null, 'x'.repeat(60)] },
		})
		const plain = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'draft',
			title: 'No tags',
		})
		const malformed = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'draft',
			title: 'Tags not an array',
			metadata: { tags: 'sales' },
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		expect(res.status).toBe(200)
		const body = (await res.json()) as { loops: Array<{ id: string; tags: string[] }> }
		const byId = new Map(body.loops.map((l) => [l.id, l.tags]))
		expect(byId.get(tagged.id)).toEqual(['Sales', 'EMEA', 'x'.repeat(40)])
		expect(byId.get(plain.id)).toEqual([])
		expect(byId.get(malformed.id)).toEqual([])
	})

	it('returns driverId on the list and on a single-loop read, null when no driver is set', async () => {
		const driver = await insertActor(db)
		const driven = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Has a driver',
			driver: driver.id,
		})
		const undriven = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'draft',
			title: 'No driver',
			driver: null,
		})

		const app = makeApp(actorId)
		const headers = { 'x-workspace-id': workspaceId }
		const listRes = await app.request(jsonGet('/api/loops', headers))
		expect(listRes.status).toBe(200)
		const list = (await listRes.json()) as { loops: Array<{ id: string; driverId: string | null }> }
		const byId = new Map(list.loops.map((l) => [l.id, l.driverId]))
		expect(byId.get(driven.id)).toBe(driver.id)
		expect(byId.get(undriven.id)).toBeNull()

		for (const [loop, expected] of [
			[driven, driver.id],
			[undriven, null],
		] as const) {
			const res = await app.request(jsonGet(`/api/loops?id=${loop.id}`, headers))
			expect(res.status).toBe(200)
			const one = (await res.json()) as { loops: Array<{ driverId: string | null }> }
			expect(one.loops).toHaveLength(1)
			expect(one.loops[0]?.driverId).toBe(expected)
		}
	})

	it('does not leak a driver from another workspace loop', async () => {
		const otherActor = await insertActor(db)
		const otherWs = await insertWorkspace(db, otherActor.id)
		const foreign = await insertObject(db, otherWs.id, otherActor.id, {
			type: 'loop',
			status: 'pilot',
			title: 'Foreign loop',
			driver: otherActor.id,
		})

		const app = makeApp(actorId)
		const res = await app.request(
			jsonGet(`/api/loops?id=${foreign.id}`, { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		expect(((await res.json()) as { loops: unknown[] }).loops).toEqual([])
	})

	it('returns tags set through the normal object update on the loop read', async () => {
		const app = makeApp(actorId)
		app.route('/api/objects', objectsRoutes)
		const headers = { 'x-workspace-id': workspaceId }
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Retag me',
		})

		const patchRes = await app.request(
			jsonRequest(
				'PATCH',
				`/api/objects/${loop.id}`,
				{ metadata: { tags: ['Sales', 'EMEA'] } },
				headers,
			),
		)
		expect(patchRes.status).toBe(200)

		const res = await app.request(jsonGet(`/api/loops?id=${loop.id}`, headers))
		const body = (await res.json()) as { loops: Array<{ tags: string[] }> }
		expect(body.loops[0]?.tags).toEqual(['Sales', 'EMEA'])
	})

	it('returns loops filtered by workspace with the T3 render shape', async () => {
		// Foreign workspace with its own loop — a workspace filter regression
		// would leak this into the primary workspace's response. Guarded by
		// asserting the primary loop's id shows up alone.
		const otherActor = await insertActor(db)
		const otherWs = await insertWorkspace(db, otherActor.id)
		await insertObject(db, otherWs.id, otherActor.id, {
			type: 'loop',
			status: 'pilot',
			title: 'Foreign loop',
		})

		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Customer feedback',
			content: 'Every customer who gives feedback hears back within 30 days',
			metadata: {
				entry_condition: 'A new customer feedback item lands in the inbox',
				close_condition: 'A personalised reply is sent within 30 days',
			},
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			loops: Array<{
				id: string
				name: string
				content: string
				status: string
				pill: string
				entryCondition: string
				closeCondition: string
				inProgressCount: number
				closedCount: number
				agentIds: string[]
				triggerIds: string[]
				waitingOnViewer: boolean
				targets: unknown
			}>
		}
		expect(body.loops).toHaveLength(1)
		const row = body.loops[0]
		expect(row.id).toBe(loop.id)
		expect(row.name).toBe('Customer feedback')
		expect(row.content).toBe('Every customer who gives feedback hears back within 30 days')
		expect(row.status).toBe('pilot')
		expect(row.pill).toBe('pilot')
		expect(row.entryCondition).toBe('A new customer feedback item lands in the inbox')
		expect(row.closeCondition).toBe('A personalised reply is sent within 30 days')
		expect(row.inProgressCount).toBe(0)
		expect(row.closedCount).toBe(0)
		expect(row.agentIds).toEqual([])
		expect(row.triggerIds).toEqual([])
		expect(row.waitingOnViewer).toBe(false)
		// A loop with no metadata.targets reads as null on the response so the
		// frontend renders no <TargetsAndOwners> section (bet D5).
		expect(row.targets).toBeNull()
	})

	it('surfaces metadata.targets on the response, dropping malformed entries (bet D5)', async () => {
		const ownerActorId = '11111111-1111-4111-8111-111111111111'
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Targets loop',
			metadata: {
				targets: [
					{
						label: 'Posts published',
						source: 'posts published this month',
						actual: 6,
						target: 8,
						ownerActorId,
					},
					{
						label: 'LinkedIn impressions',
						source: 'metric:linkedin.impressions',
						actual: 4200,
						target: 5000,
					},
					// Malformed row — missing `target` — silently dropped rather
					// than 500-ing the endpoint. Same tolerance the rest of the
					// route already gives hand-edited metadata.
					{ label: 'broken', source: 'foo', actual: 1 },
				],
			},
		})

		const app = makeApp(actorId)
		const res = await app.request(
			jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			loops: Array<{
				targets: Array<{
					label: string
					source: string
					actual: number
					target: number
					ownerActorId?: string
				}> | null
			}>
		}
		const [row] = body.loops
		expect(row).toBeDefined()
		expect(row.targets).toHaveLength(2)
		expect(row.targets?.[0]?.label).toBe('Posts published')
		expect(row.targets?.[0]?.ownerActorId).toBe(ownerActorId)
		expect(row.targets?.[1]?.source).toBe('metric:linkedin.impressions')
	})

	describe('flow targets from target objects', () => {
		type TargetsBody = {
			loops: Array<{
				id: string
				targets: Array<{
					label: string
					source: string
					actual: number
					target: number
					ownerActorId?: string
					pace_policy?: string
					period_unit?: string
				}> | null
			}>
		}

		async function targetOf(loopId: string, overrides: Record<string, unknown>) {
			const target = await insertObject(db, workspaceId, actorId, {
				type: 'target',
				status: 'open',
				...overrides,
			})
			await insertRelationship(db, actorId, {
				sourceType: 'object',
				sourceId: target.id,
				targetType: 'object',
				targetId: loopId,
				type: 'target_of',
			})
			return target
		}

		async function listTargets(loopId: string) {
			const res = await makeApp(actorId).request(
				jsonGet(`/api/loops?id=${loopId}`, { 'x-workspace-id': workspaceId }),
			)
			expect(res.status).toBe(200)
			return ((await res.json()) as TargetsBody).loops[0]?.targets
		}

		it('returns the same fields as an old row, taken from the linked target objects', async () => {
			const loop = await insertObject(db, workspaceId, actorId, { type: 'loop', title: 'Flow' })
			await targetOf(loop.id, {
				title: 'Posts published',
				driver: actorId,
				metadata: { source: 'metric:posts.published', actual: 6, target: 8 },
			})

			expect(await listTargets(loop.id)).toEqual([
				{
					label: 'Posts published',
					source: 'metric:posts.published',
					actual: 6,
					target: 8,
					ownerActorId: actorId,
					manual: true,
				},
			])
		})

		it('prefers target objects over old rows, and hides dropped targets', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				title: 'Flow',
				metadata: {
					targets: [{ label: 'Old row', source: 'old', actual: 1, target: 2 }],
				},
			})
			await targetOf(loop.id, {
				title: 'Kept',
				metadata: { source: 'kept', actual: 3, target: 4 },
			})
			await targetOf(loop.id, {
				title: 'Dropped',
				status: 'dropped',
				metadata: { source: 'dropped', actual: 5, target: 6 },
			})

			const targets = await listTargets(loop.id)
			expect(targets?.map((t) => t.label)).toEqual(['Kept'])
		})

		it('keeps the hand-set actual of the old row when the object has none', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				title: 'Flow',
				metadata: {
					targets: [
						{
							label: 'Replies sent',
							source: 'replies',
							actual: 7,
							target: 10,
							pace_policy: 'strict',
						},
					],
				},
			})
			await targetOf(loop.id, {
				title: 'Replies sent',
				metadata: { source: 'replies', target: 12 },
			})

			const [row] = (await listTargets(loop.id)) ?? []
			expect(row).toMatchObject({ actual: 7, target: 12, pace_policy: 'strict' })
		})

		it('passes the period unit on, from the object or the old row, and ignores an unknown one', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				title: 'Flow',
				metadata: {
					targets: [
						{ label: 'Replies', source: 'replies', actual: 1, target: 2, period_unit: 'month' },
					],
				},
			})
			await targetOf(loop.id, {
				title: 'Calls',
				metadata: { source: 'calls', actual: 0, target: 10, period_unit: 'day' },
			})
			await targetOf(loop.id, {
				title: 'Replies',
				metadata: { source: 'replies', target: 3 },
			})
			await targetOf(loop.id, {
				title: 'Meetings',
				metadata: { source: 'meetings', actual: 0, target: 4, period_unit: 'year' },
			})
			await targetOf(loop.id, {
				title: 'Posts',
				metadata: { source: 'posts', actual: 0, target: 5 },
			})

			const byLabel = Object.fromEntries(
				((await listTargets(loop.id)) ?? []).map((t) => [t.label, t.period_unit]),
			)
			expect(byLabel).toEqual({
				Calls: 'day',
				Replies: 'month',
				Meetings: undefined,
				Posts: undefined,
			})
		})

		it('falls back to the old rows for a flow with no target objects, per flow', async () => {
			const withObjects = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				title: 'With objects',
			})
			const withRows = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				title: 'With rows',
				metadata: { targets: [{ label: 'Row', source: 'row', actual: 1, target: 2 }] },
			})
			await targetOf(withObjects.id, {
				title: 'Object',
				metadata: { source: 'object', actual: 3, target: 4 },
			})

			const res = await makeApp(actorId).request(
				jsonGet('/api/loops', { 'x-workspace-id': workspaceId }),
			)
			const byId = new Map(((await res.json()) as TargetsBody).loops.map((l) => [l.id, l.targets]))
			expect(byId.get(withObjects.id)?.map((t) => t.label)).toEqual(['Object'])
			expect(byId.get(withRows.id)).toEqual([
				{ label: 'Row', source: 'row', actual: 1, target: 2, manual: true },
			])
		})

		it('ignores target objects with a missing number, and returns null with nothing left', async () => {
			const loop = await insertObject(db, workspaceId, actorId, { type: 'loop', title: 'Flow' })
			await targetOf(loop.id, { title: 'No numbers', metadata: { source: 'x' } })

			expect(await listTargets(loop.id)).toBeNull()
		})

		describe('metric: targets and readings', () => {
			type ReadTarget = {
				label: string
				actual: number
				reading?: { readAt: string; source: string; expected: number | null }
			}

			const read = (subjectId: string, value: number, readAt: string, sourceRef: string) =>
				recordReading(db, {
					workspaceId,
					subjectId,
					measure: 'luma.registrations',
					value,
					readAt: new Date(readAt),
					source: 'luma-api',
					sourceRef,
				})

			async function metricTarget(
				loopId: string,
				metadata: Record<string, unknown>,
				overrides: Record<string, unknown> = {},
			) {
				return targetOf(loopId, {
					title: 'Registrations',
					metadata: { source: 'metric:luma.registrations', actual: 2, target: 100, ...metadata },
					...overrides,
				})
			}

			it('shows the newest reading and its read time instead of the written actual', async () => {
				const loop = await insertObject(db, workspaceId, actorId, { type: 'loop', title: 'Flow' })
				const target = await metricTarget(loop.id, {})
				await read(target.id, 10, '2026-11-01T08:00:00Z', 'slot-1')
				await read(target.id, 42, '2026-11-02T08:00:00Z', 'slot-2')
				await read(target.id, 30, '2026-11-01T20:00:00Z', 'slot-late-arrival')

				const [row] = ((await listTargets(loop.id)) ?? []) as ReadTarget[]
				expect(row.actual).toBe(42)
				expect(row.reading).toMatchObject({
					readAt: '2026-11-02T08:00:00.000Z',
					source: 'luma-api',
					expected: null,
				})
			})

			it('finds a reading recorded on the flow itself, and takes the newer of the two', async () => {
				const loop = await insertObject(db, workspaceId, actorId, { type: 'loop', title: 'Flow' })
				const target = await metricTarget(loop.id, {})
				await read(target.id, 5, '2026-11-01T08:00:00Z', 'a')
				await read(loop.id, 9, '2026-11-03T08:00:00Z', 'b')

				const [row] = ((await listTargets(loop.id)) ?? []) as ReadTarget[]
				expect(row.actual).toBe(9)
				expect(row.reading?.readAt).toBe('2026-11-03T08:00:00.000Z')
			})

			it('keeps the written actual and adds no reading when none exists', async () => {
				const loop = await insertObject(db, workspaceId, actorId, { type: 'loop', title: 'Flow' })
				await metricTarget(loop.id, {})

				const [row] = ((await listTargets(loop.id)) ?? []) as ReadTarget[]
				expect(row.actual).toBe(2)
				expect(row.reading).toBeUndefined()
			})

			it('does not use a reading of another measure', async () => {
				const loop = await insertObject(db, workspaceId, actorId, { type: 'loop', title: 'Flow' })
				const target = await metricTarget(loop.id, {})
				await recordReading(db, {
					workspaceId,
					subjectId: target.id,
					measure: 'stripe.paid',
					value: 999,
					readAt: new Date('2026-11-02T08:00:00Z'),
					source: 'stripe',
					sourceRef: 'inv-1',
				})

				const [row] = ((await listTargets(loop.id)) ?? []) as ReadTarget[]
				expect(row.actual).toBe(2)
				expect(row.reading).toBeUndefined()
			})

			it('computes where the number should be today on read, as a straight line to the deadline', async () => {
				const loop = await insertObject(db, workspaceId, actorId, { type: 'loop', title: 'Flow' })
				const day = 86_400_000
				const start = new Date(Date.now() - 10 * day)
				const deadline = new Date(Date.now() + 10 * day)
				const target = await metricTarget(
					loop.id,
					{ deadline: deadline.toISOString() },
					{ createdAt: start },
				)
				await read(target.id, 40, new Date().toISOString(), 'now')

				const [row] = ((await listTargets(loop.id)) ?? []) as ReadTarget[]
				expect(row.reading?.expected).toBeCloseTo(50, 0)
			})
		})
	})

	it('reads metric: targets from the people linked to the flow, ignoring the stored number', async () => {
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Phone sales',
			metadata: {
				targets: [
					{
						label: 'Calls today',
						source: 'metric:phone_sales.calls_today',
						actual: 20,
						target: 100,
					},
					{
						label: 'Calls this week',
						source: 'metric:phone_sales.calls_this_week',
						actual: 99,
						target: 500,
					},
					{
						label: 'Calls total',
						source: 'metric:phone_sales.calls_total',
						actual: 99,
						target: 500,
					},
					{
						label: 'Call-ready',
						source: 'metric:phone_sales.call_ready',
						actual: 41,
						target: 1000,
					},
					{ label: 'Meetings', source: 'metric:phone_sales.meetings_booked', actual: 1, target: 3 },
					{ label: 'Interested', source: 'metric:phone_sales.interested', actual: 9, target: 10 },
					{
						label: 'Owners reached',
						source: 'metric:phone_sales.owners_reached',
						actual: 9,
						target: 30,
					},
					{ label: 'Typed by hand', source: 'calls the agent counted', actual: 7, target: 10 },
					{
						label: 'Unknown metric',
						source: 'metric:linkedin.impressions',
						actual: 4200,
						target: 5000,
					},
				],
			},
		})
		const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Copenhagen' }).format(
			new Date(),
		)
		const people: Array<{ status: string; metadata: Record<string, unknown> }> = [
			// Called today, owner reached, still queued as call-ready.
			{
				status: 'qualified',
				metadata: { call_done: true, call_at: today, next_channel: 'call', owner_reached: true },
			},
			// Called on an old date: counts in the total only.
			{ status: 'qualified', metadata: { call_done: true, call_at: '2020-01-01' } },
			// Not called yet, call-ready.
			{ status: 'qualified', metadata: { next_channel: 'call' } },
			// Called, no answer: contacted, not interested.
			{ status: 'in_conversation', metadata: { call_done: true, call_at: today } },
			// Called, positive reply: interested.
			{
				status: 'in_conversation',
				metadata: { call_done: true, call_at: today, reply_class: 'positive' },
			},
			{ status: 'meeting_booked', metadata: {} },
			{ status: 'converted', metadata: {} },
		]
		for (const person of people) {
			const row = await insertObject(db, workspaceId, actorId, { type: 'contact', ...person })
			await insertRelationship(db, actorId, {
				sourceId: loop.id,
				sourceType: 'object',
				targetId: row.id,
				targetType: 'object',
				type: 'in_loop',
			})
		}
		// A person who is not linked to the flow is never counted.
		await insertObject(db, workspaceId, actorId, {
			type: 'contact',
			status: 'meeting_booked',
			metadata: { call_done: true, call_at: today, owner_reached: true },
		})

		const app = makeApp(actorId)
		const res = await app.request(
			jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			loops: Array<{ targets: Array<{ label: string; actual: number; manual: boolean }> }>
		}
		// Only the hand-typed row and the unknown metric key are manual; live rows are not.
		expect((body.loops[0]?.targets ?? []).filter((t) => t.manual).map((t) => t.label)).toEqual([
			'Typed by hand',
			'Unknown metric',
		])
		const actualByLabel = Object.fromEntries(
			(body.loops[0]?.targets ?? []).map((t) => [t.label, t.actual]),
		)
		expect(actualByLabel).toEqual({
			'Calls today': 3,
			'Calls this week': 3,
			'Calls total': 4,
			'Call-ready': 2,
			Meetings: 2,
			Interested: 3,
			'Owners reached': 1,
			'Typed by hand': 7,
			'Unknown metric': 4200,
		})
	})

	it('counts a target whose source is a query, scoped to its own flow', async () => {
		const [loop, other] = await Promise.all(
			[1, 2].map(() => insertObject(db, workspaceId, actorId, { type: 'loop', status: 'pilot' })),
		)
		for (const [flow, metadata] of [
			[loop, { tier: 'a' }],
			[loop, { tier: 'a' }],
			[loop, { tier: 'b' }],
			[other, { tier: 'a' }],
		] as const) {
			const row = await insertObject(db, workspaceId, actorId, { type: 'contact', metadata })
			await insertRelationship(db, actorId, {
				sourceId: flow?.id ?? '',
				sourceType: 'object',
				targetId: row.id,
				targetType: 'object',
				type: 'in_loop',
			})
		}
		const targets = [
			{
				label: 'Tier a',
				source: `query:${JSON.stringify({ type: 'contact', filters: { metadata: { tier: 'a' } } })}`,
				actual: 99,
				target: 5,
			},
			{ label: 'Broken', source: 'query:{not json', actual: 7, target: 5 },
		]
		const flows = [{ id: loop?.id ?? '', targets }]
		await applyLiveTargets(db, workspaceId, flows)
		expect(flows[0]?.targets.map((t) => [t.actual, t.manual])).toEqual([
			[2, false],
			[7, true],
		])
	})

	it('counts the call-day metrics over any window it is given', async () => {
		const loop = await insertObject(db, workspaceId, actorId, { type: 'loop', status: 'pilot' })
		for (const call_at of ['2026-11-29', '2026-11-30', '2026-12-06', '2026-12-07']) {
			const row = await insertObject(db, workspaceId, actorId, {
				type: 'contact',
				metadata: { call_done: true, call_at },
			})
			await insertRelationship(db, actorId, {
				sourceId: loop.id,
				sourceType: 'object',
				targetId: row.id,
				targetType: 'object',
				type: 'in_loop',
			})
		}
		const flows = () => [
			{
				id: loop.id,
				targets: [
					{ label: 'Today', source: 'metric:phone_sales.calls_today', actual: 0, target: 1 },
					{ label: 'Total', source: 'metric:phone_sales.calls_total', actual: 0, target: 1 },
				],
			},
		]
		const lastWeek = flows()
		await applyLiveTargets(db, workspaceId, lastWeek, new Date('2026-12-10T12:00:00Z'), {
			from: '2026-11-30',
			to: '2026-12-06',
		})
		// Every call-day metric counts the window asked for; calls_total ignores it.
		expect(lastWeek[0]?.targets.map((t) => t.actual)).toEqual([2, 4])

		const noWindow = flows()
		await applyLiveTargets(db, workspaceId, noWindow, new Date('2026-12-07T12:00:00Z'))
		expect(noWindow[0]?.targets.map((t) => t.actual)).toEqual([1, 4])
	})

	it('lets a checked reading win over the live count, and counts live only where there is none', async () => {
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Phone sales',
			metadata: {
				targets: [
					{
						label: 'Calls total',
						source: 'metric:phone_sales.calls_total',
						actual: 5,
						target: 500,
					},
					{ label: 'Meetings', source: 'metric:phone_sales.meetings_booked', actual: 9, target: 3 },
				],
			},
		})
		for (const person of [
			{ status: 'qualified', metadata: { call_done: true, call_at: '2020-01-01' } },
			{ status: 'meeting_booked', metadata: {} },
		]) {
			const row = await insertObject(db, workspaceId, actorId, { type: 'contact', ...person })
			await insertRelationship(db, actorId, {
				sourceId: loop.id,
				sourceType: 'object',
				targetId: row.id,
				targetType: 'object',
				type: 'in_loop',
			})
		}
		await recordReading(db, {
			workspaceId,
			subjectId: loop.id,
			measure: 'phone_sales.calls_total',
			value: 77,
			readAt: new Date('2026-11-02T08:00:00Z'),
			source: 'stripe',
			sourceRef: 'reading-1',
		})

		const res = await makeApp(actorId).request(
			jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			loops: Array<{
				targets: Array<{ label: string; actual: number; manual: boolean; reading?: unknown }>
			}>
		}
		const byLabel = new Map((body.loops[0]?.targets ?? []).map((t) => [t.label, t]))
		// The live count for calls_total would be 1; the reading's number stays.
		expect(byLabel.get('Calls total')).toMatchObject({ actual: 77, manual: false })
		expect(byLabel.get('Calls total')?.reading).toBeDefined()
		// No reading: the live count fills in.
		expect(byLabel.get('Meetings')).toMatchObject({ actual: 1, manual: false })
		expect(byLabel.get('Meetings')?.reading).toBeUndefined()
	})

	it('scopes to a single loop when `id` is passed (used by get_loop)', async () => {
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Wanted loop',
		})
		await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Other loop in the same workspace',
		})

		const app = makeApp(actorId)
		const res = await app.request(
			jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as { loops: Array<{ id: string; name: string }> }
		expect(body.loops).toHaveLength(1)
		expect(body.loops[0]?.id).toBe(loop.id)
		expect(body.loops[0]?.name).toBe('Wanted loop')
	})

	it('returns an empty array — not a 404 — when `id` does not match a loop in this workspace', async () => {
		const otherActor = await insertActor(db)
		const otherWs = await insertWorkspace(db, otherActor.id)
		const foreignLoop = await insertObject(db, otherWs.id, otherActor.id, {
			type: 'loop',
			status: 'pilot',
			title: 'Foreign loop',
		})

		const app = makeApp(actorId)
		const res = await app.request(
			jsonGet(`/api/loops?id=${foreignLoop.id}`, { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as { loops: unknown[] }
		expect(body.loops).toEqual([])
	})

	it('derives in-progress and closed counts from child objects linked via an in_loop relationship', async () => {
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Bug intake',
		})
		const otherLoop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Unrelated loop',
		})

		// One in-progress task, one done task, one non-terminal bet, plus a
		// straggler linked to a DIFFERENT real loop — must not leak in.
		const inProgressTask = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'in_progress',
			title: 'Fix crash on export',
		})
		const doneTask = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'done',
			title: 'Fix null pointer',
		})
		const activeBet = await insertObject(db, workspaceId, actorId, {
			type: 'bet',
			status: 'active',
			title: 'A bet on the loop',
		})
		const unrelatedTask = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'in_progress',
			title: 'Unrelated task',
		})

		for (const target of [inProgressTask, doneTask, activeBet]) {
			await insertRelationship(db, actorId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: target.id,
				type: 'in_loop',
			})
		}
		// Linked to the OTHER loop, not the one under test.
		await insertRelationship(db, actorId, {
			sourceType: 'object',
			sourceId: otherLoop.id,
			targetType: 'object',
			targetId: unrelatedTask.id,
			type: 'in_loop',
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await res.json()) as {
			loops: Array<{ id: string; inProgressCount: number; closedCount: number }>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row).toBeDefined()
		expect(row?.inProgressCount).toBe(2)
		expect(row?.closedCount).toBe(1)
		const otherRow = body.loops.find((l) => l.id === otherLoop.id)
		expect(otherRow?.inProgressCount).toBe(1)
		expect(otherRow?.closedCount).toBe(0)
	})

	it("respects the loop's own metadata.closed_statuses for custom object types", async () => {
		// A loop flowing a workspace-defined type ('lead') that appears in no
		// hardcoded terminal table. Without the per-loop closed_statuses
		// override, every lead would count as in-progress forever.
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Lead qualification',
			metadata: { closed_statuses: { lead: ['won', 'lost'] } },
		})
		const openLoop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'No override loop',
		})

		// The clock starts at the in_loop edge, so the edge joins when the lead was
		// created and the lead closes 5s later.
		const joinedAt = new Date('2026-01-01T00:00:00.000Z')
		const wonLead = await insertObject(db, workspaceId, actorId, {
			type: 'lead',
			status: 'won',
			title: 'Acme',
			createdAt: joinedAt,
			updatedAt: new Date(joinedAt.getTime() + 5000),
		})
		const activeLead = await insertObject(db, workspaceId, actorId, {
			type: 'lead',
			status: 'contacted',
			title: 'Globex',
		})
		// Same terminal-looking lead in a loop WITHOUT the override — must stay
		// in-progress, proving the override is per-loop, not global.
		const wonLeadNoOverride = await insertObject(db, workspaceId, actorId, {
			type: 'lead',
			status: 'won',
			title: 'Initech',
		})

		for (const target of [wonLead, activeLead]) {
			await insertRelationship(db, actorId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: target.id,
				type: 'in_loop',
				createdAt: joinedAt,
			})
		}
		await insertRelationship(db, actorId, {
			sourceType: 'object',
			sourceId: openLoop.id,
			targetType: 'object',
			targetId: wonLeadNoOverride.id,
			type: 'in_loop',
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await res.json()) as {
			loops: Array<{
				id: string
				inProgressCount: number
				closedCount: number
				medianTimeToCloseMs: number | null
			}>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row?.inProgressCount).toBe(1)
		expect(row?.closedCount).toBe(1)

		const oneRes = await app.request(
			jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
		)
		const one = (await oneRes.json()) as { loops: Array<{ medianTimeToCloseMs: number | null }> }
		expect(one.loops[0]?.medianTimeToCloseMs).toBe(5000)

		const noOverrideRow = body.loops.find((l) => l.id === openLoop.id)
		expect(noOverrideRow?.inProgressCount).toBe(1)
		expect(noOverrideRow?.closedCount).toBe(0)
	})

	it('accepts closed_statuses through the HTTP write path so the counter can honor it end-to-end', async () => {
		// Regression guard for the safeMetadataSchema tightening (commit
		// 6d3af742, 2026-03-25) that made the whole write path reject
		// `closed_statuses: { <type>: [<status>, ...] }` — the exact shape the
		// reader in this file already parses. Every existing closed_statuses
		// test in this file uses `insertObject` (direct DB), which bypasses
		// the Zod validator and hides that the entire feature is
		// dead-on-arrival via the API. This test intentionally goes through
		// PATCH /api/objects/:id — the same path update_loop uses in
		// packages/mcp/src/server.ts — so the write validator stays honest.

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
			c.set('actorId', actorId)
			c.set('actorType', 'human')
			await next()
		})
		app.route('/api/loops', loopsRoutes)
		app.route('/api/objects', objectsRoutes)

		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Content pipeline',
		})
		const liveContent = await insertObject(db, workspaceId, actorId, {
			type: 'content',
			status: 'live',
			title: 'Shipped article',
		})
		const draftContent = await insertObject(db, workspaceId, actorId, {
			type: 'content',
			status: 'in_progress',
			title: 'Still writing',
		})
		for (const target of [liveContent, draftContent]) {
			await insertRelationship(db, actorId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: target.id,
				type: 'in_loop',
			})
		}

		const patchRes = await app.request(
			jsonRequest(
				'PATCH',
				`/api/objects/${loop.id}`,
				{ metadata: { closed_statuses: { content: ['live'] } } },
				{ 'x-workspace-id': workspaceId },
			),
		)
		expect(patchRes.status).toBe(200)

		const listRes = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await listRes.json()) as {
			loops: Array<{ id: string; inProgressCount: number; closedCount: number }>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row?.closedCount).toBe(1)
		expect(row?.inProgressCount).toBe(1)
	})

	it("closed_statuses can also override a built-in type's terminal set for one loop", async () => {
		// The loop declares that only 'validated' means done for tasks — a
		// task in 'done' therefore still counts as in-progress FOR THIS LOOP,
		// while the fallback table would have counted it closed.
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Strict validation loop',
			metadata: { closed_statuses: { task: ['validated'] } },
		})
		const doneTask = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'done',
			title: 'Done but not validated',
		})
		const validatedTask = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'validated',
			title: 'Validated',
		})
		for (const target of [doneTask, validatedTask]) {
			await insertRelationship(db, actorId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: target.id,
				type: 'in_loop',
			})
		}

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await res.json()) as {
			loops: Array<{ id: string; inProgressCount: number; closedCount: number }>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row?.inProgressCount).toBe(1)
		expect(row?.closedCount).toBe(1)
	})

	it('computes medianTimeToCloseMs from closed children (updated_at − the in_loop edge created_at), null when none are closed', async () => {
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Median timing',
		})
		const openLoop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'No closed children yet',
		})

		const createdAt = new Date('2026-01-01T00:00:00.000Z')
		// Two closed children, closed 1s and 3s after creation — percentile_cont's
		// linear interpolation over [1000, 3000] at the 0.5 quantile is exactly
		// 2000ms, so this pins down both the SQL window function and the ms
		// rounding in loops.ts rather than just checking "some number came back".
		const closedFast = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'done',
			title: 'Closed in 1s',
			createdAt,
			updatedAt: new Date(createdAt.getTime() + 1000),
		})
		const closedSlow = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'done',
			title: 'Closed in 3s',
			createdAt,
			updatedAt: new Date(createdAt.getTime() + 3000),
		})
		const stillOpen = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'in_progress',
			title: 'Still open — must not count toward the median',
			createdAt,
			updatedAt: createdAt,
		})

		for (const target of [closedFast, closedSlow, stillOpen]) {
			await insertRelationship(db, actorId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: target.id,
				type: 'in_loop',
				createdAt,
			})
		}

		const app = makeApp(actorId)
		const medianFor = async (id: string) => {
			const res = await app.request(
				jsonGet(`/api/loops?id=${id}`, { 'x-workspace-id': workspaceId }),
			)
			const body = (await res.json()) as {
				loops: Array<{ id: string; medianTimeToCloseMs: number | null }>
			}
			return body.loops.find((l) => l.id === id)?.medianTimeToCloseMs
		}
		expect(await medianFor(loop.id)).toBe(2000)
		expect(await medianFor(openLoop.id)).toBeNull()
	})

	it('still answers when a loop has more closed members than one events lookup batch', async () => {
		// The close-time lookup reads `events` in batches of 200 ids. 450 closed
		// members forces three batches, so this fails if batching drops, repeats or
		// mis-orders a batch — and none of these members has an event, so each one
		// must take the updated_at fallback (a constant 2s here).
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Many closed members',
		})
		const createdAt = new Date('2026-01-01T00:00:00.000Z')
		const memberCount = 450
		for (let i = 0; i < memberCount; i++) {
			const member = await insertObject(db, workspaceId, actorId, {
				type: 'task',
				status: 'done',
				title: `Closed member ${i}`,
				createdAt,
				updatedAt: new Date(createdAt.getTime() + 2000),
			})
			await insertRelationship(db, actorId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: member.id,
				type: 'in_loop',
				createdAt,
			})
		}

		const app = makeApp(actorId)
		const res = await app.request(
			jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
		)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			loops: Array<{ id: string; closedCount: number; medianTimeToCloseMs: number | null }>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row?.closedCount).toBe(memberCount)
		expect(row?.medianTimeToCloseMs).toBe(2000)
	}, 60_000)

	describe('metadata.closed_when', () => {
		async function setup(loopMetadata: Record<string, unknown>) {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Candidate loop',
				metadata: loopMetadata,
			})
			const link = (targetId: string, joinedAt?: Date) =>
				insertRelationship(db, actorId, {
					sourceType: 'object',
					sourceId: loop.id,
					targetType: 'object',
					targetId,
					type: 'in_loop',
					...(joinedAt ? { createdAt: joinedAt } : {}),
				})
			const readRow = async () => {
				const app = makeApp(actorId)
				const res = await app.request(
					jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
				)
				const body = (await res.json()) as {
					loops: Array<{
						id: string
						inProgressCount: number
						closedCount: number
						medianTimeToCloseMs: number | null
					}>
				}
				return body.loops.find((l) => l.id === loop.id)
			}
			return { loop, link, readRow }
		}

		const createdAt = new Date('2026-01-01T00:00:00.000Z')

		it('counts a parked insight at the rule value as closed, a status-closed one too, and any other as open', async () => {
			const { link, readRow } = await setup({
				closed_statuses: { insight: ['discarded'] },
				closed_when: { insight: ['loop_stage=live'] },
			})
			const live = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'parked',
				metadata: { loop_stage: 'live' },
			})
			const discarded = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'discarded',
			})
			const building = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'parked',
				metadata: { loop_stage: 'building' },
			})
			const noStage = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'parked',
			})
			for (const o of [live, discarded, building, noStage]) await link(o.id)

			const row = await readRow()
			expect(row?.closedCount).toBe(2)
			expect(row?.inProgressCount).toBe(2)
		})

		it('counts an object closed by both its status and a rule once', async () => {
			const { link, readRow } = await setup({
				closed_statuses: { insight: ['discarded'] },
				closed_when: { insight: ['loop_stage=live'] },
			})
			const both = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'discarded',
				metadata: { loop_stage: 'live' },
			})
			await link(both.id)

			const row = await readRow()
			expect(row?.closedCount).toBe(1)
			expect(row?.inProgressCount).toBe(0)
		})

		it('drops malformed rules instead of failing, and closes nothing when none are left', async () => {
			const { link, readRow } = await setup({
				closed_when: {
					insight: ['loop_stage', '=live', 'loop_stage=', 'bad field=live', 42, null],
					task: 'loop_stage=live',
				},
			})
			const live = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'parked',
				metadata: { loop_stage: 'live' },
			})
			const liveTask = await insertObject(db, workspaceId, actorId, {
				type: 'task',
				status: 'todo',
				metadata: { loop_stage: 'live' },
			})
			await link(live.id)
			await link(liveTask.id)

			const row = await readRow()
			expect(row?.closedCount).toBe(0)
			expect(row?.inProgressCount).toBe(2)
		})

		it('treats two rules on one field as either value, and ignores a rule for another type', async () => {
			const { link, readRow } = await setup({
				closed_when: { insight: ['loop_stage=live', 'loop_stage=retired'] },
			})
			const live = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'parked',
				metadata: { loop_stage: 'live' },
			})
			const retired = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'parked',
				metadata: { loop_stage: 'retired' },
			})
			const liveTask = await insertObject(db, workspaceId, actorId, {
				type: 'task',
				status: 'in_progress',
				metadata: { loop_stage: 'live' },
			})
			for (const o of [live, retired, liveTask]) await link(o.id)

			const row = await readRow()
			expect(row?.closedCount).toBe(2)
			expect(row?.inProgressCount).toBe(1)
		})

		it('leaves a loop without closed_when unchanged: a live-stage insight stays open', async () => {
			const { link, readRow } = await setup({})
			const live = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'parked',
				metadata: { loop_stage: 'live' },
			})
			await link(live.id)

			const row = await readRow()
			expect(row?.closedCount).toBe(0)
			expect(row?.inProgressCount).toBe(1)
		})

		it('measures time to close for a rule-closed member to the update event that set the stage', async () => {
			const { link, readRow } = await setup({ closed_when: { insight: ['loop_stage=live'] } })
			// updated_at is far later than the stage change: a later edit must not
			// stretch the time to close.
			const insight = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'parked',
				metadata: { loop_stage: 'live', note: 'edited later' },
				createdAt,
				updatedAt: new Date(createdAt.getTime() + 999_000),
			})
			await link(insight.id, createdAt)
			await db.insert(events).values([
				{
					workspaceId,
					actorId,
					action: 'updated',
					entityType: 'insight',
					entityId: insight.id,
					data: {
						changes: [
							{ field: 'metadata', old: { loop_stage: 'building' }, new: { loop_stage: 'live' } },
						],
					},
					createdAt: new Date(createdAt.getTime() + 5000),
				},
				{
					workspaceId,
					actorId,
					action: 'updated',
					entityType: 'insight',
					entityId: insight.id,
					data: {
						changes: [
							{
								field: 'metadata',
								old: { loop_stage: 'live' },
								new: { loop_stage: 'live', note: 'edited later' },
							},
						],
					},
					createdAt: new Date(createdAt.getTime() + 999_000),
				},
			])

			const row = await readRow()
			expect(row?.closedCount).toBe(1)
			expect(row?.medianTimeToCloseMs).toBe(5000)
		})

		it('falls back to updated_at for time to close when no event shows the stage change', async () => {
			const { link, readRow } = await setup({ closed_when: { insight: ['loop_stage=live'] } })
			const insight = await insertObject(db, workspaceId, actorId, {
				type: 'insight',
				status: 'parked',
				metadata: { loop_stage: 'live' },
				createdAt,
				updatedAt: new Date(createdAt.getTime() + 7000),
			})
			await link(insight.id, createdAt)

			const row = await readRow()
			expect(row?.medianTimeToCloseMs).toBe(7000)
		})
	})

	describe('closed members keep their in_loop edge and close time comes from the status event', () => {
		const statusChange = (entityId: string, to: string, at: Date, from = 'in_progress') => ({
			workspaceId,
			actorId,
			action: 'status_changed',
			entityType: 'task',
			entityId,
			data: { changes: [{ field: 'status', old: from, new: to }] },
			createdAt: at,
		})

		async function linkTask(loopId: string, overrides: Record<string, unknown>) {
			const task = await insertObject(db, workspaceId, actorId, { type: 'task', ...overrides })
			await insertRelationship(db, actorId, {
				sourceType: 'object',
				sourceId: loopId,
				targetType: 'object',
				targetId: task.id,
				type: 'in_loop',
				// The clock starts at the edge: join when the task was created.
				...(overrides.createdAt ? { createdAt: overrides.createdAt } : {}),
			})
			return task
		}

		it('moving a member to a closed status through the API keeps its edge and counts it as closed', async () => {
			const app = new OpenAPIHono<Env>()
			app.use('*', async (c, next) => {
				c.set('db', db)
				c.set('actorId', actorId)
				c.set('actorType', 'human')
				await next()
			})
			app.route('/api/loops', loopsRoutes)
			app.route('/api/objects', objectsRoutes)

			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Keeps links',
			})
			const task = await linkTask(loop.id, { status: 'in_progress', title: 'Closes' })

			const patchRes = await app.request(
				jsonRequest(
					'PATCH',
					`/api/objects/${task.id}`,
					{ status: 'done' },
					{ 'x-workspace-id': workspaceId },
				),
			)
			expect(patchRes.status).toBe(200)

			const statusEvents = await db
				.select()
				.from(events)
				.where(and(eq(events.entityId, task.id), eq(events.action, 'status_changed')))
			expect(statusEvents).toHaveLength(1)

			const edges = await sql`
				SELECT 1 FROM relationships
				WHERE source_id = ${loop.id} AND target_id = ${task.id} AND type = 'in_loop'
			`
			expect(edges).toHaveLength(1)

			const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
			const body = (await res.json()) as {
				loops: Array<{ id: string; closedCount: number; inProgressCount: number }>
			}
			const row = body.loops.find((l) => l.id === loop.id)
			expect(row?.closedCount).toBe(1)
			expect(row?.inProgressCount).toBe(0)
		})

		it('uses the first event into the closed set, not later edits to the member', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Event-based close time',
			})
			const createdAt = new Date('2026-01-01T00:00:00.000Z')
			const closedAt = new Date(createdAt.getTime() + 2000)
			// updated_at is a day after the close, as if the closed item was edited later.
			const task = await linkTask(loop.id, {
				status: 'done',
				title: 'Closed then edited',
				createdAt,
				updatedAt: new Date(createdAt.getTime() + 86_400_000),
			})
			await db
				.insert(events)
				.values([
					statusChange(task.id, 'in_progress', new Date(createdAt.getTime() + 500), 'todo'),
					statusChange(task.id, 'done', closedAt),
				])

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
			)
			const body = (await res.json()) as {
				loops: Array<{ id: string; medianTimeToCloseMs: number | null }>
			}
			expect(body.loops.find((l) => l.id === loop.id)?.medianTimeToCloseMs).toBe(2000)
		})

		it('falls back to updated_at for a closed member with no status event', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'No events',
			})
			const createdAt = new Date('2026-01-01T00:00:00.000Z')
			await linkTask(loop.id, {
				status: 'done',
				title: 'Closed without an event',
				createdAt,
				updatedAt: new Date(createdAt.getTime() + 4000),
			})

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
			)
			const body = (await res.json()) as {
				loops: Array<{ id: string; medianTimeToCloseMs: number | null }>
			}
			expect(body.loops.find((l) => l.id === loop.id)?.medianTimeToCloseMs).toBe(4000)
		})

		it('reads close times from every event batch when the closed members span several batches', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Many closed members',
			})
			const createdAt = new Date('2026-01-01T00:00:00.000Z')
			// 401 closed members is three event batches (200, 200, 1). Each closed 2s after it
			// joined, but updated_at says 9s, so a batch that went missing would show as 9s.
			const rows: Array<ReturnType<typeof statusChange>> = []
			for (let i = 0; i < 401; i++) {
				const task = await linkTask(loop.id, {
					status: 'done',
					title: `Closed ${i}`,
					createdAt,
					updatedAt: new Date(createdAt.getTime() + 9000),
				})
				rows.push(statusChange(task.id, 'done', new Date(createdAt.getTime() + 2000)))
			}
			await db.insert(events).values(rows)

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
			)
			const body = (await res.json()) as {
				loops: Array<{ id: string; closedCount: number; medianTimeToCloseMs: number | null }>
			}
			const row = body.loops.find((l) => l.id === loop.id)
			expect(row?.closedCount).toBe(401)
			expect(row?.medianTimeToCloseMs).toBe(2000)
		}, 60_000)

		it('leaves the median out of the list of every flow but keeps the counts', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'List without median',
			})
			const createdAt = new Date('2026-01-01T00:00:00.000Z')
			const closed = await linkTask(loop.id, {
				status: 'done',
				title: 'Closed one',
				createdAt,
				updatedAt: new Date(createdAt.getTime() + 3000),
			})
			await db
				.insert(events)
				.values(statusChange(closed.id, 'done', new Date(createdAt.getTime() + 2000)))
			await linkTask(loop.id, { status: 'in_progress', title: 'Open one', createdAt })

			const app = makeApp(actorId)
			type Row = {
				id: string
				inProgressCount: number
				closedCount: number
				medianTimeToCloseMs: number | null
			}
			const listRes = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
			const listRow = ((await listRes.json()) as { loops: Row[] }).loops.find(
				(l) => l.id === loop.id,
			)
			expect(listRow?.closedCount).toBe(1)
			expect(listRow?.inProgressCount).toBe(1)
			expect(listRow?.medianTimeToCloseMs).toBeNull()

			const oneRes = await app.request(
				jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
			)
			const oneRow = ((await oneRes.json()) as { loops: Row[] }).loops.find((l) => l.id === loop.id)
			expect(oneRow?.medianTimeToCloseMs).toBe(2000)
		})

		it('measures time to close from when the member joined the loop, not from when the object was created', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Joins on day 1, converts on day 10',
			})
			const day = 86_400_000
			const joinedAt = new Date('2026-01-01T00:00:00.000Z')
			const closedAt = new Date(joinedAt.getTime() + 9 * day)
			// The object itself is months older than its place in the loop, and is
			// edited again long after it closed: neither may move the result.
			const task = await insertObject(db, workspaceId, actorId, {
				type: 'task',
				status: 'done',
				title: 'Converts on day 10',
				createdAt: new Date('2025-06-01T00:00:00.000Z'),
				updatedAt: new Date(joinedAt.getTime() + 30 * day),
			})
			await insertRelationship(db, actorId, {
				sourceType: 'object',
				sourceId: loop.id,
				targetType: 'object',
				targetId: task.id,
				type: 'in_loop',
				createdAt: joinedAt,
			})
			await db.insert(events).values([
				statusChange(task.id, 'done', closedAt),
				{
					workspaceId,
					actorId,
					action: 'updated',
					entityType: 'task',
					entityId: task.id,
					data: { changes: [{ field: 'title', old: 'Converts', new: 'Converts on day 10' }] },
					createdAt: new Date(joinedAt.getTime() + 30 * day),
				},
			])

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
			)
			const body = (await res.json()) as {
				loops: Array<{ id: string; medianTimeToCloseMs: number | null }>
			}
			expect(body.loops.find((l) => l.id === loop.id)?.medianTimeToCloseMs).toBe(9 * day)
		})

		it('leaves a member that was already closed when it joined out of the median, but still counts it as closed', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Closed before joining',
			})
			const day = 86_400_000
			const joinedAt = new Date('2026-01-10T00:00:00.000Z')
			const joinTask = async (title: string, closedAt: Date) => {
				const task = await insertObject(db, workspaceId, actorId, {
					type: 'task',
					status: 'done',
					title,
					createdAt: new Date('2026-01-01T00:00:00.000Z'),
				})
				await insertRelationship(db, actorId, {
					sourceType: 'object',
					sourceId: loop.id,
					targetType: 'object',
					targetId: task.id,
					type: 'in_loop',
					createdAt: joinedAt,
				})
				await db.insert(events).values(statusChange(task.id, 'done', closedAt))
			}
			// Closed on day 1, nine days before it joined the loop, next to a normal member.
			await joinTask('Closed before joining', new Date('2026-01-01T00:00:00.000Z'))
			await joinTask('Closed two days after joining', new Date(joinedAt.getTime() + 2 * day))

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
			)
			const body = (await res.json()) as {
				loops: Array<{ id: string; closedCount: number; medianTimeToCloseMs: number | null }>
			}
			const row = body.loops.find((l) => l.id === loop.id)
			expect(row?.medianTimeToCloseMs).toBe(2 * day)
			expect(row?.closedCount).toBe(2)
		})

		it('counts each loop with its own closed statuses and ignores members of other loops', async () => {
			const lenient = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Counts review as closed',
				metadata: { closed_statuses: { task: ['done', 'in_review'] } },
			})
			const strict = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Default closed statuses',
			})
			// The same two statuses in both loops: only the override changes the split.
			for (const loopId of [lenient.id, strict.id]) {
				await linkTask(loopId, { status: 'done', title: 'Done' })
				await linkTask(loopId, { status: 'in_review', title: 'In review' })
				await linkTask(loopId, { status: 'in_progress', title: 'In progress' })
			}

			const app = makeApp(actorId)
			const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
			const body = (await res.json()) as {
				loops: Array<{ id: string; closedCount: number; inProgressCount: number }>
			}
			const split = (id: string) => {
				const row = body.loops.find((l) => l.id === id)
				return [row?.closedCount, row?.inProgressCount]
			}
			expect(split(lenient.id)).toEqual([2, 1])
			expect(split(strict.id)).toEqual([1, 2])
		})

		it('reads status events with one batched query for many closed members', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Batched',
			})
			const createdAt = new Date('2026-01-01T00:00:00.000Z')
			for (let i = 0; i < 5; i++) {
				const task = await linkTask(loop.id, {
					status: 'done',
					title: `Closed ${i}`,
					createdAt,
					updatedAt: createdAt,
				})
				await db
					.insert(events)
					.values(statusChange(task.id, 'done', new Date(createdAt.getTime() + 1000 * (i + 1))))
			}

			// Count selects issued against the events table during one request.
			let eventSelects = 0
			const countingDb = new Proxy(db, {
				get(target, prop) {
					const value = Reflect.get(target, prop, target)
					if (prop !== 'select' || typeof value !== 'function') {
						return typeof value === 'function' ? value.bind(target) : value
					}
					return (...args: unknown[]) => {
						const builder = value.apply(target, args)
						return new Proxy(builder, {
							get(b, bProp) {
								const member = Reflect.get(b, bProp, b)
								if (bProp === 'from') {
									return (table: unknown) => {
										if (table === events) eventSelects += 1
										return member.call(b, table)
									}
								}
								return typeof member === 'function' ? member.bind(b) : member
							},
						})
					}
				},
			}) as Database

			const app = new OpenAPIHono<Env>()
			app.use('*', async (c, next) => {
				c.set('db', countingDb)
				c.set('actorId', actorId)
				c.set('actorType', 'human')
				await next()
			})
			app.route('/api/loops', loopsRoutes)

			const res = await app.request(
				jsonGet(`/api/loops?id=${loop.id}`, { 'x-workspace-id': workspaceId }),
			)
			const body = (await res.json()) as {
				loops: Array<{ id: string; closedCount: number; medianTimeToCloseMs: number | null }>
			}
			const row = body.loops.find((l) => l.id === loop.id)
			expect(row?.closedCount).toBe(5)
			expect(row?.medianTimeToCloseMs).toBe(3000)
			expect(eventSelects).toBe(1)
		})
	})

	it('ignores relationships of a different type when computing loop membership', async () => {
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Narrow membership',
		})
		const relatedButNotMember = await insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'in_progress',
			title: 'Merely informs the loop',
		})
		await insertRelationship(db, actorId, {
			sourceType: 'object',
			sourceId: loop.id,
			targetType: 'object',
			targetId: relatedButNotMember.id,
			type: 'informs',
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await res.json()) as {
			loops: Array<{ id: string; inProgressCount: number; closedCount: number }>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row?.inProgressCount).toBe(0)
		expect(row?.closedCount).toBe(0)
	})

	it('collects agent-actor ids from triggers referenced in metadata.trigger_ids', async () => {
		const agentA = await insertActor(db, { type: 'agent', name: 'Agent A' })
		const agentB = await insertActor(db, { type: 'agent', name: 'Agent B' })

		const [trigA] = await db
			.insert(triggersTable)
			.values({
				workspaceId,
				name: 'Trigger A',
				type: 'event',
				config: { entity_type: 'object', action: 'created' },
				actionPrompt: 'Do the thing',
				targetActorId: agentA.id,
				enabled: true,
				createdBy: actorId,
			})
			.returning()
		const [trigB] = await db
			.insert(triggersTable)
			.values({
				workspaceId,
				name: 'Trigger B',
				type: 'event',
				config: { entity_type: 'object', action: 'created' },
				actionPrompt: 'Do the other thing',
				targetActorId: agentB.id,
				enabled: true,
				createdBy: actorId,
			})
			.returning()

		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Pipeline',
			metadata: { trigger_ids: [trigA.id, trigB.id] },
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await res.json()) as {
			loops: Array<{ id: string; agentIds: string[]; triggerIds: string[] }>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row?.agentIds.sort()).toEqual([agentA.id, agentB.id].sort())
		expect(row?.triggerIds.sort()).toEqual([trigA.id, trigB.id].sort())
	})

	it('composes the `pill` field from lifecycle status + waiting_on_viewer', async () => {
		const draft = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'draft',
			title: 'Draft loop',
		})
		const learning = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Learning loop',
		})
		const supervised = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'supervised',
			title: 'Supervised loop',
		})
		const fullyAutonomous = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'live',
			title: 'Live loop',
		})
		const paused = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'paused',
			title: 'Paused loop',
		})

		// A live loop whose trigger has a session in `waiting_for_input` — the
		// only way to reach `waiting_on_you` under the D3/Q3 unification (see
		// the "waiting on you" comment in `routes/loops.ts`). Overrides the
		// autonomy-stage label for live statuses only.
		const agent = await insertActor(db, { name: 'Agent', type: 'agent' })
		const waitingTrig = await insertTrigger(db, workspaceId, actorId, agent.id, {})
		const waiting = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'supervised',
			title: 'Waiting loop',
			metadata: { trigger_ids: [waitingTrig.id] },
		})
		await insertSession(db, workspaceId, agent.id, actorId, {
			triggerId: waitingTrig.id,
			status: 'waiting_for_input',
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await res.json()) as { loops: Array<{ id: string; pill: string }> }
		const byId = new Map(body.loops.map((r) => [r.id, r]))
		expect(byId.get(draft.id)?.pill).toBe('draft')
		expect(byId.get(learning.id)?.pill).toBe('pilot')
		expect(byId.get(supervised.id)?.pill).toBe('supervised')
		expect(byId.get(fullyAutonomous.id)?.pill).toBe('live')
		expect(byId.get(paused.id)?.pill).toBe('paused')
		expect(byId.get(waiting.id)?.pill).toBe('waiting_on_you')
	})

	describe("GET /api/loops/:id/activity — the agents' own event feed", () => {
		it("returns session_* + trigger_fired events keyed to the loop's triggers, newest first", async () => {
			const agent = await insertActor(db, { type: 'agent', name: 'Loop agent' })
			const trigger = await insertTrigger(db, workspaceId, actorId, agent.id, {
				name: 'Loop trigger',
			})
			const otherTrigger = await insertTrigger(db, workspaceId, actorId, agent.id, {
				name: 'Unrelated trigger',
			})

			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Loop with activity',
				metadata: { trigger_ids: [trigger.id] },
			})

			// A session launched from the loop's trigger. session events are
			// keyed to session.id — the join through triggerId is what gets them
			// on the feed at all.
			const session = await insertSession(db, workspaceId, agent.id, actorId, {
				triggerId: trigger.id,
				status: 'completed',
			})
			// A second session from a DIFFERENT trigger — must not leak into
			// the loop's feed.
			const otherSession = await insertSession(db, workspaceId, agent.id, actorId, {
				triggerId: otherTrigger.id,
				status: 'completed',
			})

			await db.insert(events).values([
				{
					workspaceId,
					actorId: agent.id,
					action: 'trigger_fired',
					entityType: 'trigger',
					entityId: trigger.id,
					data: {},
					createdAt: new Date('2026-08-13T00:00:00.000Z'),
				},
				{
					workspaceId,
					actorId: agent.id,
					action: 'session_created',
					entityType: 'session',
					entityId: session.id,
					data: {},
					createdAt: new Date('2026-08-13T00:00:01.000Z'),
				},
				{
					workspaceId,
					actorId: agent.id,
					action: 'session_completed',
					entityType: 'session',
					entityId: session.id,
					data: {},
					createdAt: new Date('2026-08-13T00:00:02.000Z'),
				},
				// From the unrelated trigger — must not surface.
				{
					workspaceId,
					actorId: agent.id,
					action: 'trigger_fired',
					entityType: 'trigger',
					entityId: otherTrigger.id,
					data: {},
					createdAt: new Date('2026-08-13T00:00:03.000Z'),
				},
				{
					workspaceId,
					actorId: agent.id,
					action: 'session_completed',
					entityType: 'session',
					entityId: otherSession.id,
					data: {},
					createdAt: new Date('2026-08-13T00:00:04.000Z'),
				},
				// Loop-row config event — belongs to the Changes log, not this
				// feed. Its presence proves the endpoint filters by session/
				// trigger action + entity id, not just workspace id.
				{
					workspaceId,
					actorId,
					action: 'updated',
					entityType: 'object',
					entityId: loop.id,
					data: { changes: [{ field: 'title', old: 'x', new: 'y' }] },
					createdAt: new Date('2026-08-13T00:00:05.000Z'),
				},
			])

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops/${loop.id}/activity`, { 'x-workspace-id': workspaceId }),
			)
			expect(res.status).toBe(200)
			const body = (await res.json()) as {
				events: Array<{ id: number; action: string; entityType: string; entityId: string }>
			}

			const actions = body.events.map((e) => e.action)
			expect(actions).toEqual(['session_completed', 'session_created', 'trigger_fired'])
			for (const e of body.events) {
				expect(e.entityId === session.id || e.entityId === trigger.id).toBe(true)
			}
			expect(body.events.some((e) => e.action === 'updated')).toBe(false)
			expect(body.events.some((e) => e.entityId === otherSession.id)).toBe(false)
			expect(body.events.some((e) => e.entityId === otherTrigger.id)).toBe(false)
		})

		it('returns { events: [] } — not an error — for a loop with no triggers', async () => {
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Empty loop',
			})

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops/${loop.id}/activity`, { 'x-workspace-id': workspaceId }),
			)
			expect(res.status).toBe(200)
			const body = (await res.json()) as { events: unknown[] }
			expect(body.events).toEqual([])
		})

		it('does not leak events from a loop in a different workspace', async () => {
			const otherActor = await insertActor(db)
			const otherWs = await insertWorkspace(db, otherActor.id)
			const otherAgent = await insertActor(db, { type: 'agent', name: 'Foreign agent' })
			const otherTrigger = await insertTrigger(db, otherWs.id, otherActor.id, otherAgent.id, {
				name: 'Foreign trigger',
			})
			const foreignLoop = await insertObject(db, otherWs.id, otherActor.id, {
				type: 'loop',
				status: 'pilot',
				title: 'Foreign loop',
				metadata: { trigger_ids: [otherTrigger.id] },
			})
			await db.insert(events).values({
				workspaceId: otherWs.id,
				actorId: otherAgent.id,
				action: 'trigger_fired',
				entityType: 'trigger',
				entityId: otherTrigger.id,
				data: {},
			})

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops/${foreignLoop.id}/activity`, { 'x-workspace-id': workspaceId }),
			)
			expect(res.status).toBe(200)
			const body = (await res.json()) as { events: unknown[] }
			// Foreign loop id is not visible in this workspace — return empty
			// rather than leak that the id resolves elsewhere.
			expect(body.events).toEqual([])
		})
	})

	it("flips `waitingOnViewer` true when a session on one of the loop's triggers is `waiting_for_input`", async () => {
		// Q3 SPEC unification: the loops-list pill, the loops-list waitingCount,
		// the loop-detail "Asks waiting" tile, and the D3 AskBanner all read the
		// same predicate — a session on this loop's trigger in
		// `status = 'waiting_for_input'`. Previously the loops-list pill was
		// derived from unread events on child objects (a different signal), so
		// the banner could fire while the tile still read 0. Asserted against
		// real Postgres because the join spans `objects.metadata.trigger_ids`
		// (JSONB) → triggers → sessions and a mocked db can't cover it.
		const agent = await insertActor(db, { name: 'Agent', type: 'agent' })
		const trig = await insertTrigger(db, workspaceId, actorId, agent.id, {})
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Needs attention',
			metadata: { trigger_ids: [trig.id] },
		})
		await insertSession(db, workspaceId, agent.id, actorId, {
			triggerId: trig.id,
			status: 'waiting_for_input',
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await res.json()) as {
			loops: Array<{ id: string; waitingOnViewer: boolean; pill: string }>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row?.waitingOnViewer).toBe(true)
		expect(row?.pill).toBe('waiting_on_you')
	})

	it("counts every session in `waiting_for_input` across the loop's triggers in `waitingCount`", async () => {
		// Three separate waiting sessions across two of the loop's triggers,
		// one completed session (must not count), one session on an unrelated
		// trigger (must not count either). `waitingCount` should be 3.
		const agent = await insertActor(db, { name: 'Agent', type: 'agent' })
		const trigA = await insertTrigger(db, workspaceId, actorId, agent.id, {})
		const trigB = await insertTrigger(db, workspaceId, actorId, agent.id, {})
		const trigC = await insertTrigger(db, workspaceId, actorId, agent.id, {})
		const foreignTrig = await insertTrigger(db, workspaceId, actorId, agent.id, {})
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'Three open asks',
			metadata: { trigger_ids: [trigA.id, trigB.id, trigC.id] },
		})
		await insertSession(db, workspaceId, agent.id, actorId, {
			triggerId: trigA.id,
			status: 'waiting_for_input',
		})
		await insertSession(db, workspaceId, agent.id, actorId, {
			triggerId: trigA.id,
			status: 'waiting_for_input',
		})
		await insertSession(db, workspaceId, agent.id, actorId, {
			triggerId: trigB.id,
			status: 'waiting_for_input',
		})
		await insertSession(db, workspaceId, agent.id, actorId, {
			triggerId: trigC.id,
			status: 'completed',
		})
		await insertSession(db, workspaceId, agent.id, actorId, {
			triggerId: foreignTrig.id,
			status: 'waiting_for_input',
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await res.json()) as {
			loops: Array<{ id: string; waitingOnViewer: boolean; waitingCount: number }>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row?.waitingOnViewer).toBe(true)
		expect(row?.waitingCount).toBe(3)
	})

	it('reports `waitingCount` 0 for a loop with no sessions in `waiting_for_input`', async () => {
		const agent = await insertActor(db, { name: 'Agent', type: 'agent' })
		const trig = await insertTrigger(db, workspaceId, actorId, agent.id, {})
		const loop = await insertObject(db, workspaceId, actorId, {
			type: 'loop',
			status: 'pilot',
			title: 'All caught up',
			metadata: { trigger_ids: [trig.id] },
		})
		// A completed session on the loop's trigger must not count.
		await insertSession(db, workspaceId, agent.id, actorId, {
			triggerId: trig.id,
			status: 'completed',
		})

		const app = makeApp(actorId)
		const res = await app.request(jsonGet('/api/loops', { 'x-workspace-id': workspaceId }))
		const body = (await res.json()) as {
			loops: Array<{ id: string; waitingOnViewer: boolean; waitingCount: number }>
		}
		const row = body.loops.find((l) => l.id === loop.id)
		expect(row?.waitingOnViewer).toBe(false)
		expect(row?.waitingCount).toBe(0)
	})

	/**
	 * D6c — `GET /api/loops/:id/steps` feeds the vertical-story renderer's
	 * spine. Covers:
	 *   (1) preserves `metadata.trigger_ids` ordering (spine, not set);
	 *   (2) resolves the D6a hands-off + escalates actor names on each row;
	 *   (3) sets `waitingOnViewer` + `pendingCount` from live sessions in
	 *       `waiting_for_input` for that trigger;
	 *   (4) empty array (no 404) for a loop with no triggers OR an unknown id
	 *       — mirrors the tolerance of the sibling `/activity` endpoint.
	 */
	describe('GET /api/loops/:id/steps — vertical-story spine (D6c)', () => {
		it('returns spine steps in metadata.trigger_ids order with D6a fields + resolved actor names', async () => {
			const relay = await insertActor(db, { name: 'Relay', type: 'agent' })
			const quill = await insertActor(db, { name: 'Quill', type: 'agent' })
			const sebk = await insertActor(db, { name: 'Sebk', type: 'human' })
			const magnus = await insertActor(db, { name: 'Magnus', type: 'human' })
			await ensureWorkspaceMember(db, workspaceId, sebk.id)
			await ensureWorkspaceMember(db, workspaceId, magnus.id)

			const trigA = await insertTrigger(db, workspaceId, actorId, relay.id, {
				name: 'Watch inbox',
				type: 'cron',
				config: { expression: '0 * * * *' },
				actionPrompt: 'Scan the inbox',
				handsOffToActorId: quill.id,
				escalatesToActorId: sebk.id,
				escalateAfterMs: 12 * 60 * 60 * 1000,
			})
			const trigB = await insertTrigger(db, workspaceId, actorId, quill.id, {
				name: 'Draft reply',
				type: 'event',
				config: { entity_type: 'task', action: 'created' },
				actionPrompt: 'Draft the reply',
				handsOffToActorId: magnus.id,
			})

			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Reply loop',
				content: 'The loop replies to inbound',
				// Deliberately reversed order so the response order proves it
				// preserves metadata.trigger_ids rather than trigger creation
				// order.
				metadata: { trigger_ids: [trigB.id, trigA.id] },
			})

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops/${loop.id}/steps`, { 'x-workspace-id': workspaceId }),
			)
			expect(res.status).toBe(200)
			const body = (await res.json()) as {
				steps: Array<{
					triggerId: string
					triggerType: string | null
					handsOffToActorId: string | null
					handsOffToActor: { id: string; name: string | null } | null
					escalatesToActorId: string | null
					escalatesToActor: { id: string; name: string | null } | null
					escalateAfterMs: number | null
					waitingOnViewer: boolean
					pendingCount: number
				}>
			}
			expect(body.steps.map((s) => s.triggerId)).toEqual([trigB.id, trigA.id])
			const stepA = body.steps.find((s) => s.triggerId === trigA.id)
			expect(stepA?.triggerType).toBe('cron')
			expect(stepA?.handsOffToActorId).toBe(quill.id)
			expect(stepA?.handsOffToActor?.name).toBe('Quill')
			expect(stepA?.escalatesToActorId).toBe(sebk.id)
			expect(stepA?.escalatesToActor?.name).toBe('Sebk')
			expect(stepA?.escalateAfterMs).toBe(12 * 60 * 60 * 1000)
			expect(stepA?.waitingOnViewer).toBe(false)
			expect(stepA?.pendingCount).toBe(0)

			const stepB = body.steps.find((s) => s.triggerId === trigB.id)
			expect(stepB?.handsOffToActor?.name).toBe('Magnus')
			expect(stepB?.escalatesToActor).toBeNull()
			expect(stepB?.escalatesToActorId).toBeNull()
		})

		it('returns no name or description for a step actor outside the loop workspace', async () => {
			const relay = await insertActor(db, { name: 'Relay', type: 'agent' })
			// Exists in the actors table but is not a member of this workspace.
			const outsider = await insertActor(db, {
				name: 'Outsider',
				type: 'agent',
				description: 'Secret outsider description',
			})
			const trig = await insertTrigger(db, workspaceId, actorId, relay.id, {
				handsOffToActorId: outsider.id,
				escalatesToActorId: outsider.id,
			})
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Foreign actor loop',
				metadata: { trigger_ids: [trig.id] },
			})

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops/${loop.id}/steps`, { 'x-workspace-id': workspaceId }),
			)
			expect(res.status).toBe(200)
			const raw = await res.text()
			const body = JSON.parse(raw) as {
				steps: Array<{
					agent: { name: string | null } | null
					handsOffToActor: unknown
					escalatesToActor: unknown
				}>
			}
			expect(body.steps).toHaveLength(1)
			expect(body.steps[0].agent?.name).toBe('Relay')
			expect(body.steps[0].handsOffToActor).toBeNull()
			expect(body.steps[0].escalatesToActor).toBeNull()
			expect(raw).not.toContain('Outsider')
			expect(raw).not.toContain('Secret outsider description')
		})

		it('sets waitingOnViewer=true and pendingCount from sessions in waiting_for_input status', async () => {
			const relay = await insertActor(db, { name: 'Relay', type: 'agent' })
			const trig = await insertTrigger(db, workspaceId, actorId, relay.id, {
				handsOffToActorId: relay.id,
			})
			const loop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'pilot',
				title: 'Waiting loop',
				metadata: { trigger_ids: [trig.id] },
			})
			// Two sessions on this trigger currently waiting on the viewer,
			// one completed (must not count).
			await insertSession(db, workspaceId, relay.id, actorId, {
				triggerId: trig.id,
				status: 'waiting_for_input',
			})
			await insertSession(db, workspaceId, relay.id, actorId, {
				triggerId: trig.id,
				status: 'waiting_for_input',
			})
			await insertSession(db, workspaceId, relay.id, actorId, {
				triggerId: trig.id,
				status: 'completed',
			})

			const app = makeApp(actorId)
			const res = await app.request(
				jsonGet(`/api/loops/${loop.id}/steps`, { 'x-workspace-id': workspaceId }),
			)
			const body = (await res.json()) as {
				steps: Array<{ triggerId: string; waitingOnViewer: boolean; pendingCount: number }>
			}
			expect(body.steps).toHaveLength(1)
			expect(body.steps[0].waitingOnViewer).toBe(true)
			expect(body.steps[0].pendingCount).toBe(2)
		})

		it('returns an empty spine — not a 404 — for a loop with no triggers or an unknown id', async () => {
			const emptyLoop = await insertObject(db, workspaceId, actorId, {
				type: 'loop',
				status: 'draft',
				title: 'No steps',
				metadata: {},
			})

			const app = makeApp(actorId)

			const emptyRes = await app.request(
				jsonGet(`/api/loops/${emptyLoop.id}/steps`, { 'x-workspace-id': workspaceId }),
			)
			expect(emptyRes.status).toBe(200)
			expect(((await emptyRes.json()) as { steps: unknown[] }).steps).toEqual([])

			const unknownId = '00000000-0000-0000-0000-000000000000'
			const unknownRes = await app.request(
				jsonGet(`/api/loops/${unknownId}/steps`, { 'x-workspace-id': workspaceId }),
			)
			expect(unknownRes.status).toBe(200)
			expect(((await unknownRes.json()) as { steps: unknown[] }).steps).toEqual([])
		})
	})
})
