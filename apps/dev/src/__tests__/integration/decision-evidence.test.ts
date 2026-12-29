// What a person does counts as evidence on the decision record: a draft edited before approval, a
// draft or proposal left unanswered for 7 days, a status moved back. See lib/decision-evidence.ts.
// Plain code over events: a test fails if a model is called.

import { events, objects, workspaces } from '@maskin/db/schema'
import { DECISIONS_DEFAULT_SETTINGS } from '@maskin/ext-decisions/shared'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DAY_MS, parseEvidence, touchesDraftText, withMark } from '../../lib/decision-evidence'
import { recordEventReturning } from '../../lib/events/record-event'
import { DecisionEvidenceSweep } from '../../services/decision-evidence-sweep'
import { insertActor, insertObject, insertWorkspace } from '../factories'
import { db, getTestActorId } from './global-setup'
import { withHistoryUnlocked } from './history-unlock'

const { callLlmMock } = vi.hoisted(() => ({ callLlmMock: vi.fn() }))
vi.mock('../../services/llm-call', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../services/llm-call')>()),
	callLlm: callLlmMock,
}))

const { markEditedApprovals, markIgnoredDrafts, markIgnoredProposals, markRevertedMoves } =
	await import('../../lib/decision-evidence')

describe('decision evidence', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string
	const now = () => new Date()
	const longAgo = () => new Date(Date.now() - 30 * DAY_MS)

	beforeEach(async () => {
		callLlmMock.mockClear()
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Writer' })).id
		await db
			.update(workspaces)
			.set({
				settings: {
					enabled_modules: ['work', 'decisions'],
					statuses: DECISIONS_DEFAULT_SETTINGS.statuses,
					field_definitions: DECISIONS_DEFAULT_SETTINGS.field_definitions,
					display_names: DECISIONS_DEFAULT_SETTINGS.display_names,
				},
			})
			.where(eq(workspaces.id, workspaceId))
	})

	const records = async () =>
		await db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), eq(objects.type, 'decision')))
	const metaOf = (row: { metadata: unknown }) => (row.metadata ?? {}) as Record<string, string>

	const event = (
		actorId: string,
		action: string,
		entityType: string,
		entityId: string,
		data: unknown = null,
	) => recordEventReturning(db, { workspaceId, actorId, action, entityType, entityId, data })

	/** Moves an event's clock back, so "7 days ago" can be told apart from "now". */
	const age = async (eventId: number, daysAgo: number) =>
		await withHistoryUnlocked(db, () =>
			db
				.update(events)
				.set({ createdAt: new Date(Date.now() - daysAgo * DAY_MS) })
				.where(eq(events.id, eventId)),
		)

	describe('marks', () => {
		it('lists a mark once, in a fixed order, and ignores anything else', () => {
			expect(withMark(undefined, 'reverted')).toBe('reverted')
			expect(withMark('reverted', 'edited')).toBe('edited,reverted')
			expect(withMark('edited,reverted', 'edited')).toBe('edited,reverted')
			expect(parseEvidence('reverted, nonsense,edited')).toEqual(['edited', 'reverted'])
			expect(parseEvidence(undefined)).toEqual([])
		})

		it('only counts a change to the content, the recipient or the subject as an edit', () => {
			const change = (field: string, o: unknown, n: unknown) => ({
				changes: [{ field, old: o, new: n }],
			})
			expect(touchesDraftText(change('content', 'a', 'b'))).toBe(true)
			expect(touchesDraftText(change('metadata', { subject: 'a' }, { subject: 'b' }))).toBe(true)
			expect(touchesDraftText(change('metadata', { priority: 1 }, { priority: 2 }))).toBe(false)
			expect(touchesDraftText(change('status', 'todo', 'done'))).toBe(false)
			expect(touchesDraftText(null)).toBe(false)
		})
	})

	describe('edited', () => {
		const draft = () =>
			insertObject(db, workspaceId, agentId, { type: 'task', status: 'todo', content: 'Hello' })
		const edit = (draftId: string, actorId: string) =>
			event(actorId, 'updated', 'task', draftId, {
				changes: [{ field: 'content', old: 'Hello', new: 'Hello there' }],
			})
		const approve = (draftId: string) =>
			event(humanId, 'approved', 'task', draftId, {
				content_hash: 'h2',
				kind: 'email',
				via: 'approval',
			})

		it('marks a draft a person edited and then approved, keeping no text', async () => {
			const d = await draft()
			await edit(d.id, humanId)
			const approval = await approve(d.id)

			expect(await markEditedApprovals(db, { workspaceId, since: longAgo() })).toBe(1)
			const rows = await records()
			expect(rows).toHaveLength(1)
			const meta = metaOf(rows[0])
			expect(meta.evidence).toBe('edited')
			expect(meta.action_key).toBe(`evidence:approval:${approval.id}`)
			expect(meta.source).toBe('action')
			expect(meta.decider).toBe(humanId)
			expect(JSON.stringify(rows[0])).not.toContain('Hello there')
		})

		it('marks it once, however many passes run', async () => {
			const d = await draft()
			await edit(d.id, humanId)
			await approve(d.id)
			await markEditedApprovals(db, { workspaceId, since: longAgo() })
			expect(await markEditedApprovals(db, { workspaceId, since: longAgo() })).toBe(0)
			expect(await records()).toHaveLength(1)
		})

		it('marks nothing for a plain approval or for an edit an agent made', async () => {
			const plain = await draft()
			await approve(plain.id)
			const agentEdited = await draft()
			await edit(agentEdited.id, agentId)
			await approve(agentEdited.id)

			expect(await markEditedApprovals(db, { workspaceId, since: longAgo() })).toBe(0)
			expect(await records()).toHaveLength(0)
		})

		it('does not count an edit made before an earlier answer on the same draft', async () => {
			const d = await draft()
			await edit(d.id, humanId)
			await event(humanId, 'rejected', 'task', d.id, { content_hash: 'h1', kind: 'email' })
			await approve(d.id)
			expect(await markEditedApprovals(db, { workspaceId, since: longAgo() })).toBe(0)
		})

		it('adds the mark to the record that already exists for that approval', async () => {
			const d = await draft()
			await edit(d.id, humanId)
			const approval = await approve(d.id)
			const [existing] = await db
				.insert(objects)
				.values({
					workspaceId,
					type: 'decision',
					title: 'Sent the email',
					status: 'decided',
					metadata: { source: 'agent_reported', action_key: `evidence:approval:${approval.id}` },
					driver: humanId,
					createdBy: humanId,
				})
				.returning()

			await markEditedApprovals(db, { workspaceId, since: longAgo() })
			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0].id).toBe(existing.id)
			expect(metaOf(rows[0]).evidence).toBe('edited')
			expect(metaOf(rows[0]).source).toBe('agent_reported')
		})

		it('marks the card record, and writes no second one, when the approval answered a card', async () => {
			const d = await draft()
			await edit(d.id, humanId)
			const host = await insertObject(db, workspaceId, agentId, { type: 'task', status: 'todo' })
			const card = await event(agentId, 'commented', 'task', host.id, {
				content: 'Send it?',
				decision: { title: 'Send it?', draft: { object_id: d.id } },
			})
			await event(humanId, 'approved', 'task', d.id, {
				content_hash: 'h2',
				kind: 'email',
				via: 'reply',
				reply_to_event_id: card.id,
			})
			const [cardRecord] = await db
				.insert(objects)
				.values({
					workspaceId,
					type: 'decision',
					title: 'Send it?',
					status: 'decided',
					metadata: { source: 'card_answer', card_id: String(card.id) },
					driver: humanId,
					createdBy: humanId,
				})
				.returning()

			expect(await markEditedApprovals(db, { workspaceId, since: longAgo() })).toBe(1)
			expect(await markEditedApprovals(db, { workspaceId, since: longAgo() })).toBe(0)
			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0].id).toBe(cardRecord.id)
			expect(metaOf(rows[0]).evidence).toBe('edited')
			expect(metaOf(rows[0]).source).toBe('card_answer')
		})
	})

	describe('ignored', () => {
		const draft = () =>
			insertObject(db, workspaceId, agentId, { type: 'task', status: 'todo', content: 'Hi' })
		const host = () =>
			insertObject(db, workspaceId, agentId, { type: 'task', status: 'in_progress' })
		const card = async (hostId: string, draftId: string, daysAgo: number, extra = {}) => {
			const row = await event(agentId, 'commented', 'task', hostId, {
				content: 'Send it?',
				decision: { title: 'Send it?', draft: { object_id: draftId }, ...extra },
			})
			await age(row.id, daysAgo)
			return row
		}

		it('marks a draft card nobody answered for 7 days', async () => {
			const h = await host()
			const d = await draft()
			const c = await card(h.id, d.id, 8)

			expect(await markIgnoredDrafts(db, { workspaceId, now: now() })).toBe(1)
			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(metaOf(rows[0]).evidence).toBe('ignored')
			expect(metaOf(rows[0]).action_key).toBe(`evidence:card:${c.id}`)
			expect(await markIgnoredDrafts(db, { workspaceId, now: now() })).toBe(0)
		})

		it('leaves a card younger than 7 days alone', async () => {
			const h = await host()
			const d = await draft()
			await card(h.id, d.id, 3)
			expect(await markIgnoredDrafts(db, { workspaceId, now: now() })).toBe(0)
		})

		it('leaves alone a card that was answered, withdrawn, has a deadline or has a card record', async () => {
			const h = await host()
			const approved = await draft()
			await card(h.id, approved.id, 9)
			await event(humanId, 'approved', 'task', approved.id, { content_hash: 'h', kind: 'email' })

			const timed = await draft()
			await card(h.id, timed.id, 9, { expires_at: new Date(Date.now() - DAY_MS).toISOString() })

			const covered = await draft()
			const coveredCard = await card(h.id, covered.id, 9)
			await db.insert(objects).values({
				workspaceId,
				type: 'decision',
				title: 'Card ran out',
				status: 'decided',
				metadata: { source: 'card_answer', card_id: String(coveredCard.id) },
				driver: humanId,
				createdBy: humanId,
			})

			expect(await markIgnoredDrafts(db, { workspaceId, now: now() })).toBe(0)
			expect(await records()).toHaveLength(1)
		})

		it('marks a proposed record that sat 7 days, and no younger one', async () => {
			const insert = (daysAgo: number) =>
				db
					.insert(objects)
					.values({
						workspaceId,
						type: 'decision',
						title: 'Proposed',
						status: 'proposed',
						metadata: { source: 'agent_reported' },
						driver: humanId,
						createdBy: humanId,
						createdAt: new Date(Date.now() - daysAgo * DAY_MS),
					})
					.returning()
			const [old] = await insert(8)
			const [fresh] = await insert(2)

			expect(await markIgnoredProposals(db, { workspaceId, now: now() })).toBe(1)
			expect(await markIgnoredProposals(db, { workspaceId, now: now() })).toBe(0)
			const byId = new Map((await records()).map((r) => [r.id, r]))
			expect(metaOf(byId.get(old.id) as never).evidence).toBe('ignored')
			expect(metaOf(byId.get(fresh.id) as never).evidence).toBeUndefined()
			expect(byId.get(old.id)?.status).toBe('proposed')
		})
	})

	describe('reverted', () => {
		const move = (actorId: string, type: 'bet' | 'task', id: string, from: string, to: string) =>
			event(actorId, 'status_changed', type, id, {
				changes: [{ field: 'status', old: from, new: to }],
			})

		// The record the action itself wrote for the first move (lib/action-decision-record.ts).
		const moveRecord = (betId: string) => ({
			source: 'action',
			action_kind: 'status_move',
			action_key: 'status:written-by-the-action',
			target_type: 'bet',
			target_id: betId,
			from_status: 'define',
			to_status: 'active',
		})

		it("sets the first move's record to reversed and says who and when", async () => {
			const bet = await insertObject(db, workspaceId, agentId, { type: 'bet', status: 'active' })
			await move(agentId, 'bet', bet.id, 'define', 'active')
			const [record] = await db
				.insert(objects)
				.values({
					workspaceId,
					type: 'decision',
					title: 'Bet moved',
					status: 'decided',
					metadata: moveRecord(bet.id),
					driver: humanId,
					createdBy: humanId,
				})
				.returning()
			await move(humanId, 'bet', bet.id, 'active', 'define')

			expect(await markRevertedMoves(db, { workspaceId, since: longAgo() })).toBe(1)
			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0].id).toBe(record.id)
			expect(rows[0].status).toBe('reversed')
			const meta = metaOf(rows[0])
			expect(meta.evidence).toBe('reverted')
			expect(meta.reverted_by).toBe(humanId)
			expect(meta.reverted_at).toBe(new Date().toISOString().slice(0, 10))
			expect(await markRevertedMoves(db, { workspaceId, since: longAgo() })).toBe(0)
		})

		it('writes a new record marked reversed when the first move has none', async () => {
			const bet = await insertObject(db, workspaceId, agentId, { type: 'bet', status: 'active' })
			const first = await move(agentId, 'bet', bet.id, 'define', 'active')
			await move(humanId, 'bet', bet.id, 'active', 'define')

			await markRevertedMoves(db, { workspaceId, since: longAgo() })
			const rows = await records()
			expect(rows).toHaveLength(1)
			expect(rows[0].status).toBe('reversed')
			expect(metaOf(rows[0]).action_key).toBe(`evidence:status:${first.id}`)
			expect(metaOf(rows[0]).source).toBe('action')
			expect(metaOf(rows[0]).decider).toBe(agentId)
			expect(metaOf(rows[0]).reverted_by).toBe(humanId)
		})

		it('lists more than one mark on one record', async () => {
			const bet = await insertObject(db, workspaceId, agentId, { type: 'bet', status: 'active' })
			await move(agentId, 'bet', bet.id, 'define', 'active')
			await db.insert(objects).values({
				workspaceId,
				type: 'decision',
				title: 'Bet moved',
				status: 'decided',
				metadata: { ...moveRecord(bet.id), evidence: 'edited' },
				driver: humanId,
				createdBy: humanId,
			})
			await move(humanId, 'bet', bet.id, 'active', 'define')
			await markRevertedMoves(db, { workspaceId, since: longAgo() })
			expect(metaOf((await records())[0]).evidence).toBe('edited,reverted')
		})

		it('does not count a move back after 7 days, by an agent, or of a task not yet finished', async () => {
			const late = await insertObject(db, workspaceId, agentId, { type: 'bet', status: 'active' })
			const lateFirst = await move(agentId, 'bet', late.id, 'define', 'active')
			await age(lateFirst.id, 9)
			await move(humanId, 'bet', late.id, 'active', 'define')

			const byAgent = await insertObject(db, workspaceId, agentId, {
				type: 'bet',
				status: 'active',
			})
			await move(agentId, 'bet', byAgent.id, 'define', 'active')
			await move(agentId, 'bet', byAgent.id, 'active', 'define')

			const review = await insertObject(db, workspaceId, agentId, { type: 'task', status: 'todo' })
			await move(agentId, 'task', review.id, 'in_progress', 'in_review')
			await move(humanId, 'task', review.id, 'in_review', 'in_progress')

			expect(await markRevertedMoves(db, { workspaceId, since: longAgo() })).toBe(0)
			expect(await records()).toHaveLength(0)
		})

		it('counts a finished task a person reopens', async () => {
			const t = await insertObject(db, workspaceId, agentId, { type: 'task', status: 'todo' })
			await move(agentId, 'task', t.id, 'in_review', 'done')
			await move(humanId, 'task', t.id, 'done', 'in_progress')
			expect(await markRevertedMoves(db, { workspaceId, since: longAgo() })).toBe(1)
		})
	})

	describe('sweep', () => {
		it('runs all three over workspaces with the decisions module, and calls no model', async () => {
			const t = await insertObject(db, workspaceId, agentId, { type: 'task', status: 'todo' })
			await event(agentId, 'status_changed', 'task', t.id, {
				changes: [{ field: 'status', old: 'in_review', new: 'done' }],
			})
			await event(humanId, 'status_changed', 'task', t.id, {
				changes: [{ field: 'status', old: 'done', new: 'in_progress' }],
			})

			const counts = await new DecisionEvidenceSweep(db).tick()
			expect(counts.reverted).toBeGreaterThanOrEqual(1)
			expect((await records()).length).toBe(1)
			expect(callLlmMock).not.toHaveBeenCalled()
		})

		it('leaves a workspace without the decisions module alone', async () => {
			await db
				.update(workspaces)
				.set({ settings: { enabled_modules: ['work'] } })
				.where(eq(workspaces.id, workspaceId))
			const t = await insertObject(db, workspaceId, agentId, { type: 'task', status: 'todo' })
			await event(agentId, 'status_changed', 'task', t.id, {
				changes: [{ field: 'status', old: 'in_review', new: 'done' }],
			})
			await event(humanId, 'status_changed', 'task', t.id, {
				changes: [{ field: 'status', old: 'done', new: 'in_progress' }],
			})
			await new DecisionEvidenceSweep(db).tick()
			expect(await records()).toHaveLength(0)
		})
	})
})
