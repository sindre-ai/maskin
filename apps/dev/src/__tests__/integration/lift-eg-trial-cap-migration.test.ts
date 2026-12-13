import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspaces } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// Migration 0184 lifts one trial workspace's stored cap from 1500 to 2214. It is run here on seeded
// rows, inside a transaction that is rolled back so it cannot touch other tests' rows.
const migration = readFileSync(
	join(__dirname, '../../../../../packages/db/drizzle/0184_lift_eg_trial_cap.sql'),
	'utf-8',
)

const WORKSPACE_ID = '0f8308ee-0a47-4ae6-bf65-98967d7286fd'
const OLD_CAP = 1500
const NEW_CAP = 2214

const trial = {
	plan: 'trial',
	trial_state: 'started',
	period_start: 1794668910,
	hard_cap_usd_cents: OLD_CAP,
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

describe('the 0184 EG trial cap migration', () => {
	it('changes only the cap, keeps every other key, and is safe to run twice', async () => {
		await inRolledBackTransaction(async (tx) => {
			const base = await insertWorkspace(tx, getTestActorId(), { id: WORKSPACE_ID })
			const original = { ...(base.settings as Record<string, unknown>), billing: trial }
			await tx.update(workspaces).set({ settings: original }).where(eq(workspaces.id, WORKSPACE_ID))

			await tx.execute(sql.raw(migration))
			const first = await readSettings(tx, WORKSPACE_ID)
			expect(first).toEqual({ ...original, billing: { ...trial, hard_cap_usd_cents: NEW_CAP } })

			await tx.execute(sql.raw(migration))
			expect(await readSettings(tx, WORKSPACE_ID)).toEqual(first)
		})
	})

	it('leaves the workspace alone when it upgraded or has another cap', async () => {
		const cases = [
			{ ...trial, plan: 'pro' },
			{ ...trial, hard_cap_usd_cents: OLD_CAP + 1 },
			{ ...trial, hard_cap_usd_cents: NEW_CAP },
		]
		for (const billing of cases) {
			await inRolledBackTransaction(async (tx) => {
				const base = await insertWorkspace(tx, getTestActorId(), { id: WORKSPACE_ID })
				const settings = { ...(base.settings as Record<string, unknown>), billing }
				await tx.update(workspaces).set({ settings }).where(eq(workspaces.id, WORKSPACE_ID))
				await tx.execute(sql.raw(migration))
				expect(await readSettings(tx, WORKSPACE_ID)).toEqual(settings)
			})
		}
	})

	it('does nothing and does not fail when the workspace does not exist', async () => {
		await inRolledBackTransaction(async (tx) => {
			expect(await readSettings(tx, WORKSPACE_ID)).toBeUndefined()
			await expect(tx.execute(sql.raw(migration))).resolves.toBeDefined()
		})
	})
})
