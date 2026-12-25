import postgres from 'postgres'
import { insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

/**
 * Cross-workspace suite for every table that holds workspace data (bet: Database-level tenant
 * isolation, step 2). The tables are read from the database catalog, not from a list, so a table
 * added later is covered the day it ships. For each one, on a real login as maskin_runtime
 * scoped to workspace A:
 *   - A's row is visible and can be updated;
 *   - B's row cannot be read, updated or deleted (zero rows), and is still there afterwards;
 *   - writing a row for B is refused;
 *   - with no workspace set, nothing is visible.
 * A table with no workspace column of its own is covered through its parent: the policy names
 * the parent, and the rows are tied to a parent row of each workspace.
 *
 * Rows are filled in from the column types (see valueFor), with foreign keys switched off for the
 * seeding only, so a new table with ordinary columns needs nothing here. If one cannot be filled
 * in, add its columns to OVERRIDES with the reason.
 */

const RUNTIME_PASSWORD = 'runtime-test-password'
// Columns whose generated value would be rejected by a check constraint or a parser.
const OVERRIDES: Record<string, Record<string, string>> = {
	// A check says credentials may only be empty on an undone integration.
	integrations: { credentials: `'{}'` },
	// A check wants exactly one of the two keys.
	check_eval_cases: { object_id: 'gen_random_uuid()' },
	// A check ties the push-to-start kind to no workspace; the "update" kind carries one.
	live_activity_tokens: { kind: `'update'` },
	// A check wants a dotted lowercase name.
	readings: { measure: `'a.b'` },
}
// Tables a trigger keeps append-only: updating or deleting their rows is an error for anyone, so
// only reads and cross-workspace attempts (which touch zero rows) are checked.
const APPEND_ONLY = new Set(['credential_chain_snapshots', 'readings'])

type Column = { name: string; type: string; typtype: string; category: string; required: boolean }
type Target = {
	table: string
	/** Column the policy keys on: workspace_id, id (workspaces) or the link to the parent. */
	scopeColumn: string
	/** Set for a child table: the parent table and its link column. */
	parent?: { table: string; linkColumn: string }
}

let runtime: ReturnType<typeof postgres>
let wsA: string
let wsB: string
let targets: Target[]
const columnsCache = new Map<string, Column[]>()

function runtimeUrl() {
	const url = new URL(process.env.DATABASE_URL as string)
	url.username = 'maskin_runtime'
	url.password = RUNTIME_PASSWORD
	return url.toString()
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`

async function columnsOf(table: string): Promise<Column[]> {
	const cached = columnsCache.get(table)
	if (cached) return cached
	const rows = await sql<Column[]>`
		SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, t.typtype, t.typcategory AS category,
			(a.attnotnull AND NOT a.atthasdef AND a.attidentity = '' AND a.attgenerated = '') AS required
		FROM pg_attribute a
		JOIN pg_type t ON t.oid = a.atttypid
		WHERE a.attrelid = ${`public.${table}`}::regclass AND a.attnum > 0 AND NOT a.attisdropped
		ORDER BY a.attnum
	`
	columnsCache.set(table, rows)
	return rows
}

const literalCache = new Map<string, string | null>()

/** The first quoted value a check constraint on this table names for this column, if any. */
async function checkLiteral(table: string, column: string): Promise<string | null> {
	const key = `${table}.${column}`
	if (literalCache.has(key)) return literalCache.get(key) ?? null
	const defs = await sql<{ def: string }[]>`
		SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
		WHERE conrelid = ${`public.${table}`}::regclass AND contype = 'c'
	`
	let found: string | null = null
	for (const { def } of defs) {
		const m =
			def.match(new RegExp(`\\(${column} = ANY \\(ARRAY\\['([^']+)'`)) ??
			def.match(new RegExp(`\\(${column} = '([^']+)'`))
		if (m) {
			found = m[1]
			break
		}
	}
	literalCache.set(key, found)
	return found
}

/** A SQL expression for a legal, distinct value of this column. */
async function valueFor(table: string, col: Column): Promise<string> {
	const override = OVERRIDES[table]?.[col.name]
	if (override) return override
	const literal = await checkLiteral(table, col.name)
	if (literal) return `'${literal}'::${col.type}`
	if (col.typtype === 'e') {
		const [label] = await sql<{ enumlabel: string }[]>`
			SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
			WHERE format_type(t.oid, NULL) = ${col.type} OR t.typname = ${col.type} ORDER BY e.enumsortorder LIMIT 1
		`
		return `'${label.enumlabel}'::${col.type}`
	}
	if (col.type === 'uuid') return 'gen_random_uuid()'
	if (col.type === 'jsonb' || col.type === 'json') return `'{}'::${col.type}`
	if (col.type === 'bytea') return `'\\x00'::bytea`
	switch (col.category) {
		case 'S':
			return `left(md5(random()::text), 8)::${col.type}`
		case 'N':
			return `floor(random() * 30000)::${col.type}`
		case 'B':
			return 'false'
		case 'D':
			return `now()::${col.type}`
		case 'T':
			return `interval '1 second'`
		case 'A':
			return `'{}'::${col.type}`
		case 'I':
			return `'127.0.0.1'::${col.type}`
		default:
			throw new Error(`${table}.${col.name}: no way to fill in a ${col.type}; add it to OVERRIDES`)
	}
}

/** The INSERT for one row of `table`, with `fixed` columns set to the given SQL expressions. */
async function insertSql(table: string, fixed: Record<string, string>) {
	const names: string[] = []
	const exprs: string[] = []
	for (const col of await columnsOf(table)) {
		if (fixed[col.name] !== undefined) {
			names.push(col.name)
			exprs.push(fixed[col.name])
		} else if (col.required || OVERRIDES[table]?.[col.name]) {
			names.push(col.name)
			exprs.push(await valueFor(table, col))
		}
	}
	return `INSERT INTO ${quote(table)} (${names.map(quote).join(', ')}) VALUES (${exprs.join(', ')}) RETURNING to_jsonb(${quote(table)}.*) AS row`
}

/** What tying a row to a workspace means for this table: the fixed columns of its INSERT. */
async function seedRow(
	run: (text: string) => Promise<postgres.Row[]>,
	target: Target,
	workspaceId: string,
): Promise<{ scopeValue: string; row: Record<string, unknown> }> {
	if (target.parent) {
		const parent = targets.find((t) => t.table === target.parent?.table)
		if (!parent) throw new Error(`${target.table}: parent ${target.parent.table} has no policy`)
		const seededParent = await seedRow(run, parent, workspaceId)
		const parentId = String(seededParent.row.id)
		const [out] = await run(
			await insertSql(target.table, { [target.parent.linkColumn]: `'${parentId}'` }),
		)
		return { scopeValue: parentId, row: out.row }
	}
	if (target.table === 'workspaces') {
		return { scopeValue: workspaceId, row: { id: workspaceId } }
	}
	const [out] = await run(await insertSql(target.table, { workspace_id: `'${workspaceId}'` }))
	return { scopeValue: workspaceId, row: out.row }
}

/** Owner connection, foreign keys and triggers off, for seeding only. */
async function seed(target: Target, workspaceId: string) {
	return sql.begin(async (tx) => {
		await tx.unsafe('SET LOCAL session_replication_role = replica')
		return seedRow((text) => tx.unsafe(text), target, workspaceId)
	})
}

async function asRuntime<T>(
	workspaceId: string | null,
	fn: (tx: postgres.TransactionSql) => Promise<T>,
) {
	return runtime.begin(async (tx) => {
		if (workspaceId) await tx`select set_config('app.workspace_id', ${workspaceId}, true)`
		return fn(tx)
	}) as Promise<T>
}

async function loadTargets(): Promise<Target[]> {
	const rows = await sql<{ table: string; has_ws: boolean; qual: string }[]>`
		SELECT c.relname AS "table",
			EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped) AS has_ws,
			pg_get_expr(p.polqual, p.polrelid) AS qual
		FROM pg_policy p
		JOIN pg_class c ON c.oid = p.polrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public' AND p.polname = 'workspace_isolation'
		ORDER BY c.relname
	`
	return rows.map((r) => {
		const parent = r.qual.match(
			/FROM\s+(?:public\.)?(\w+)\s+p\s+WHERE\s+\(?p\.id\s*=\s*(\w+)\.(\w+)\)?/,
		)
		if (parent) {
			return {
				table: r.table,
				scopeColumn: parent[3],
				parent: { table: parent[1], linkColumn: parent[3] },
			}
		}
		return { table: r.table, scopeColumn: r.table === 'workspaces' ? 'id' : 'workspace_id' }
	})
}

beforeAll(async () => {
	await sql.unsafe(`ALTER ROLE maskin_runtime PASSWORD '${RUNTIME_PASSWORD}'`)
	runtime = postgres(runtimeUrl(), { max: 1, prepare: false, onnotice: () => {} })
	targets = await loadTargets()
})

afterAll(async () => {
	await runtime.end()
})

beforeEach(async () => {
	wsA = (await insertWorkspace(db, getTestActorId())).id
	wsB = (await insertWorkspace(db, getTestActorId())).id
})

describe('every table that holds workspace data, on the runtime login', () => {
	it('finds the tables from the catalog (a sanity floor, so an empty list cannot pass)', () => {
		const names = targets.map((t) => t.table)
		expect(names.length).toBeGreaterThan(80)
		for (const t of ['objects', 'events', 'sessions', 'workspaces', 'messages', 'session_logs']) {
			expect(names).toContain(t)
		}
		expect(targets.find((t) => t.table === 'messages')?.parent).toEqual({
			table: 'conversations',
			linkColumn: 'conversation_id',
		})
	})

	it('shows workspace A only its own rows, and refuses every cross-workspace read, update, delete and write', async () => {
		const failures: string[] = []
		for (const target of targets) {
			try {
				const a = await seed(target, wsA)
				const b = await seed(target, wsB)
				const col = quote(target.scopeColumn)
				const own = `${col} = '${a.scopeValue}'`
				const other = `${col} = '${b.scopeValue}'`
				const t = quote(target.table)

				const result = await asRuntime(wsA, async (tx) => {
					const readOwn = await tx.unsafe(`SELECT 1 FROM ${t} WHERE ${own}`)
					const readOther = await tx.unsafe(`SELECT 1 FROM ${t} WHERE ${other}`)
					const updateOwn = APPEND_ONLY.has(target.table)
						? { count: 1 }
						: await tx.unsafe(`UPDATE ${t} SET ${col} = ${col} WHERE ${own}`)
					const updateOther = await tx.unsafe(`UPDATE ${t} SET ${col} = ${col} WHERE ${other}`)
					const deleteOther = await tx.unsafe(`DELETE FROM ${t} WHERE ${other}`)
					return {
						readOwn: readOwn.length,
						readOther: readOther.length,
						updateOwn: updateOwn.count,
						updateOther: updateOther.count,
						deleteOther: deleteOther.count,
					}
				})
				if (result.readOwn < 1 || result.updateOwn < 1)
					failures.push(`${target.table}: own row hidden ${JSON.stringify(result)}`)
				if (result.readOther !== 0 || result.updateOther !== 0 || result.deleteOther !== 0) {
					failures.push(`${target.table}: LEAK ${JSON.stringify(result)}`)
				}

				// B's row survived every attempt above.
				const [still] = await sql.unsafe(`SELECT count(*)::int AS n FROM ${t} WHERE ${other}`)
				if (still.n < 1) failures.push(`${target.table}: B's row is gone`)

				// Writing a row for B as A is refused (a policy violation, not another error).
				// Workspaces are not written this way: a workspace is created without a workspace header.
				if (target.table !== 'workspaces') {
					const write = await sql.begin(async (tx) => {
						await tx.unsafe('SET LOCAL session_replication_role = replica')
						return insertSql(
							target.table,
							target.parent
								? { [target.parent.linkColumn]: `'${b.scopeValue}'` }
								: { workspace_id: `'${wsB}'` },
						)
					})
					let refused = false
					try {
						await asRuntime(wsA, (tx) => tx.unsafe(write))
					} catch (err) {
						refused = /row-level security|violates row-level security/i.test((err as Error).message)
						if (!refused)
							failures.push(
								`${target.table}: write failed for another reason: ${(err as Error).message}`,
							)
					}
					if (!refused && !failures.some((f) => f.startsWith(`${target.table}: write failed`))) {
						failures.push(`${target.table}: a row for B was written as A`)
					}
				}

				// No workspace set: nothing is visible.
				const none = await asRuntime(null, (tx) => tx.unsafe(`SELECT 1 FROM ${t} WHERE ${own}`))
				if (none.length !== 0) failures.push(`${target.table}: rows visible with no workspace set`)
			} catch (err) {
				failures.push(`${target.table}: ${(err as Error).message}`)
			}
		}
		expect(failures).toEqual([])
	}, 300_000)
})
