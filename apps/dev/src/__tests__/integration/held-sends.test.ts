import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	capabilityGrants,
	checkEvalCases,
	checkResults,
	heldSends,
	integrations,
	mandates,
	objects,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import { GRANT_MARKED_WRONG_ACTION } from '@maskin/shared'
import { and, eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: capturePosthogEventMock }))

import { HeldSendSweeperJob } from '../../jobs/held-send-sweeper'
import { recordEvent } from '../../lib/events/record-event'
import {
	cancelHeldSend,
	dropRowForActionId,
	markNotGone,
	putBackRow,
} from '../../lib/held-sends/cancel'
import { buildAutoActionDigest } from '../../lib/held-sends/digest'
import { holdSend } from '../../lib/held-sends/hold'
import {
	type HeldSendSender,
	type HeldSendTarget,
	registerHeldSendSender,
	releaseDueSends,
	unregisterHeldSendSender,
} from '../../lib/held-sends/release'
import { dropRowForResendSignal } from '../../lib/held-sends/signals'
import { GRANTS_MOVED_KEY } from '../../lib/mandates/moved-marker'
import { setMandateRow } from '../../lib/mandates/rows'
import { buildObjectPreview } from '../../lib/object-preview'
import { applyObjectUpdate } from '../../lib/object-update'
import { insertActor, insertObject, insertResendSendAccess, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

const { default: heldSendsRoutes, objectHeldSendsRoutes } = await import('../../routes/held-sends')

/**
 * The undo window, against real Postgres: an allowed send waits for its release time, a cancel
 * before release wins, a deploy during the window loses nothing, release re-checks the rule, and
 * a cancel drops its row one tier once per action id.
 */

afterEach(() => unregisterHeldSendSender('email'))
beforeEach(() => capturePosthogEventMock.mockClear())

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
	const integrationId = await insertResendSendAccess(db, {
		workspaceId: workspace.id,
		actorId: author.id,
		access: 'read_write',
		createdBy: human,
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
	return {
		human,
		workspace,
		author,
		checker,
		draft,
		rowId,
		integrationId,
		hash: preview.content_hash,
		tier,
	}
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

/** The integration and tool an email goes out through: the workspace's Resend, own address email. */
const resendTarget: HeldSendTarget = async (d, held) => {
	const [integration] = await d
		.select({ id: integrations.id })
		.from(integrations)
		.where(and(eq(integrations.workspaceId, held.workspaceId), eq(integrations.provider, 'resend')))
		.limit(1)
	return integration ? { integrationId: integration.id, tool: 'resend_send_email' } : null
}

function useSender(result: Awaited<ReturnType<HeldSendSender>> = { outcome: 'sent' }) {
	const sender = vi.fn<HeldSendSender>(async () => result)
	registerHeldSendSender('email', sender, resendTarget)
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

	it('gives a different send on the same text its own live hold', async () => {
		const s = await setup()
		const first = await hold(s)

		// Each of these would release something else than the first hold: a post instead of an
		// edit, another agent's send, another account, another thread. None may be answered with
		// the first hold, or the agent is told its send is waiting and it never goes.
		const edit = await hold(s, { kind: 'slack_edit', target: '1717000000.000300' })
		const otherAgent = await hold(s, { agentId: s.checker.id })
		const otherAccount = await hold(s, { integrationId: s.integrationId })
		const otherThread = await hold(s, { target: '1717000000.000400' })
		expect(new Set([edit.id, otherAgent.id, otherAccount.id, otherThread.id]).size).toBe(4)
		expect([edit.id, otherAgent.id, otherAccount.id, otherThread.id]).not.toContain(first.id)

		// The same send again still returns its own row, so a retry cannot start a second window.
		expect((await hold(s)).id).toBe(first.id)
		const all = await db.select().from(heldSends).where(eq(heldSends.objectId, s.draft.id))
		expect(all).toHaveLength(5)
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

	it('goes back to Ask when the level for the send tool dropped', async () => {
		const s = await setup()
		const sender = useSender()
		await insertResendSendAccess(db, {
			workspaceId: s.workspace.id,
			actorId: s.author.id,
			access: 'draft',
			createdBy: s.human,
			integrationId: s.integrationId,
		})
		expect(await dueAndSweep(s)).toMatchObject({ status: 'asked', askCause: 'setting_changed' })
		expect(sender).not.toHaveBeenCalled()
	})

	it('never sends a kind whose sender names no integration and tool to judge it by', async () => {
		const s = await setup()
		const sender = vi.fn<HeldSendSender>(async () => ({ outcome: 'sent' }))
		registerHeldSendSender('email', sender)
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
		registerHeldSendSender('email', sender, resendTarget)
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
		expect(await putBackRow(db, args)).toEqual({
			ok: true,
			tier: 'do_and_tell',
			agentId: s.author.id,
			kind: 'email',
			from: 'check_then_do',
		})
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

describe('the tracking events', () => {
	it('sends auto_action_released once a send has gone, with ids and categories only', async () => {
		const s = await setup()
		useSender()
		const held = await hold(s)
		await windowPasses(held.id)
		await releaseDueSends(db)
		await vi.waitFor(() => expect(capturePosthogEventMock).toHaveBeenCalledTimes(1))
		expect(capturePosthogEventMock).toHaveBeenCalledWith('auto_action_released', s.author.id, {
			workspace_id: s.workspace.id,
			actor_id: s.author.id,
			action_kind: 'email',
			rule_id: s.rowId,
			tier: 'do_and_tell',
			action_id: held.id,
			floor: false,
		})
		expect(JSON.stringify(capturePosthogEventMock.mock.calls)).not.toContain('Thursday')
	})

	it('sends nothing for a send that went back to Ask', async () => {
		const s = await setup()
		const held = await hold(s) // no sender registered: goes back to Ask
		await windowPasses(held.id)
		await releaseDueSends(db)
		expect(capturePosthogEventMock).not.toHaveBeenCalled()
	})

	it('sends auto_action_cancelled once, with the reason, and not for a refused cancel', async () => {
		const s = await setup()
		const held = await hold(s)
		await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.human,
			reason: 'wrong',
		})
		// A second cancel of the same send changes nothing and sends nothing.
		await cancelHeldSend(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human })
		// An agent is refused and sends nothing.
		await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.author.id,
		})
		await vi.waitFor(() => expect(capturePosthogEventMock).toHaveBeenCalledTimes(1))
		expect(capturePosthogEventMock).toHaveBeenCalledWith('auto_action_cancelled', s.author.id, {
			workspace_id: s.workspace.id,
			actor_id: s.author.id,
			action_kind: 'email',
			rule_id: s.rowId,
			tier: 'do_and_tell',
			action_id: held.id,
			reason: 'wrong',
		})
	})
})

describe('it should not have gone', () => {
	async function released(s: Setup) {
		useSender()
		const held = await hold(s)
		await windowPasses(held.id)
		await releaseDueSends(db)
		return held
	}

	it('drops the row one tier, once, and a later signal on the same action drops nothing more', async () => {
		const s = await setup('check_then_do')
		await passCheck(s)
		const held = await released(s)
		expect((await statusOf(held.id))?.status).toBe('released')
		const first = await markNotGone(db, {
			workspaceId: s.workspace.id,
			heldSendId: held.id,
			actorId: s.human,
		})
		expect(first).toEqual({
			ok: true,
			drop: { result: 'dropped', from: 'check_then_do', to: 'ask' },
		})
		expect(await tierOf(s.rowId)).toBe('ask')
		// The tap again, and a bounce on the same action, drop nothing more.
		expect(
			await markNotGone(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }),
		).toEqual({ ok: true, drop: { result: 'already_dropped' } })
		expect(
			await dropRowForActionId(db, {
				workspaceId: s.workspace.id,
				actionId: held.id,
				cause: 'bounced',
			}),
		).toEqual({ result: 'already_dropped' })
	})

	it('is refused before release, for an agent, and for another workspace', async () => {
		const s = await setup()
		const held = await hold(s)
		expect(
			await markNotGone(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }),
		).toEqual({ ok: false, reason: 'not_released' })
		expect(
			await markNotGone(db, {
				workspaceId: s.workspace.id,
				heldSendId: held.id,
				actorId: s.author.id,
			}),
		).toEqual({ ok: false, reason: 'not_allowed' })
		const other = await setup()
		expect(
			await markNotGone(db, {
				workspaceId: other.workspace.id,
				heldSendId: held.id,
				actorId: other.human,
			}),
		).toEqual({ ok: false, reason: 'not_found' })
		expect(await tierOf(s.rowId)).toBe('do_and_tell')
	})
})

describe('Mark wrong on a workspace that has moved to grants', () => {
	/** A send that went out under the old rows, then the workspace moves: the tap meets grants. */
	async function releasedOnMoved(s: Setup) {
		useSender()
		const held = await hold(s)
		await windowPasses(held.id)
		await releaseDueSends(db)
		await db
			.update(workspaces)
			.set({ settings: { [GRANTS_MOVED_KEY]: new Date().toISOString() } })
			.where(eq(workspaces.id, s.workspace.id))
		return held
	}

	const grant = (
		s: Setup,
		agentId: string | null,
		capability: string,
		rung: 'off' | 'read' | 'ask' | 'check_then_do' | 'do_and_tell' | 'do',
	) =>
		db.insert(capabilityGrants).values({
			workspaceId: s.workspace.id,
			agentId,
			capability,
			rung,
			source: 'starting',
		})

	const rungOf = async (s: Setup, agentId: string | null, capability: string) =>
		(
			await db
				.select()
				.from(capabilityGrants)
				.where(eq(capabilityGrants.workspaceId, s.workspace.id))
		).find((g) => g.agentId === agentId && g.capability === capability && !g.narrows)?.rung

	const restarts = async (s: Setup) =>
		db
			.select()
			.from(events)
			.where(
				and(eq(events.workspaceId, s.workspace.id), eq(events.action, GRANT_MARKED_WRONG_ACTION)),
			)

	it('sets that one grant to Ask, leaves the same agent and other agents alone, and restarts the count once', async () => {
		const s = await setup()
		const held = await releasedOnMoved(s)
		const other = await agentIn(s.workspace.id, 'Other')
		await grant(s, s.author.id, 'email', 'do')
		await grant(s, s.author.id, 'slack_message', 'do_and_tell')
		await grant(s, other.id, 'email', 'do')

		expect(
			await markNotGone(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }),
		).toEqual({ ok: true, drop: { result: 'dropped', from: 'do', to: 'ask' } })
		expect(await rungOf(s, s.author.id, 'email')).toBe('ask')
		expect(await rungOf(s, s.author.id, 'slack_message')).toBe('do_and_tell')
		expect(await rungOf(s, other.id, 'email')).toBe('do')
		// The old row is not the thing that dropped.
		expect(await tierOf(s.rowId)).toBe('do_and_tell')
		const marked = await restarts(s)
		expect(marked).toHaveLength(1)
		expect(marked[0]?.data).toMatchObject({
			held_send_id: held.id,
			agent_id: s.author.id,
			capability: 'email',
			from: 'do',
			to: 'ask',
		})

		// The tap again changes nothing and writes no second restart.
		expect(
			await markNotGone(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }),
		).toEqual({ ok: true, drop: { result: 'already_dropped' } })
		expect(await restarts(s)).toHaveLength(1)
		// A bounce on the same action drops nothing more.
		expect(
			await dropRowForActionId(db, {
				workspaceId: s.workspace.id,
				actionId: held.id,
				cause: 'bounced',
			}),
		).toEqual({ result: 'already_dropped' })
	})

	it.each(['ask', 'off', 'read'] as const)(
		'leaves a grant that is already %s as it is and only restarts the count',
		async (rung) => {
			const s = await setup()
			const held = await releasedOnMoved(s)
			await grant(s, s.author.id, 'email', rung)
			expect(
				await markNotGone(db, {
					workspaceId: s.workspace.id,
					heldSendId: held.id,
					actorId: s.human,
				}),
			).toEqual({ ok: true, drop: { result: 'nothing_to_drop' } })
			expect(await rungOf(s, s.author.id, 'email')).toBe(rung)
			expect(await restarts(s)).toHaveLength(1)
		},
	)

	it('gives an agent on the default row its own grant at Ask and leaves the default for everyone else', async () => {
		const s = await setup()
		const held = await releasedOnMoved(s)
		await grant(s, null, 'email', 'do')
		expect(
			await markNotGone(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }),
		).toEqual({ ok: true, drop: { result: 'dropped', from: 'do', to: 'ask' } })
		expect(await rungOf(s, s.author.id, 'email')).toBe('ask')
		expect(await rungOf(s, null, 'email')).toBe('do')
	})

	it('is a person only: an agent changes nothing and restarts nothing', async () => {
		const s = await setup()
		const held = await releasedOnMoved(s)
		await grant(s, s.author.id, 'email', 'do')
		expect(
			await markNotGone(db, {
				workspaceId: s.workspace.id,
				heldSendId: held.id,
				actorId: s.author.id,
			}),
		).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await rungOf(s, s.author.id, 'email')).toBe('do')
		expect(await restarts(s)).toHaveLength(0)
	})

	it('is still refused before the send has gone out', async () => {
		const s = await setup()
		const held = await hold(s)
		await db
			.update(workspaces)
			.set({ settings: { [GRANTS_MOVED_KEY]: new Date().toISOString() } })
			.where(eq(workspaces.id, s.workspace.id))
		await grant(s, s.author.id, 'email', 'do')
		expect(
			await markNotGone(db, { workspaceId: s.workspace.id, heldSendId: held.id, actorId: s.human }),
		).toEqual({ ok: false, reason: 'not_released' })
		expect(await rungOf(s, s.author.id, 'email')).toBe('do')
	})
})

describe('a bounce, a complaint or an edit after release', () => {
	async function released(s: Setup) {
		useSender()
		const held = await hold(s)
		await windowPasses(held.id)
		await releaseDueSends(db)
		return held
	}

	/** What the Resend sender writes when a held mail leaves: the email id next to the held send. */
	async function recordResendSend(s: Setup, heldSendId: string, emailId: string) {
		await recordEvent(db, {
			workspaceId: s.workspace.id,
			actorId: s.author.id,
			action: 'updated',
			entityType: 'integration',
			entityId: s.integrationId,
			data: {
				provider: 'resend',
				resend_action: 'sent',
				email_id: emailId,
				held_send_id: heldSendId,
				mode: 'held',
			},
		})
	}

	it.each(['bounced', 'complained'] as const)(
		'drops the row of the held send once when Resend reports %s, and a repeat drops nothing',
		async (signal) => {
			const s = await setup('check_then_do')
			await passCheck(s)
			const held = await released(s)
			await recordResendSend(s, held.id, `email-${signal}`)
			const args = { workspaceId: s.workspace.id, emailId: `email-${signal}`, signal }
			expect(await dropRowForResendSignal(db, args)).toEqual({
				result: 'dropped',
				from: 'check_then_do',
				to: 'ask',
			})
			expect(await tierOf(s.rowId)).toBe('ask')
			expect((await statusOf(held.id))?.droppedCause).toBe(signal)
			expect(await dropRowForResendSignal(db, args)).toEqual({ result: 'already_dropped' })
		},
	)

	it('drops nothing for an email id this workspace never sent, or from another workspace', async () => {
		const s = await setup()
		const held = await released(s)
		await recordResendSend(s, held.id, 'email-known')
		expect(
			await dropRowForResendSignal(db, {
				workspaceId: s.workspace.id,
				emailId: 'email-unknown',
				signal: 'bounced',
			}),
		).toEqual({ result: 'not_found' })
		const other = await setup()
		expect(
			await dropRowForResendSignal(db, {
				workspaceId: other.workspace.id,
				emailId: 'email-known',
				signal: 'bounced',
			}),
		).toEqual({ result: 'not_found' })
		expect(await tierOf(s.rowId)).toBe('do_and_tell')
	})

	const editDraft = (s: Setup, body: Record<string, unknown>) =>
		db.transaction((tx) =>
			applyObjectUpdate(tx, { id: s.draft.id, actorId: s.human, body: body as never }),
		)

	it('drops the row when the text is edited after release, once', async () => {
		const s = await setup()
		const held = await released(s)
		await editDraft(s, { content: 'Hi Ada,\n\nFriday works instead.' })
		expect(await tierOf(s.rowId)).toBe('check_then_do')
		expect((await statusOf(held.id))?.droppedCause).toBe('edited after release')
		// A second edit finds the row already dropped and changes nothing more.
		await editDraft(s, { content: 'Hi Ada,\n\nSaturday.' })
		expect(await tierOf(s.rowId)).toBe('check_then_do')
	})

	it('does not drop the row for an edit that keeps what was sent, or for an edit before release', async () => {
		const s = await setup()
		const held = await hold(s)
		// Before release the window is the place to change it, so the text may move freely.
		await editDraft(s, { title: 'A new title' })
		expect((await statusOf(held.id))?.droppedAt).toBeNull()
		useSender()
		await windowPasses(held.id)
		await releaseDueSends(db)
		// Status and title do not change what was sent.
		await editDraft(s, { status: 'done', title: 'Sent to Ada' })
		expect((await statusOf(held.id))?.droppedAt).toBeNull()
		expect(await tierOf(s.rowId)).toBe('do_and_tell')
	})
})

describe('the daily digest', () => {
	async function insertReleased(s: Setup, i: number, settledAt: string, tier = s.tier) {
		const [row] = await db
			.insert(heldSends)
			.values({
				workspaceId: s.workspace.id,
				agentId: s.author.id,
				kind: 'email',
				objectId: s.draft.id,
				objectType: 'task',
				contentHash: `hash-${i}`,
				mandateId: s.rowId,
				tier,
				status: 'released',
				windowSeconds: 900,
				releaseAt: new Date(settledAt),
				settledAt: new Date(settledAt),
			})
			.returning()
		if (!row) throw new Error('not inserted')
		return row
	}

	it('sorts the last day into done, checked, cancelled and sent back, each with its Why path and taps', async () => {
		const s = await setup()
		useSender()
		// done: a Do and tell send that went out.
		const doneHeld = await hold(s)
		await windowPasses(doneHeld.id)
		await releaseDueSends(db)
		// cancelled, with the row dropped: has a Put back tap.
		const draft2 = await insertObject(db, s.workspace.id, s.author.id, {
			type: 'task',
			status: 'todo',
			content: 'A second private line.',
			metadata: { kind: 'email', to: 'b@example.com', subject: 'Second' },
		})
		const p2 = buildObjectPreview(draft2 as never)
		const cancelledHeld = await hold(s, {
			objectId: (draft2 as { id: string }).id,
			contentHash: p2?.content_hash ?? 'x',
		})
		await cancelHeldSend(db, {
			workspaceId: s.workspace.id,
			heldSendId: cancelledHeld.id,
			actorId: s.human,
			reason: 'changed_mind',
		})
		// checked: a Check then do send that went out.
		const checked = await insertReleased(s, 1, new Date().toISOString(), 'check_then_do')

		const digest = await buildAutoActionDigest(db, { workspaceId: s.workspace.id })
		expect(digest.counts).toEqual({
			done: 1,
			checked: 1,
			cancelled: 1,
			back_to_ask: 0,
			row_drops: 1,
		})
		expect(digest.done[0]).toMatchObject({
			action_id: doneHeld.id,
			agent_name: 'Author',
			why_path: `/${s.workspace.id}/why/${s.draft.id}`,
			taps: { not_gone: `/api/held-sends/${doneHeld.id}/not-gone`, put_back: null },
		})
		expect(digest.checked[0]?.action_id).toBe(checked.id)
		expect(digest.cancelled[0]).toMatchObject({
			action_id: cancelledHeld.id,
			cancel_reason: 'changed_mind',
			taps: { not_gone: null, put_back: `/api/held-sends/${cancelledHeld.id}/put-back` },
		})
		expect(digest.row_drops[0]).toMatchObject({
			dropped_from_tier: 'do_and_tell',
			dropped_to_tier: 'check_then_do',
		})
		// Ids, categories and times only: no message text, no recipient, no subject.
		const text = JSON.stringify(digest)
		for (const secret of ['Thursday', 'private line', 'ada@example.com', 'Lovelace']) {
			expect(text).not.toContain(secret)
		}
	})

	it('shows a send that went back to Ask under back_to_ask with its cause, and drops old ones', async () => {
		const s = await setup()
		const held = await hold(s) // no sender: back to Ask
		await windowPasses(held.id)
		await releaseDueSends(db)
		const old = await insertReleased(s, 2, '2020-01-01T00:00:00Z')
		const digest = await buildAutoActionDigest(db, { workspaceId: s.workspace.id })
		expect(digest.back_to_ask).toHaveLength(1)
		expect(digest.back_to_ask[0]).toMatchObject({ action_id: held.id, ask_cause: 'no_sender' })
		expect(digest.done.map((l) => l.action_id)).not.toContain(old.id)
	})

	it('carries a blind sample of at most five released actions on Mondays only', async () => {
		const s = await setup()
		for (let i = 0; i < 8; i++) await insertReleased(s, i, '2026-12-05T10:00:00Z')
		const monday = new Date('2026-12-07T08:00:00Z')
		const first = await buildAutoActionDigest(db, { workspaceId: s.workspace.id, now: monday })
		expect(first.is_monday).toBe(true)
		expect(first.monday_sample).toHaveLength(5)
		for (const line of first.monday_sample) {
			expect(line.blind).toBe(true)
			expect(Object.keys(line)).not.toContain('checker_verdict')
		}
		// The same morning picks the same five.
		const again = await buildAutoActionDigest(db, { workspaceId: s.workspace.id, now: monday })
		expect(again.monday_sample.map((l) => l.action_id)).toEqual(
			first.monday_sample.map((l) => l.action_id),
		)
		const tuesday = await buildAutoActionDigest(db, {
			workspaceId: s.workspace.id,
			now: new Date('2026-12-08T08:00:00Z'),
		})
		expect(tuesday.is_monday).toBe(false)
		expect(tuesday.monday_sample).toEqual([])
	})

	it('reads only its own workspace', async () => {
		const s = await setup()
		const other = await setup()
		await insertReleased(s, 3, new Date().toISOString())
		const digest = await buildAutoActionDigest(db, { workspaceId: other.workspace.id })
		expect(digest.counts.done).toBe(0)
	})

	it('answers over the route for a member, refuses a workspace that is not theirs, and taps through the route', async () => {
		const s = await setup()
		useSender()
		const held = await hold(s)
		await windowPasses(held.id)
		await releaseDueSends(db)
		const app = new OpenAPIHono<{ Variables: { db: Database; actorId: string } }>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', s.human)
			await next()
		})
		app.route('/api/held-sends', heldSendsRoutes as never)
		const res = await app.request('/api/held-sends/digest', {
			headers: { 'x-workspace-id': s.workspace.id },
		})
		expect(res.status).toBe(200)
		expect(((await res.json()) as { counts: { done: number } }).counts.done).toBe(1)
		const tap = await app.request(`/api/held-sends/${held.id}/not-gone`, { method: 'POST' })
		expect(tap.status).toBe(200)
		expect(((await tap.json()) as { drop: string }).drop).toBe('dropped')

		const res2 = await app.request('/api/held-sends/digest', {
			headers: { 'x-workspace-id': crypto.randomUUID() },
		})
		expect(res2.status).toBe(404)
	})
})
