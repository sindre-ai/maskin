import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from './global-setup'

/**
 * The guard for new tables (bet: Database-level tenant isolation, step 2). Every public table is
 * either covered by a workspace policy for the runtime login (workspace_isolation, from migration
 * 0207 or the migration that created the table) or has a written decision in
 * docs/runbooks/tenant-isolation-tables.md. A table in neither fails this test, so a new table
 * cannot ship with row security on and nobody having said what it is for.
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const DECISIONS_FILE = join(
	__dirname,
	'..',
	'..',
	'..',
	'..',
	'..',
	'docs',
	'runbooks',
	'tenant-isolation-tables.md',
)

type Kind = 'parent' | 'person' | 'global' | 'polymorphic' | 'system'
const KINDS: Kind[] = ['parent', 'person', 'global', 'polymorphic', 'system']

function readDecisions(): Map<string, Kind> {
	const decisions = new Map<string, Kind>()
	for (const line of readFileSync(DECISIONS_FILE, 'utf-8').split('\n')) {
		const m = line.match(/^\|\s*`([a-z0-9_]+)`\s*\|\s*([a-z]+)\s*\|/)
		if (!m) continue
		if (!KINDS.includes(m[2] as Kind)) throw new Error(`${m[1]}: unknown kind ${m[2]}`)
		if (decisions.has(m[1])) throw new Error(`${m[1]} is listed twice in the decision table`)
		decisions.set(m[1], m[2] as Kind)
	}
	return decisions
}

type TableRow = { table: string; has_workspace_column: boolean; policies: string[] | null }

async function readCatalog() {
	const rows = await sql<TableRow[]>`
		SELECT
			c.relname AS "table",
			EXISTS (
				SELECT 1 FROM pg_attribute a
				WHERE a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped
			) AS has_workspace_column,
			(SELECT array_agg(p.polname ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
		ORDER BY c.relname
	`
	return rows.map((r) => ({ ...r, policies: r.policies ?? [] }))
}

describe('tenant isolation: every public table is covered or decided', () => {
	it('has a workspace policy or a written decision for every table, and says nothing about tables that do not exist', async () => {
		const decisions = readDecisions()
		const tables = await readCatalog()
		const names = new Set(tables.map((t) => t.table))

		const undecided = tables
			.filter((t) => !t.policies.includes('workspace_isolation') && !decisions.has(t.table))
			.map((t) => t.table)
		expect(
			undecided,
			'These tables have no workspace_isolation policy and no line in docs/runbooks/tenant-isolation-tables.md',
		).toEqual([])

		// object_embeddings only exists where the database offers pgvector (migration 0205).
		const stale = [...decisions.keys()].filter((t) => !names.has(t) && t !== 'object_embeddings')
		expect(stale, 'These decision-table lines name a table that does not exist').toEqual([])
	})

	it('has no table left on the interim allow-all policy', async () => {
		const tables = await readCatalog()
		expect(
			tables.filter((t) => t.policies.includes('runtime_interim_all')).map((t) => t.table),
		).toEqual([])
	})

	it('has every table with a workspace_id column behind workspace_isolation, except the keychain log', async () => {
		const tables = await readCatalog()
		const missing = tables
			.filter(
				(t) =>
					t.has_workspace_column &&
					t.table !== 'credential_access_log' &&
					!t.policies.includes('workspace_isolation'),
			)
			.map((t) => t.table)
		expect(missing).toEqual([])
	})

	it('has each decided table do what its decision says', async () => {
		const decisions = readDecisions()
		const tables = new Map((await readCatalog()).map((t) => [t.table, t]))
		for (const [name, kind] of decisions) {
			const table = tables.get(name)
			if (!table) continue
			if (kind === 'parent') {
				expect(table.policies, `${name} (parent)`).toContain('workspace_isolation')
			} else if (kind === 'system') {
				const [priv] = await sql<{ read: boolean; write: boolean }[]>`
					SELECT has_table_privilege('maskin_runtime', ${`public.${name}`}, 'SELECT') AS read,
						has_table_privilege('maskin_runtime', ${`public.${name}`}, 'INSERT') AS write
				`
				expect(priv, `${name} (system) must not be open to the runtime login`).toEqual({
					read: false,
					write: false,
				})
			} else {
				expect(table.policies, `${name} (${kind})`).toContain('runtime_unscoped')
				expect(table.policies, `${name} (${kind})`).not.toContain('workspace_isolation')
			}
		}
	})

	it('keeps the workspaces table keyed on its own id', async () => {
		const [policy] = await sql<{ qual: string }[]>`
			SELECT qual FROM pg_policies
			WHERE schemaname = 'public' AND tablename = 'workspaces' AND policyname = 'workspace_isolation'
		`
		expect(policy.qual).toContain('id =')
	})
})
