import { events, agentGrants, heldSends, mandates, workspaceMembers } from '@maskin/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const { capturePosthogEventMock } = vi.hoisted(() => ({
	capturePosthogEventMock: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: capturePosthogEventMock }))

import {
	HELD_SEND_CARD_POSTED_ACTION,
	applyCancelCardTap,
	ensureCancelCard,
	resolveCancelCardTap,
} from '../../lib/access-cards/cancel-card'
import {
	PUT_BACK_CARD_POSTED_ACTION,
	applyPutBackCardTap,
	resolvePutBackCardTap,
} from '../../lib/access-cards/put-back-card'
import {
	HELD_SEND_RECEIPT_POSTED_ACTION,
	applySentReceiptTap,
	ensureSentReceiptCard,
	resolveSentReceiptTap,
} from '../../lib/access-cards/sent-receipt-card'
import {
	CardGrantError,
	captureGrantChanged,
	setGrantFromCard,
} from '../../lib/access-cards/set-grant'
import { _resetFeatureFlagConfig } from '../../lib/feature-flags'
import { holdSend } from '../../lib/held-sends/hold'
import { setMandateRow } from '../../lib/mandates/rows'
import { buildObjectPreview } from '../../lib/object-preview'
import { insertActor, insertObject, insertResendSendAccess, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The For You cards for access, against real Postgres: Make it automatic moves the grant (and
 * refuses cleanly), a held send gets one Cancel card, a tap on it cancels or sends now, and a
 * cancel offers Put it back.
 */

// Read in beforeAll: global setup creates the test actor only after this module has loaded.
let human: string
const previousEnv = {
	actors: process.env.FF_TESTER_ACTOR_IDS,
	features: process.env.FF_TESTER_FEATURES,
}

beforeAll(() => {
	human = getTestActorId()
	process.env.FF_TESTER_ACTOR_IDS = human
	process.env.FF_TESTER_FEATURES = 'access-page'
	_resetFeatureFlagConfig()
})
afterAll(() => {
	for (const [key, value] of [
		['FF_TESTER_ACTOR_IDS', previousEnv.actors],
		['FF_TESTER_FEATURES', previousEnv.features],
	] as const) {
		if (value === undefined) Reflect.deleteProperty(process.env, key)
		else process.env[key] = value
	}
	_resetFeatureFlagConfig()
})
beforeEach(() => capturePosthogEventMock.mockClear())

async function agentIn(workspaceId: string, name: string) {
	const agent = await insertActor(db, { type: 'agent', name })
	await db.insert(workspaceMembers).values({ workspaceId, actorId: agent.id, role: 'member' })
	return agent
}

async function setup() {
	const workspace = await insertWorkspace(db, human)
	const agent = await agentIn(workspace.id, 'Sam')
	const draft = await insertObject(db, workspace.id, agent.id, {
		type: 'task',
		status: 'todo',
		content: 'Hi Ada,\n\nThursday works.',
		metadata: { kind: 'email', to: 'Ada Lovelace <ada@example.com>', subject: 'Thursday' },
	})
	if (!draft) throw new Error('draft was not inserted')
	const integrationId = await insertResendSendAccess(db, {
		workspaceId: workspace.id,
		actorId: agent.id,
		access: 'read',
		createdBy: human,
	})
	const rowId = await setMandateRow(db, {
		workspaceId: workspace.id,
		actorId: human,
		agentId: agent.id,
		kind: 'email',
		audience: 'existing_thread',
		initiator: null,
		tier: 'do_and_tell',
	})
	const preview = buildObjectPreview(draft)
	if (!preview) throw new Error('no preview')
	const held = await holdSend(db, {
		workspaceId: workspace.id,
		agentId: agent.id,
		kind: 'email',
		objectId: draft.id,
		objectType: 'task',
		contentHash: preview.content_hash,
		authorActorId: agent.id,
		mandateId: rowId,
		tier: 'do_and_tell',
		audience: 'existing_thread',
	})
	return { workspace, agent, draft, integrationId, rowId, held }
}

const cardEvents = (workspaceId: string, action: string) =>
	db
		.select()
		.from(events)
		.where(and(eq(events.workspaceId, workspaceId), eq(events.action, action)))

describe('setGrantFromCard (Make it automatic, Allow it)', () => {
	it('writes the agent grant at the level asked and records who did it', async () => {
		const s = await setup()
		const change = await db.transaction((tx) =>
			setGrantFromCard(db, tx, {
				workspaceId: s.workspace.id,
				integrationId: s.integrationId,
				agentId: s.agent.id,
				access: 'read_write',
				personId: human,
				via: 'ask_card',
			}),
		)
		expect(change.previous).toBe('read')
		expect(change.access).toBe('read_write')
		const [grant] = await db
			.select()
			.from(agentGrants)
			.where(
				and(eq(agentGrants.integrationId, s.integrationId), eq(agentGrants.actorId, s.agent.id)),
			)
		expect(grant?.access).toBe('read_write')
		const changes = await cardEvents(s.workspace.id, 'updated')
		expect(changes.some((e) => (e.data as { via?: string }).via === 'ask_card')).toBe(true)

		captureGrantChanged({
			workspaceId: s.workspace.id,
			personId: human,
			agentId: s.agent.id,
			change,
		})
		expect(capturePosthogEventMock).toHaveBeenCalledWith(
			'grant_changed',
			human,
			expect.objectContaining({ agent_id: s.agent.id, old_rung: 'read', new_rung: 'do' }),
		)
	})

	it('changes nothing and says so when the agent is not in the workspace', async () => {
		const s = await setup()
		const stranger = await insertActor(db, { type: 'agent', name: 'Stranger' })
		await expect(
			db.transaction((tx) =>
				setGrantFromCard(db, tx, {
					workspaceId: s.workspace.id,
					integrationId: s.integrationId,
					agentId: stranger.id,
					access: 'read_write',
					personId: human,
					via: 'access_card',
				}),
			),
		).rejects.toBeInstanceOf(CardGrantError)
		const rows = await db.select().from(agentGrants).where(eq(agentGrants.actorId, stranger.id))
		expect(rows).toHaveLength(0)
	})
})

describe('the Cancel card', () => {
	it('posts one card for a hold, however many times it is asked for', async () => {
		const s = await setup()
		await ensureCancelCard(db, s.held)
		await ensureCancelCard(db, s.held)
		const posted = await cardEvents(s.workspace.id, HELD_SEND_CARD_POSTED_ACTION)
		expect(posted).toHaveLength(1)
	})

	it('Send now ends the window now', async () => {
		const s = await setup()
		await ensureCancelCard(db, s.held)
		const [posted] = await cardEvents(s.workspace.id, HELD_SEND_CARD_POSTED_ACTION)
		const tap = await resolveCancelCardTap(db, {
			workspaceId: s.workspace.id,
			entityId: s.draft.id,
			parentEventId: Number((posted?.data as { card_event_id: string }).card_event_id),
			content: 'Send now',
		})
		expect(tap?.answer).toBe('send_now')
		if (!tap) throw new Error('no tap')
		const outcome = await applyCancelCardTap(db, {
			workspaceId: s.workspace.id,
			personId: human,
			tap,
		})
		expect(outcome.ok).toBe(true)
		const [row] = await db.select().from(heldSends).where(eq(heldSends.id, s.held.id))
		expect(row?.releaseAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000)
		expect(row?.status).toBe('held')
	})

	it('ignores the same words on a card Maskin did not post', async () => {
		const s = await setup()
		const tap = await resolveCancelCardTap(db, {
			workspaceId: s.workspace.id,
			entityId: s.draft.id,
			parentEventId: 999999,
			content: 'Cancel it',
		})
		expect(tap).toBeNull()
	})

	it('Cancel it cancels the send, drops the row to Ask and offers Put it back', async () => {
		const s = await setup()
		await ensureCancelCard(db, s.held)
		const [posted] = await cardEvents(s.workspace.id, HELD_SEND_CARD_POSTED_ACTION)
		const tap = await resolveCancelCardTap(db, {
			workspaceId: s.workspace.id,
			entityId: s.draft.id,
			parentEventId: Number((posted?.data as { card_event_id: string }).card_event_id),
			content: 'Cancel it',
		})
		if (!tap) throw new Error('no tap')
		const outcome = await applyCancelCardTap(db, {
			workspaceId: s.workspace.id,
			personId: human,
			tap,
		})
		expect(outcome.ok).toBe(true)
		// The drop is a rung change from a card: it is reported so grant_changed can be sent.
		expect(outcome.ok && outcome.change).toMatchObject({
			oldRung: 'do_and_tell',
			newRung: 'check_then_do',
		})
		const [held] = await db.select().from(heldSends).where(eq(heldSends.id, s.held.id))
		expect(held?.status).toBe('cancelled')
		const [rule] = await db.select().from(mandates).where(eq(mandates.id, s.rowId))
		expect(rule?.tier).toBe('check_then_do')

		// The cancel offered one Put it back card, and tapping it restores the row.
		const [putBackCard] = await cardEvents(s.workspace.id, PUT_BACK_CARD_POSTED_ACTION)
		expect(putBackCard).toBeDefined()
		const putBack = await resolvePutBackCardTap(db, {
			workspaceId: s.workspace.id,
			entityId: s.draft.id,
			parentEventId: Number((putBackCard?.data as { card_event_id: string }).card_event_id),
			content: 'Put it back',
		})
		if (!putBack) throw new Error('no put back tap')
		const restored = await applyPutBackCardTap(db, {
			workspaceId: s.workspace.id,
			personId: human,
			tap: putBack,
		})
		expect(restored.ok).toBe(true)
		expect(restored.ok && restored.change).toMatchObject({
			oldRung: 'check_then_do',
			newRung: 'do_and_tell',
		})
		const [after] = await db.select().from(mandates).where(eq(mandates.id, s.rowId))
		expect(after?.tier).toBe('do_and_tell')
	})

	it('a cancel rolls back with the reply when the reply fails', async () => {
		const s = await setup()
		await ensureCancelCard(db, s.held)
		const [posted] = await cardEvents(s.workspace.id, HELD_SEND_CARD_POSTED_ACTION)
		const tap = await resolveCancelCardTap(db, {
			workspaceId: s.workspace.id,
			entityId: s.draft.id,
			parentEventId: Number((posted?.data as { card_event_id: string }).card_event_id),
			content: 'Cancel it',
		})
		if (!tap) throw new Error('no tap')
		await expect(
			db.transaction(async (tx) => {
				const outcome = await applyCancelCardTap(tx as unknown as typeof db, {
					workspaceId: s.workspace.id,
					personId: human,
					tap,
				})
				expect(outcome.ok).toBe(true)
				throw new Error('reply failed')
			}),
		).rejects.toThrow('reply failed')
		const [held] = await db.select().from(heldSends).where(eq(heldSends.id, s.held.id))
		expect(held?.status).toBe('held')
		const [rule] = await db.select().from(mandates).where(eq(mandates.id, s.rowId))
		expect(rule?.tier).toBe('do_and_tell')
	})

	it('a send that already went cannot be cancelled and says so', async () => {
		const s = await setup()
		await db
			.update(heldSends)
			.set({ status: 'released', settledAt: sql`now()` })
			.where(eq(heldSends.id, s.held.id))
		const outcome = await applyCancelCardTap(db, {
			workspaceId: s.workspace.id,
			personId: human,
			tap: { cardEventId: 1, heldSendId: s.held.id, answer: 'cancel' },
		})
		expect(outcome.ok).toBe(false)
	})
})

describe('the sent receipt', () => {
	const release = (id: string) =>
		db
			.update(heldSends)
			.set({ status: 'released', settledAt: sql`now()` })
			.where(eq(heldSends.id, id))

	it('posts one receipt after the send went, and only for a send that had a Cancel card', async () => {
		const withoutCard = await setup()
		await release(withoutCard.held.id)
		await ensureSentReceiptCard(db, withoutCard.held.id)
		expect(
			await cardEvents(withoutCard.workspace.id, HELD_SEND_RECEIPT_POSTED_ACTION),
		).toHaveLength(0)

		const s = await setup()
		await ensureCancelCard(db, s.held)
		// Still waiting: nothing to receipt yet.
		await ensureSentReceiptCard(db, s.held.id)
		expect(await cardEvents(s.workspace.id, HELD_SEND_RECEIPT_POSTED_ACTION)).toHaveLength(0)
		await release(s.held.id)
		await ensureSentReceiptCard(db, s.held.id)
		await ensureSentReceiptCard(db, s.held.id)
		expect(await cardEvents(s.workspace.id, HELD_SEND_RECEIPT_POSTED_ACTION)).toHaveLength(1)
	})

	it('Mark wrong drops the row to Ask once, and the same words on another card do nothing', async () => {
		const s = await setup()
		await ensureCancelCard(db, s.held)
		await release(s.held.id)
		await ensureSentReceiptCard(db, s.held.id)
		const [posted] = await cardEvents(s.workspace.id, HELD_SEND_RECEIPT_POSTED_ACTION)
		const parentEventId = Number((posted?.data as { card_event_id: string }).card_event_id)

		expect(
			await resolveSentReceiptTap(db, {
				workspaceId: s.workspace.id,
				entityId: s.draft.id,
				parentEventId: 999999,
				content: 'Mark wrong',
			}),
		).toBeNull()

		const tap = await resolveSentReceiptTap(db, {
			workspaceId: s.workspace.id,
			entityId: s.draft.id,
			parentEventId,
			content: 'Mark wrong',
		})
		if (!tap) throw new Error('no tap')
		expect(tap.answer).toBe('mark_wrong')
		const outcome = await applySentReceiptTap(db, {
			workspaceId: s.workspace.id,
			personId: human,
			tap,
		})
		expect(outcome.ok && outcome.change).toMatchObject({
			oldRung: 'do_and_tell',
			newRung: 'check_then_do',
		})
		const [rule] = await db.select().from(mandates).where(eq(mandates.id, s.rowId))
		expect(rule?.tier).toBe('check_then_do')

		// A second tap changes nothing.
		const again = await applySentReceiptTap(db, {
			workspaceId: s.workspace.id,
			personId: human,
			tap,
		})
		expect(again.ok && again.change).toBeUndefined()
	})

	it('Looks right changes nothing, and Mark wrong on a send that has not gone says so', async () => {
		const s = await setup()
		const keep = await applySentReceiptTap(db, {
			workspaceId: s.workspace.id,
			personId: human,
			tap: { heldSendId: s.held.id, answer: 'looks_right' },
		})
		expect(keep).toEqual({ ok: true })
		const early = await applySentReceiptTap(db, {
			workspaceId: s.workspace.id,
			personId: human,
			tap: { heldSendId: s.held.id, answer: 'mark_wrong' },
		})
		expect(early.ok).toBe(false)
		const [rule] = await db.select().from(mandates).where(eq(mandates.id, s.rowId))
		expect(rule?.tier).toBe('do_and_tell')
	})
})
