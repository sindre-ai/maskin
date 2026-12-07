import { OpenAPIHono } from '@hono/zod-openapi'
import { lookupCalls, workspaceCreditLedger, workspaces } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The analytics call is fire and forget; keep it away from the network.
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: vi.fn(async () => 'sent') }))

import { LOOKUP_PRICE_USD_CENTS } from '../../lib/lookup-billing'
import { createFirmLookupRoutes } from '../../routes/firm-lookups'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// The firm lookup routes with the real per-call debit and the sample register.

describe('firm lookups are debited per call (Integration)', () => {
	let actorId: string
	let seq = 0

	beforeEach(() => {
		actorId = getTestActorId()
	})

	async function seedWorkspace(billing: Record<string, unknown>) {
		const ws = await insertWorkspace(db, actorId, {
			enterpriseGranted: false,
			settings: { billing: { plan: 'pro', status: 'active', ...billing } },
		})
		if (!ws) throw new Error('workspace insert failed')
		return ws.id
	}

	function appFor(workspaceId: string) {
		const app = new OpenAPIHono()
		app.use('*', async (c, next) => {
			c.set('db' as never, db as never)
			c.set('workspaceRole' as never, 'member' as never)
			c.set('actorId' as never, actorId as never)
			await next()
		})
		app.route('/api/firm-lookups', createFirmLookupRoutes() as never)
		const headers = { 'X-Workspace-Id': workspaceId, 'content-type': 'application/json' }
		return {
			find: (body: Record<string, unknown>) =>
				app.request('/api/firm-lookups/find', {
					method: 'POST',
					headers,
					body: JSON.stringify(body),
				}),
			get: (cvr: string, query = '') =>
				app.request(`/api/firm-lookups/firms/${cvr}${query}`, { headers }),
		}
	}

	const rowsFor = (workspaceId: string) =>
		db.select().from(lookupCalls).where(eq(lookupCalls.workspaceId, workspaceId))

	async function balanceOf(workspaceId: string) {
		const [row] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
		return (row?.settings as { billing?: { credit_balance_cents?: number } }).billing
			?.credit_balance_cents
	}

	it('writes one call row and one debit for one lookup', async () => {
		const ws = await seedWorkspace({ credit_balance_cents: 500 })
		const res = await appFor(ws).find({ industry_code: '62' })
		expect(res.status).toBe(200)

		const rows = await rowsFor(ws)
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			callName: 'find_firms',
			source: 'credit',
			priceChargedCents: LOOKUP_PRICE_USD_CENTS,
		})
		expect(await balanceOf(ws)).toBe(500 - LOOKUP_PRICE_USD_CENTS)
		const ledger = await db
			.select()
			.from(workspaceCreditLedger)
			.where(eq(workspaceCreditLedger.workspaceId, ws))
		expect(ledger).toHaveLength(1)
	})

	it('gives no second debit when the same call id is sent again, for find and for read', async () => {
		const ws = await seedWorkspace({ credit_balance_cents: 500 })
		const app = appFor(ws)
		const findId = `find-${Date.now()}-${++seq}`
		const getId = `get-${Date.now()}-${++seq}`

		expect((await app.find({ industry_code: '62', call_id: findId })).status).toBe(200)
		expect((await app.find({ industry_code: '62', call_id: findId })).status).toBe(200)
		expect((await app.get('99000001', `?call_id=${getId}`)).status).toBe(200)
		expect((await app.get('99000001', `?call_id=${getId}`)).status).toBe(200)

		expect(await rowsFor(ws)).toHaveLength(2)
		expect(await balanceOf(ws)).toBe(500 - 2 * LOOKUP_PRICE_USD_CENTS)
	})

	it('charges each call that has no call id, since each is its own call', async () => {
		const ws = await seedWorkspace({ credit_balance_cents: 500 })
		const app = appFor(ws)
		await app.find({})
		await app.find({})
		expect(await rowsFor(ws)).toHaveLength(2)
		expect(await balanceOf(ws)).toBe(500 - 2 * LOOKUP_PRICE_USD_CENTS)
	})

	it('answers 402 with one link and writes nothing when there is nothing left', async () => {
		const ws = await seedWorkspace({ credit_balance_cents: 0 })
		const res = await appFor(ws).find({})
		expect(res.status).toBe(402)
		expect(JSON.stringify(await res.json())).toContain(`/${ws}/settings/billing`)
		expect(await rowsFor(ws)).toHaveLength(0)
		expect(await balanceOf(ws)).toBe(0)
	})
})
