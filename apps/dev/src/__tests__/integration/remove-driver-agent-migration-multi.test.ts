import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitStatements } from '@maskin/db/migrate-utils'
import { actors, objects } from '@maskin/db/schema'
import { eq, inArray } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { db, sql } from './global-setup'

const here = dirname(fileURLToPath(import.meta.url))
const drizzleDir = join(here, '..', '..', '..', '..', '..', 'packages', 'db', 'drizzle')

async function runMigration() {
	const content = readFileSync(join(drizzleDir, '0179_remove_driver_agent.sql'), 'utf-8')
	for (const statement of splitStatements(content)) await sql.unsafe(statement)
}

// The migration collects every Driver id once and re-attributes rows with a
// pairing of each Driver to the human of its own workspace. This pins that the
// pairing survives the single pass: two workspaces, two Drivers, two owners.
describe('migration 0179_remove_driver_agent with several workspaces (Integration)', () => {
	it('hands rows each Driver authored to the owner of its own workspace', async () => {
		const ownerA = await insertActor(db, { type: 'human' })
		const ownerB = await insertActor(db, { type: 'human' })
		const wsA = await insertWorkspace(db, ownerA.id)
		const wsB = await insertWorkspace(db, ownerB.id)

		const driverA = await insertActor(db, { type: 'agent', name: 'Driver' })
		await ensureWorkspaceMember(db, wsA.id, driverA.id)
		const driverB = await insertActor(db, { type: 'agent', name: 'Workspace Driver' })
		await ensureWorkspaceMember(db, wsB.id, driverB.id)

		const authoredA = await insertObject(db, wsA.id, driverA.id, {
			type: 'insight',
			status: 'new',
		})
		const authoredB = await insertObject(db, wsB.id, driverB.id, {
			type: 'insight',
			status: 'new',
		})
		const drivenB = await insertObject(db, wsB.id, ownerB.id, {
			type: 'task',
			status: 'todo',
			driver: driverB.id,
		})

		await runMigration()

		const remaining = await db
			.select({ id: actors.id })
			.from(actors)
			.where(inArray(actors.id, [driverA.id, driverB.id]))
		expect(remaining).toEqual([])

		const [a] = await db.select().from(objects).where(eq(objects.id, authoredA.id))
		const [b] = await db.select().from(objects).where(eq(objects.id, authoredB.id))
		const [driven] = await db.select().from(objects).where(eq(objects.id, drivenB.id))
		expect(a.createdBy).toBe(ownerA.id)
		expect(b.createdBy).toBe(ownerB.id)
		expect(driven.driver).toBeNull()
	})
})
