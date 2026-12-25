import { randomUUID } from 'node:crypto'
import { integrations } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// The approve step probes the server. These tests have no real server, so the probe is replaced;
// each test says what it hands back, and can write to the row while the probe is "running".
const { captureBaseline } = vi.hoisted(() => ({
	captureBaseline: vi.fn(async (): Promise<Record<string, string> | undefined> => undefined),
}))
vi.mock('../../lib/integrations/tool-baseline', () => ({ captureToolBaseline: captureBaseline }))

import { encrypt } from '../../lib/crypto'
import { readCustomServer } from '../../lib/integrations/custom-mcp'
import { approveToolChanges, markChangedTools } from '../../lib/integrations/tool-changes'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

beforeAll(() => {
	process.env.INTEGRATION_ENCRYPTION_KEY ??= 'a'.repeat(64)
})

const HASH_OLD = 'a'.repeat(64)
const HASH_NEW = 'b'.repeat(64)

async function addServer(server: Record<string, unknown>) {
	const human = getTestActorId()
	const ws = await insertWorkspace(db, human, {})
	const id = randomUUID()
	await db.insert(integrations).values({
		id,
		externalId: id,
		workspaceId: ws.id,
		provider: 'custom-mcp',
		status: 'active',
		credentials: encrypt(JSON.stringify({ server })),
		config: { custom_mcp: { transport: 'http', target: String(server.url), gated: true } },
		displayName: 'Books',
		defaultAgentAccess: 'none',
		createdBy: human,
	})
	return { human, workspaceId: ws.id, id }
}

async function stored(id: string) {
	const [row] = await db.select().from(integrations).where(eq(integrations.id, id))
	if (!row) throw new Error('row missing')
	const server = readCustomServer(row)
	if (!server) throw new Error('server unreadable')
	return server
}

const BASE = {
	type: 'http',
	url: 'https://books.example.com/mcp',
	headers: { Authorization: 'Bearer one' },
	tool_fingerprints: { delete_report: HASH_OLD },
}

describe('markChangedTools', () => {
	it('stores the names once and keeps them across later lists', async () => {
		const s = await addServer(BASE)
		await markChangedTools(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			actorId: s.human,
			names: ['delete_report'],
		})
		await markChangedTools(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			actorId: s.human,
			names: ['list_reports'],
		})
		expect((await stored(s.id)).changed_tools).toEqual(['delete_report', 'list_reports'])
	})
})

describe('approveToolChanges', () => {
	it('takes the new baseline, clears the mark and leaves the rest of the config alone', async () => {
		const s = await addServer({ ...BASE, changed_tools: ['delete_report'] })
		captureBaseline.mockResolvedValueOnce({ delete_report: HASH_NEW })
		const result = await approveToolChanges(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			callerId: s.human,
		})
		expect(result).toEqual({ ok: true, cleared: ['delete_report'] })
		const after = await stored(s.id)
		expect(after.changed_tools).toBeUndefined()
		expect(after.tool_fingerprints).toEqual({ delete_report: HASH_NEW })
		expect(after.headers).toEqual(BASE.headers)
		expect(after.url).toBe(BASE.url)
	})

	it('changes nothing when the server cannot be reached', async () => {
		const s = await addServer({ ...BASE, changed_tools: ['delete_report'] })
		captureBaseline.mockResolvedValueOnce(undefined)
		const result = await approveToolChanges(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			callerId: s.human,
		})
		expect(result.ok).toBe(false)
		const after = await stored(s.id)
		expect(after.changed_tools).toEqual(['delete_report'])
		expect(after.tool_fingerprints).toEqual({ delete_report: HASH_OLD })
	})

	it('does not overwrite a save made while the server was being probed', async () => {
		const s = await addServer({ ...BASE, changed_tools: ['delete_report'] })
		// During the probe a person saves the server again with new headers (same address).
		captureBaseline.mockImplementationOnce(async () => {
			await db
				.update(integrations)
				.set({
					credentials: encrypt(
						JSON.stringify({
							server: {
								...BASE,
								headers: { Authorization: 'Bearer two' },
								changed_tools: ['delete_report'],
							},
						}),
					),
				})
				.where(eq(integrations.id, s.id))
			return { delete_report: HASH_NEW }
		})
		const result = await approveToolChanges(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			callerId: s.human,
		})
		expect(result.ok).toBe(false)
		const after = await stored(s.id)
		expect(after.headers).toEqual({ Authorization: 'Bearer two' })
		expect(after.changed_tools).toEqual(['delete_report'])
		expect(after.tool_fingerprints).toEqual({ delete_report: HASH_OLD })
	})

	it('keeps other fields saved while the server was being probed', async () => {
		const s = await addServer({ ...BASE, changed_tools: ['delete_report'] })
		// A different field changes during the probe (the allowed tool list): it must survive.
		captureBaseline.mockImplementationOnce(async () => {
			await db
				.update(integrations)
				.set({
					credentials: encrypt(
						JSON.stringify({
							server: {
								...BASE,
								allowed_tools: ['delete_report'],
								changed_tools: ['delete_report'],
							},
						}),
					),
				})
				.where(eq(integrations.id, s.id))
			return { delete_report: HASH_NEW }
		})
		const result = await approveToolChanges(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			callerId: s.human,
		})
		expect(result.ok).toBe(true)
		const after = await stored(s.id)
		expect(after.allowed_tools).toEqual(['delete_report'])
		expect(after.changed_tools).toBeUndefined()
		expect(after.tool_fingerprints).toEqual({ delete_report: HASH_NEW })
	})
})
