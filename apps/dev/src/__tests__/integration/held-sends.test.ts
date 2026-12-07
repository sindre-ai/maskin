import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	checkEvalCases,
	checkResults,
	heldSends,
	mandates,
	objects,
	sendPermissions,
	workspaceMembers,
} from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HeldSendSweeperJob } from '../../jobs/held-send-sweeper'
import { cancelHeldSend, dropRowForActionId, putBackRow } from '../../lib/held-sends/cancel'
import { holdSend } from '../../lib/held-sends/hold'
import {
	type HeldSendSender,
	registerHeldSendSender,
	releaseDueSends,
	unregisterHeldSendSender,
} from '../../lib/held-sends/release'
import { setMandateRow } from '../../lib/mandates/rows'
import { buildObjectPreview } from '../../lib/object-preview'
import { insertActor, insertObject, insertSendMode, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { default: heldSendsRoutes, objectHeldSendsRoutes } = await import('../../routes/held-sends')

/**
 * The undo window, against real Postgres: an allowed send waits for its release time, a cancel
 * before release wins, a deploy during the window loses nothing, release re-checks the rule, and
 * a cancel drops its row one tier once per action id.
 */

afterEach(() => unregisterHeldSendSender('email'))

async function agentIn(workspaceId: string, name: string) {
	const agent = await insertActor(db, { type: 'agent', name })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

async function setup(tier: 'check_then_do' | 'do_and_tell' = 'do_and_tell') {
	const human = getTestActorId()
	const workspace = await insertWorkspace(db, human)
	const author = await agentIn(workspace.id, 'Author')
	const checker = await agentIn(workspace.id, 'Reviewer')
	const draft = await insertObject(db, workspace.id, author.id, {
		type: 'task',
		status: 'todo',
		content: 'Hi Ada,\n\nThursday works.',
		metadata: { kind: 'email', to: 'Ada Lovelace <ada@example.com>', subject: 'Thursday' },
	})
	if (!draft) throw new Error('draft was not inserted')
	await insertSendMode(db, {
		workspaceId: workspace.id,
		agentId: author.id,
		kind: 'email',
		mode: 'always_allow',
	})
	const rowId = await setMandateRow(db, {
		workspaceId: workspace.id,
		actorId: human,
		agentId: author.id,
		kind: 'email',
		audience: 'existing_thread',
		initiator: null,
		tier,
	})
	const preview = buildObjectPreview(draft)
	if (!preview) throw new Error('no preview')
	return { human, workspace, author, checker, draft, rowId, hash: preview.content_hash, tier }
}
type Setup = Awaited<ReturnType<typeof setup>>

const hold = (s: Setup, extra: Partial<Parameters<typeof holdSend>[1]> = {}) =>
	holdSend(db, {
		workspaceId: s.workspace.id,
		agentId: s.author.id,
		kind: 'email',
		objectId: s.draft.id,
		objectType: 'task',
		contentHash: s.hash,
		authorActorId: s.author.id,
		mandateId: s.rowId,
		tier: s.tier,
		audience: 'existing_thread',
		...extra,
	})

/** Moves the release time into the past, as if the window had run out. */
async function windowPasses(id: string) {
	await db
		.update(heldSends)
		.set({ releaseAt: sql`now() - interval '1 second'` })
		.where(eq(heldSends.id, id))
}

const statusOf = async (id: string) =>
	(await db.select().from(heldSends).where(eq(heldSends.id, id)))[0]

const tierOf = async (rowId: string) =>
	(await db.select().from(mandates).where(eq(mandates.id, rowId)))[0]?.tier

function useSender(result: Awaited<ReturnType<HeldSendSender>> = { outcome: 'sent' }) {
	const sender = vi.fn<HeldSendSender>(async () => result)
	registerHeldSendSender('email', sender)
	return sender
}

async function passCheck(s: Setup, hash = s.hash) {
	await db.insert(checkResults).values({
		workspaceId: s.workspace.id,
		objectId: s.draft.id,
		contentHash: hash,
		kind: 'email',
		checkerActorId: s.checker.id,
		authorActorId: s.author.id,
		verdict: 'pass',
		checks: [],
	})
}

describe('the window', () => {
	it('holds an allowed send until its release time, then sends it once', async () => {
		const s = await setup()
		const sender = useSender()
		const held = await hold(s)
		expect(held.status).toBe('held')
		expect(held.windowSeconds).toBe(900)

		// Still inside the window: nothing is due, nothing goes.
		expect(await releaseDueSends(db)).toMatchObject({ released: 0, asked: 0 })
		expect(sender).not.toHaveBeenCalled()
		expect((await statusOf(held.id))?.status).toBe('held')

		await windowPasses(held.id)
		expect(await releaseDueSends(db)).toMatchObject({ released: 1 })
		expect(sender).toHaveBeenCalledTimes(1)
		expect((await statusOf(held.id))?.status).toBe('released')

		// A second sweep finds nothing to do.
		expect(await releaseDueSends(db)).toMatchObject({ released: 0, asked: 0, failed: 0 })
		expect(sender).toHaveBeenCalledTimes(1)
	})

	it('holding the same text twice returns the first hold', async () => {
		const s = await setup()
		const first = await hold(s)
		const second = await hold(s)
		expect(second.id).toBe(first.id)
		const all = await db.select().from(heldSends).where(eq(heldSends.objectId, s.draft.id))
		expect(all).toHaveLength(1)
	})

	it('loses nothing when the server restarts inside the window', async () => {
		const s = await setup()
		const sender = useSender()
		const held = await hold(s)
		// The old server is gone. A new sweeper, with no memory of the hold, takes it when it is due.
		await new HeldSendSweeperJob(db).tick()
		expect(sender).not.toHaveBeenCalled()
		await windowPasses(held.id)
		const counts = await new HeldSendSweeperJob(db).tick()
		expect(counts.released).toBe(1)
		expect(sender).toHaveBeenCalledTimes(1)
	})

	it('never sends twice when two sweeps run at once', async () => {
		const s = await setup()
		const sender = useSender()
		const held = await hold(s)
		await windowPasses(held.id)
		await Promise.all([releaseDueSends(db), releaseDueSends(db), releaseDueSends(db)])
		expect(sender).toHaveBeenCalledTimes(1)
	})
})

describe('cancel', () => {
	it('before release wins: nothing goes, and the row drops one tier in the same step', async () => {
		const s = await setup('check_then_do')
		const sender = useSender()
		const held = await hold(s)
		const out = await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.human,
			reason: 'wrong',
		})
		expect(out).toMatchObject({
			ok: true,
			drop: { result: 'dropped', from: 'check_then_do', to: 'ask' },
		})
		expect(await tierOf(s.rowId)).toBe('ask')
		const [row] = await db.select().from(mandates).where(eq(mandates.id, s.rowId))
		expect(row).toMatchObject({ source: 'system', setBy: null })
		expect(row?.cause).toContain('cancelled')

		await windowPasses(held.id)
		await releaseDueSends(db)
		expect(sender).not.toHaveBeenCalled()
		expect((await statusOf(held.id))?.status).toBe('cancelled')
	})

	it('drops a Do and tell row to Check then do, not further', async () => {
		const s = await setup('do_and_tell')
		const held = await hold(s)
		await cancelHeldSend(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human })
		expect(await tierOf(s.rowId)).toBe('check_then_do')
	})

	it('is too late once the sweep has claimed the send', async () => {
		const s = await setup()
		useSender()
		const held = await hold(s)
		await windowPasses(held.id)
		await releaseDueSends(db)
		const out = await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.human,
		})
		expect(out).toEqual({ ok: false, reason: 'already_released' })
		expect(await tierOf(s.rowId)).toBe('do_and_tell')
	})

	it('either sends or cancels when they race, never both', async () => {
		const s = await setup()
		const sender = useSender()
		const held = await hold(s)
		await windowPasses(held.id)
		const [, cancelled] = await Promise.all([
			releaseDueSends(db),
			cancelHeldSend(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }),
		])
		const final = (await statusOf(held.id))?.status
		if (cancelled.ok) {
			expect(final).toBe('cancelled')
			expect(sender).not.toHaveBeenCalled()
			expect(await tierOf(s.rowId)).toBe('check_then_do')
		} else {
			expect(final).toBe('released')
			expect(sender).toHaveBeenCalledTimes(1)
			expect(await tierOf(s.rowId)).toBe('do_and_tell')
		}
	})

	it('cannot be cancelled twice', async () => {
		const s = await setup()
		const held = await hold(s)
		const args = { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }
		await cancelHeldSend(db, args)
		expect(await cancelHeldSend(db, args)).toEqual({ ok: false, reason: 'already_cancelled' })
		// One drop only: Do and tell went to Check then do and stayed there.
		expect(await tierOf(s.rowId)).toBe('check_then_do')
	})

	it('is refused for an agent, so an agent never cancels its own send', async () => {
		const s = await setup()
		const held = await hold(s)
		const out = await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.author.id,
		})
		expect(out).toEqual({ ok: false, reason: 'not_allowed' })
		expect((await statusOf(held.id))?.status).toBe('held')
	})

	it('adds a case to the eval set, with what the checker said and the reason', async () => {
		const s = await setup('check_then_do')
		await passCheck(s)
		const held = await hold(s)
		const out = await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.human,
			reason: 'wrong',
		})
		expect(out).toMatchObject({ ok: true, evalCase: true })
		const [c] = await db
			.select()
			.from(checkEvalCases)
			.where(eq(checkEvalCases.objectId, s.draft.id))
		expect(c).toMatchObject({
			source: 'cancel',
			kind: 'email',
			personVerdict: 'rejected',
			checkerVerdict: 'pass',
			cancelReason: 'wrong',
			answeredBy: s.human,
			proposedText: 'Hi Ada,\n\nThursday works.',
		})
		// Not a shadow run: the daily cap does not count it.
		expect(c?.judgedAt).toBeNull()
	})

	it('adds a case for a changed mind too, carrying that reason', async () => {
		const s = await setup()
		const held = await hold(s)
		const out = await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.human,
			reason: 'changed_mind',
		})
		expect(out).toMatchObject({ ok: true, evalCase: true })
		const cases = await db
			.select()
			.from(checkEvalCases)
			.where(eq(checkEvalCases.objectId, s.draft.id))
		expect(cases).toHaveLength(1)
		expect(cases[0]).toMatchObject({ source: 'cancel', cancelReason: 'changed_mind' })
		// It still drops the row: any cancel counts.
		expect(await tierOf(s.rowId)).toBe('check_then_do')
	})

	it('keeps a case with no reason, marked as having no check result when none exists', async () => {
		const s = await setup()
		const held = await hold(s)
		await cancelHeldSend(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human })
		const [c] = await db
			.select()
			.from(checkEvalCases)
			.where(eq(checkEvalCases.objectId, s.draft.id))
		expect(c).toMatchObject({
			checkerVerdict: 'unknown',
			unknownReason: 'no_check_result',
			cancelReason: null,
		})
	})
})

describe('one drop per action', () => {
	it('a bounce after a cancel on the same action drops nothing more', async () => {
		const s = await setup('do_and_tell')
		const held = await hold(s)
		await cancelHeldSend(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human })
		expect(await tierOf(s.rowId)).toBe('check_then_do')
		const later = await dropRowForActionId(db, {
			workspaceId: s.workspace.id,
			actionId: held.id,
			cause: 'bounce',
		})
		expect(later).toEqual({ result: 'already_dropped' })
		expect(await tierOf(s.rowId)).toBe('check_then_do')
	})

	it('a complaint after release drops the row once, and a second signal does not', async () => {
		const s = await setup('do_and_tell')
		useSender()
		const held = await hold(s)
		await windowPasses(held.id)
		await releaseDueSends(db)
		const args = { workspaceId: s.workspace.id, actionId: held.id }
		expect(await dropRowForActionId(db, { ...args, cause: 'complaint' })).toMatchObject({
			result: 'dropped',
			from: 'do_and_tell',
			to: 'check_then_do',
		})
		expect(await dropRowForActionId(db, { ...args, cause: 'bounce' })).toEqual({
			result: 'already_dropped',
		})
		expect(await tierOf(s.rowId)).toBe('check_then_do')
	})

	it('answers not_found for an action that is not in this workspace', async () => {
		const s = await setup()
		const other = await insertWorkspace(db, getTestActorId())
		const held = await hold(s)
		expect(
			await dropRowForActionId(db, { workspaceId: other.id, actionId: held.id, cause: 'bounce' }),
		).toEqual({ result: 'not_found' })
	})
})

describe('release re-checks the rule', () => {
	async function dueAndSweep(s: Setup) {
		const held = await hold(s)
		await windowPasses(held.id)
		await releaseDueSends(db)
		return statusOf(held.id)
	}

	it('goes back to Ask when the text changed in the window', async () => {
		const s = await setup()
		const sender = useSender()
		await db
			.update(objects)
			.set({ content: 'Hi Ada, actually Friday.' })
			.where(eq(objects.id, s.draft.id))
		const after = await dueAndSweep(s)
		expect(after).toMatchObject({ status: 'asked', askCause: 'text_changed' })
		expect(sender).not.toHaveBeenCalled()
	})

	it('goes back to Ask when the row moved up to Ask', async () => {
		const s = await setup()
		const sender = useSender()
		await db.update(mandates).set({ tier: 'ask' }).where(eq(mandates.id, s.rowId))
		expect(await dueAndSweep(s)).toMatchObject({ status: 'asked', askCause: 'rule_changed' })
		expect(sender).not.toHaveBeenCalled()
	})

	it('goes back to Ask when the row was removed', async () => {
		const s = await setup()
		const sender = useSender()
		await db.delete(mandates).where(eq(mandates.id, s.rowId))
		expect(await dueAndSweep(s)).toMatchObject({ status: 'asked', askCause: 'rule_removed' })
		expect(sender).not.toHaveBeenCalled()
	})

	it('goes back to Ask when the send setting changed', async () => {
		const s = await setup()
		const sender = useSender()
		await db
			.update(sendPermissions)
			.set({ mode: 'ask_first' })
			.where(
				and(
					eq(sendPermissions.workspaceId, s.workspace.id),
					eq(sendPermissions.agentId, s.author.id),
				),
			)
		expect(await dueAndSweep(s)).toMatchObject({ status: 'asked', askCause: 'setting_changed' })
		expect(sender).not.toHaveBeenCalled()
	})

	it('needs a check on exactly this text for a Check then do row', async () => {
		const s = await setup('check_then_do')
		const sender = useSender()
		expect(await dueAndSweep(s)).toMatchObject({ status: 'asked', askCause: 'check_missing' })
		expect(sender).not.toHaveBeenCalled()
	})

	it('sends a Check then do row once a check on this text passed', async () => {
		const s = await setup('check_then_do')
		const sender = useSender()
		await passCheck(s)
		expect(await dueAndSweep(s)).toMatchObject({ status: 'released' })
		expect(sender).toHaveBeenCalledTimes(1)
	})

	it('treats a row that dropped to Check then do in the window as needing a check', async () => {
		const s = await setup('do_and_tell')
		const sender = useSender()
		await db.update(mandates).set({ tier: 'check_then_do' }).where(eq(mandates.id, s.rowId))
		expect(await dueAndSweep(s)).toMatchObject({ status: 'asked', askCause: 'check_missing' })
		expect(sender).not.toHaveBeenCalled()
	})

	it('asks when no sender is registered for the kind, so a hold never becomes an unmade send', async () => {
		const s = await setup()
		expect(await dueAndSweep(s)).toMatchObject({ status: 'asked', askCause: 'no_sender' })
	})

	it('asks when the provider refused it with nothing sent', async () => {
		const s = await setup()
		useSender({ outcome: 'refused', reason: 'Gmail is not connected' })
		expect(await dueAndSweep(s)).toMatchObject({ status: 'asked', askCause: 'send_refused' })
	})

	it('marks an unknown outcome failed and never retries it', async () => {
		const s = await setup()
		const sender = useSender({ outcome: 'unknown', reason: 'timeout' })
		expect(await dueAndSweep(s)).toMatchObject({ status: 'failed' })
		await releaseDueSends(db)
		expect(sender).toHaveBeenCalledTimes(1)
	})

	it('marks a sender that throws failed and never retries it', async () => {
		const s = await setup()
		const sender = vi.fn<HeldSendSender>(async () => {
			throw new Error('socket closed')
		})
		registerHeldSendSender('email', sender)
		expect(await dueAndSweep(s)).toMatchObject({ status: 'failed' })
		await releaseDueSends(db)
		expect(sender).toHaveBeenCalledTimes(1)
	})

	it('writes the way it ended on the draft history', async () => {
		const s = await setup()
		useSender()
		await dueAndSweep(s)
		const actions = (
			await db.select({ action: events.action }).from(events).where(eq(events.entityId, s.draft.id))
		).map((e) => e.action)
		expect(actions).toEqual(expect.arrayContaining(['send_held', 'send_released']))
	})

	it('gives a claim a dead server left behind back to Ask, and never sends it', async () => {
		const s = await setup()
		const sender = useSender()
		const held = await hold(s)
		await db
			.update(heldSends)
			.set({ status: 'claimed', claimedAt: sql`now() - interval '1 hour'` })
			.where(eq(heldSends.id, held.id))
		const counts = await releaseDueSends(db)
		expect(counts.staleAsked).toBe(1)
		expect(await statusOf(held.id)).toMatchObject({
			status: 'asked',
			askCause: 'release_interrupted',
		})
		expect(sender).not.toHaveBeenCalled()
	})
})

describe('put back', () => {
	it('restores the tier a cancel took, logs it, and only once', async () => {
		const s = await setup('do_and_tell')
		const held = await hold(s)
		await cancelHeldSend(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human })
		expect(await tierOf(s.rowId)).toBe('check_then_do')

		const args = { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }
		expect(await putBackRow(db, args)).toEqual({ ok: true, tier: 'do_and_tell' })
		expect(await tierOf(s.rowId)).toBe('do_and_tell')
		const [row] = await db.select().from(mandates).where(eq(mandates.id, s.rowId))
		expect(row).toMatchObject({ source: 'person', setBy: s.human, cause: null })

		const logged = await db
			.select({ action: events.action })
			.from(events)
			.where(and(eq(events.entityId, s.draft.id), eq(events.action, 'mandate_put_back')))
		expect(logged).toHaveLength(1)

		expect(await putBackRow(db, args)).toEqual({ ok: false, reason: 'already_put_back' })
	})

	it('leaves a row alone that a person edited after the drop', async () => {
		const s = await setup('do_and_tell')
		const held = await hold(s)
		await cancelHeldSend(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human })
		await setMandateRow(db, {
			workspaceId: s.workspace.id,
			actorId: s.human,
			agentId: s.author.id,
			kind: 'email',
			audience: 'existing_thread',
			initiator: null,
			tier: 'ask',
		})
		const out = await putBackRow(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.human,
		})
		expect(out).toEqual({ ok: false, reason: 'row_changed' })
		expect(await tierOf(s.rowId)).toBe('ask')
	})

	it('has nothing to restore when nothing dropped', async () => {
		const s = await setup()
		const held = await hold(s)
		expect(
			await putBackRow(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }),
		).toEqual({ ok: false, reason: 'nothing_to_restore' })
	})

	it('is refused for an agent, which could otherwise raise its own row', async () => {
		const s = await setup('do_and_tell')
		const held = await hold(s)
		await cancelHeldSend(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human })
		await db
			.update(workspaceMembers)
			.set({ role: 'admin' })
			.where(eq(workspaceMembers.actorId, s.author.id))
		expect(
			await putBackRow(db, {
				workspaceId: s.workspace.id,
				heldSendId: held.id,
				actorId: s.author.id,
			}),
		).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await tierOf(s.rowId)).toBe('check_then_do')
	})
})

describe('the routes', () => {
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
	const post = (app: ReturnType<typeof appFor>, path: string, body?: unknown) =>
		app.request(path, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		})

	it('lists what waits, cancels with a reason, and puts the row back', async () => {
		const s = await setup('do_and_tell')
		const held = await hold(s)
		const app = appFor(s.human)

		const list = await app.request(`/api/objects/${s.draft.id}/held-sends`)
		expect(list.status).toBe(200)
		expect(
			((await list.json()) as { held_sends: { id: string; status: string }[] }).held_sends,
		).toEqual([expect.objectContaining({ id: held.id, status: 'held', tier: 'do_and_tell' })])

		const cancel = await post(app, `/api/held-sends/${held.id}/cancel`, { reason: 'wrong' })
		expect(cancel.status).toBe(200)
		expect(await cancel.json()).toMatchObject({
			held_send: { status: 'cancelled', cancel_reason: 'wrong' },
			drop: 'dropped',
			dropped_from_tier: 'do_and_tell',
			dropped_to_tier: 'check_then_do',
		})
		expect((await post(app, `/api/held-sends/${held.id}/cancel`, {})).status).toBe(409)

		const back = await post(app, `/api/held-sends/${held.id}/put-back`)
		expect(back.status).toBe(200)
		expect(await back.json()).toEqual({ tier: 'do_and_tell' })
		expect((await post(app, `/api/held-sends/${held.id}/put-back`)).status).toBe(409)
	})

	it('refuses an agent on both taps', async () => {
		const s = await setup()
		const held = await hold(s)
		const app = appFor(s.author.id)
		expect((await post(app, `/api/held-sends/${held.id}/cancel`, {})).status).toBe(403)
		expect((await post(app, `/api/held-sends/${held.id}/put-back`)).status).toBe(403)
		expect((await statusOf(held.id))?.status).toBe('held')
	})

	it('does not show a held send to someone outside the workspace', async () => {
		const s = await setup()
		const held = await hold(s)
		const outsider = await insertActor(db, { type: 'human' })
		const app = appFor(outsider.id)
		expect((await post(app, `/api/held-sends/${held.id}/cancel`, {})).status).toBe(404)
		expect((await app.request(`/api/objects/${s.draft.id}/held-sends`)).status).toBe(404)
	})
})
