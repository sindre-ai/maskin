import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitStatements } from '@maskin/db/migrate-utils'
import postgres from 'postgres'
import { insertConversation, insertObject, insertSession, insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

/**
 * relationships gets a workspace column (bet: Database-level tenant isolation, task: Give
 * relationships a workspace column, migrations 0209 to 0212). Covers the trigger that fills and
 * checks the column, the runtime login's row policy, and the migration steps on rows written
 * before the column existed.
 */

const here = dirname(fileURLToPath(import.meta.url))
const drizzleDir = join(here, '..', '..', '..', '..', '..', 'packages', 'db', 'drizzle')
const RUNTIME_PASSWORD = 'runtime-test-password'

// Statements run one at a time, outside a transaction block: the migrations commit inside
// procedures, which Postgres refuses within BEGIN, and the real runner does the same.
async function runSqlFile(relativePath: string) {
	const content = readFileSync(join(drizzleDir, relativePath), 'utf-8')
	for (const statement of splitStatements(content)) await sql.unsafe(statement)
}

let runtime: ReturnType<typeof postgres>
let wsA: string
let wsB: string
let actorId: string

function runtimeUrl() {
	const url = new URL(process.env.DATABASE_URL as string)
	url.username = 'maskin_runtime'
	url.password = RUNTIME_PASSWORD
	return url.toString()
}

const insertEdge = (
	sourceId: string,
	targetId: string,
	workspaceId: string | null = null,
	sourceType = 'object',
	targetType = 'object',
) =>
	sql<{ id: string; workspace_id: string }[]>`
		INSERT INTO relationships (source_type, source_id, target_type, target_id, type, created_by, workspace_id)
		VALUES (${sourceType}, ${sourceId}, ${targetType}, ${targetId}, 'informs', ${actorId}, ${workspaceId})
		RETURNING id, workspace_id`

beforeAll(async () => {
	await sql.unsafe(`ALTER ROLE maskin_runtime PASSWORD '${RUNTIME_PASSWORD}'`)
	runtime = postgres(runtimeUrl(), { max: 1, prepare: false, onnotice: () => {} })
})

afterAll(async () => {
	await runtime.end()
})

beforeEach(async () => {
	actorId = getTestActorId()
	wsA = (await insertWorkspace(db, actorId)).id
	wsB = (await insertWorkspace(db, actorId)).id
})

describe('relationships.workspace_id on insert', () => {
	it('fills the workspace from the source end when the writer leaves it out', async () => {
		const a1 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const a2 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const [edge] = await insertEdge(a1.id, a2.id)
		expect(edge.workspace_id).toBe(wsA)
	})

	it('fills it from a session or a conversation end, and from the target when the source is gone', async () => {
		const obj = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const session = await insertSession(db, wsA, actorId, actorId)
		const chat = await insertConversation(db, wsA, actorId)

		const [produced] = await insertEdge(session.id, obj.id, null, 'session', 'object')
		expect(produced.workspace_id).toBe(wsA)
		const [spawned] = await insertEdge(chat.id, session.id, null, 'conversation', 'session')
		expect(spawned.workspace_id).toBe(wsA)
		const [targetOnly] = await insertEdge(randomUUID(), obj.id)
		expect(targetOnly.workspace_id).toBe(wsA)
	})

	it('keeps a workspace the writer set, and accepts ends that cannot be found', async () => {
		const [edge] = await insertEdge(randomUUID(), randomUUID(), wsB)
		expect(edge.workspace_id).toBe(wsB)
	})

	it('refuses a link between objects of two workspaces, however the workspace is set', async () => {
		const a = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const b = await insertObject(db, wsB, actorId, { type: 'task', status: 'todo' })
		const bSession = await insertSession(db, wsB, actorId, actorId)

		await expect(insertEdge(a.id, b.id)).rejects.toThrow(/different workspaces/)
		await expect(insertEdge(a.id, b.id, wsA)).rejects.toThrow(/different workspaces/)
		await expect(insertEdge(a.id, b.id, wsB)).rejects.toThrow(/different workspaces/)
		await expect(insertEdge(bSession.id, a.id, null, 'session', 'object')).rejects.toThrow(
			/different workspaces/,
		)
		// A link set to a workspace its end is not in is refused as well.
		await expect(insertEdge(a.id, randomUUID(), wsB)).rejects.toThrow(/different workspaces/)
		const [{ count }] = await sql<
			{ count: number }[]
		>`SELECT count(*)::int AS count FROM relationships`
		expect(count).toBe(0)
	})

	it('refuses a link when neither end is known and no workspace is given', async () => {
		await expect(insertEdge(randomUUID(), randomUUID())).rejects.toThrow(
			/neither end of the link belongs to a workspace/,
		)
	})

	it('has the column NOT NULL, indexed, and the workspace policy in place of the allow-all one', async () => {
		const [col] = await sql<{ is_nullable: string }[]>`
			SELECT is_nullable FROM information_schema.columns
			WHERE table_name = 'relationships' AND column_name = 'workspace_id'`
		expect(col.is_nullable).toBe('NO')
		const [idx] = await sql<{ indisvalid: boolean }[]>`
			SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
			WHERE c.relname = 'relationships_workspace_idx'`
		expect(idx?.indisvalid).toBe(true)
		const policies = await sql<{ polname: string }[]>`
			SELECT polname FROM pg_policy WHERE polrelid = 'public.relationships'::regclass`
		expect(policies.map((p) => p.polname)).toEqual(['workspace_isolation'])
	})
})

describe('relationships on the runtime login', () => {
	async function as(
		workspaceId: string | null,
		run: (tx: postgres.TransactionSql) => Promise<unknown>,
	) {
		return runtime.begin(async (tx) => {
			if (workspaceId) await tx`SELECT set_config('app.workspace_id', ${workspaceId}, true)`
			return run(tx)
		})
	}

	it('shows workspace A its own links only, and changes or deletes none of B s', async () => {
		const a1 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const a2 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const b1 = await insertObject(db, wsB, actorId, { type: 'task', status: 'todo' })
		const b2 = await insertObject(db, wsB, actorId, { type: 'task', status: 'todo' })
		const [edgeA] = await insertEdge(a1.id, a2.id)
		const [edgeB] = await insertEdge(b1.id, b2.id)

		const seen = (await as(wsA, (tx) => tx`SELECT id FROM relationships`)) as { id: string }[]
		expect(seen.map((r) => r.id)).toEqual([edgeA.id])

		const updated = (await as(
			wsA,
			(tx) => tx`UPDATE relationships SET ended_at = now() WHERE id = ${edgeB.id} RETURNING id`,
		)) as unknown[]
		expect(updated).toHaveLength(0)
		const deleted = (await as(
			wsA,
			(tx) => tx`DELETE FROM relationships WHERE id = ${edgeB.id} RETURNING id`,
		)) as unknown[]
		expect(deleted).toHaveLength(0)
		const [still] = await sql<{ ended_at: Date | null }[]>`
			SELECT ended_at FROM relationships WHERE id = ${edgeB.id}`
		expect(still.ended_at).toBeNull()

		// With no workspace set, nothing shows.
		expect(await as(null, (tx) => tx`SELECT id FROM relationships`)).toHaveLength(0)
	})

	it('writes A s own link without a workspace given, and refuses a link into B', async () => {
		const a1 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const a2 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const b1 = await insertObject(db, wsB, actorId, { type: 'task', status: 'todo' })

		const created = (await as(
			wsA,
			(tx) => tx`
				INSERT INTO relationships (source_type, source_id, target_type, target_id, type, created_by)
				VALUES ('object', ${a1.id}, 'object', ${a2.id}, 'informs', ${actorId})
				RETURNING workspace_id`,
		)) as { workspace_id: string }[]
		expect(created[0].workspace_id).toBe(wsA)

		// The ends are in B, which A's login cannot see: the trigger still finds them and refuses.
		await expect(
			as(
				wsA,
				(tx) => tx`
					INSERT INTO relationships (source_type, source_id, target_type, target_id, type, created_by)
					VALUES ('object', ${a1.id}, 'object', ${b1.id}, 'informs', ${actorId})`,
			),
		).rejects.toThrow(/different workspaces/)
		// A row written straight into B's workspace is refused by the policy.
		await expect(
			as(
				wsA,
				(tx) => tx`
					INSERT INTO relationships (source_type, source_id, target_type, target_id, type, created_by, workspace_id)
					VALUES ('object', ${randomUUID()}, 'object', ${randomUUID()}, 'informs', ${actorId}, ${wsB})`,
			),
		).rejects.toThrow(/row-level security/)
	})
})

describe('migrations 0209 to 0212 on links written before the column', () => {
	it('fills the empty rows, sets the unplaceable ones aside, and tightens the table', async () => {
		const a1 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const a2 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const b1 = await insertObject(db, wsB, actorId, { type: 'task', status: 'todo' })

		// Back to the state before 0212, then rows as they were before 0209: no workspace, and no
		// trigger to fill it.
		await runSqlFile('down/0212_relationships_workspace_policy_down.sql')
		await sql`ALTER TABLE relationships DISABLE TRIGGER relationships_set_workspace`
		const legacy = async (sourceId: string, targetId: string) => {
			const [row] = await sql<{ id: string }[]>`
				INSERT INTO relationships (source_type, source_id, target_type, target_id, type, created_by)
				VALUES ('object', ${sourceId}, 'object', ${targetId}, 'informs', ${actorId})
				RETURNING id`
			return row.id
		}
		const bothEnds = await legacy(a1.id, a2.id)
		const targetOnly = await legacy(randomUUID(), b1.id)
		const crossing = await legacy(a1.id, b1.id)
		const fromEvent = await legacy(randomUUID(), randomUUID())
		const orphan = await legacy(randomUUID(), randomUUID())
		await sql`
			INSERT INTO events (workspace_id, actor_id, action, entity_type, entity_id)
			VALUES (${wsB}, ${actorId}, 'created', 'relationship', ${fromEvent})`
		await sql`ALTER TABLE relationships ENABLE TRIGGER relationships_set_workspace`

		await runSqlFile('0211_backfill_relationships_workspace.sql')
		const filled = await sql<{ id: string; workspace_id: string | null }[]>`
			SELECT id, workspace_id FROM relationships`
		const wsOf = (id: string) => filled.find((r) => r.id === id)?.workspace_id
		expect(wsOf(bothEnds)).toBe(wsA)
		expect(wsOf(targetOnly)).toBe(wsB)
		expect(wsOf(crossing)).toBe(wsA) // the workspace of the source end
		expect(wsOf(fromEvent)).toBe(wsB)
		expect(wsOf(orphan)).toBeNull()

		await runSqlFile('0212_relationships_workspace_policy.sql')
		const left = await sql<{ id: string }[]>`SELECT id FROM relationships`
		expect(left.map((r) => r.id).sort()).toEqual([bothEnds, targetOnly, crossing, fromEvent].sort())
		const archived = await sql<{ id: string }[]>`SELECT id FROM relationships_orphaned`
		expect(archived.map((r) => r.id)).toEqual([orphan])
		const [col] = await sql<{ is_nullable: string }[]>`
			SELECT is_nullable FROM information_schema.columns
			WHERE table_name = 'relationships' AND column_name = 'workspace_id'`
		expect(col.is_nullable).toBe('NO')
		const policies = await sql<{ polname: string }[]>`
			SELECT polname FROM pg_policy WHERE polrelid = 'public.relationships'::regclass`
		expect(policies.map((p) => p.polname)).toEqual(['workspace_isolation'])
		const [priv] = await sql<{ read: boolean; write: boolean }[]>`
			SELECT has_table_privilege('maskin_runtime', 'public.relationships_orphaned', 'SELECT') AS read,
				has_table_privilege('maskin_runtime', 'public.relationships_orphaned', 'INSERT') AS write`
		expect(priv).toEqual({ read: false, write: false })
	})

	it('runs a second time without error and changes nothing', async () => {
		const a1 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const a2 = await insertObject(db, wsA, actorId, { type: 'task', status: 'todo' })
		const [edge] = await insertEdge(a1.id, a2.id)

		for (const file of [
			'0209_relationships_workspace_column.sql',
			'0210_relationships_workspace_idx.sql',
			'0211_backfill_relationships_workspace.sql',
			'0212_relationships_workspace_policy.sql',
		]) {
			await runSqlFile(file)
		}
		const rows = await sql<{ id: string; workspace_id: string }[]>`
			SELECT id, workspace_id FROM relationships`
		expect(rows).toEqual([{ id: edge.id, workspace_id: wsA }])
	})

	it('rolls back to the allow-all policy and forward again', async () => {
		await runSqlFile('down/0212_relationships_workspace_policy_down.sql')
		const [open] = await sql<{ polname: string }[]>`
			SELECT polname FROM pg_policy WHERE polrelid = 'public.relationships'::regclass`
		expect(open.polname).toBe('runtime_unscoped')
		await runSqlFile('0212_relationships_workspace_policy.sql')
		const [scoped] = await sql<{ polname: string }[]>`
			SELECT polname FROM pg_policy WHERE polrelid = 'public.relationships'::regclass`
		expect(scoped.polname).toBe('workspace_isolation')
	})
})
