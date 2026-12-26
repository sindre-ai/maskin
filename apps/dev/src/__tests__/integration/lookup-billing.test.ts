import '../../lib/prospekt'
import { lookupCalls, lookupFreeUses, workspaceCreditLedger, workspaces } from '@maskin/db/schema'
import { workspaceSettingsSchema } from '@maskin/shared'
import {
	FREE_LOOKUPS_PER_PERSON,
	chargeLookup,
	freeAllowanceKey,
	lookupPriceUsdCents,
} from '@prospekt/api/lookup-billing'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { debitCreditForSession } from '../../lib/credit-billing'
import type { WorkspaceSettings } from '../../lib/types'
import { purgeWorkspace } from '../../lib/workspace-purge'
import { insertSession, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// Fake lookups: a call is just an id and a name. No register is involved.

const PERIOD_START_SEC = 1_700_000_000
const CAP_CENTS = 1_000

describe('chargeLookup (Integration)', () => {
	const originalSecret = process.env.LOOKUP_FREE_KEY_SECRET
	let actorId: string
	let seq = 0

	beforeEach(() => {
		process.env.LOOKUP_FREE_KEY_SECRET = 's'.repeat(40)
		actorId = getTestActorId()
	})
	afterEach(() => {
		if (originalSecret === undefined) process.env.LOOKUP_FREE_KEY_SECRET = undefined
		else process.env.LOOKUP_FREE_KEY_SECRET = originalSecret
	})

	const nextCallId = () => `call-${Date.now()}-${++seq}`

	async function seedWorkspace(billing: Record<string, unknown> = {}) {
		const ws = await insertWorkspace(db, actorId, {
			enterpriseGranted: false,
			settings: {
				billing: {
					plan: 'pro',
					status: 'active',
					hard_cap_usd_cents: CAP_CENTS,
					period_start: PERIOD_START_SEC,
					...billing,
				},
			},
		})
		if (!ws) throw new Error('workspace insert failed')
		return ws.id
	}

	async function balanceOf(workspaceId: string) {
		const [row] = await db
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
		return (row?.settings as { billing?: { credit_balance_cents?: number } }).billing
			?.credit_balance_cents
	}

	async function rowsFor(workspaceId: string) {
		return db.select().from(lookupCalls).where(eq(lookupCalls.workspaceId, workspaceId))
	}

	const call = (workspaceId: string, extra: Record<string, unknown> = {}) =>
		chargeLookup({
			db,
			workspaceId,
			callId: nextCallId(),
			callName: 'find_firms',
			actorId,
			...extra,
		})

	describe('one call, one row, one debit', () => {
		it('gives one row and one debit when the same call id is sent twice', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: 500 })
			const callId = nextCallId()
			const first = await chargeLookup({ db, workspaceId: ws, callId, callName: 'x', actorId })
			const second = await chargeLookup({ db, workspaceId: ws, callId, callName: 'x', actorId })

			expect(first).toEqual({
				status: 'charged',
				source: 'credit',
				priceChargedCents: lookupPriceUsdCents(),
			})
			expect(second).toMatchObject({ status: 'duplicate', source: 'credit' })
			expect(await rowsFor(ws)).toHaveLength(1)
			expect(await balanceOf(ws)).toBe(500 - lookupPriceUsdCents())
			const ledger = await db
				.select()
				.from(workspaceCreditLedger)
				.where(eq(workspaceCreditLedger.workspaceId, ws))
			expect(ledger).toHaveLength(1)
			expect(ledger[0]).toMatchObject({
				type: 'debit',
				amountCents: -lookupPriceUsdCents(),
				accountedOverageCents: 0,
				sessionId: null,
			})
		})

		it('gives one row and one debit when the same call id arrives in parallel', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: 500 })
			const callId = nextCallId()
			const results = await Promise.all(
				Array.from({ length: 6 }, () =>
					chargeLookup({ db, workspaceId: ws, callId, callName: 'x', actorId }),
				),
			)
			expect(results.filter((r) => r.status === 'charged')).toHaveLength(1)
			expect(await rowsFor(ws)).toHaveLength(1)
			expect(await balanceOf(ws)).toBe(500 - lookupPriceUsdCents())
		})

		it('stores no company or person names, only ids, the call name and the price', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: 500 })
			await call(ws)
			const [row] = await rowsFor(ws)
			expect(Object.keys(row ?? {}).sort()).toEqual(
				[
					'actorId',
					'callId',
					'callName',
					'createdAt',
					'id',
					'priceChargedCents',
					'sessionId',
					'source',
					'workspaceId',
				].sort(),
			)
		})
	})

	describe('atomic check and debit', () => {
		it('lets only as many parallel calls through as the credit balance allows', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: lookupPriceUsdCents() * 3 })
			const results = await Promise.all(Array.from({ length: 10 }, () => call(ws)))
			expect(results.filter((r) => r.status === 'charged')).toHaveLength(3)
			expect(results.filter((r) => r.status === 'out_of_allowance')).toHaveLength(7)
			expect(await balanceOf(ws)).toBe(0)
			expect(await rowsFor(ws)).toHaveLength(3)
		})

		it('lets only the free allowance through when calls race for the last free unit', async () => {
			const ws = await seedWorkspace()
			const results = await Promise.all(
				Array.from({ length: 8 }, () => call(ws, { freeAllowanceEmail: 'racer@example.com' })),
			)
			expect(results.filter((r) => r.status === 'charged')).toHaveLength(FREE_LOOKUPS_PER_PERSON)
			expect(await rowsFor(ws)).toHaveLength(FREE_LOOKUPS_PER_PERSON)
		})

		it('lets only the included lookups through when calls race on a tier', async () => {
			const ws = await seedWorkspace({
				lookup_included: 4,
				lookup_period_start: PERIOD_START_SEC,
			})
			const results = await Promise.all(Array.from({ length: 9 }, () => call(ws)))
			expect(results.filter((r) => r.status === 'charged')).toHaveLength(4)
		})
	})

	describe('free allowance is per person', () => {
		it('gives 2 free in total to one person across two workspaces, even in parallel', async () => {
			const a = await seedWorkspace()
			const b = await seedWorkspace()
			const results = await Promise.all(
				[a, b, a, b, a, b].map((ws) => call(ws, { freeAllowanceEmail: 'same.person@example.com' })),
			)
			expect(results.filter((r) => r.status === 'charged')).toHaveLength(2)
			expect((await rowsFor(a)).length + (await rowsFor(b)).length).toBe(2)
		})

		it('counts plus-tagged and dotted gmail addresses as one person', async () => {
			const ws = await seedWorkspace()
			const emails = [
				'ada.lovelace@gmail.com',
				'adalovelace+one@gmail.com',
				'ada.lovelace@googlemail.com',
			]
			const results = []
			for (const email of emails) results.push(await call(ws, { freeAllowanceEmail: email }))
			expect(results.map((r) => r.status)).toEqual(['charged', 'charged', 'out_of_allowance'])
		})

		it('gives two different people two free lookups each', async () => {
			const ws = await seedWorkspace()
			const out = []
			for (const email of [
				'p1@example.com',
				'p1@example.com',
				'p2@example.com',
				'p2@example.com',
			]) {
				out.push(await call(ws, { freeAllowanceEmail: email }))
			}
			expect(out.every((r) => r.status === 'charged')).toBe(true)
		})

		it('stores a keyed hash, never the email', async () => {
			const ws = await seedWorkspace()
			await call(ws, { freeAllowanceEmail: 'Hidden.Person@example.com' })
			const [row] = await rowsFor(ws)
			expect(row?.source).toBe('free')
			const key = freeAllowanceKey('Hidden.Person@example.com') as string
			const [use] = await db
				.select()
				.from(lookupFreeUses)
				.where(eq(lookupFreeUses.freeKeyHash, key))
			expect(use?.freeKeyHash).toMatch(/^[0-9a-f]{64}$/)
			expect(use?.used).toBe(1)
			expect(JSON.stringify([row, use])).not.toMatch(/hidden|person|example/i)
		})

		it('gives no new free lookups when the workspace is deleted', async () => {
			const email = 'delete.me@example.com'
			const first = await seedWorkspace()
			const used = [await call(first, { freeAllowanceEmail: email })]
			used.push(await call(first, { freeAllowanceEmail: email }))
			expect(used.map((r) => r.status)).toEqual(['charged', 'charged'])
			// Delete it the way the app does, so the test does not trip over unrelated foreign keys.
			await db.transaction((tx) => purgeWorkspace(tx, first))
			expect(await rowsFor(first)).toHaveLength(0)
			const second = await seedWorkspace()
			expect(await call(second, { freeAllowanceEmail: email })).toMatchObject({
				status: 'out_of_allowance',
			})
			expect(await rowsFor(second)).toHaveLength(0)
		})

		it('has no free lookups for a caller without an email (a member)', async () => {
			const ws = await seedWorkspace()
			expect(await call(ws)).toMatchObject({ status: 'out_of_allowance' })
		})

		it('refuses free lookups when no key is configured', async () => {
			process.env.LOOKUP_FREE_KEY_SECRET = ''
			const ws = await seedWorkspace()
			expect(await call(ws, { freeAllowanceEmail: 'ada@example.com' })).toMatchObject({
				status: 'out_of_allowance',
			})
			expect(await rowsFor(ws)).toHaveLength(0)
		})
	})

	describe('order of use', () => {
		it('uses free first, then the tier, then credits', async () => {
			const ws = await seedWorkspace({
				credit_balance_cents: lookupPriceUsdCents(),
				lookup_included: 1,
				lookup_period_start: PERIOD_START_SEC,
			})
			const sources: string[] = []
			for (let i = 0; i < 5; i++) {
				const r = await call(ws, { freeAllowanceEmail: 'order@example.com' })
				sources.push(r.status === 'out_of_allowance' ? 'none' : r.source)
			}
			expect(sources).toEqual(['free', 'free', 'tier', 'credit', 'none'])
			expect(await balanceOf(ws)).toBe(0)
		})

		it('does not count tier lookups from an earlier period', async () => {
			const ws = await seedWorkspace({
				lookup_included: 1,
				lookup_period_start: Math.floor(Date.now() / 1000) - 3600,
			})
			await db.insert(lookupCalls).values({
				workspaceId: ws,
				callId: 'old-period-call',
				callName: 'find_firms',
				actorId,
				source: 'tier',
				createdAt: new Date('2020-01-01T00:00:00Z'),
			})
			expect(await call(ws)).toMatchObject({ status: 'charged', source: 'tier' })
			expect(await call(ws)).toMatchObject({ status: 'out_of_allowance' })
		})

		it('works with credits and no tier', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: 100 })
			expect(await call(ws)).toMatchObject({ source: 'credit' })
		})

		it('works with a tier and a workspace on the Free plan', async () => {
			const ws = await seedWorkspace({
				plan: 'free',
				lookup_included: 2,
				lookup_period_start: PERIOD_START_SEC,
			})
			expect(await call(ws)).toMatchObject({ source: 'tier' })
		})

		it('does not spend credits of a past_due account', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: 500, status: 'past_due' })
			expect(await call(ws)).toMatchObject({ status: 'out_of_allowance' })
			expect(await balanceOf(ws)).toBe(500)
		})
	})

	describe('out of allowance', () => {
		it('answers in plain words with one link, writes nothing and charges nothing', async () => {
			const ws = await seedWorkspace({ credit_balance_cents: lookupPriceUsdCents() - 1 })
			const r = await call(ws)
			expect(r.status).toBe('out_of_allowance')
			if (r.status !== 'out_of_allowance') return
			expect(r.message.match(/https?:\/\/\S+/g)).toHaveLength(1)
			expect(r.message).toContain(`/${ws}/settings/billing`)
			expect(r.message).not.toMatch(/kr\b|kroner|dkk|token|\$/i)
			expect(await rowsFor(ws)).toHaveLength(0)
			expect(await balanceOf(ws)).toBe(lookupPriceUsdCents() - 1)
			const ledger = await db
				.select()
				.from(workspaceCreditLedger)
				.where(eq(workspaceCreditLedger.workspaceId, ws))
			expect(ledger).toHaveLength(0)
		})
	})

	describe('session-end debit and lookup debit stay separate', () => {
		it('gives one session debit and one lookup debit, and a retry adds none', async () => {
			const ws = await seedWorkspace({
				credit_balance_cents: 5_000,
				stripe_customer_id: 'cus_test',
			})
			const session = await insertSession(db, ws, actorId, actorId, {
				status: 'completed',
				config: { llm_route: 'maskin_plan' },
				totalCostUsd: '20.00',
				inputTokens: 0,
				outputTokens: 0,
				createdAt: new Date(PERIOD_START_SEC * 1000 + 1000),
			})
			const wsSettings = {
				billing: {
					plan: 'pro',
					status: 'active',
					hard_cap_usd_cents: CAP_CENTS,
					period_start: PERIOD_START_SEC,
					credit_balance_cents: 5_000,
				},
			} as WorkspaceSettings

			const callId = nextCallId()
			const lookup = {
				db,
				workspaceId: ws,
				callId,
				callName: 'read_firm',
				actorId,
				sessionId: session.id,
			}
			await chargeLookup(lookup)
			await debitCreditForSession({
				db,
				workspaceId: ws,
				sessionId: session.id,
				actorId,
				wsSettings,
			})
			// Retries of both.
			await chargeLookup(lookup)
			await debitCreditForSession({
				db,
				workspaceId: ws,
				sessionId: session.id,
				actorId,
				wsSettings,
			})

			const ledger = await db
				.select()
				.from(workspaceCreditLedger)
				.where(eq(workspaceCreditLedger.workspaceId, ws))
			const sessionDebits = ledger.filter((r) => r.sessionId === session.id)
			const lookupDebits = ledger.filter((r) => r.sessionId === null)
			expect(sessionDebits).toHaveLength(1)
			expect(lookupDebits).toHaveLength(1)
			// The session pays its own overage ($20 used, $10 cap) and never the lookup.
			expect(sessionDebits[0]?.amountCents).toBe(-1_000)
			expect(sessionDebits[0]?.accountedOverageCents).toBe(1_000)
			expect(lookupDebits[0]?.amountCents).toBe(-lookupPriceUsdCents())
			expect(await balanceOf(ws)).toBe(5_000 - 1_000 - lookupPriceUsdCents())
			expect(await rowsFor(ws)).toHaveLength(1)
		})
	})

	describe('settings stay readable', () => {
		it('keeps every stored workspace setting parseable after a credit lookup and a tier', async () => {
			const ws = await seedWorkspace({
				credit_balance_cents: 100,
				lookup_included: 1,
				lookup_period_start: PERIOD_START_SEC,
			})
			await call(ws) // tier
			await call(ws) // credit
			const [row] = await db
				.select({ settings: workspaces.settings })
				.from(workspaces)
				.where(eq(workspaces.id, ws))
			const parsed = workspaceSettingsSchema.partial().safeParse(row?.settings)
			expect(parsed.success).toBe(true)
			expect(parsed.data?.billing?.lookup_included).toBe(1)
		})
	})

	describe('table rules', () => {
		it('refuses an unknown source', async () => {
			const ws = await seedWorkspace()
			const base = { workspaceId: ws, callId: nextCallId(), callName: 'x', actorId }
			await expect(
				db.insert(lookupCalls).values({ ...base, callId: nextCallId(), source: 'other' }),
			).rejects.toThrow()
		})

		it('refuses the same call id twice in one workspace but allows it in two', async () => {
			const a = await seedWorkspace()
			const b = await seedWorkspace()
			const row = { callId: 'same', callName: 'x', actorId, source: 'tier' }
			await db.insert(lookupCalls).values({ ...row, workspaceId: a })
			await db.insert(lookupCalls).values({ ...row, workspaceId: b })
			await expect(db.insert(lookupCalls).values({ ...row, workspaceId: a })).rejects.toThrow()
		})
	})
})
