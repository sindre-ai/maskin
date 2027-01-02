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

type Kind = 'parent' | 'linked' | 'person' | 'global' | 'gap' | 'system'
const KINDS: Kind[] = ['parent', 'linked', 'person', 'global', 'gap', 'system']
// Kinds the database does not isolate by workspace: the runtime login has an allow-all policy.
const ALLOW_ALL: Kind[] = ['person', 'global', 'gap']
// Tables that hold workspace data and are not isolated yet. Each has a follow-up task named in its
// reason. Adding a table here is a decision for the CTO: do not extend this list to make a build pass.
const KNOWN_GAPS: string[] = []

const reasons = new Map<string, string>()

function readDecisions(): Map<string, Kind> {
	const decisions = new Map<string, Kind>()
	for (const line of readFileSync(DECISIONS_FILE, 'utf-8').split('\n')) {
		const m = line.match(/^\|\s*`([a-z0-9_]+)`\s*\|\s*([a-z]+)\s*\|(.*)\|\s*$/)
		if (!m) continue
		if (!KINDS.includes(m[2] as Kind)) throw new Error(`${m[1]}: unknown kind ${m[2]}`)
		if (decisions.has(m[1])) throw new Error(`${m[1]} is listed twice in the decision table`)
		decisions.set(m[1], m[2] as Kind)
		reasons.set(m[1], m[3].trim())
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
			if (kind === 'parent' || kind === 'linked') {
				expect(table.policies, `${name} (${kind})`).toContain('workspace_isolation')
				expect(table.policies, `${name} (${kind})`).not.toContain('runtime_unscoped')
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

	it('leaves no workspace data on allow-all: every allow-all table has a reason, holds no workspace link, and the known gaps are the pinned list', async () => {
		const decisions = readDecisions()
		const allowAll = [...decisions].filter(([, kind]) => ALLOW_ALL.includes(kind)).map(([t]) => t)
		expect(allowAll.length).toBeGreaterThan(0)

		// A reason of a few words is not a reason.
		const thin = allowAll.filter((t) => (reasons.get(t) ?? '').length < 25)
		expect(thin, 'These allow-all tables need a written reason in the decision table').toEqual([])

		// The gaps are exactly the pinned list, and each names its follow-up task.
		const gaps = [...decisions].filter(([, kind]) => kind === 'gap').map(([t]) => t)
		expect(gaps.sort()).toEqual([...KNOWN_GAPS].sort())
		for (const t of gaps) {
			expect(reasons.get(t), `${t} (gap) must link its follow-up task`).toMatch(
				/\]\(https:\/\/maskin\.io\/[^)]+\/objects\/[0-9a-f-]{36}\)/,
			)
		}

		// An allow-all table that points at a workspace, by column or foreign key, holds workspace data.
		const tables = await readCatalog()
		const byName = new Map(tables.map((t) => [t.table, t]))
		const withColumn = allowAll.filter((t) => byName.get(t)?.has_workspace_column)
		expect(withColumn, 'These allow-all tables have a workspace_id column').toEqual([])
		const links = await sql<{ table: string }[]>`
			SELECT DISTINCT c.relname AS "table"
			FROM pg_constraint k
			JOIN pg_class c ON c.oid = k.conrelid
			JOIN pg_class r ON r.oid = k.confrelid
			WHERE k.contype = 'f' AND r.relname IN ('workspaces', 'workspace_members', 'installed_loops')
				AND c.relname = ANY(${allowAll})
		`
		expect(
			links.map((l) => l.table),
			'These allow-all tables have a foreign key to a workspace table',
		).toEqual([])
	})

	it('has the tables that main added after the bet branched behind a workspace policy (migration 0214)', async () => {
		const tables = await readCatalog()
		for (const name of ['work_items', 'work_item_claims', 'event_seals']) {
			const t = tables.find((r) => r.table === name)
			expect(t, name).toBeDefined()
			expect(t?.policies, name).toContain('workspace_isolation')
		}
		// event_seals had row security off: the policy does nothing unless it is on.
		const off = await sql<{ relname: string }[]>`
			SELECT relname FROM pg_class
			WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
				AND relname IN ('work_items', 'work_item_claims', 'event_seals') AND NOT relrowsecurity
		`
		expect(off.map((r) => r.relname)).toEqual([])
	})

	it('has the access tables behind a workspace policy with row security on (migration 0219)', async () => {
		const names = ['capability_grants', 'access_stops', 'access_protections', 'agent_caps']
		const tables = await readCatalog()
		for (const name of names) {
			const t = tables.find((r) => r.table === name)
			expect(t, name).toBeDefined()
			expect(t?.policies, name).toContain('workspace_isolation')
		}
		const off = await sql<{ relname: string }[]>`
			SELECT relname FROM pg_class
			WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
				AND relname = ANY(${names}) AND NOT relrowsecurity
		`
		expect(off.map((r) => r.relname)).toEqual([])
	})

	it('keeps the workspaces table keyed on its own id', async () => {
		const [policy] = await sql<{ qual: string }[]>`
			SELECT qual FROM pg_policies
			WHERE schemaname = 'public' AND tablename = 'workspaces' AND policyname = 'workspace_isolation'
		`
		expect(policy.qual).toContain('id =')
	})
})
