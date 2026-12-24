import postgres from 'postgres'

/**
 * One fixed key for "a copy of the app is running migrations". Two copies that start together
 * (the overlap of a rolling deploy) would otherwise both try to apply the same file and race on
 * the _migrations primary key.
 */
export const MIGRATION_LOCK_KEY = 7_314_201_907

type LockConnection = {
	unsafe: (query: string) => PromiseLike<unknown>
	end: () => PromiseLike<unknown>
}

export interface MigrationLockOptions {
	/** DATABASE_URL_DIRECT. Unset: no lock is taken (never through the pooler). */
	directUrl: string | undefined
	log?: (message: string) => void
	logError?: (message: string) => void
	/** Opens the one connection the lock lives on. Tests pass a fake. */
	connect?: (url: string) => LockConnection
}

/**
 * Runs fn while holding a Postgres advisory lock. The lock is taken on a connection of its own, on
 * the direct (non-pooled) database address, and released on that same connection. A session-level
 * advisory lock through a transaction-mode pooler can be locked on one server connection and
 * unlocked on another, which leaves it silently not held or never released, so with no direct
 * address this logs an error and runs fn without the lock.
 */
export async function withMigrationLock<T>(
	options: MigrationLockOptions,
	fn: () => Promise<T>,
): Promise<T> {
	const log = options.log ?? ((m) => console.log(m))
	const logError = options.logError ?? ((m) => console.error(m))
	if (!options.directUrl) {
		logError(
			'DATABASE_URL_DIRECT is not set: running migrations WITHOUT the advisory lock (a lock through a pooler is not safe). Two copies starting together can race.',
		)
		return fn()
	}
	const connect =
		options.connect ??
		((url: string) => postgres(url, { max: 1, prepare: false }) as unknown as LockConnection)
	// max 1: lock and unlock are sent on the same connection.
	const conn = connect(options.directUrl)
	try {
		log('Waiting for the migration lock')
		await conn.unsafe(`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`)
		log('Migration lock taken')
		try {
			return await fn()
		} finally {
			await conn.unsafe(`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`)
		}
	} finally {
		await conn.end()
	}
}
