import { describe, expect, it } from 'vitest'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

// History (events) is append-only by trigger (migration 0207). The test connection is the table
// owner, the same account the app uses, so a refusal here is the app being refused.

async function insertRow() {
	const ws = await insertWorkspace(db, getTestActorId())
	const [row] = await sql<{ id: string }[]>`
		INSERT INTO events (workspace_id, actor_id, action, entity_type, entity_id, data)
		VALUES (${ws.id}, ${getTestActorId()}, 'created', 'workspace', ${ws.id}, '{"a":1}'::jsonb)
		RETURNING id::text
	`
	return { ws, id: (row as { id: string }).id }
}

describe('events is append-only', () => {
	it('refuses UPDATE of a history row', async () => {
		const { id } = await insertRow()
		await expect(
			sql`UPDATE events SET action = 'changed' WHERE id = ${id}::bigint`,
		).rejects.toThrow(/append-only/)
		const [row] = await sql`SELECT action FROM events WHERE id = ${id}::bigint`
		expect(row?.action).toBe('created')
	})

	it('refuses DELETE of a history row', async () => {
		const { id } = await insertRow()
		await expect(sql`DELETE FROM events WHERE id = ${id}::bigint`).rejects.toThrow(/append-only/)
		const rows = await sql`SELECT id FROM events WHERE id = ${id}::bigint`
		expect(rows).toHaveLength(1)
	})

	it('still accepts INSERT', async () => {
		const { id } = await insertRow()
		expect(id).toBeTruthy()
	})

	it('lets a DELETE through only inside a transaction that set the purge flag', async () => {
		const { id } = await insertRow()
		await sql.begin(async (tx) => {
			await tx`SELECT set_config('maskin.purging_workspace', 'on', true)`
			await tx`DELETE FROM events WHERE id = ${id}::bigint`
		})
		expect(await sql`SELECT id FROM events WHERE id = ${id}::bigint`).toHaveLength(0)

		// The flag is transaction-local: it does not leak into the next statement.
		const next = await insertRow()
		await expect(sql`DELETE FROM events WHERE id = ${next.id}::bigint`).rejects.toThrow(
			/append-only/,
		)
	})

	it('keeps the flag from allowing an UPDATE', async () => {
		const { id } = await insertRow()
		await expect(
			sql.begin(async (tx) => {
				await tx`SELECT set_config('maskin.purging_workspace', 'on', true)`
				await tx`UPDATE events SET action = 'changed' WHERE id = ${id}::bigint`
			}),
		).rejects.toThrow(/append-only/)
	})

	it('lets an actor be deleted while its history stays', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const agent = await insertActor(db, { type: 'agent' })
		await sql`
			INSERT INTO events (workspace_id, actor_id, action, entity_type, entity_id)
			VALUES (${ws.id}, ${agent.id}, 'created', 'workspace', ${ws.id})
		`
		await sql`DELETE FROM actors WHERE id = ${agent.id}`
		const rows = await sql`SELECT id FROM events WHERE actor_id = ${agent.id}`
		expect(rows).toHaveLength(1)
	})
})
