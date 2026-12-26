import type { Database } from '@maskin/db'
import { sql } from 'drizzle-orm'

/**
 * Runs a test's own edit or delete of history rows with the append-only trigger on events switched
 * off, then switches it back on. History is locked for the app (migration 0207); a test that backdates a
 * row or clears one by hand to set up a case needs this. The trigger is per test database, so
 * nothing outside the calling test file sees it off.
 */
export async function withHistoryUnlocked<T>(db: Database, fn: () => PromiseLike<T>): Promise<T> {
	await db.execute(sql`ALTER TABLE events DISABLE TRIGGER events_append_only`)
	try {
		return await fn()
	} finally {
		await db.execute(sql`ALTER TABLE events ENABLE TRIGGER events_append_only`)
	}
}
