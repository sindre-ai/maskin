import '../../lib/prospekt'
import { OpenAPIHono } from '@hono/zod-openapi'
import { runWithOAuthPin } from '@maskin/auth'
import { lookupCalls, workspaceCreditLedger, workspaces } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The analytics call is fire and forget; keep it away from the network.
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: vi.fn(async () => 'sent') }))

import { createFirmLookupRoutes } from '@prospekt/api/firm-lookups-routes'
import { lookupPriceUsdCents } from '@prospekt/api/lookup-billing'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// The firm lookup routes with the real per-call debit and the sample register.

describe('firm lookups are debited per call (Integration)', () => {
	const originalSecret = process.env.LOOKUP_FREE_KEY_SECRET
	const originalSample = process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER
	let actorId: string
	let seq = 0

	// The free allowance is keyed with this secret; without it the free draw refuses.
	beforeEach(() => {
		process.env.LOOKUP_FREE_KEY_SECRET = 's'.repeat(40)
		// These tests answer from the sample register, which is off unless allowed.
		process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER = 'true'
		actorId = getTestActorId()
	})
	afterEach(() => {
		if (originalSecret === undefined) process.env.LOOKUP_FREE_KEY_SECRET = undefined
		else process.env.LOOKUP_FREE_KEY_SECRET = originalSecret
		if (originalSample === undefined) process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER = undefined
		else process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER = originalSample
	})

	async function seedWorkspace(billing: Record<string, unknown>) {
		const ws = await insertWorkspace(db, actorId, {
			enterpriseGranted: false,
			settings: { billing: { plan: 'pro', status: 'active', ...billing } },
		})
		if (!ws) throw new Error('workspace insert failed')
		return ws.id
	}

	/**
	 * `connector` makes the request look like one from a connected Claude or ChatGPT client: the
	 * OAuth pin is in scope and the caller is `callerId`, the person behind the token.
	 */
	function appFor(workspaceId: string, opts: { connector?: boolean; callerId?: string } = {}) {
		const app = new OpenAPIHono()
		app.use('*', async (c, next) => {
			c.set('db' as never, db as never)
			c.set('workspaceRole' as never, 'member' as never)
			c.set('actorId' as never, (opts.callerId ?? actorId) as never)
			if (!opts.connector) return next()
			await runWithOAuthPin(
				{ workspaceId, grantId: 'grant-test', clientId: 'https://claude.ai/client' },
				() => next(),
			)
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
			priceChargedCents: lookupPriceUsdCents(),
		})
		expect(await balanceOf(ws)).toBe(500 - lookupPriceUsdCents())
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
		expect(await balanceOf(ws)).toBe(500 - 2 * lookupPriceUsdCents())
	})

	it('charges each call that has no call id, since each is its own call', async () => {
		const ws = await seedWorkspace({ credit_balance_cents: 500 })
		const app = appFor(ws)
		await app.find({})
		await app.find({})
		expect(await rowsFor(ws)).toHaveLength(2)
		expect(await balanceOf(ws)).toBe(500 - 2 * lookupPriceUsdCents())
	})

	it('answers 402 with one link and writes nothing when there is nothing left', async () => {
		const ws = await seedWorkspace({ credit_balance_cents: 0 })
		const res = await appFor(ws).find({})
		expect(res.status).toBe(402)
		expect(JSON.stringify(await res.json())).toContain(`/${ws}/settings/billing`)
		expect(await rowsFor(ws)).toHaveLength(0)
		expect(await balanceOf(ws)).toBe(0)
	})

	describe('through a connected Claude or ChatGPT client', () => {
		async function person(email: string) {
			const row = await insertActor(db, { type: 'human', email })
			if (!row) throw new Error('actor insert failed')
			return row.id as string
		}
		const uniqueEmail = (tag: string) => `${tag}.${Date.now()}.${++seq}@example.test`

		it('draws the person two free searches, then answers 402 with one link and no charge', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: 0 })
			const callerId = await person(uniqueEmail('free'))
			const app = appFor(ws, { connector: true, callerId })

			expect((await app.find({ industry_code: '62' })).status).toBe(200)
			expect((await app.get('99000001')).status).toBe(200)
			const third = await app.find({ industry_code: '62' })
			expect(third.status).toBe(402)
			expect(JSON.stringify(await third.json())).toContain(`/${ws}/settings/billing`)

			const rows = await rowsFor(ws)
			expect(rows).toHaveLength(2)
			expect(rows.every((r) => r.source === 'free' && r.priceChargedCents === 0)).toBe(true)
			expect(await balanceOf(ws)).toBe(0)
		})

		it('counts the same person once across two workspaces', async () => {
			const callerId = await person(uniqueEmail('twice'))
			const first = await seedWorkspace({ credit_balance_cents: 0 })
			const second = await seedWorkspace({ credit_balance_cents: 0 })

			const a = appFor(first, { connector: true, callerId })
			expect((await a.find({})).status).toBe(200)
			expect((await a.find({})).status).toBe(200)
			expect((await appFor(second, { connector: true, callerId }).find({})).status).toBe(402)
		})

		it('retries of one call id use one free search', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: 0 })
			const app = appFor(ws, { connector: true, callerId: await person(uniqueEmail('retry')) })
			const id = `retry-${Date.now()}-${++seq}`
			expect((await app.find({ call_id: id })).status).toBe(200)
			expect((await app.find({ call_id: id })).status).toBe(200)
			expect(await rowsFor(ws)).toHaveLength(1)
		})

		it('gives an agent inside a workspace no free search', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: 0 })
			const callerId = await person(uniqueEmail('agent'))
			const res = await appFor(ws, { callerId }).find({})
			expect(res.status).toBe(402)
			expect(await rowsFor(ws)).toHaveLength(0)
		})
	})
})
