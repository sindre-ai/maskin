import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspaces } from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

// Migration 0195 moves one trial workspace's end by four weeks. It is run here on seeded rows, inside
// a transaction that is rolled back so it cannot touch other tests' rows.
const migration = readFileSync(
	join(__dirname, '../../../../../packages/db/drizzle/0195_extend_lars_trial_end_19_jan.sql'),
	'utf-8',
)

const WORKSPACE_ID = '72c96d58-56a5-417b-8330-e6f3297d7f60'
const OLD_END = 1797932612
const NEW_END = 1800351812

const startedTrial = {
	plan: 'trial',
	trial_state: 'started',
	trial_wallet: 'none',
	stripe_customer_id: 'cus_test',
	period_start: 1796723012,
	period_end: OLD_END,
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

describe('the 0195 Lars trial end migration', () => {
	it('changes only period_end, keeps every other key, and is safe to run twice', async () => {
		await inRolledBackTransaction(async (tx) => {
			const base = await insertWorkspace(tx, getTestActorId(), { id: WORKSPACE_ID })
			const original = { ...(base.settings as Record<string, unknown>), billing: startedTrial }
			await tx.update(workspaces).set({ settings: original }).where(eq(workspaces.id, WORKSPACE_ID))

			await tx.execute(sql.raw(migration))
			const first = await readSettings(tx, WORKSPACE_ID)
			expect(first).toEqual({ ...original, billing: { ...startedTrial, period_end: NEW_END } })

			await tx.execute(sql.raw(migration))
			expect(await readSettings(tx, WORKSPACE_ID)).toEqual(first)
		})
	})

	it('leaves the workspace alone when it upgraded, is not started, or has another end', async () => {
		const cases = [
			{ ...startedTrial, plan: 'pro' },
			{ ...startedTrial, trial_state: 'awaiting_card' },
			{ ...startedTrial, period_end: OLD_END + 1 },
			{ ...startedTrial, period_end: NEW_END },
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
