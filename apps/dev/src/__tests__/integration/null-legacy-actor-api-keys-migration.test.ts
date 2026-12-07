import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateApiKey } from '@maskin/auth'
import { splitStatements } from '@maskin/db/migrate-utils'
import { actors, apiKeys } from '@maskin/db/schema'
import { eq, inArray } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { insertActor } from '../factories'
import { db, sql } from './global-setup'

const here = dirname(fileURLToPath(import.meta.url))
const drizzleDir = join(here, '..', '..', '..', '..', '..', 'packages', 'db', 'drizzle')
const UP = '0180_null_legacy_actor_api_keys.sql'

async function runMigration() {
	const content = readFileSync(join(drizzleDir, UP), 'utf-8')
	for (const statement of splitStatements(content)) await sql.unsafe(statement)
}

describe('migration 0180_null_legacy_actor_api_keys (Integration)', () => {
	it('empties every legacy value, keeps hashed keys working and touches nothing else', async () => {
		const human = await insertActor(db, { type: 'human', name: 'Keeps its name' })
		const agent = await insertActor(db, {
			type: 'agent',
			name: 'Keeps its prompt',
			systemPrompt: 'x',
		})
		// A value with no hash behind it (the landing guest placeholder and a long odd value look like this).
		const unhashed = await insertActor(db, {
			type: 'agent',
			apiKey: `system:landing_guest:${'x'.repeat(30)}`,
		})
		const alreadyEmpty = await insertActor(db, { type: 'agent', apiKey: null })

		const ids = [human.id, agent.id, unhashed.id, alreadyEmpty.id]
		const before = await db.select().from(actors).where(inArray(actors.id, ids))
		expect(before.filter((a) => a.apiKey !== null)).toHaveLength(3)

		await runMigration()

		const after = await db.select().from(actors).where(inArray(actors.id, ids))
		expect(after).toHaveLength(4)
		for (const row of after) expect(row.apiKey).toBeNull()

		// Every other column is exactly as it was.
		for (const row of after) {
			const was = before.find((b) => b.id === row.id)
			expect({ ...row, apiKey: null }).toEqual({ ...was, apiKey: null })
		}

		// Sign-in goes through the hash table, so the old keys still resolve.
		expect(await validateApiKey(db, human.apiKey)).toEqual({ actorId: human.id, type: 'human' })
		expect(await validateApiKey(db, agent.apiKey)).toEqual({ actorId: agent.id, type: 'agent' })
		const hashRows = await db.select().from(apiKeys).where(eq(apiKeys.actorId, human.id))
		expect(hashRows).toHaveLength(1)
	})

	it('is safe to run twice', async () => {
		const actor = await insertActor(db, { type: 'human' })
		await runMigration()
		await runMigration()
		const [row] = await db.select().from(actors).where(eq(actors.id, actor.id))
		expect(row.apiKey).toBeNull()
		expect(await validateApiKey(db, actor.apiKey)).toEqual({ actorId: actor.id, type: 'human' })
	})
})
