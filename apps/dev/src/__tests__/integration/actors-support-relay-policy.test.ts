import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitStatements } from '@maskin/db/migrate-utils'
import postgres from 'postgres'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

/**
 * Migration 0213: the runtime login can read a support chat relay actor in the workspace its
 * marker names, and nowhere else, and gets no write right on it (bet: Database-level tenant
 * isolation). The relay actor has no membership row, so the 0208 actors policy alone hides it.
 */

const here = dirname(fileURLToPath(import.meta.url))
const drizzleDir = join(here, '..', '..', '..', '..', '..', 'packages', 'db', 'drizzle')
const RUNTIME_PASSWORD = 'runtime-test-password'

let runtime: ReturnType<typeof postgres>
let wsA: string
let wsB: string
let relayA: string

function runtimeUrl() {
	const url = new URL(process.env.DATABASE_URL as string)
	url.username = 'maskin_runtime'
	url.password = RUNTIME_PASSWORD
	return url.toString()
}

/** Runs `fn` on the runtime login in a transaction scoped to `workspaceId` (or to none). */
async function asRuntime<T>(
	workspaceId: string | null,
	fn: (tx: postgres.TransactionSql) => Promise<T>,
) {
	return runtime.begin(async (tx) => {
		if (workspaceId) await tx`select set_config('app.workspace_id', ${workspaceId}, true)`
		return fn(tx)
	}) as Promise<T>
}

async function runSqlFile(relativePath: string) {
	const content = readFileSync(join(drizzleDir, relativePath), 'utf-8')
	for (const statement of splitStatements(content)) await sql.unsafe(statement)
}

beforeAll(async () => {
	await sql.unsafe(`ALTER ROLE maskin_runtime PASSWORD '${RUNTIME_PASSWORD}'`)
	runtime = postgres(runtimeUrl(), { max: 1, prepare: false, onnotice: () => {} })
})

afterAll(async () => {
	await runtime.end()
})

beforeEach(async () => {
	const owner = getTestActorId()
	wsA = (await insertWorkspace(db, owner)).id
	wsB = (await insertWorkspace(db, owner)).id
	relayA = (
		await insertActor(db, {
			type: 'human',
			name: 'Relay A',
			metadata: { support_relay: { workspace_id: wsA } },
		})
	).id
})

const visible = (workspaceId: string | null, id: string) =>
	asRuntime(workspaceId, async (tx) => {
		const rows = await tx`select id from actors where id = ${id}`
		return rows.length === 1
	})

describe('actors_support_relay_read (migration 0213)', () => {
	it('shows the relay actor to the workspace its marker names', async () => {
		expect(await visible(wsA, relayA)).toBe(true)
	})

	it('hides it from a second workspace and from a request with no workspace', async () => {
		expect(await visible(wsB, relayA)).toBe(false)
		expect(await visible(null, relayA)).toBe(false)
	})

	it('does not show an actor with no marker, or a marker for another workspace', async () => {
		const plain = (await insertActor(db, { type: 'human', name: 'Plain' })).id
		expect(await visible(wsA, plain)).toBe(false)
		const relayB = (
			await insertActor(db, {
				type: 'human',
				name: 'Relay B',
				metadata: { support_relay: { workspace_id: wsB } },
			})
		).id
		expect(await visible(wsA, relayB)).toBe(false)
		expect(await visible(wsB, relayB)).toBe(true)
	})

	it('gives no update or delete right on the relay actor (the policy is SELECT only)', async () => {
		const changed = await asRuntime(
			wsA,
			(tx) => tx`update actors set name = 'Renamed' where id = ${relayA} returning id`,
		)
		expect(changed).toHaveLength(0)
		const removed = await asRuntime(
			wsA,
			(tx) => tx`delete from actors where id = ${relayA} returning id`,
		)
		expect(removed).toHaveLength(0)
		const [row] = await sql<{ name: string }[]>`select name from actors where id = ${relayA}`
		expect(row?.name).toBe('Relay A')
	})

	it('is removed by the down file', async () => {
		await runSqlFile('down/0213_actors_support_relay_read_policy_down.sql')
		try {
			expect(await visible(wsA, relayA)).toBe(false)
		} finally {
			await runSqlFile('0213_actors_support_relay_read_policy.sql')
		}
		expect(await visible(wsA, relayA)).toBe(true)
	})
})
