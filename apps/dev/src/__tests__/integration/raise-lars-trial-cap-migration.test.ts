import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspaces } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// Migration 0196 writes one trial workspace's stored cap where the field is absent (it reads the
// global trial default of 714 today) and the down file removes the key again. Both are run here on
// seeded rows, inside a transaction that is rolled back so they cannot touch other tests' rows.
const migration = readFileSync(
	join(__dirname, '../../../../../packages/db/drizzle/0196_raise_lars_trial_cap.sql'),
	'utf-8',
)
const rollbackMigration = readFileSync(
	join(__dirname, '../../../../../packages/db/drizzle/down/0196_raise_lars_trial_cap_down.sql'),
	'utf-8',
)

const WORKSPACE_ID = '72c96d58-56a5-417b-8330-e6f3297d7f60'
const NEW_CAP = 2000

const trial = {
	plan: 'trial',
	trial_state: 'started',
	period_start: 1794668910,
	period_end: 1800351812,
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

describe('the 0196 Lars trial cap migration', () => {
	it('creates the cap, keeps every other key, and is safe to run twice', async () => {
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

	it('leaves the workspace alone when it upgraded or already has a cap', async () => {
		const cases = [
			{ ...trial, plan: 'pro' },
			{ ...trial, hard_cap_usd_cents: 714 },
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

	it('the down file removes the key again, leaving exactly the settings it found', async () => {
		await inRolledBackTransaction(async (tx) => {
			const base = await insertWorkspace(tx, getTestActorId(), { id: WORKSPACE_ID })
			const original = { ...(base.settings as Record<string, unknown>), billing: trial }
			await tx.update(workspaces).set({ settings: original }).where(eq(workspaces.id, WORKSPACE_ID))

			await tx.execute(sql.raw(migration))
			await tx.execute(sql.raw(rollbackMigration))
			expect(await readSettings(tx, WORKSPACE_ID)).toEqual(original)
		})
	})
})
