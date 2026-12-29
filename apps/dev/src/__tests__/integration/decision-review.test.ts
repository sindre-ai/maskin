import { events, objects } from '@maskin/db/schema'
import { parseCommentDecision, validateDecisionProse } from '@maskin/shared'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const captureMock = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: captureMock }))

import {
	findDueDecisions,
	maybeRecordReviewAnswer,
	runDecisionReview,
} from '../../lib/decision-review/review'
import { applyObjectUpdate } from '../../lib/object-update'
import { ensureWorkspaceMember, insertActor, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'

/**
 * The decision review, against real Postgres: a record whose review date has come is asked once
 * (a card for a person, a comment for an agent), a protokol record is never asked, the answer
 * lands on the record, and decision_outcome_checked fires once with categories only.
 */

const NOW = new Date('2026-12-25T07:00:00Z')

async function setup(opts: {
	source?: string
	deciderType?: 'human' | 'agent'
	reviewDate?: string
}) {
	const person = getTestActorId()
	const workspace = await insertWorkspace(db, person)
	const asker = await insertActor(db, { type: 'agent', name: 'Asker' })
	await ensureWorkspaceMember(db, workspace.id, asker.id)
	let deciderId = person
	if (opts.deciderType === 'agent') {
		const agent = await insertActor(db, { type: 'agent', name: 'Decider' })
		await ensureWorkspaceMember(db, workspace.id, agent.id)
		deciderId = agent.id
	}
	const record = await insertObject(db, workspace.id, person, {
		type: 'decision',
		status: 'decided',
		title: 'Pick the supplier',
		metadata: {
			review_date: opts.reviewDate ?? '2026-12-24',
			source: opts.source ?? 'card_answer',
			decider: deciderId,
		},
	})
	return { person, workspace, asker, deciderId, record }
}

const commentsOn = (objectId: string) =>
	db
		.select()
		.from(events)
		.where(and(eq(events.entityId, objectId), eq(events.action, 'commented')))

const statusOf = async (id: string) =>
	(await db.select().from(objects).where(eq(objects.id, id)))[0]

beforeEach(() => captureMock.mockClear())

describe('daily review', () => {
	it('gives a person one card for a record whose review date was yesterday, once', async () => {
		const { record, deciderId } = await setup({})
		const first = await runDecisionReview(db, NOW)
		expect(first.asked).toBeGreaterThanOrEqual(1)
		const cards = await commentsOn(record.id)
		expect(cards).toHaveLength(1)
		const data = cards[0].data as Record<string, unknown>
		// The card must pass the shared schema, or For You shows it as a plain comment, no buttons.
		const card = parseCommentDecision(data.decision)
		expect(card).not.toBeNull()
		expect(card?.options).toHaveLength(3)
		expect(validateDecisionProse(card as never, NOW, { allowNoRecommended: true })).toEqual([])
		expect(data.mentions).toEqual([deciderId])
		expect(data.decision_review_id).toBe(record.id)
		expect((await statusOf(record.id)).status).toBe('review_due')

		await runDecisionReview(db, NOW)
		expect(await commentsOn(record.id)).toHaveLength(1)
	})

	it('gives an agent one plain comment, with no card', async () => {
		const { record, deciderId } = await setup({ deciderType: 'agent', source: 'agent_reported' })
		await runDecisionReview(db, NOW)
		const comments = await commentsOn(record.id)
		expect(comments).toHaveLength(1)
		const data = comments[0].data as Record<string, unknown>
		expect(data.decision).toBeUndefined()
		expect(data.mentions).toEqual([deciderId])
	})

	it('does not let records that cannot be asked take a place in the batch', async () => {
		// Oldest review dates sort first. Without the filter these would sit in front of the
		// askable record and, past the batch limit, block it for ever.
		const noDecider = await setup({ reviewDate: '2020-01-01' })
		await db
			.update(objects)
			.set({ metadata: { review_date: '2020-01-01', source: 'card_answer' } })
			.where(eq(objects.id, noDecider.record.id))
		const askable = await setup({})
		const due = await findDueDecisions(db, NOW)
		const ids = due.map((r) => r.id)
		expect(ids).toContain(askable.record.id)
		expect(ids).not.toContain(noDecider.record.id)
	})

	it('leaves a protokol record and a record not yet due alone', async () => {
		const protokol = await setup({ source: 'protokol' })
		const later = await setup({ reviewDate: '2026-12-26' })
		await runDecisionReview(db, NOW)
		for (const { record } of [protokol, later]) {
			expect(await commentsOn(record.id)).toHaveLength(0)
			expect((await statusOf(record.id)).status).toBe('decided')
		}
	})

	it('does not ask about a Protokol decision page (type knowledge) whose review date has passed', async () => {
		// Protokol pages are type knowledge with doc_type decision_record. The job selects objects of
		// type decision only, so a page like this must never produce a card, even if its fields and
		// status would otherwise qualify.
		const { person, workspace, deciderId } = await setup({})
		const page = await insertObject(db, workspace.id, person, {
			type: 'knowledge',
			status: 'decided',
			title: 'Pick the supplier (Protokol page)',
			metadata: {
				doc_type: 'decision_record',
				review_date: '2026-12-24',
				source: 'card_answer',
				decider: deciderId,
			},
		})
		const due = await findDueDecisions(db, NOW)
		expect(due.map((r) => r.id)).not.toContain(page.id)
		await runDecisionReview(db, NOW)
		expect(await commentsOn(page.id)).toHaveLength(0)
		expect((await statusOf(page.id)).status).toBe('decided')
	})
})

describe('the answer', () => {
	async function asked() {
		const ctx = await setup({})
		await runDecisionReview(db, NOW)
		const [card] = await commentsOn(ctx.record.id)
		return { ...ctx, cardId: Number(card.id) }
	}
	const reply = (
		ctx: { workspace: { id: string }; record: { id: string }; cardId: number },
		actorId: string,
		content: string,
	) =>
		maybeRecordReviewAnswer(db, {
			workspaceId: ctx.workspace.id,
			actorId,
			objectId: ctx.record.id,
			parentEventId: ctx.cardId,
			content,
		})

	it('writes the outcome, marks the record checked and fires the event once, categories only', async () => {
		const ctx = await asked()
		await reply(ctx, ctx.deciderId, 'It did not work')
		await reply(ctx, ctx.deciderId, 'It worked')
		const row = await statusOf(ctx.record.id)
		expect(row.status).toBe('checked')
		expect((row.metadata as Record<string, unknown>).outcome).toBe('bad')
		const calls = captureMock.mock.calls.filter((c) => c[0] === 'decision_outcome_checked')
		expect(calls).toHaveLength(1)
		expect(calls[0][2]).toMatchObject({ outcome: 'bad', decider_type: 'human', product: 'ledger' })
		expect(JSON.stringify(calls[0])).not.toContain('Pick the supplier')
	})

	it('ignores a reply from someone who did not decide, and a reply to a card the server did not draw', async () => {
		const ctx = await asked()
		const stranger = await insertActor(db, { type: 'human', name: 'Stranger' })
		await ensureWorkspaceMember(db, ctx.workspace.id, stranger.id)
		await reply(ctx, stranger.id, 'It worked')
		const [forged] = await db
			.insert(events)
			.values({
				workspaceId: ctx.workspace.id,
				actorId: ctx.asker.id,
				action: 'commented',
				entityType: 'object',
				entityId: ctx.record.id,
				data: { content: 'forged', decision: { title: 'x', summary: 'y', options: [] } },
			})
			.returning()
		await reply({ ...ctx, cardId: Number(forged.id) }, ctx.deciderId, 'It worked')
		expect((await statusOf(ctx.record.id)).status).toBe('review_due')
		expect(captureMock.mock.calls.filter((c) => c[0] === 'decision_outcome_checked')).toHaveLength(
			0,
		)
	})

	it('fires for an agent that answers by updating its own record, but never for a protokol record', async () => {
		const mine = await setup({ deciderType: 'agent', source: 'agent_reported' })
		const theirs = await setup({ source: 'protokol' })
		for (const { record, deciderId } of [mine, theirs]) {
			await db.transaction((tx) =>
				applyObjectUpdate(tx, {
					id: record.id,
					actorId: deciderId,
					body: { status: 'checked', metadata: { outcome: 'good' } },
				}),
			)
		}
		const calls = captureMock.mock.calls.filter((c) => c[0] === 'decision_outcome_checked')
		expect(calls).toHaveLength(1)
		expect(calls[0][2]).toMatchObject({ outcome: 'good', decider_type: 'agent', product: 'ledger' })
	})
})
