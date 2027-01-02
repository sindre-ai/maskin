import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitStatements } from '@maskin/db/migrate-utils'
import { describe, expect, it } from 'vitest'
import { getTestActorId, sql } from './global-setup'

// These tests assert DB-level semantics that the application relies on but that
// mocked unit tests cannot verify. Each maps directly to a known-pitfall entry.

async function replayMigration(filename: string): Promise<void> {
	const here = dirname(fileURLToPath(import.meta.url))
	const migrationsDir = join(here, '..', '..', '..', '..', '..', 'packages', 'db', 'drizzle')
	const content = readFileSync(join(migrationsDir, filename), 'utf-8')
	for (const statement of splitStatements(content)) {
		await sql.unsafe(statement)
	}
}

async function getIndexColumns(relname: string): Promise<string[]> {
	const rows = await sql<{ column: string; ord: number }[]>`
		SELECT a.attname AS column, k.n AS ord
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, n) ON TRUE
		JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
		WHERE c.relname = ${relname}
		ORDER BY k.n
	`
	return rows.map((r) => r.column)
}

describe('Migration semantics — pg_constraint / pg_trigger assertions', () => {
	it('relationships enforces UNIQUE(source_id, target_id, type)', async () => {
		// Regression for the unique-constraint class of bugs: if the constraint were
		// absent, duplicate relationship inserts would silently succeed and the
		// application's idempotency guarantees would be broken.
		const actorId = getTestActorId()
		const srcId = '11111111-1111-1111-1111-111111111111'
		const tgtId = '22222222-2222-2222-2222-222222222222'
		// Neither end exists, so the workspace is given (a link needs one, and none can be found).
		const workspaceId = '33333333-3333-3333-3333-333333333333'

		await sql`
			INSERT INTO relationships (source_type, source_id, target_type, target_id, type, created_by, workspace_id)
			VALUES ('object', ${srcId}, 'object', ${tgtId}, 'blocks', ${actorId}, ${workspaceId})
		`

		await expect(
			sql`
				INSERT INTO relationships (source_type, source_id, target_type, target_id, type, created_by, workspace_id)
				VALUES ('object', ${srcId}, 'object', ${tgtId}, 'blocks', ${actorId}, ${workspaceId})
			`,
		).rejects.toThrow(/unique/i)
	})

	it('sessions.trigger_id FK is ON DELETE SET NULL', async () => {
		// Regression: without SET NULL, DELETE /api/triggers/:id 500s with a FK
		// violation for any trigger that has ever fired. Migration 0021 fixed this.
		const [row] = await sql`
			SELECT c.confdeltype
			FROM pg_constraint c
			WHERE c.conrelid = 'public.sessions'::regclass
				AND c.contype = 'f'
				AND c.conkey = ARRAY[
					(SELECT attnum FROM pg_attribute
					 WHERE attrelid = 'public.sessions'::regclass AND attname = 'trigger_id')
				]::int2[]
		`
		// 'n' = SET NULL; 'a' = NO ACTION; 'r' = RESTRICT; 'c' = CASCADE
		expect(row?.confdeltype, 'sessions.trigger_id FK must be ON DELETE SET NULL').toBe('n')
	})

	it('notifications.session_id FK is ON DELETE SET NULL', async () => {
		// Regression: without SET NULL, deleting a session (e.g. cascading from an
		// actor delete) 500s with a FK violation for any notification that still
		// references it. Migration 0041 fixed this.
		const [row] = await sql`
			SELECT c.confdeltype
			FROM pg_constraint c
			WHERE c.conrelid = 'public.notifications'::regclass
				AND c.contype = 'f'
				AND c.conkey = ARRAY[
					(SELECT attnum FROM pg_attribute
					 WHERE attrelid = 'public.notifications'::regclass AND attname = 'session_id')
				]::int2[]
		`
		// 'n' = SET NULL; 'a' = NO ACTION; 'r' = RESTRICT; 'c' = CASCADE
		expect(row?.confdeltype, 'notifications.session_id FK must be ON DELETE SET NULL').toBe('n')
	})

	it('agent_files.session_id FK is ON DELETE SET NULL', async () => {
		// Regression: without SET NULL, deleting a session (e.g. cascading from an
		// actor delete) 500s with a FK violation for any agent_files row that still
		// references it — routinely true for any agent that has completed a session
		// and pushed learnings/skills back to storage. Migration 0042 fixed this.
		const [row] = await sql`
			SELECT c.confdeltype
			FROM pg_constraint c
			WHERE c.conrelid = 'public.agent_files'::regclass
				AND c.contype = 'f'
				AND c.conkey = ARRAY[
					(SELECT attnum FROM pg_attribute
					 WHERE attrelid = 'public.agent_files'::regclass AND attname = 'session_id')
				]::int2[]
		`
		// 'n' = SET NULL; 'a' = NO ACTION; 'r' = RESTRICT; 'c' = CASCADE
		expect(row?.confdeltype, 'agent_files.session_id FK must be ON DELETE SET NULL').toBe('n')
	})

	it('notify_event() trigger body does not include the data column', async () => {
		// Regression for the 8KB NOTIFY payload limit (migration 0006). If `data`
		// is re-added to the NOTIFY payload, large event rows will silently roll back.
		const [row] = await sql`
			SELECT prosrc FROM pg_proc WHERE proname = 'notify_event'
		`
		expect(row?.prosrc, 'notify_event function not found').toBeTruthy()
		// Confirm the payload does not reference the data column
		expect(row.prosrc, "notify_event must not include 'data' in pg_notify payload").not.toMatch(
			/'data'|"data"|NEW\.data/,
		)
	})

	it('objects has composite (workspace_id, updated_at) index objects_ws_updated_at_idx', async () => {
		// AC-T8: migrations 0043 must build the (workspace_id, updated_at) composite
		// index on objects. Without it, list_objects(updated_before=…) falls back to
		// a sequential scan once a workspace grows past a few thousand rows.
		expect(await getIndexColumns('objects_ws_updated_at_idx')).toEqual([
			'workspace_id',
			'updated_at',
		])
	})

	it('sessions has composite (workspace_id, updated_at) index sessions_ws_updated_at_idx', async () => {
		// AC-T8: same as objects, on sessions (migration 0044).
		expect(await getIndexColumns('sessions_ws_updated_at_idx')).toEqual([
			'workspace_id',
			'updated_at',
		])
	})

	it('DROP INDEX CONCURRENTLY IF EXISTS succeeds for both updated_at indexes', async () => {
		// AC-T8 rollback half: the operational down-migration is `DROP INDEX
		// CONCURRENTLY IF EXISTS` (per MIGRATIONS.md Rule 1). Verify it runs in
		// autocommit (postgres.unsafe()) and the indexes really go away, then
		// re-create them so sibling tests keep the schema they expect.
		//
		// Recreate happens in `finally` so a failed drop or assertion doesn't
		// leave these indexes permanently missing for the rest of the suite.
		try {
			await sql.unsafe('DROP INDEX CONCURRENTLY IF EXISTS "objects_ws_updated_at_idx"')
			await sql.unsafe('DROP INDEX CONCURRENTLY IF EXISTS "sessions_ws_updated_at_idx"')

			const gone = await sql<{ relname: string }[]>`
				SELECT relname FROM pg_class
				WHERE relname IN ('objects_ws_updated_at_idx', 'sessions_ws_updated_at_idx')
			`
			expect(gone).toEqual([])
		} finally {
			// Idempotent IF NOT EXISTS keeps this safe even if test ordering changes
			// or the drop above only partially succeeded.
			await sql.unsafe(
				'CREATE INDEX CONCURRENTLY IF NOT EXISTS "objects_ws_updated_at_idx" ON "objects" ("workspace_id", "updated_at")',
			)
			await sql.unsafe(
				'CREATE INDEX CONCURRENTLY IF NOT EXISTS "sessions_ws_updated_at_idx" ON "sessions" ("workspace_id", "updated_at")',
			)
		}
	})

	it('inserting an event with >8KB content succeeds (notify payload truncation does not roll back)', async () => {
		// Regression: when notify_event() included NEW.data, pg_notify raised
		// "payload string too long" on large inserts, rolling back the row. With
		// `data` removed from the payload the INSERT must succeed regardless of size.
		const actorId = getTestActorId()
		const [workspace] = await sql`
			INSERT INTO workspaces (name, settings, created_by)
			VALUES ('notify-test-ws', '{}', ${actorId})
			RETURNING id
		`
		await sql`
			INSERT INTO workspace_members (workspace_id, actor_id, role)
			VALUES (${workspace.id}, ${actorId}, 'owner')
		`

		const largeData = { content: 'x'.repeat(9_000) } // > 8 KB when JSON-serialised

		const [event] = await sql`
			INSERT INTO events (workspace_id, actor_id, action, entity_type, entity_id, data)
			VALUES (
				${workspace.id},
				${actorId},
				'test.large_payload',
				'object',
				gen_random_uuid(),
				${JSON.stringify(largeData)}::jsonb
			)
			RETURNING id
		`
		expect(event?.id, 'Event INSERT must succeed despite large data payload').toBeTruthy()
	})

	// ── slack_user_links (migration 0040) ─────────────────────────────────────
	// Covers AC-T4: additive migration leaves existing Slack integrations rows
	// untouched and the rollback drops cleanly.

	it('slack_user_links exists, is empty after migration, and integrations rows are unchanged', async () => {
		const actorId = getTestActorId()
		const [ws] = await sql`
			INSERT INTO workspaces (name, created_by) VALUES ('slack-link-test', ${actorId})
			RETURNING id
		`
		await sql`
			INSERT INTO workspace_members (workspace_id, actor_id, role)
			VALUES (${ws.id}, ${actorId}, 'owner')
		`
		const [integration] = await sql`
			INSERT INTO integrations
				(workspace_id, provider, status, external_id, credentials, config, created_by)
			VALUES (${ws.id}, 'slack', 'active', 'T123', 'enc:placeholder', '{}'::jsonb, ${actorId})
			RETURNING id, workspace_id, provider, status, external_id, credentials, config, metadata, created_by, created_at, updated_at
		`

		const links = await sql`SELECT * FROM slack_user_links`
		expect(links.length, 'slack_user_links must be empty post-migration').toBe(0)

		const [after] = await sql`
			SELECT id, workspace_id, provider, status, external_id, credentials, config, metadata, created_by, created_at, updated_at
			FROM integrations WHERE id = ${integration.id}
		`
		expect(after, 'pre-existing integrations row must be byte-for-byte unchanged').toEqual(
			integration,
		)
	})

	it('slack_user_links FKs are ON DELETE CASCADE', async () => {
		const rows = await sql`
			SELECT
				(SELECT attname FROM pg_attribute
				 WHERE attrelid = c.conrelid AND attnum = c.conkey[1]) AS column_name,
				c.confdeltype
			FROM pg_constraint c
			WHERE c.conrelid = 'public.slack_user_links'::regclass
				AND c.contype = 'f'
		`
		const byColumn = Object.fromEntries(rows.map((r) => [r.column_name, r.confdeltype]))
		// 'c' = CASCADE
		expect(byColumn.actor_id, 'actor_id FK must be ON DELETE CASCADE').toBe('c')
		expect(byColumn.default_workspace_id, 'default_workspace_id FK must be ON DELETE CASCADE').toBe(
			'c',
		)
	})

	// ── bet archived status + archive_reason (migration 0047) ────────────────
	// T2 of `bet/archived-status`: the migration must add `archived` to every
	// workspace's settings.statuses.bet and register the archive_reason field on
	// bet — including on rows whose settings blob is missing intermediate keys —
	// and it must be idempotent when re-run against an already-patched row.

	it('0047 patches statuses.bet + field_definitions.bet on a pre-existing workspace', async () => {
		const actorId = getTestActorId()
		// Simulate a row that predates the migration: statuses.bet has the old
		// eight-status list; field_definitions.bet is absent.
		const [ws] = await sql`
			INSERT INTO workspaces (name, settings, created_by)
			VALUES (
				'archived-status-legacy',
				${sql.json({
					statuses: {
						bet: [
							'signal',
							'qualified',
							'define',
							'active',
							'live',
							'succeeded',
							'failed',
							'paused',
						],
					},
				})},
				${actorId}
			)
			RETURNING id
		`
		// Re-run the 0047 migration statements against the seeded legacy row.
		await replayMigration('0047_bet_archived_status_and_archive_reason.sql')

		const [after] = await sql<{ settings: Record<string, unknown> }[]>`
			SELECT settings FROM workspaces WHERE id = ${ws.id}
		`
		const settings = after.settings as {
			statuses: { bet: string[] }
			field_definitions: { bet: Array<{ name: string; type: string; required: boolean }> }
		}
		expect(settings.statuses.bet, 'archived must be appended to statuses.bet').toContain('archived')
		expect(
			settings.statuses.bet.filter((s) => s === 'archived').length,
			'archived must appear exactly once',
		).toBe(1)
		expect(settings.field_definitions.bet, 'archive_reason must be registered on bet').toEqual([
			{ name: 'archive_reason', type: 'text', required: false },
		])
	})

	it('0047 handles a workspace whose settings has no statuses or field_definitions keys', async () => {
		const actorId = getTestActorId()
		const [ws] = await sql`
			INSERT INTO workspaces (name, settings, created_by)
			VALUES ('archived-status-bare', '{}'::jsonb, ${actorId})
			RETURNING id
		`
		await replayMigration('0047_bet_archived_status_and_archive_reason.sql')

		const [after] = await sql<{ settings: Record<string, unknown> }[]>`
			SELECT settings FROM workspaces WHERE id = ${ws.id}
		`
		const settings = after.settings as {
			statuses: { bet: string[] }
			field_definitions: { bet: Array<{ name: string }> }
		}
		expect(settings.statuses.bet).toEqual(['archived'])
		expect(settings.field_definitions.bet).toEqual([
			{ name: 'archive_reason', type: 'text', required: false },
		])
	})

	it('0047 is idempotent: a second run adds no duplicate entries', async () => {
		const actorId = getTestActorId()
		const [ws] = await sql`
			INSERT INTO workspaces (name, settings, created_by)
			VALUES (
				'archived-status-idempotent',
				${sql.json({
					statuses: {
						bet: [
							'signal',
							'qualified',
							'define',
							'active',
							'live',
							'succeeded',
							'failed',
							'paused',
							'archived',
						],
					},
					field_definitions: {
						bet: [{ name: 'archive_reason', type: 'text', required: false }],
					},
				})},
				${actorId}
			)
			RETURNING id, settings
		`
		const before = ws.settings
		await replayMigration('0047_bet_archived_status_and_archive_reason.sql')
		await replayMigration('0047_bet_archived_status_and_archive_reason.sql')

		const [after] = await sql<{ settings: Record<string, unknown> }[]>`
			SELECT settings FROM workspaces WHERE id = ${ws.id}
		`
		expect(after.settings, 'settings must be unchanged when both patches already applied').toEqual(
			before,
		)
	})

	it('slack_user_links rollback drops the table and leaves integrations rows untouched', async () => {
		const actorId = getTestActorId()
		const [ws] = await sql`
			INSERT INTO workspaces (name, created_by) VALUES ('slack-rollback-test', ${actorId})
			RETURNING id
		`
		await sql`
			INSERT INTO workspace_members (workspace_id, actor_id, role)
			VALUES (${ws.id}, ${actorId}, 'owner')
		`
		const [integration] = await sql`
			INSERT INTO integrations
				(workspace_id, provider, status, external_id, credentials, config, created_by)
			VALUES (${ws.id}, 'slack', 'active', 'T456', 'enc:placeholder', '{}'::jsonb, ${actorId})
			RETURNING id
		`

		// DDL is transactional in Postgres — run the rollback inside a tx that we
		// abort, so the table is restored for subsequent tests in this suite.
		await sql
			.begin(async (tx) => {
				await tx`DROP TABLE slack_user_links`

				const [dropped] = await tx`SELECT to_regclass('public.slack_user_links') AS r`
				expect(dropped.r, 'slack_user_links must be gone after rollback').toBeNull()

				const stillThere = await tx`SELECT id FROM integrations WHERE id = ${integration.id}`
				expect(stillThere.length, 'integrations row must survive the rollback').toBe(1)

				throw new Error('__abort__')
			})
			.catch((err) => {
				if ((err as Error).message !== '__abort__') throw err
			})

		const [restored] = await sql`SELECT to_regclass('public.slack_user_links') AS r`
		expect(restored.r, 'tx abort must restore the schema for later tests').not.toBeNull()
	})

	// ── hygiene-swept paused → archived (migration 0048) ─────────────────────
	// T7 of `bet/archived-status`: rows the workspace-hygiene sweep already
	// parked into `paused` (as an interim shelf) must migrate to `archived`.
	// Rows carrying `metadata.parked_reason` are intentional human holds and
	// must stay `paused` — the sweep never touched them.

	it('0048 moves paused bets stamped with hygiene_swept_at to archived', async () => {
		const actorId = getTestActorId()
		const [ws] = await sql`
			INSERT INTO workspaces (name, created_by) VALUES ('hygiene-swept-happy', ${actorId})
			RETURNING id
		`
		const [bet] = await sql`
			INSERT INTO objects (workspace_id, type, title, status, metadata, created_by)
			VALUES (
				${ws.id},
				'bet',
				'Council-parked bet swept last week',
				'paused',
				${sql.json({
					hygiene_swept_at: '2026-07-06T00:00:00Z',
					council_route: 'park',
				})},
				${actorId}
			)
			RETURNING id
		`

		await replayMigration('0048_hygiene_swept_paused_to_archived.sql')

		const [after] = await sql<{ status: string }[]>`
			SELECT status FROM objects WHERE id = ${bet.id}
		`
		expect(after.status).toBe('archived')
	})

	it('0048 leaves paused bets with parked_reason alone', async () => {
		const actorId = getTestActorId()
		const [ws] = await sql`
			INSERT INTO workspaces (name, created_by) VALUES ('hygiene-swept-parked', ${actorId})
			RETURNING id
		`
		// Row was swept, but a human later added a parked_reason — flipping it back
		// into an intentional hold. The migration must leave it in paused.
		const [heldBet] = await sql`
			INSERT INTO objects (workspace_id, type, title, status, metadata, created_by)
			VALUES (
				${ws.id},
				'bet',
				'SOC 2 Type II compliance — paused awaiting external audit',
				'paused',
				${sql.json({
					hygiene_swept_at: '2026-07-06T00:00:00Z',
					parked_reason: 'awaiting_external_audit',
				})},
				${actorId}
			)
			RETURNING id
		`
		// A vanilla paused bet with no hygiene stamp — also must stay put.
		const [freshPaused] = await sql`
			INSERT INTO objects (workspace_id, type, title, status, metadata, created_by)
			VALUES (
				${ws.id},
				'bet',
				'Recently paused, never swept',
				'paused',
				'{}'::jsonb,
				${actorId}
			)
			RETURNING id
		`

		await replayMigration('0048_hygiene_swept_paused_to_archived.sql')

		const rows = await sql<{ id: string; status: string }[]>`
			SELECT id, status FROM objects
			WHERE id IN (${heldBet.id}, ${freshPaused.id})
			ORDER BY id
		`
		const byId = Object.fromEntries(rows.map((r) => [r.id, r.status]))
		expect(byId[heldBet.id], 'parked_reason row must stay paused').toBe('paused')
		expect(byId[freshPaused.id], 'un-swept paused row must stay paused').toBe('paused')
	})

	it('0048 is idempotent: a second run flips nothing', async () => {
		const actorId = getTestActorId()
		const [ws] = await sql`
			INSERT INTO workspaces (name, created_by) VALUES ('hygiene-swept-idempotent', ${actorId})
			RETURNING id
		`
		const [bet] = await sql`
			INSERT INTO objects (workspace_id, type, title, status, metadata, created_by)
			VALUES (
				${ws.id},
				'bet',
				'Swept bet — rerun target',
				'paused',
				${sql.json({
					hygiene_swept_at: '2026-07-06T00:00:00Z',
					council_route: 'park',
				})},
				${actorId}
			)
			RETURNING id
		`

		await replayMigration('0048_hygiene_swept_paused_to_archived.sql')
		const [afterFirst] = await sql<{ status: string; updated_at: Date }[]>`
			SELECT status, updated_at FROM objects WHERE id = ${bet.id}
		`
		expect(afterFirst.status).toBe('archived')

		await replayMigration('0048_hygiene_swept_paused_to_archived.sql')
		const [afterSecond] = await sql<{ status: string; updated_at: Date }[]>`
			SELECT status, updated_at FROM objects WHERE id = ${bet.id}
		`
		expect(afterSecond.status, 'rerun keeps the row at archived').toBe('archived')
		expect(
			afterSecond.updated_at.getTime(),
			'rerun must not touch updated_at — the WHERE clause excludes archived rows',
		).toBe(afterFirst.updated_at.getTime())
	})
})

// 0066 retires the `qualified` bet status and the `commitment` object type.
// Both only ever existed as stored workspace-settings data (plus, for
// `qualified`, live bet rows), so the migration is the only thing that removes
// them — and it must do so without touching the identically-named `qualified`
// stage that legitimately exists on CRM types like `company`.
describe('0066 — retiring the qualified bet status and the commitment type', () => {
	async function seedLegacyWorkspace(name: string) {
		const actorId = getTestActorId()
		const [ws] = await sql<{ id: string }[]>`
			INSERT INTO workspaces (name, settings, created_by)
			VALUES (
				${name},
				${sql.json({
					statuses: {
						bet: ['signal', 'qualified', 'define', 'active', 'succeeded'],
						company: ['identified', 'qualified', 'engaged'],
						commitment: ['holding', 'at-risk', 'breached'],
					},
					display_names: { bet: 'Bet', commitment: 'Commitment' },
					field_definitions: {
						commitment: [{ name: 'floor', type: 'text', required: false }],
					},
				})},
				${actorId}
			)
			RETURNING id
		`
		return { ws, actorId }
	}

	async function settingsOf(wsId: string) {
		const [row] = await sql<{ settings: Record<string, unknown> }[]>`
			SELECT settings FROM workspaces WHERE id = ${wsId}
		`
		return row.settings as {
			statuses: Record<string, string[]>
			display_names: Record<string, string>
			field_definitions: Record<string, unknown[]>
		}
	}

	it('drops qualified from statuses.bet while leaving the CRM company stage intact', async () => {
		const { ws } = await seedLegacyWorkspace('qualified-retire-scoping')

		await replayMigration('0066_drop_qualified_bet_status_and_commitment_type.sql')

		const settings = await settingsOf(ws.id)
		expect(settings.statuses.bet, 'qualified must be gone from bet').toEqual([
			'signal',
			'define',
			'active',
			'succeeded',
		])
		expect(
			settings.statuses.company,
			'company.qualified is a legitimate CRM stage and must survive',
		).toEqual(['identified', 'qualified', 'engaged'])
	})

	it('removes the commitment key from statuses, display_names, and field_definitions', async () => {
		const { ws } = await seedLegacyWorkspace('commitment-retire-settings')

		await replayMigration('0066_drop_qualified_bet_status_and_commitment_type.sql')

		const settings = await settingsOf(ws.id)
		expect(settings.statuses.commitment).toBeUndefined()
		expect(settings.display_names.commitment).toBeUndefined()
		expect(settings.field_definitions.commitment).toBeUndefined()
		expect(settings.display_names.bet, 'sibling keys must be untouched').toBe('Bet')
	})

	it('rehomes bets sitting in qualified to signal and writes an audit event for each', async () => {
		const { ws, actorId } = await seedLegacyWorkspace('qualified-retire-rows')
		const [bet] = await sql<{ id: string }[]>`
			INSERT INTO objects (workspace_id, type, title, status, created_by)
			VALUES (${ws.id}, 'bet', 'Unshaped bet', 'qualified', ${actorId})
			RETURNING id
		`
		// A same-named status on a different type must not be swept up.
		const [company] = await sql<{ id: string }[]>`
			INSERT INTO objects (workspace_id, type, title, status, created_by)
			VALUES (${ws.id}, 'company', 'Acme', 'qualified', ${actorId})
			RETURNING id
		`

		await replayMigration('0066_drop_qualified_bet_status_and_commitment_type.sql')

		const [movedBet] = await sql<{ status: string }[]>`
			SELECT status FROM objects WHERE id = ${bet.id}
		`
		expect(movedBet.status).toBe('signal')

		const [untouchedCompany] = await sql<{ status: string }[]>`
			SELECT status FROM objects WHERE id = ${company.id}
		`
		expect(untouchedCompany.status, 'only type=bet is rehomed').toBe('qualified')

		const [eventCount] = await sql<{ count: number }[]>`
			SELECT count(*)::int AS count FROM events
			WHERE entity_id = ${bet.id} AND entity_type = 'bet' AND action = 'updated'
		`
		expect(eventCount.count, 'every mutation writes an events row').toBe(1)
	})

	it('is idempotent: a second run changes nothing and writes no extra events', async () => {
		const { ws, actorId } = await seedLegacyWorkspace('qualified-retire-idempotent')
		const [bet] = await sql<{ id: string }[]>`
			INSERT INTO objects (workspace_id, type, title, status, created_by)
			VALUES (${ws.id}, 'bet', 'Unshaped bet', 'qualified', ${actorId})
			RETURNING id
		`

		await replayMigration('0066_drop_qualified_bet_status_and_commitment_type.sql')
		const afterFirst = await settingsOf(ws.id)

		await replayMigration('0066_drop_qualified_bet_status_and_commitment_type.sql')
		const afterSecond = await settingsOf(ws.id)

		expect(afterSecond).toEqual(afterFirst)

		const [eventCount] = await sql<{ count: number }[]>`
			SELECT count(*)::int AS count FROM events
			WHERE entity_id = ${bet.id} AND entity_type = 'bet' AND action = 'updated'
		`
		expect(eventCount.count, 'rerun must not re-log — the WHERE clause excludes signal rows').toBe(
			1,
		)
	})
})

// 0183 adds the plain company status `advertising_protected` to every stored company list, so
// update_objects and PATCH /api/objects/:id accept it on workspaces created before the default
// changed.
describe('0183 — company status advertising_protected', () => {
	async function seedWorkspace(name: string, statuses: Record<string, string[]>) {
		const [ws] = await sql<{ id: string }[]>`
			INSERT INTO workspaces (name, settings, created_by)
			VALUES (${name}, ${sql.json({ statuses })}, ${getTestActorId()})
			RETURNING id
		`
		return ws.id
	}

	async function companyStatuses(wsId: string) {
		const [row] = await sql<{ settings: { statuses: Record<string, string[]> } }[]>`
			SELECT settings FROM workspaces WHERE id = ${wsId}
		`
		return row.settings.statuses.company
	}

	it('appends the status once, leaves other types alone and is safe to rerun', async () => {
		const wsId = await seedWorkspace('company-status-0183', {
			company: ['prospect', 'icp_match', 'engaged', 'customer', 'churned', 'not_a_fit'],
			contact: ['new_lead', 'converted'],
		})

		await replayMigration('0183_company_status_advertising_protected.sql')
		await replayMigration('0183_company_status_advertising_protected.sql')

		expect(await companyStatuses(wsId)).toEqual([
			'prospect',
			'icp_match',
			'engaged',
			'customer',
			'churned',
			'not_a_fit',
			'advertising_protected',
		])
		const [row] = await sql<{ settings: { statuses: Record<string, string[]> } }[]>`
			SELECT settings FROM workspaces WHERE id = ${wsId}
		`
		expect(row.settings.statuses.contact, 'other types must be untouched').toEqual([
			'new_lead',
			'converted',
		])
	})

	it('skips a workspace with no stored company list', async () => {
		const wsId = await seedWorkspace('no-company-list-0183', { contact: ['new_lead'] })

		await replayMigration('0183_company_status_advertising_protected.sql')

		expect(await companyStatuses(wsId)).toBeUndefined()
	})
})

// 0186 moves Skjald outcome meetings saved as the invalid `done` to `happened`.
// Only outcome saves write `started_at`, so that key is what separates them from
// the transcription.completed meetings, which still write `done`.
describe('0186 — Skjald outcome meetings done to happened', () => {
	async function seedMeeting(
		workspaceName: string,
		status: string,
		metadata: Record<string, string>,
	) {
		const actorId = getTestActorId()
		const [ws] = await sql<{ id: string }[]>`
			INSERT INTO workspaces (name, created_by) VALUES (${workspaceName}, ${actorId})
			RETURNING id
		`
		const [meeting] = await sql<{ id: string }[]>`
			INSERT INTO objects (workspace_id, type, title, status, metadata, created_by)
			VALUES (${ws.id}, 'meeting', 'Customer call', ${status}, ${sql.json(metadata)}, ${actorId})
			RETURNING id
		`
		return meeting.id
	}

	async function statusOf(id: string) {
		const [row] = await sql<{ status: string }[]>`SELECT status FROM objects WHERE id = ${id}`
		return row.status
	}

	it('moves a Skjald outcome meeting saved as done to happened', async () => {
		const id = await seedMeeting('skjald-outcome-done', 'done', {
			source: 'skjald',
			external_id: 'a',
			started_at: '2026-10-07T09:00:00Z',
		})

		await replayMigration('0186_skjald_outcome_meetings_done_to_happened.sql')

		expect(await statusOf(id)).toBe('happened')
	})

	it('leaves transcription.completed meetings, other sources and other statuses alone', async () => {
		const v1 = await seedMeeting('skjald-v1-done', 'done', { source: 'skjald', external_id: 'b' })
		const otherSource = await seedMeeting('other-source-done', 'done', {
			source: 'fireflies',
			external_id: 'c',
			started_at: '2026-10-07T09:00:00Z',
		})
		const processed = await seedMeeting('skjald-processed', 'processed', {
			source: 'skjald',
			external_id: 'd',
			started_at: '2026-10-07T09:00:00Z',
		})

		await replayMigration('0186_skjald_outcome_meetings_done_to_happened.sql')

		expect(await statusOf(v1), 'v1 meeting has no started_at and stays done').toBe('done')
		expect(await statusOf(otherSource), 'non-Skjald meeting stays done').toBe('done')
		expect(await statusOf(processed), 'only done rows move').toBe('processed')
	})

	it('is idempotent: a second run flips nothing and leaves updated_at alone', async () => {
		const id = await seedMeeting('skjald-outcome-idempotent', 'done', {
			source: 'skjald',
			external_id: 'e',
			started_at: '2026-10-07T09:00:00Z',
		})

		await replayMigration('0186_skjald_outcome_meetings_done_to_happened.sql')
		const [first] = await sql<{ status: string; updated_at: Date }[]>`
			SELECT status, updated_at FROM objects WHERE id = ${id}
		`
		expect(first.status).toBe('happened')

		await replayMigration('0186_skjald_outcome_meetings_done_to_happened.sql')
		const [second] = await sql<{ status: string; updated_at: Date }[]>`
			SELECT status, updated_at FROM objects WHERE id = ${id}
		`
		expect(second.status).toBe('happened')
		expect(second.updated_at.getTime()).toBe(first.updated_at.getTime())
	})
})

// 0188 moves Teams transcript-sync meetings saved as the invalid `done` to `happened`.
describe('0188 — Teams meetings done to happened', () => {
	async function seedMeeting(workspaceName: string, status: string, source: string) {
		const actorId = getTestActorId()
		const [ws] = await sql<{ id: string }[]>`
			INSERT INTO workspaces (name, created_by) VALUES (${workspaceName}, ${actorId})
			RETURNING id
		`
		const [meeting] = await sql<{ id: string }[]>`
			INSERT INTO objects (workspace_id, type, title, status, metadata, created_by)
			VALUES (${ws.id}, 'meeting', 'Weekly sync', ${status}, ${sql.json({ source, external_id: workspaceName })}, ${actorId})
			RETURNING id
		`
		return meeting.id
	}

	async function statusOf(id: string) {
		const [row] = await sql<{ status: string }[]>`SELECT status FROM objects WHERE id = ${id}`
		return row.status
	}

	it('moves a Teams meeting saved as done to happened', async () => {
		const id = await seedMeeting('teams-done', 'done', 'microsoft-teams')

		await replayMigration('0188_teams_meetings_done_to_happened.sql')

		expect(await statusOf(id)).toBe('happened')
	})

	it('leaves other sources and other statuses alone', async () => {
		const skjaldV1 = await seedMeeting('teams-other-skjald', 'done', 'skjald')
		const fireflies = await seedMeeting('teams-other-fireflies', 'done', 'fireflies')
		const processed = await seedMeeting('teams-processed', 'processed', 'microsoft-teams')

		await replayMigration('0188_teams_meetings_done_to_happened.sql')

		expect(await statusOf(skjaldV1), 'Skjald meeting stays done').toBe('done')
		expect(await statusOf(fireflies), 'other source stays done').toBe('done')
		expect(await statusOf(processed), 'only done rows move').toBe('processed')
	})

	it('is idempotent: a second run flips nothing and leaves updated_at alone', async () => {
		const id = await seedMeeting('teams-idempotent', 'done', 'microsoft-teams')

		await replayMigration('0188_teams_meetings_done_to_happened.sql')
		const [first] = await sql<{ status: string; updated_at: Date }[]>`
			SELECT status, updated_at FROM objects WHERE id = ${id}
		`
		expect(first.status).toBe('happened')

		await replayMigration('0188_teams_meetings_done_to_happened.sql')
		const [second] = await sql<{ status: string; updated_at: Date }[]>`
			SELECT status, updated_at FROM objects WHERE id = ${id}
		`
		expect(second.status).toBe('happened')
		expect(second.updated_at.getTime()).toBe(first.updated_at.getTime())
	})
})

// 0187 adds the partial index GET /api/for-you reads through. The route's filter must be one the
// index predicate covers, or the planner ignores the index and the migration does nothing.
describe('0187 — notifications For You partial index', () => {
	it('is built, valid and keyed on the actor and workspace', async () => {
		await replayMigration('0187_notifications_for_you_idx.sql')

		const [row] = await sql<{ indisvalid: boolean }[]>`
			SELECT i.indisvalid FROM pg_index i
			JOIN pg_class c ON c.oid = i.indexrelid
			WHERE c.relname = 'notifications_for_you_idx'
		`
		expect(row?.indisvalid).toBe(true)
		expect(await getIndexColumns('notifications_for_you_idx')).toEqual([
			'target_actor_id',
			'workspace_id',
		])
	})

	it('is idempotent: a second run succeeds', async () => {
		await replayMigration('0187_notifications_for_you_idx.sql')
		await expect(replayMigration('0187_notifications_for_you_idx.sql')).resolves.toBeUndefined()
	})

	it('is the index the For You read plans with', async () => {
		await replayMigration('0187_notifications_for_you_idx.sql')
		const actorId = getTestActorId()
		const wsId = '33333333-3333-3333-3333-333333333333'

		// The same filter loadVisibleForYou sends, with the older actor index out of the way inside
		// a transaction that is rolled back, so the plan can only differ by the new index.
		const plan = await sql
			.begin(async (tx) => {
				await tx.unsafe('DROP INDEX notifications_target_actor_idx')
				await tx.unsafe('SET LOCAL enable_seqscan = off')
				const rows = await tx.unsafe(
					`EXPLAIN SELECT * FROM notifications
					 WHERE workspace_id = $1 AND target_actor_id = $2 AND type = $3
					   AND status IN ($4, $5) AND metadata->>'kind' = $6`,
					[wsId, actorId, 'needs_input', 'pending', 'seen', 'for_you'],
				)
				throw Object.assign(new Error('rollback'), {
					plan: rows.map((r) => r['QUERY PLAN']).join('\n'),
				})
			})
			.catch((e: Error & { plan?: string }) => {
				if (e.plan === undefined) throw e
				return e.plan
			})

		expect(plan).toContain('notifications_for_you_idx')
	})
})
