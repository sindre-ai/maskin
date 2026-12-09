import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitStatements } from '@maskin/db/migrate-utils'
import { integrations } from '@maskin/db/schema'
import { describe, expect, it } from 'vitest'
import { insertActor, insertWorkspace } from '../factories'
import { db, getTestActorId, sql } from './global-setup'

const here = dirname(fileURLToPath(import.meta.url))
const drizzleDir = join(here, '..', '..', '..', '..', '..', 'packages', 'db', 'drizzle')

async function runSqlFile(relativePath: string) {
	const content = readFileSync(join(drizzleDir, relativePath), 'utf-8')
	await sql.begin(async (tx) => {
		for (const statement of splitStatements(content)) await tx.unsafe(statement)
	})
}

const UP = '0181_dinero_draft_level.sql'
const DOWN = 'down/0181_dinero_draft_level_down.sql'

async function connect(
	workspaceId: string,
	provider: string,
	over: Partial<typeof integrations.$inferInsert> = {},
) {
	const [row] = await db
		.insert(integrations)
		.values({
			workspaceId,
			provider,
			status: 'active',
			credentials: 'x',
			// One connection per workspace and provider unless the account differs.
			externalId: randomUUID(),
			createdBy: getTestActorId(),
			...over,
		})
		.returning()
	if (!row) throw new Error('seed failed')
	return row
}

async function grant(workspaceId: string, integrationId: string, actorId: string, access: string) {
	await sql`INSERT INTO agent_grants (workspace_id, integration_id, actor_id, access)
		VALUES (${workspaceId}, ${integrationId}, ${actorId}, ${access})`
}

const accessOf = async (integrationId: string, actorId: string) =>
	(
		await sql<{ access: string }[]>`
			SELECT access FROM agent_grants WHERE integration_id = ${integrationId} AND actor_id = ${actorId}`
	)[0]?.access

const defaultOf = async (integrationId: string) =>
	(
		await sql<{ default_agent_access: string }[]>`
			SELECT default_agent_access FROM integrations WHERE id = ${integrationId}`
	)[0]?.default_agent_access

describe('migration 0181_dinero_draft_level (Integration)', () => {
	it('puts a Dinero agent that was read_write with booking off on draft, and cannot reach Full by accident', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const cfo = await insertActor(db, { type: 'agent' })
		const reader = await insertActor(db, { type: 'agent' })
		const noSwitch = await connect(ws.id, 'dinero')
		const switchedOff = await connect(ws.id, 'dinero', { config: { dinero_booking: false } })
		const oddSwitch = await connect(ws.id, 'dinero', {
			config: { dinero_booking: 'true' },
			defaultAgentAccess: 'read_write',
		})
		for (const i of [noSwitch, switchedOff, oddSwitch])
			await grant(ws.id, i.id, cfo.id, 'read_write')
		await grant(ws.id, noSwitch.id, reader.id, 'read')

		await runSqlFile(UP)

		expect(await accessOf(noSwitch.id, cfo.id)).toBe('draft')
		expect(await accessOf(switchedOff.id, cfo.id)).toBe('draft')
		// Only a real true counts as booking on.
		expect(await accessOf(oddSwitch.id, cfo.id)).toBe('draft')
		expect(await defaultOf(oddSwitch.id)).toBe('draft')
		expect(await accessOf(noSwitch.id, reader.id)).toBe('read')
	})

	it('keeps Full where booking was switched on, and leaves other providers and levels alone', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const booker = await insertActor(db, { type: 'agent' })
		const gmailAgent = await insertActor(db, { type: 'agent' })
		const on = await connect(ws.id, 'dinero', {
			config: { dinero_booking: true },
			defaultAgentAccess: 'read_write',
		})
		const readDefault = await connect(ws.id, 'dinero', { defaultAgentAccess: 'read' })
		const gmail = await connect(ws.id, 'gmail', { defaultAgentAccess: 'read_write' })
		await grant(ws.id, on.id, booker.id, 'read_write')
		await grant(ws.id, gmail.id, gmailAgent.id, 'read_write')

		await runSqlFile(UP)

		expect(await accessOf(on.id, booker.id)).toBe('read_write')
		expect(await defaultOf(on.id)).toBe('read_write')
		expect(await defaultOf(readDefault.id)).toBe('read')
		expect(await accessOf(gmail.id, gmailAgent.id)).toBe('read_write')
		expect(await defaultOf(gmail.id)).toBe('read_write')
	})

	it('rolls back to read_write only where booking was off, else read, so no Draft agent starts booking', async () => {
		const ws = await insertWorkspace(db, getTestActorId())
		const a = await insertActor(db, { type: 'agent' })
		const b = await insertActor(db, { type: 'agent' })
		const off = await connect(ws.id, 'dinero', { defaultAgentAccess: 'read' })
		const on = await connect(ws.id, 'dinero', { config: { dinero_booking: true } })
		await grant(ws.id, off.id, a.id, 'draft')
		await grant(ws.id, on.id, b.id, 'draft')
		await sql`UPDATE integrations SET default_agent_access = 'draft' WHERE id IN (${off.id}, ${on.id})`

		await runSqlFile(DOWN)

		expect(await accessOf(off.id, a.id)).toBe('read_write')
		expect(await defaultOf(off.id)).toBe('read_write')
		expect(await accessOf(on.id, b.id)).toBe('read')
		expect(await defaultOf(on.id)).toBe('read')
	})
})
