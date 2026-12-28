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
	// A check wants the last event id at or after the first.
	event_seals: { from_event_id: '1', to_event_id: '1' },
}
// Tables a trigger keeps append-only: updating or deleting their rows is an error for anyone, so
// only reads and cross-workspace attempts (which touch zero rows) are checked.
const APPEND_ONLY = new Set([
	'credential_chain_snapshots',
	'readings',
	'event_seals',
	// Append-only since migration 0207_events_append_only (main).
	'events',
])
// Tables whose policy reaches the workspace through workspace_members (actors) or through actors
// (api_keys, migration 0208). Their rows are not tied to a workspace by a column.
const MEMBER_KEYED = ['actors', 'api_keys', 'slack_user_links', 'support_relay_pairs']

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
	// actors and api_keys are keyed through workspace_members, not a column: the next describe covers them.
	return rows
		.filter((r) => !MEMBER_KEYED.includes(r.table))
		.map((r) => {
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
		for (const t of [
			'objects',
			'events',
			'sessions',
			'workspaces',
			'messages',
			'session_logs',
			'relationships',
			// Added by main after the bet branched (migration 0214 covers them).
			'work_items',
			'work_item_claims',
			'event_seals',
		]) {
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

describe('actors and api_keys, on the runtime login (migration 0208)', () => {
	type Seeded = { actorId: string; keyId: string }

	async function seedAgent(workspaceId: string, name: string): Promise<Seeded> {
		const [actor] = await sql<{ id: string }[]>`
			INSERT INTO actors (type, name, system_prompt, tools)
			VALUES ('agent', ${name}, ${`secret prompt of ${name}`}, '{}'::jsonb) RETURNING id`
		await sql`INSERT INTO workspace_members (workspace_id, actor_id, role) VALUES (${workspaceId}, ${actor.id}, 'member')`
		const [key] = await sql<{ id: string }[]>`
			INSERT INTO api_keys (actor_id, key_hash, last4, kind)
			VALUES (${actor.id}, ${`hash-${actor.id}`}, 'abcd', 'primary') RETURNING id`
		return { actorId: actor.id, keyId: key.id }
	}

	it('shows workspace A its own agents and keys, and never B s, for read, update and delete', async () => {
		const a = await seedAgent(wsA, 'agent-a')
		const b = await seedAgent(wsB, 'agent-b')

		const result = await asRuntime(wsA, async (tx) => {
			const readOwn = await tx`SELECT 1 FROM actors WHERE id = ${a.actorId}`
			const readOther = await tx`SELECT system_prompt FROM actors WHERE id = ${b.actorId}`
			const updateOwn = await tx`UPDATE actors SET description = 'x' WHERE id = ${a.actorId}`
			const updateOther =
				await tx`UPDATE actors SET system_prompt = 'changed' WHERE id = ${b.actorId}`
			const deleteOther = await tx`DELETE FROM actors WHERE id = ${b.actorId}`
			const keyOwn = await tx`SELECT 1 FROM api_keys WHERE id = ${a.keyId}`
			const keyOther = await tx`SELECT 1 FROM api_keys WHERE id = ${b.keyId}`
			const keyUpdateOther = await tx`UPDATE api_keys SET last4 = 'zzzz' WHERE id = ${b.keyId}`
			const keyDeleteOther = await tx`DELETE FROM api_keys WHERE id = ${b.keyId}`
			return {
				readOwn: readOwn.length,
				readOther: readOther.length,
				updateOwn: updateOwn.count,
				updateOther: updateOther.count,
				deleteOther: deleteOther.count,
				keyOwn: keyOwn.length,
				keyOther: keyOther.length,
				keyUpdateOther: keyUpdateOther.count,
				keyDeleteOther: keyDeleteOther.count,
			}
		})
		expect(result).toEqual({
			readOwn: 1,
			readOther: 0,
			updateOwn: 1,
			updateOther: 0,
			deleteOther: 0,
			keyOwn: 1,
			keyOther: 0,
			keyUpdateOther: 0,
			keyDeleteOther: 0,
		})
		// B's agent and key are untouched.
		const [still] =
			await sql`SELECT system_prompt, (SELECT last4 FROM api_keys WHERE id = ${b.keyId}) AS last4 FROM actors WHERE id = ${b.actorId}`
		expect(still).toEqual({ system_prompt: 'secret prompt of agent-b', last4: 'abcd' })
	})

	it('refuses a key for B s agent written as A, and shows nothing with no workspace set', async () => {
		const a = await seedAgent(wsA, 'agent-a2')
		const b = await seedAgent(wsB, 'agent-b2')
		await expect(
			asRuntime(
				wsA,
				(tx) =>
					tx`INSERT INTO api_keys (actor_id, key_hash, last4, kind) VALUES (${b.actorId}, 'forged', 'zzzz', 'primary')`,
			),
		).rejects.toThrow(/row-level security/i)
		const none = await asRuntime(null, (tx) => tx`SELECT 1 FROM actors WHERE id = ${a.actorId}`)
		expect(none.length).toBe(0)
		const noneKeys = await asRuntime(null, (tx) => tx`SELECT 1 FROM api_keys WHERE id = ${a.keyId}`)
		expect(noneKeys.length).toBe(0)
	})

	it('lets a request create an agent, its key and its membership in one transaction, and see it', async () => {
		const created = await asRuntime(wsA, async (tx) => {
			const [actor] = await tx`
				INSERT INTO actors (type, name) VALUES ('agent', 'new-agent') RETURNING id`
			await tx`INSERT INTO api_keys (actor_id, key_hash, last4, kind) VALUES (${actor.id}, ${`hash-${actor.id}`}, 'abcd', 'primary')`
			await tx`INSERT INTO workspace_members (workspace_id, actor_id, role) VALUES (${wsA}, ${actor.id}, 'member')`
			const seen = await tx`SELECT 1 FROM actors WHERE id = ${actor.id}`
			return { id: actor.id as string, seen: seen.length }
		})
		expect(created.seen).toBe(1)
		// After commit it is visible to A by membership, and to B not at all.
		const asA = await asRuntime(wsA, (tx) => tx`SELECT 1 FROM actors WHERE id = ${created.id}`)
		const asB = await asRuntime(wsB, (tx) => tx`SELECT 1 FROM actors WHERE id = ${created.id}`)
		expect([asA.length, asB.length]).toEqual([1, 0])
	})

	it('does not show an actor created earlier to a workspace it is not a member of', async () => {
		const [orphan] = await sql<
			{ id: string }[]
		>`INSERT INTO actors (type, name) VALUES ('human', 'no-member') RETURNING id`
		const seen = await asRuntime(wsA, (tx) => tx`SELECT 1 FROM actors WHERE id = ${orphan.id}`)
		expect(seen.length).toBe(0)
	})

	it('shows each workspace only the Slack links of its own actors and the relay pairs it is part of', async () => {
		const a = await seedAgent(wsA, 'slack-a')
		const b = await seedAgent(wsB, 'slack-b')
		const wsC = (await insertWorkspace(db, getTestActorId())).id
		await sql`INSERT INTO slack_user_links (slack_team_id, slack_user_id, actor_id, default_workspace_id)
			VALUES ('T1', 'U-a', ${a.actorId}, ${wsA}), ('T1', 'U-b', ${b.actorId}, ${wsB})`
		// A pair between B and C, and one between A and C. Foreign keys are off for seeding only.
		const pair = (customer: string, internal: string) =>
			sql.begin(async (tx) => {
				await tx.unsafe('SET LOCAL session_replication_role = replica')
				await tx.unsafe(
					await insertSql('support_relay_pairs', {
						customer_workspace_id: `'${customer}'`,
						internal_workspace_id: `'${internal}'`,
					}),
				)
			})
		await pair(wsB, wsC)
		await pair(wsA, wsC)

		const seen = await asRuntime(wsA, async (tx) => ({
			slackOwn: (await tx`SELECT 1 FROM slack_user_links WHERE actor_id = ${a.actorId}`).length,
			slackOther: (await tx`SELECT 1 FROM slack_user_links WHERE actor_id = ${b.actorId}`).length,
			slackUpdateOther: (
				await tx`UPDATE slack_user_links SET updated_at = now() WHERE actor_id = ${b.actorId}`
			).count,
			pairOwn: (await tx`SELECT 1 FROM support_relay_pairs WHERE customer_workspace_id = ${wsA}`)
				.length,
			pairOther: (await tx`SELECT 1 FROM support_relay_pairs WHERE customer_workspace_id = ${wsB}`)
				.length,
			pairDeleteOther: (
				await tx`DELETE FROM support_relay_pairs WHERE customer_workspace_id = ${wsB}`
			).count,
		}))
		expect(seen).toEqual({
			slackOwn: 1,
			slackOther: 0,
			slackUpdateOther: 0,
			pairOwn: 1,
			pairOther: 0,
			pairDeleteOther: 0,
		})
		// The internal side sees the pair too: C is part of both.
		const internal = await asRuntime(wsC, (tx) => tx`SELECT 1 FROM support_relay_pairs`)
		expect(internal.length).toBe(2)
	})
})
