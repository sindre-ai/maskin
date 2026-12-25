import { MIGRATION_LOCK_KEY, withMigrationLock } from '@maskin/db/migrate-lock'
import { describe, expect, it } from 'vitest'

function fakeConnection() {
	const queries: string[] = []
	let ended = false
	return {
		queries,
		get ended() {
			return ended
		},
		conn: {
			unsafe: async (q: string) => {
				queries.push(q)
				return []
			},
			end: async () => {
				ended = true
			},
		},
	}
}

describe('withMigrationLock', () => {
	it('locks, runs, unlocks and closes on the one connection', async () => {
		const fake = fakeConnection()
		const order: string[] = []
		const result = await withMigrationLock(
			{ directUrl: 'postgres://direct', connect: () => fake.conn, log: () => {} },
			async () => {
				order.push(`ran after ${fake.queries.length} query`)
				return 42
			},
		)
		expect(result).toBe(42)
		expect(fake.queries).toEqual([
			`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`,
			`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`,
		])
		expect(order).toEqual(['ran after 1 query'])
		expect(fake.ended).toBe(true)
	})

	it('still unlocks and closes when the migration throws', async () => {
		const fake = fakeConnection()
		await expect(
			withMigrationLock(
				{ directUrl: 'postgres://direct', connect: () => fake.conn, log: () => {} },
				async () => {
					throw new Error('boom')
				},
			),
		).rejects.toThrow('boom')
		expect(fake.queries[1]).toContain('pg_advisory_unlock')
		expect(fake.ended).toBe(true)
	})

	it('logs an error and runs without the lock, never opening a connection, when DATABASE_URL_DIRECT is unset', async () => {
		const errors: string[] = []
		let opened = false
		const result = await withMigrationLock(
			{
				directUrl: undefined,
				connect: () => {
					opened = true
					return fakeConnection().conn
				},
				logError: (m) => errors.push(m),
			},
			async () => 'done',
		)
		expect(result).toBe('done')
		expect(opened).toBe(false)
		expect(errors).toHaveLength(1)
		expect(errors[0]).toContain('DATABASE_URL_DIRECT')
	})
})
