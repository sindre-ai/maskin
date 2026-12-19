import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitStatements } from '@maskin/db/migrate-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { getTestActorId, sql } from './global-setup'

const here = dirname(fileURLToPath(import.meta.url))
const drizzleDir = join(here, '..', '..', '..', '..', '..', 'packages', 'db', 'drizzle')

async function runSqlFile(relativePath: string) {
	const content = readFileSync(join(drizzleDir, relativePath), 'utf-8')
	await sql.begin(async (tx) => {
		for (const statement of splitStatements(content)) await tx.unsafe(statement)
	})
}

const UP = '0185_mandate_starting_rows.sql'
const DOWN = 'down/0185_mandate_starting_rows_down.sql'

// The one workspace the starting rows are seeded for.
const OUR_WORKSPACE = 'e2877e32-2c11-489e-96c8-a76200908ed4'

const rowsOf = (workspaceId: string) =>
	sql<{ kind: string; tier: string; source: string; agent_id: string | null }[]>`
		SELECT kind, tier, source, agent_id FROM mandates WHERE workspace_id = ${workspaceId} ORDER BY kind`

// A bare workspace row, with no member row, so deleting it needs no other cleanup.
const addOurWorkspace = () =>
	sql`INSERT INTO workspaces (id, name) VALUES (${OUR_WORKSPACE}, 'starting-rows-ours')`

afterEach(async () => {
	// Rows go with the workspace (on delete cascade).
	await sql`DELETE FROM workspaces WHERE id = ${OUR_WORKSPACE} OR name = 'starting-rows-other'`
})

describe('migration 0185_mandate_starting_rows (Integration)', () => {
	it('seeds an Ask row for every send kind and for calendar writes in our workspace, and nothing else', async () => {
		await addOurWorkspace()
		const [other] = await sql<{ id: string }[]>`
			INSERT INTO workspaces (name) VALUES ('starting-rows-other') RETURNING id`

		await runSqlFile(UP)

		const rows = await rowsOf(OUR_WORKSPACE)
		expect(rows.map((r) => r.kind).sort()).toEqual(
			[
				'agent_email',
				'email',
				'linkedin_comment',
				'linkedin_comment_reply',
				'linkedin_connection_request',
				'linkedin_inmail',
				'linkedin_message',
				'linkedin_post',
				'linkedin_post_edit',
				'slack_message',
				'tool:google-calendar',
			].sort(),
		)
		// Every one asks, so nothing is looser than today, and none is tied to an agent.
		expect(rows.every((r) => r.tier === 'ask' && r.source === 'starting' && !r.agent_id)).toBe(true)
		// Every other workspace stays row-less, which keeps today's level.
		expect(await rowsOf(other.id)).toEqual([])
	})

	it('does nothing in a database that has no such workspace', async () => {
		await runSqlFile(UP)
		const [count] = await sql<{ n: number }[]>`
			SELECT count(*)::int AS n FROM mandates WHERE workspace_id = ${OUR_WORKSPACE}`
		expect(count.n).toBe(0)
	})

	it('is safe to run twice and never replaces a row a person already set', async () => {
		await addOurWorkspace()
		await sql`
			INSERT INTO mandates (workspace_id, kind, tier, source, set_by)
			VALUES (${OUR_WORKSPACE}, 'email', 'check_then_do', 'person', ${getTestActorId()})`

		await runSqlFile(UP)
		await runSqlFile(UP)

		const rows = await rowsOf(OUR_WORKSPACE)
		expect(rows).toHaveLength(11)
		expect(rows.find((r) => r.kind === 'email')).toMatchObject({
			tier: 'check_then_do',
			source: 'person',
		})
	})

	it('the down file removes only the untouched starting rows', async () => {
		await addOurWorkspace()
		await runSqlFile(UP)
		await sql`
			UPDATE mandates SET source = 'person', set_by = ${getTestActorId()}
			WHERE workspace_id = ${OUR_WORKSPACE} AND kind = 'slack_message'`

		await runSqlFile(DOWN)

		const rows = await rowsOf(OUR_WORKSPACE)
		expect(rows.map((r) => r.kind)).toEqual(['slack_message'])
	})
})
