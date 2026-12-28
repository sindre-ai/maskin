import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// History (events) is append-only by trigger (migration 0207). This test keeps app code and later
// migrations from quietly writing an UPDATE or DELETE against it: the database would refuse the
// statement at runtime, so catch it at build time.

const here = dirname(fileURLToPath(import.meta.url))
const appSrc = join(here, '..')
const appScripts = join(here, '..', '..', 'scripts')
const migrations = join(here, '..', '..', '..', '..', 'packages', 'db', 'drizzle')
const LOCK_MIGRATION = '0207_events_append_only.sql'

// Code that edits or deletes events on purpose, each with the reason it is allowed.
const ALLOWED: Record<string, string> = {
	// Workspace delete is the one delete the trigger lets through, inside a transaction that sets
	// maskin.purging_workspace.
	'lib/workspace-purge.ts': 'workspace delete, with the purge flag set per transaction',
}

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name === '__tests__') continue
		const full = join(dir, name)
		if (statSync(full).isDirectory()) walk(full, out)
		else if (/\.(ts|tsx)$/.test(name)) out.push(full)
	}
	return out
}

// A drizzle write against events: .update(events) or .delete(events), or the schema-prefixed form.
const DRIZZLE_WRITE = /\.(update|delete)\(\s*(schema\.)?events\s*\)/
const SQL_WRITE = /\b(UPDATE\s+"?events"?\s+SET|DELETE\s+FROM\s+"?events"?\b)/i

describe('history is never edited or deleted by app code', () => {
	it('has no UPDATE or DELETE on events outside the allowed files', () => {
		const hits: string[] = []
		// One-off scripts run against the same database, so the trigger refuses them too.
		for (const file of [...walk(appSrc), ...walk(appScripts)]) {
			const rel = relative(appSrc, file)
			if (ALLOWED[rel]) continue
			const text = readFileSync(file, 'utf8')
			if (DRIZZLE_WRITE.test(text) || SQL_WRITE.test(text)) hits.push(rel)
		}
		expect(hits).toEqual([])
	})

	it('has no later migration that edits or deletes events', () => {
		const later = readdirSync(migrations)
			.filter((f) => f.endsWith('.sql') && f > LOCK_MIGRATION)
			.sort()
		const hits = later.filter((f) => SQL_WRITE.test(readFileSync(join(migrations, f), 'utf8')))
		expect(hits).toEqual([])
	})
})
