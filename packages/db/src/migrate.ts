import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { withMigrationLock } from './migrate-lock.js'
import { splitStatements } from './migrate-utils.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const migrationsDir = join(__dirname, '..', 'drizzle')

// Migrations need a direct connection — poolers in transaction mode can break DDL
const sql = postgres(
	process.env.DATABASE_URL_DIRECT || process.env.POSTGRES_URL || process.env.DATABASE_URL || '',
	{ prepare: false },
)

// Two copies of the app can start together during a rolling deploy: one at a time runs the
// migrations, the other waits and then finds nothing left to apply.
const appliedNow = await withMigrationLock(
	{ directUrl: process.env.DATABASE_URL_DIRECT },
	async () => {
		let count = 0
		// Create migrations tracking table if it doesn't exist
		await sql`
			CREATE TABLE IF NOT EXISTS "_migrations" (
				"name" text PRIMARY KEY,
				"applied_at" timestamp with time zone DEFAULT now()
			)
		`

		// Get already-applied migrations
		const applied = new Set((await sql`SELECT name FROM "_migrations"`).map((r) => r.name))

		const files = readdirSync(migrationsDir)
			.filter((f) => f.endsWith('.sql'))
			.sort()

		for (const file of files) {
			if (applied.has(file)) {
				console.log(`Skipping (already applied): ${file}`)
				continue
			}

			const content = readFileSync(join(migrationsDir, file), 'utf-8')
			console.log(`Running migration: ${file}`)

			// Run each statement as its own simple-query message rather than sending the
			// whole file in one call — see migrate-utils.ts for why.
			for (const statement of splitStatements(content)) {
				try {
					await sql.unsafe(statement)
				} catch (err: unknown) {
					const code = (err as { code?: string }).code
					// 42P07 = relation already exists, 42701 = column already exists,
					// 42710 = object (e.g. constraint) already exists.
					// This handles existing DBs that predate migration tracking.
					if (code === '42P07' || code === '42701' || code === '42710') {
						console.log(`  Already applied (marking as done): ${file}`)
					} else {
						throw err
					}
				}
			}

			await sql`INSERT INTO "_migrations" (name) VALUES (${file})`
			count += 1
		}
		return count
	},
)

console.log(`Migrations complete (${appliedNow} applied)`)
await sql.end()
process.exit(0)
