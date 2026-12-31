/**
 * decision-evidence.ts — what a person does counts as evidence of a decision, even with no words
 * (bet "Protokol decision record", task "Count edits, ignores and reverts as evidence").
 *
 * Three marks, each plain code over events the server already has. No model call, and only ids,
 * labels and dates are stored, never the text that was edited or the title of what was moved:
 *   - edited:   a person changed a draft, then approved it (approved event after a person's edit);
 *   - ignored:  a draft put on a decision card, or a proposed record, sat 7 days with no answer;
 *   - reverted: a person moved a bet or a finished task's status back within 7 days of the move.
 *
 * A mark lands on the record for that action. A status move already has one when it was made after
 * action-decision-record.ts shipped, found by what it touched (target, from, to) and the minute it
 * was made. Every other action is found by metadata.action_key, which this file sets to
 * evidence:<what>:<event id>. When the action has no record, one is written, source action. A mark
 * is added once: the same event never marks twice, so a second pass or a second server instance
 * changes nothing. Cards that were dismissed, withdrawn or ran out are the card
 * record's business (decision-record.ts) and are left alone here, so nothing is counted twice.
 */
import type { Database, Transaction } from '@maskin/db'
import { events, actors, forYouWithdrawals, objects } from '@maskin/db/schema'
import {
	DECISION_EVIDENCE_MARKS,
	DECISION_TYPE,
	type DecisionEvidenceMark,
	type DecisionSource,
} from '@maskin/ext-decisions/shared'
import { OBJECT_DIFF_FIELDS, computeChanges, readChanges } from '@maskin/shared'
import { and, asc, eq, gt, gte, inArray, lt, notExists, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { capturePosthogEvent } from './analytics/posthog'
import { recordEvent } from './events/record-event'
import { logger } from './logger'

export const DAY_MS = 24 * 60 * 60_000
/** A draft or proposal with no answer for this long is marked ignored. */
export const IGNORED_AFTER_MS = 7 * DAY_MS
/** A status move undone within this long of the first move is a revert. */
export const REVERT_WINDOW_MS = 7 * DAY_MS

/** How far from a move the record the action wrote for it may be dated. */
const MOVE_RECORD_SLACK_MS = 60_000

/** Task statuses that count as "finished" for a revert: the same ones the action record covers. */
const FINISHED_TASK_STATUSES = new Set(['done', 'discarded'])
/** Metadata keys of a draft that are part of what the person approves, next to the content. */
const DRAFT_TEXT_METADATA_KEYS = ['to', 'subject']

const LABELS: Record<DecisionEvidenceMark, { title: string; allowedBy: string }> = {
	edited: {
		title: 'Draft edited before approval',
		allowedBy: 'A person edited the draft, then approved it',
	},
	ignored: {
		title: 'Left with no answer',
		allowedBy: 'A draft or proposal sat with no answer for 7 days',
	},
	reverted: {
		title: 'Status moved back',
		allowedBy: 'A person moved the status back within 7 days',
	},
}

// ── The marks on a record ───────────────────────────────────────────────────

/** The marks listed in an evidence field, in the fixed order, dropping anything unknown. */
export function parseEvidence(value: unknown): DecisionEvidenceMark[] {
	if (typeof value !== 'string') return []
	const listed = new Set(value.split(',').map((part) => part.trim()))
	return DECISION_EVIDENCE_MARKS.filter((mark) => listed.has(mark))
}

/** The evidence field after adding a mark. Once only, in the fixed order. */
export function withMark(value: unknown, mark: DecisionEvidenceMark): string {
	return DECISION_EVIDENCE_MARKS.filter((m) => m === mark || parseEvidence(value).includes(m)).join(
		',',
	)
}

export interface AddEvidenceParams {
	workspaceId: string
	/** Names the action: evidence:<what>:<event id>. The record's metadata.action_key. */
	actionKey: string
	/** A status move's own record, written by the action itself, found by what it touched. */
	statusMove?: { targetType: string; targetId: string; from: string; to: string; at: Date }
	/** The decision card a person answered with this act. Its record (metadata.card_id) is the one marked. */
	cardId?: number
	mark: DecisionEvidenceMark
	/** The person whose act this is (the one who edited, left it, or moved the status back). */
	actorId: string
	/** When it happened. Becomes reverted_at for a revert. */
	at: Date
	/** Who made the call a new record is about, when the action has none. Defaults to actorId. */
	ownerId?: string
}

export type AddEvidenceResult = 'marked' | 'created' | 'unchanged'

/**
 * Adds one mark to the record for an action, or writes the record when there is none. Never
 * throws: a failed mark is logged and the pass goes on.
 */
export async function addEvidence(
	db: Database,
	params: AddEvidenceParams,
): Promise<AddEvidenceResult> {
	try {
		const result = await db.transaction(async (tx) => {
			// One writer per action at a time, so two passes or two instances cannot both insert.
			await tx.execute(
				sql`SELECT pg_advisory_xact_lock(hashtext(${`decision-evidence:${params.workspaceId}:${params.actionKey}`}))`,
			)
			const existing = await findRecord(tx, params)
			if (!existing) return await insertWithMark(tx, params)
			return await markExisting(tx, existing, params)
		})
		if (result !== 'unchanged') {
			await trackEvidence({
				workspaceId: params.workspaceId,
				actorId: params.actorId,
				mark: params.mark,
				createdRecord: result === 'created',
			})
		}
		return result
	} catch (err) {
		logger.warn('Decision evidence not written', {
			workspaceId: params.workspaceId,
			actionKey: params.actionKey,
			mark: params.mark,
			error: String(err),
		})
		return 'unchanged'
	}
}

/**
 * The record for the action: by its own key, else the answered card's record, else a status move's
 * record by what it touched.
 */
async function findRecord(
	tx: Transaction,
	params: AddEvidenceParams,
): Promise<typeof objects.$inferSelect | undefined> {
	const base = and(eq(objects.workspaceId, params.workspaceId), eq(objects.type, DECISION_TYPE))
	const [byKey] = await tx
		.select()
		.from(objects)
		.where(and(base, sql`${objects.metadata}->>'action_key' = ${params.actionKey}`))
		.limit(1)
	if (byKey) return byKey
	if (params.cardId !== undefined) {
		const [byCard] = await tx
			.select()
			.from(objects)
			.where(and(base, sql`${objects.metadata}->>'card_id' = ${String(params.cardId)}`))
			.limit(1)
		if (byCard) return byCard
	}
	const move = params.statusMove
	if (!move) return undefined
	// The action's own record is written in the same step as the move, so it is made within a minute.
	const [byMove] = await tx
		.select()
		.from(objects)
		.where(
			and(
				base,
				sql`${objects.metadata}->>'action_kind' = 'status_move'`,
				sql`${objects.metadata}->>'target_id' = ${move.targetId}`,
				sql`${objects.metadata}->>'from_status' = ${move.from}`,
				sql`${objects.metadata}->>'to_status' = ${move.to}`,
				gte(objects.createdAt, new Date(move.at.getTime() - MOVE_RECORD_SLACK_MS)),
				lt(objects.createdAt, new Date(move.at.getTime() + MOVE_RECORD_SLACK_MS)),
			),
		)
		.limit(1)
	return byMove
}

function revertFields(params: AddEvidenceParams): Record<string, string> {
	return params.mark === 'reverted'
		? { reverted_by: params.actorId, reverted_at: params.at.toISOString().slice(0, 10) }
		: {}
}

async function insertWithMark(tx: Transaction, params: AddEvidenceParams): Promise<'created'> {
	const owner = params.ownerId ?? params.actorId
	const label = LABELS[params.mark]
	const [record] = await tx
		.insert(objects)
		.values({
			workspaceId: params.workspaceId,
			type: DECISION_TYPE,
			title: label.title,
			status: params.mark === 'reverted' ? 'reversed' : 'decided',
			metadata: {
				source: 'action' satisfies DecisionSource,
				action_key: params.actionKey,
				...(params.statusMove
					? {
							action_kind: 'status_move',
							target_type: params.statusMove.targetType,
							target_id: params.statusMove.targetId,
							from_status: params.statusMove.from,
							to_status: params.statusMove.to,
						}
					: {}),
				what: label.title,
				decider: owner,
				allowed_by: label.allowedBy,
				evidence: withMark(undefined, params.mark),
				...revertFields(params),
			},
			driver: owner,
			createdBy: owner,
		})
		.returning({ id: objects.id })
	if (!record) throw new Error('Decision record insert returned no row')
	await recordEvent(tx, {
		workspaceId: params.workspaceId,
		actorId: owner,
		action: 'created',
		entityType: DECISION_TYPE,
		entityId: record.id,
		data: { source: 'action', action_key: params.actionKey },
	})
	return 'created'
}

async function markExisting(
	tx: Transaction,
	existing: typeof objects.$inferSelect,
	params: AddEvidenceParams,
): Promise<'marked' | 'unchanged'> {
	const meta = (existing.metadata ?? {}) as Record<string, unknown>
	if (parseEvidence(meta.evidence).includes(params.mark)) return 'unchanged'
	const nextMeta = {
		...meta,
		evidence: withMark(meta.evidence, params.mark),
		...revertFields(params),
	}
	const nextStatus = params.mark === 'reverted' ? 'reversed' : existing.status
	const [updated] = await tx
		.update(objects)
		.set({ metadata: nextMeta, status: nextStatus, updatedAt: new Date() })
		.where(eq(objects.id, existing.id))
		.returning()
	if (!updated) return 'unchanged'
	await recordEvent(tx, {
		workspaceId: existing.workspaceId,
		actorId: params.actorId,
		action: nextStatus !== existing.status ? 'status_changed' : 'updated',
		entityType: DECISION_TYPE,
		entityId: existing.id,
		data: {
			changes: computeChanges(
				existing as unknown as Record<string, unknown>,
				updated as unknown as Record<string, unknown>,
				OBJECT_DIFF_FIELDS,
			),
		},
	})
	return 'marked'
}

/** The mark happened. Counts only: the mark and whether a record had to be written. */
async function trackEvidence(p: {
	workspaceId: string
	actorId: string
	mark: DecisionEvidenceMark
	createdRecord: boolean
}): Promise<void> {
	try {
		await capturePosthogEvent('decision_evidence_marked', p.actorId, {
			workspace_id: p.workspaceId,
			mark: p.mark,
			created_record: p.createdRecord,
		})
	} catch (err) {
		logger.warn('Failed to emit decision_evidence_marked', { error: String(err) })
	}
}

// ── Finding the marks ───────────────────────────────────────────────────────

type EventRow = typeof events.$inferSelect

/** The rows of one action in the window, oldest first, written by a person. */
async function humanEvents(
	db: Database,
	workspaceId: string,
	action: string,
	since: Date,
): Promise<EventRow[]> {
	const rows = await db
		.select({ event: events })
		.from(events)
		.innerJoin(actors, and(eq(actors.id, events.actorId), eq(actors.type, 'human')))
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.action, action),
				gte(events.createdAt, since),
			),
		)
		.orderBy(asc(events.id))
	return rows.map((r) => r.event)
}

/** Whether a person's update changed the text a person approves: the content, to or subject. */
export function touchesDraftText(data: unknown): boolean {
	const changes = readChanges(data)
	if (!changes) return false
	return changes.some((change) => {
		if (change.field === 'content') return true
		if (change.field !== 'metadata') return false
		const before = (change.old ?? {}) as Record<string, unknown>
		const after = (change.new ?? {}) as Record<string, unknown>
		return DRAFT_TEXT_METADATA_KEYS.some((key) => before[key] !== after[key])
	})
}

/** The decision card an approval answered, when the person approved by replying to a card. */
function replyToEventId(data: unknown): number | undefined {
	const id = (data as { reply_to_event_id?: unknown } | null)?.reply_to_event_id
	return typeof id === 'number' && Number.isInteger(id) ? id : undefined
}

/**
 * Approvals (by a person, since the given time) of a draft that a person had edited since the
 * draft's last approval or rejection. Marks each one edited.
 */
export async function markEditedApprovals(
	db: Database,
	params: { workspaceId: string; since: Date },
): Promise<number> {
	const approvals = await humanEvents(db, params.workspaceId, 'approved', params.since)
	let marked = 0
	for (const approval of approvals) {
		const [lastAnswer] = await db
			.select({ id: events.id })
			.from(events)
			.where(
				and(
					eq(events.workspaceId, params.workspaceId),
					eq(events.entityId, approval.entityId),
					inArray(events.action, ['approved', 'rejected']),
					lt(events.id, approval.id),
				),
			)
			.orderBy(sql`${events.id} desc`)
			.limit(1)
		const edits = await db
			.select({ id: events.id, data: events.data })
			.from(events)
			.innerJoin(actors, and(eq(actors.id, events.actorId), eq(actors.type, 'human')))
			.where(
				and(
					eq(events.workspaceId, params.workspaceId),
					eq(events.entityId, approval.entityId),
					eq(events.action, 'updated'),
					gt(events.id, lastAnswer?.id ?? 0),
					lt(events.id, approval.id),
				),
			)
		if (!edits.some((edit) => touchesDraftText(edit.data))) continue
		const result = await addEvidence(db, {
			workspaceId: params.workspaceId,
			actionKey: `evidence:approval:${approval.id}`,
			cardId: replyToEventId(approval.data),
			mark: 'edited',
			actorId: approval.actorId,
			at: approval.createdAt ?? new Date(),
		})
		if (result !== 'unchanged') marked++
	}
	return marked
}

interface StatusMove {
	event: EventRow
	from: string | null
	to: string | null
}

function statusMoveOf(event: EventRow): StatusMove | null {
	const change = readChanges(event.data)?.find((c) => c.field === 'status')
	if (!change) return null
	const text = (v: unknown) => (typeof v === 'string' ? v : null)
	return { event, from: text(change.old), to: text(change.new) }
}

/**
 * Status moves back by a person, since the given time, that undo the move before them within 7
 * days. Bets: the exact reverse move. Tasks: a finished task (done or discarded) reopened to any
 * open status. Marks the first move's record reversed, or writes one when there is none.
 */
export async function markRevertedMoves(
	db: Database,
	params: { workspaceId: string; since: Date },
): Promise<number> {
	const moves = await humanEvents(db, params.workspaceId, 'status_changed', params.since)
	let marked = 0
	for (const event of moves) {
		if (event.entityType !== 'bet' && event.entityType !== 'task') continue
		const back = statusMoveOf(event)
		if (!back?.from || !back.to) continue
		const [first] = await db
			.select()
			.from(events)
			.where(
				and(
					eq(events.workspaceId, params.workspaceId),
					eq(events.entityId, event.entityId),
					eq(events.action, 'status_changed'),
					lt(events.id, event.id),
				),
			)
			.orderBy(sql`${events.id} desc`)
			.limit(1)
		if (!first) continue
		const firstMove = statusMoveOf(first)
		if (!firstMove || firstMove.to !== back.from) continue
		if (event.entityType === 'task') {
			// A finished task counts as reverted when a person reopens it to any open status.
			if (!FINISHED_TASK_STATUSES.has(firstMove.to ?? '')) continue
			if (FINISHED_TASK_STATUSES.has(back.to)) continue
		} else if (firstMove.from !== back.to) {
			// A bet only counts when the move goes back to exactly where it came from.
			continue
		}
		const gap = (event.createdAt?.getTime() ?? 0) - (first.createdAt?.getTime() ?? 0)
		if (gap > REVERT_WINDOW_MS) continue
		const result = await addEvidence(db, {
			workspaceId: params.workspaceId,
			actionKey: `evidence:status:${first.id}`,
			statusMove: {
				targetType: event.entityType,
				targetId: event.entityId,
				from: firstMove.from ?? '',
				to: firstMove.to ?? '',
				at: first.createdAt ?? new Date(),
			},
			mark: 'reverted',
			actorId: event.actorId,
			at: event.createdAt ?? new Date(),
			ownerId: first.actorId,
		})
		if (result !== 'unchanged') marked++
	}
	return marked
}

/** The draft objects a decision card carries. */
function draftObjectIds(data: unknown): string[] {
	const decision = (data as { decision?: { draft?: unknown; drafts?: unknown } } | null)?.decision
	const ids: string[] = []
	const take = (draft: unknown) => {
		const id = (draft as { object_id?: unknown } | null)?.object_id
		if (typeof id === 'string') ids.push(id)
	}
	take(decision?.draft)
	if (Array.isArray(decision?.drafts)) for (const draft of decision.drafts) take(draft)
	return ids
}

/**
 * Cards that carry a draft, posted 7 to 21 days ago, that nobody answered: no approval or no on the
 * draft, no reply from a person in the card's thread. A card that was withdrawn, that has a
 * deadline (running out is the card record's business) or that already has a card record is left
 * alone. Marks the card's record ignored, writing one when there is none.
 */
export async function markIgnoredDrafts(
	db: Database,
	params: { workspaceId: string; now: Date },
): Promise<number> {
	const newest = new Date(params.now.getTime() - IGNORED_AFTER_MS)
	const oldest = new Date(params.now.getTime() - 3 * IGNORED_AFTER_MS)
	const existing = alias(objects, 'existing_record')
	const cards = await db
		.select({
			id: events.id,
			actorId: events.actorId,
			entityId: events.entityId,
			data: events.data,
		})
		.from(events)
		.innerJoin(actors, and(eq(actors.id, events.actorId), eq(actors.type, 'agent')))
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.action, 'commented'),
				sql`${events.data}->'decision' IS NOT NULL`,
				// Only cards that carry a draft and have no deadline (running out is the card record's business).
				sql`(${events.data}->'decision'->'draft' IS NOT NULL OR ${events.data}->'decision'->'drafts' IS NOT NULL)`,
				sql`${events.data}->'decision'->>'expires_at' IS NULL`,
				gte(events.createdAt, oldest),
				lt(events.createdAt, newest),
				// A card already marked or already recorded takes no slot of the 500 and no further queries.
				notExists(
					db
						.select({ id: existing.id })
						.from(existing)
						.where(
							and(
								eq(existing.workspaceId, params.workspaceId),
								eq(existing.type, DECISION_TYPE),
								sql`(${existing.metadata}->>'action_key' = 'evidence:card:' || ${events.id}::text
									OR ${existing.metadata}->>'card_id' = ${events.id}::text)`,
							),
						),
				),
			),
		)
		// Newest first, so a busy workspace marks the cards that just crossed 7 days before older ones.
		.orderBy(sql`${events.id} desc`)
		.limit(500)
	let marked = 0
	for (const card of cards) {
		const drafts = draftObjectIds(card.data)
		if (drafts.length === 0) continue
		const [withdrawn] = await db
			.select({ id: forYouWithdrawals.sourceCommentId })
			.from(forYouWithdrawals)
			.where(eq(forYouWithdrawals.sourceCommentId, card.id))
			.limit(1)
		if (withdrawn) continue
		const [answer] = await db
			.select({ id: events.id })
			.from(events)
			.leftJoin(actors, eq(actors.id, events.actorId))
			.where(
				and(
					eq(events.workspaceId, params.workspaceId),
					gt(events.id, card.id),
					sql`(
						(${events.entityId} IN (${sql.join(
							drafts.map((id) => sql`${id}::uuid`),
							sql`, `,
						)}) AND ${events.action} IN ('approved', 'rejected', 'delivered', 'auto_sent'))
						OR (${events.entityId} = ${card.entityId}::uuid AND ${events.action} = 'commented'
							AND ${events.data}->>'parentEventId' = ${String(card.id)} AND ${actors.type} = 'human')
					)`,
				),
			)
			.limit(1)
		if (answer) continue
		const result = await addEvidence(db, {
			workspaceId: params.workspaceId,
			actionKey: `evidence:card:${card.id}`,
			mark: 'ignored',
			actorId: card.actorId,
			at: params.now,
		})
		if (result !== 'unchanged') marked++
	}
	return marked
}

/** Proposed records (written by the word-pass tasks) that sat 7 days with no confirm or drop. */
export async function markIgnoredProposals(
	db: Database,
	params: { workspaceId: string; now: Date },
): Promise<number> {
	const cutoff = new Date(params.now.getTime() - IGNORED_AFTER_MS)
	const rows = await db
		.select()
		.from(objects)
		.where(
			and(
				eq(objects.workspaceId, params.workspaceId),
				eq(objects.type, DECISION_TYPE),
				eq(objects.status, 'proposed'),
				lt(objects.createdAt, cutoff),
			),
		)
		.limit(500)
	let marked = 0
	for (const row of rows) {
		const meta = (row.metadata ?? {}) as Record<string, unknown>
		if (parseEvidence(meta.evidence).includes('ignored')) continue
		const [updated] = await db
			.update(objects)
			.set({
				metadata: { ...meta, evidence: withMark(meta.evidence, 'ignored') },
				updatedAt: new Date(),
			})
			.where(and(eq(objects.id, row.id), eq(objects.status, 'proposed')))
			.returning({ id: objects.id })
		if (!updated) continue
		const actorId = row.createdBy ?? row.driver
		if (actorId) {
			await recordEvent(db, {
				workspaceId: row.workspaceId,
				actorId,
				action: 'updated',
				entityType: DECISION_TYPE,
				entityId: row.id,
				data: { evidence: 'ignored' },
			})
		}
		marked++
	}
	return marked
}
