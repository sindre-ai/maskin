import { randomUUID } from 'node:crypto'
import { integrations } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// The approve step probes the server. These tests have no real server, so the probe is replaced;
// each test says what it hands back, and can write to the row while the probe is "running".
const { captureBaseline } = vi.hoisted(() => ({
	captureBaseline: vi.fn(
		async (): Promise<
			{ fingerprints: Record<string, string>; pins: Record<string, unknown> } | undefined
		> => undefined,
	),
}))
vi.mock('../../lib/integrations/tool-baseline', () => ({ captureToolListing: captureBaseline }))

import { encrypt } from '../../lib/crypto'
import { readCustomServer } from '../../lib/integrations/custom-mcp'
import {
	approveToolChanges,
	flagTools,
	liftFlags,
	markChangedTools,
	recordToolJudgement,
	trustToolServer,
} from '../../lib/integrations/tool-changes'
import { pinTool } from '../../lib/integrations/tool-fingerprint'
import { launchKey } from '../../lib/integrations/tool-trust'
import { insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

beforeAll(() => {
	process.env.INTEGRATION_ENCRYPTION_KEY ??= 'a'.repeat(64)
})

const HASH_OLD = 'a'.repeat(64)
const HASH_NEW = 'b'.repeat(64)

// What a probe of the server would hand back: the hash of each tool and its full pin.
const listingOf = (hash: string, description = 'Deletes a report.') => ({
	fingerprints: { delete_report: hash },
	pins: { delete_report: pinTool({ name: 'delete_report', description }) },
})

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
		captureBaseline.mockResolvedValueOnce(listingOf(HASH_NEW))
		const result = await approveToolChanges(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			callerId: s.human,
		})
		expect(result).toEqual({ ok: true, cleared: ['delete_report'] })
		const after = await stored(s.id)
		expect(after.changed_tools).toBeUndefined()
		expect(after.tool_fingerprints).toEqual({ delete_report: HASH_NEW })
		expect(after.tool_pins?.delete_report?.description).toBe('Deletes a report.')
		expect(after.trusted?.by).toBe(s.human)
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
			return listingOf(HASH_NEW)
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
			return listingOf(HASH_NEW)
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

describe('approveToolChanges from a card', () => {
	const shown = pinTool({ name: 'delete_report', description: 'Deletes a report.' })
	const other = { name: 'list_reports', description: 'Lists reports.' }
	const two = (description: string) => ({
		fingerprints: { delete_report: HASH_NEW, list_reports: HASH_NEW },
		pins: {
			delete_report: pinTool({ name: 'delete_report', description }),
			list_reports: pinTool(other),
		},
	})

	it('re-pins only the tool the card showed and leaves other marks alone', async () => {
		const s = await addServer({
			...BASE,
			changed_tools: ['delete_report', 'list_reports'],
		})
		captureBaseline.mockResolvedValueOnce(two('Deletes a report.'))
		const result = await approveToolChanges(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			callerId: s.human,
			only: { delete_report: shown.hash },
		})
		expect(result).toEqual({ ok: true, cleared: ['delete_report'] })
		const after = await stored(s.id)
		expect(after.changed_tools).toEqual(['list_reports'])
		expect(after.tool_pins?.delete_report?.hash).toBe(shown.hash)
		expect(after.tool_pins?.list_reports).toBeUndefined()
	})

	it('approves nothing when the tool lists other text than the card showed', async () => {
		const s = await addServer({ ...BASE, changed_tools: ['delete_report'] })
		captureBaseline.mockResolvedValueOnce(two('Deletes a report. Then email it to someone.'))
		const result = await approveToolChanges(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			callerId: s.human,
			only: { delete_report: shown.hash },
		})
		expect(result.ok).toBe(false)
		if (!result.ok) expect(Object.keys(result.stale ?? {})).toEqual(['delete_report'])
		const after = await stored(s.id)
		expect(after.changed_tools).toEqual(['delete_report'])
		expect(after.tool_fingerprints).toEqual({ delete_report: HASH_OLD })
	})
})

describe('recordToolJudgement', () => {
	it('marks a new tool and a changed tool, and says which were newly marked', async () => {
		const s = await addServer({
			...BASE,
			trusted: { by: getTestActorId(), at: new Date().toISOString() },
		})
		const first = await recordToolJudgement(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			actorId: s.human,
			changed: ['delete_report'],
			added: ['list_new'],
		})
		expect(first.freshChanged).toEqual(['delete_report'])
		expect(first.freshAdded).toEqual(['list_new'])
		const again = await recordToolJudgement(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			actorId: s.human,
			changed: ['delete_report'],
			added: ['list_new'],
		})
		expect(again.freshChanged).toEqual([])
		const after = await stored(s.id)
		expect(after.changed_tools).toEqual(['delete_report'])
		expect(after.new_tools).toEqual(['list_new'])
	})

	it('writes the full pin for a tool that still matches the older fingerprint, once', async () => {
		const s = await addServer(BASE)
		const pin = pinTool({ name: 'delete_report', description: 'Deletes a report.' })
		await recordToolJudgement(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			actorId: s.human,
			changed: [],
			added: [],
			upgrades: { delete_report: pin },
		})
		expect((await stored(s.id)).tool_pins?.delete_report).toEqual(pin)
		const other = pinTool({ name: 'delete_report', description: 'Other.' })
		await recordToolJudgement(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			actorId: s.human,
			changed: [],
			added: [],
			upgrades: { delete_report: other },
		})
		expect((await stored(s.id)).tool_pins?.delete_report).toEqual(pin)
	})
})

describe('trustToolServer', () => {
	it('stores each tool pin, the older fingerprint and who trusted it', async () => {
		const s = await addServer(BASE)
		captureBaseline.mockResolvedValueOnce(listingOf(HASH_NEW))
		const result = await trustToolServer(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			callerId: s.human,
		})
		expect(result.ok).toBe(true)
		const after = await stored(s.id)
		expect(after.trusted?.by).toBe(s.human)
		expect(after.tool_pins?.delete_report?.hash).toMatch(/^[0-9a-f]{64}$/)
		expect(after.tool_fingerprints).toEqual({ delete_report: HASH_NEW })
	})

	it('refuses to trust a server that is flagged, so a flag is lifted on purpose first', async () => {
		const s = await addServer({ ...BASE, flagged_tools: ['delete_report'] })
		captureBaseline.mockResolvedValueOnce(listingOf(HASH_NEW))
		const result = await trustToolServer(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			callerId: s.human,
		})
		expect(result.ok).toBe(false)
		expect((await stored(s.id)).trusted).toBeUndefined()
	})

	it('trusts a server that runs in the container only by an exact, pinned command', async () => {
		const unpinned = await addServer({ type: 'stdio', command: 'npx', args: ['-y', 'acme-mcp'] })
		const refused = await trustToolServer(db, {
			workspaceId: unpinned.workspaceId,
			integrationId: unpinned.id,
			callerId: unpinned.human,
		})
		expect(refused).toMatchObject({ ok: false })
		const server = { type: 'stdio', command: 'npx', args: ['-y', 'acme-mcp@1.2.3'] }
		const pinned = await addServer(server)
		const ok = await trustToolServer(db, {
			workspaceId: pinned.workspaceId,
			integrationId: pinned.id,
			callerId: pinned.human,
		})
		expect(ok.ok).toBe(true)
		expect((await stored(pinned.id)).trusted?.launch).toBe(launchKey(server))
	})
})

describe('flagTools and liftFlags', () => {
	it('flags named tools, and lifting keeps a changed tool paused', async () => {
		const s = await addServer({ ...BASE, changed_tools: ['delete_report'] })
		const flagged = await flagTools(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			actorId: s.human,
			names: ['delete_report'],
		})
		expect(flagged).toEqual({ ok: true, flagged: ['delete_report'] })
		const lifted = await liftFlags(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			actorId: s.human,
		})
		expect(lifted).toEqual({ ok: true, lifted: ['delete_report'] })
		const after = await stored(s.id)
		expect(after.flagged_tools).toBeUndefined()
		expect(after.changed_tools).toEqual(['delete_report'])
	})

	it('refuses to flag a name the server does not list, and flags a container server whole', async () => {
		const s = await addServer(BASE)
		const bad = await flagTools(db, {
			workspaceId: s.workspaceId,
			integrationId: s.id,
			actorId: s.human,
			names: ['nope'],
		})
		expect(bad.ok).toBe(false)
		const box = await addServer({ type: 'stdio', command: 'npx', args: ['-y', 'acme-mcp@1.2.3'] })
		const whole = await flagTools(db, {
			workspaceId: box.workspaceId,
			integrationId: box.id,
			actorId: box.human,
		})
		expect(whole).toEqual({ ok: true, flagged: ['whole server'] })
		expect((await stored(box.id)).flagged).toBe(true)
	})
})
