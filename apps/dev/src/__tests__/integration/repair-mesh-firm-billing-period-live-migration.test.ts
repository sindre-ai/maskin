import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspaces } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// Migration 0198 moves one workspace's stored billing period to the live Stripe subscription
// period and the down file puts the stored period back. Both are run here on seeded rows, inside a
// transaction that is rolled back so they cannot touch other tests' rows.
const migration = readFileSync(
	join(
		__dirname,
		'../../../../../packages/db/drizzle/0198_repair_mesh_firm_billing_period_live.sql',
	),
	'utf-8',
)
const rollbackMigration = readFileSync(
	join(
		__dirname,
		'../../../../../packages/db/drizzle/down/0198_repair_mesh_firm_billing_period_live_down.sql',
	),
	'utf-8',
)

const WORKSPACE_ID = '369d2e23-d76c-4c71-807e-ab1698f18b1c'
const OLD_PERIOD = { period_start: 1797336117, period_end: 1798714341 }
const NEW_PERIOD = { period_start: 1796391891, period_end: 1798714341 }

const billing = {
	plan: 'standard',
	status: 'active',
	hard_cap_usd_cents: 1043,
	stripe_customer_id: 'cus_VAoS9rs0RRSIWR',
	stripe_subscription_id: 'sub_1Uiwn9K6EV92oY0mHGDwET9c',
	credit_balance_cents: 2091,
	linkedin_addon_item_id: 'si_VYTJ21066nXWvw',
	seats: 2,
	...OLD_PERIOD,
}

async function readSettings(tx: Pick<typeof db, 'select'>, id: string) {
	const [row] = await tx
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, id))
	return row?.settings as Record<string, unknown> | undefined
}

async function inRolledBackTransaction(fn: (tx: typeof db) => Promise<void>) {
	const rollback = new Error('rollback')
	await db
		.transaction(async (tx) => {
			await fn(tx as unknown as typeof db)
			throw rollback
		})
		.catch((err) => {
			if (err !== rollback) throw err
		})
}

describe('the 0198 Mesh Firm billing period migration', () => {
	it('moves only the period, keeps every other billing key, and is safe to run twice', async () => {
		await inRolledBackTransaction(async (tx) => {
			const base = await insertWorkspace(tx, getTestActorId(), { id: WORKSPACE_ID })
			const original = { ...(base.settings as Record<string, unknown>), billing }
			await tx.update(workspaces).set({ settings: original }).where(eq(workspaces.id, WORKSPACE_ID))

			await tx.execute(sql.raw(migration))
			const first = await readSettings(tx, WORKSPACE_ID)
			expect(first).toEqual({ ...original, billing: { ...billing, ...NEW_PERIOD } })

			await tx.execute(sql.raw(migration))
			expect(await readSettings(tx, WORKSPACE_ID)).toEqual(first)
		})
	})

	it('leaves the workspace alone when its period start has already moved', async () => {
		await inRolledBackTransaction(async (tx) => {
			const base = await insertWorkspace(tx, getTestActorId(), { id: WORKSPACE_ID })
			const settings = {
				...(base.settings as Record<string, unknown>),
				billing: { ...billing, ...NEW_PERIOD },
			}
			await tx.update(workspaces).set({ settings }).where(eq(workspaces.id, WORKSPACE_ID))

			await tx.execute(sql.raw(migration))
			expect(await readSettings(tx, WORKSPACE_ID)).toEqual(settings)
		})
	})

	it('does nothing and does not fail when the workspace does not exist', async () => {
		await inRolledBackTransaction(async (tx) => {
			expect(await readSettings(tx, WORKSPACE_ID)).toBeUndefined()
			await expect(tx.execute(sql.raw(migration))).resolves.toBeDefined()
		})
	})

	it('the down file puts the stored period back, leaving exactly the settings it found', async () => {
		await inRolledBackTransaction(async (tx) => {
			const base = await insertWorkspace(tx, getTestActorId(), { id: WORKSPACE_ID })
			const original = { ...(base.settings as Record<string, unknown>), billing }
			await tx.update(workspaces).set({ settings: original }).where(eq(workspaces.id, WORKSPACE_ID))

			await tx.execute(sql.raw(migration))
			await tx.execute(sql.raw(rollbackMigration))
			expect(await readSettings(tx, WORKSPACE_ID)).toEqual(original)
		})
	})
})
