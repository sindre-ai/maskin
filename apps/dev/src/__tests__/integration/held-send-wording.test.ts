import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { heldSends, workspaceMembers } from '@maskin/db/schema'
import { HOLD_UNTIL_DIGEST_SECONDS } from '@maskin/shared'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: capturePosthogEventMock }))

import { buildAutoActionDigest, markDigestOpened } from '../../lib/held-sends/digest'
import { releaseDueSends } from '../../lib/held-sends/release'
import { holdAllowedSend } from '../../lib/held-sends/window'
import { setMandateRow } from '../../lib/mandates/rows'
import { buildObjectPreview } from '../../lib/object-preview'
import { insertActor, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { default: heldSendsRoutes, objectHeldSendsRoutes } = await import('../../routes/held-sends')

/**
 * Say plainly when a held action goes out: the wording on the API and the digest, the hold until
 * the next digest a row can choose, and the digest-opened signal on the record.
 */

async function setup(holdUntilDigest: boolean) {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const agent = await insertActor(db, { type: 'agent', name: 'Writer' })
	await db
		.insert(workspaceMembers)
		.values({ workspaceId: workspace.id, actorId: agent.id, role: 'member' })
	const draft = await insertObject(db, workspace.id, agent.id, {
		type: 'task',
		status: 'todo',
		content: 'Hi Ada,\n\nThursday works.',
		metadata: { kind: 'email', to: 'Ada Lovelace <ada@example.com>', subject: 'Thursday' },
	})
	if (!draft) throw new Error('draft was not inserted')
	const rowId = await setMandateRow(db, {
		workspaceId: workspace.id,
		actorId: human,
		agentId: agent.id,
		kind: 'email',
		audience: 'existing_thread',
		initiator: null,
		tier: 'do_and_tell',
		holdUntilDigest,
	})
	const preview = buildObjectPreview(draft)
	if (!preview) throw new Error('no preview')
	const holdOn = (objectId: string, contentHash: string) =>
		holdAllowedSend(db, {
			workspaceId: workspace.id,
			agentId: agent.id,
			kind: 'email',
			objectType: 'task',
			hold: {
				mandateId: rowId,
				grantId: rowId,
				tier: 'do_and_tell',
				audience: 'existing_thread',
				initiator: 'person',
				objectId,
				contentHash,
				authorActorId: agent.id,
			},
		})
	const hold = () => holdOn(draft.id, preview.content_hash)
	// Holding the same text twice returns the first hold, so a second waiting row needs its own draft.
	const holdAnother = async () => {
		const other = await insertObject(db, workspace.id, agent.id, {
			type: 'task',
			status: 'todo',
			content: `Hi Grace,\n\nFriday works. ${crypto.randomUUID()}`,
			metadata: { kind: 'email', to: 'Grace Hopper <grace@example.com>', subject: 'Friday' },
		})
		if (!other) throw new Error('second draft was not inserted')
		const otherPreview = buildObjectPreview(other)
		if (!otherPreview) throw new Error('no preview')
		return holdOn(other.id, otherPreview.content_hash)
	}
	return { human, workspace, agent, draft, rowId, hold, holdAnother }
}

function appFor(actorId: string) {
	const app = new OpenAPIHono<{ Variables: { db: Database; actorId: string } }>()
	app.use('*', async (c, next) => {
		c.set('db', db)
		c.set('actorId', actorId)
		await next()
	})
	app.route('/api/objects', objectHeldSendsRoutes as never)
	app.route('/api/held-sends', heldSendsRoutes as never)
	return app
}

type Listed = {
	held_sends: {
		status: string
		status_line: string
		actions: { cancel: boolean; mark_wrong: boolean }
		released_at: string | null
		hold_until_digest: boolean
	}[]
}

describe('the hold a row asks for', () => {
	it('keeps the 15 minute window when the row does not hold until the digest', async () => {
		const s = await setup(false)
		const held = await s.hold()
		expect(held.windowSeconds).toBe(900)
		expect(held.holdUntilDigest).toBe(false)
	})

	it('holds for up to 24 hours when the row says so, and the record says it was a digest hold', async () => {
		const s = await setup(true)
		const held = await s.hold()
		expect(held.windowSeconds).toBe(HOLD_UNTIL_DIGEST_SECONDS)
		expect(held.holdUntilDigest).toBe(true)
		const hours = (held.releaseAt.getTime() - Date.now()) / 3_600_000
		expect(hours).toBeGreaterThan(23.9)
		expect(hours).toBeLessThanOrEqual(24)
	})
})

describe('what the API says about a held action', () => {
	it('says Waiting with Cancel while it waits, then Sent with Mark wrong, never Cancel', async () => {
		const s = await setup(false)
		const held = await s.hold()
		const app = appFor(s.human)

		const waiting = (await (
			await app.request(`/api/objects/${s.draft.id}/held-sends`)
		).json()) as Listed
		expect(waiting.held_sends[0]?.status_line).toMatch(/^Waiting, cancel until \d\d:\d\d$/)
		expect(waiting.held_sends[0]?.actions).toEqual({ cancel: true, mark_wrong: false })
		expect(waiting.held_sends[0]?.released_at).toBeNull()

		await db
			.update(heldSends)
			.set({
				status: 'released',
				settledAt: new Date(),
				releaseAt: sql`now() - interval '1 minute'`,
			})
			.where(eq(heldSends.id, held.id))
		const sent = (await (
			await app.request(`/api/objects/${s.draft.id}/held-sends`)
		).json()) as Listed
		expect(sent.held_sends[0]?.status_line).toMatch(/^Sent \d\d:\d\d$/)
		expect(sent.held_sends[0]?.actions).toEqual({ cancel: false, mark_wrong: true })
		expect(sent.held_sends[0]?.released_at).not.toBeNull()
	})

	it('carries the same sentence on the digest line, with the release time', async () => {
		const s = await setup(false)
		const held = await s.hold()
		await db
			.update(heldSends)
			.set({ releaseAt: sql`now() - interval '1 second'` })
			.where(eq(heldSends.id, held.id))
		// No sender is registered for the kind, so the sweep sends it back to Ask: the digest must not
		// claim it went out.
		await releaseDueSends(db)
		const [forced] = await db.select().from(heldSends).where(eq(heldSends.id, held.id))
		const digest = await buildAutoActionDigest(db, { workspaceId: s.workspace.id })
		const line = digest.back_to_ask[0]
		expect(line?.status_line).toBe('Not sent, back to a person')
		expect(line?.actions).toEqual({ cancel: false, mark_wrong: false })
		// The line carries the release time on the record now (moved to the past above), not the
		// one the hold started with.
		expect(line?.release_at).toBe(forced?.releaseAt.toISOString())
	})
})

describe('the workspace list of held actions', () => {
	type WorkspaceListed = {
		held_sends: (Listed['held_sends'][number] & { agent_name: string | null; id: string })[]
	}
	const listFor = async (app: ReturnType<typeof appFor>, workspaceId: string) =>
		(await (
			await app.request('/api/held-sends', { headers: { 'X-Workspace-Id': workspaceId } })
		).json()) as WorkspaceListed

	it('lists a waiting action with Cancel, then the sent one with Mark wrong, with the agent name', async () => {
		const s = await setup(false)
		const held = await s.hold()
		const app = appFor(s.human)

		const waiting = await listFor(app, s.workspace.id)
		expect(waiting.held_sends).toHaveLength(1)
		expect(waiting.held_sends[0]?.agent_name).toBe('Writer')
		expect(waiting.held_sends[0]?.status_line).toMatch(/^Waiting, cancel until \d\d:\d\d$/)
		expect(waiting.held_sends[0]?.actions).toEqual({ cancel: true, mark_wrong: false })

		await db
			.update(heldSends)
			.set({ status: 'released', settledAt: new Date() })
			.where(eq(heldSends.id, held.id))
		const sent = await listFor(app, s.workspace.id)
		expect(sent.held_sends[0]?.status_line).toMatch(/^Sent \d\d:\d\d$/)
		expect(sent.held_sends[0]?.actions).toEqual({ cancel: false, mark_wrong: true })
	})

	it('keeps a send that went out a day ago, and drops one older than 7 days', async () => {
		const s = await setup(false)
		const recent = await s.hold()
		const old = await s.holdAnother()
		await db
			.update(heldSends)
			.set({ status: 'released', settledAt: sql`now() - interval '25 hours'` })
			.where(eq(heldSends.id, recent.id))
		await db
			.update(heldSends)
			.set({ status: 'released', settledAt: sql`now() - interval '8 days'` })
			.where(eq(heldSends.id, old.id))
		const app = appFor(s.human)
		expect((await listFor(app, s.workspace.id)).held_sends.map((r) => r.id)).toEqual([recent.id])
	})

	it('lists a cancelled action from the last 7 days with no buttons, and drops an older one', async () => {
		const s = await setup(false)
		const fresh = await s.hold()
		const stale = await s.holdAnother()
		await db
			.update(heldSends)
			.set({ status: 'cancelled', settledAt: sql`now() - interval '2 hours'` })
			.where(eq(heldSends.id, fresh.id))
		await db
			.update(heldSends)
			.set({ status: 'cancelled', settledAt: sql`now() - interval '8 days'` })
			.where(eq(heldSends.id, stale.id))
		const app = appFor(s.human)
		const listed = await listFor(app, s.workspace.id)
		expect(listed.held_sends.map((r) => r.id)).toEqual([fresh.id])
		expect(listed.held_sends[0]?.status_line).toMatch(/^Cancelled \d\d:\d\d$/)
		expect(listed.held_sends[0]?.actions).toEqual({ cancel: false, mark_wrong: false })
	})

	it('puts waiting actions before sent ones, and shows nothing of another workspace', async () => {
		const s = await setup(false)
		const first = await s.hold()
		await db
			.update(heldSends)
			.set({ status: 'released', settledAt: new Date() })
			.where(eq(heldSends.id, first.id))
		const second = await s.hold()
		const other = await setup(false)
		await other.hold()
		const app = appFor(s.human)
		const listed = await listFor(app, s.workspace.id)
		expect(listed.held_sends.map((r) => r.id)).toEqual([second.id, first.id])
	})
})

describe('the digest-opened signal', () => {
	it('is written once, on this workspace only', async () => {
		const s = await setup(false)
		const held = await s.hold()
		const other = await insertWorkspace(db, s.human)

		expect(await markDigestOpened(db, { workspaceId: other.id, actionIds: [held.id] })).toBe(0)
		const first = new Date('2026-12-24T08:00:00Z')
		expect(
			await markDigestOpened(db, { workspaceId: s.workspace.id, actionIds: [held.id], at: first }),
		).toBe(1)
		expect(await markDigestOpened(db, { workspaceId: s.workspace.id, actionIds: [held.id] })).toBe(
			0,
		)
		expect(await markDigestOpened(db, { workspaceId: s.workspace.id, actionIds: [] })).toBe(0)

		const [row] = await db.select().from(heldSends).where(eq(heldSends.id, held.id))
		expect(row?.digestOpenedAt?.toISOString()).toBe(first.toISOString())
	})
})
