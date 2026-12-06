import type { Database } from '@maskin/db'
import { events, actors, checkEvalCases, objects } from '@maskin/db/schema'
import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm'
import { APPROVED_ACTION } from '../object-delivery'
import { buildObjectPreview } from '../object-preview'
import type { PersonVerdict } from './scoring'

/**
 * Builds the replay set from what already happened to drafts: which ones a person approved as
 * they were, which they edited first, which they rejected. Read from the object's own event
 * log, so nothing new is stored about the past except the case rows themselves.
 *
 * What the log holds (read at main 3414d07): an `approved` event written by the person, with a
 * content hash only (so the approved text is the last content before it), and `updated` events
 * whose `data.changes` carry the old and new content. A rejection leaves no event of its own
 * today (task 7 adds one), so it is read as a person moving the draft to a discard status
 * while it was never approved.
 */

/** Statuses a person puts a draft in to turn it down. */
export const REJECT_STATUSES: readonly string[] = ['discarded', 'rejected', 'cancelled']

export interface HistoryEvent {
	id: number
	action: string
	byPerson: boolean
	data: unknown
}

export interface ClassifiedDraft {
	personVerdict: PersonVerdict
	proposedText: string | null
	finalText: string | null
}

interface Change {
	field?: string
	old?: unknown
	new?: unknown
}

function changesOf(data: unknown): Change[] {
	const changes = (data as { changes?: unknown } | null)?.changes
	return Array.isArray(changes) ? (changes as Change[]) : []
}

function contentChange(e: HistoryEvent): { old: string; new: string } | null {
	const c = changesOf(e.data).find((x) => x.field === 'content')
	if (!c) return null
	return {
		old: typeof c.old === 'string' ? c.old : '',
		new: typeof c.new === 'string' ? c.new : '',
	}
}

function rejectedBy(e: HistoryEvent): boolean {
	if (!e.byPerson || e.action !== 'status_changed') return false
	const s = changesOf(e.data).find((x) => x.field === 'status')
	return typeof s?.new === 'string' && REJECT_STATUSES.includes(s.new)
}

/** Sorts one draft's events into a person's verdict, or null when nobody has answered yet. */
export function classifyDraft(
	history: readonly HistoryEvent[],
	currentContent: string | null,
): ClassifiedDraft | null {
	const log = [...history].sort((a, b) => a.id - b.id)
	const approval = [...log].reverse().find((e) => e.action === APPROVED_ACTION && e.byPerson)
	const upTo = approval ? log.filter((e) => e.id < approval.id) : log
	const changes = upTo.flatMap((e) => {
		const c = contentChange(e)
		return c ? [{ event: e, ...c }] : []
	})
	const textAtEnd = changes.length > 0 ? (changes[changes.length - 1]?.new ?? null) : null

	if (approval) {
		const firstPersonEdit = changes.find((c) => c.event.byPerson)
		const approvedText =
			textAtEnd ??
			// no change before the approval: the text then is the old value of the first later change
			log.map(contentChange).find((c) => c !== null)?.old ??
			currentContent
		if (firstPersonEdit) {
			return {
				personVerdict: 'edited',
				proposedText: firstPersonEdit.old,
				finalText: approvedText,
			}
		}
		return { personVerdict: 'as_is', proposedText: approvedText, finalText: approvedText }
	}

	if (log.some(rejectedBy)) {
		return { personVerdict: 'rejected', proposedText: textAtEnd ?? currentContent, finalText: null }
	}
	return null
}

/** The events that decide a draft's verdict, oldest first, each marked with whether a person wrote it. */
export async function loadDraftHistory(
	db: Database,
	params: { workspaceId: string; objectId: string },
): Promise<HistoryEvent[]> {
	const rows = await db
		.select({ id: events.id, action: events.action, data: events.data, actorType: actors.type })
		.from(events)
		.innerJoin(actors, eq(actors.id, events.actorId))
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				eq(events.entityId, params.objectId),
				inArray(events.action, [APPROVED_ACTION, 'updated', 'status_changed']),
			),
		)
		.orderBy(asc(events.id))
	return rows.map((r) => ({
		id: Number(r.id),
		action: r.action,
		byPerson: r.actorType === 'human',
		data: r.data,
	}))
}

/**
 * Reads every draft a person answered since `since` and stores one past_draft case per
 * draft. Existing cases are left as they are, so a checker verdict already stored survives a
 * re-run. Returns how many cases were added.
 */
export async function buildPastDraftCases(
	db: Database,
	params: { workspaceId: string; since: Date },
): Promise<number> {
	const answered = await db
		.selectDistinct({ id: events.entityId })
		.from(events)
		.innerJoin(actors, eq(actors.id, events.actorId))
		.where(
			and(
				eq(events.workspaceId, params.workspaceId),
				gte(events.createdAt, params.since),
				eq(actors.type, 'human'),
				sql`(${events.action} = ${APPROVED_ACTION} OR (${events.action} = 'status_changed' AND ${events.data}::text ~ ${`"new": ?"(${REJECT_STATUSES.join('|')})"`}))`,
			),
		)
	let added = 0
	for (const { id } of answered) {
		const [object] = await db
			.select()
			.from(objects)
			.where(and(eq(objects.id, id), eq(objects.workspaceId, params.workspaceId)))
			.limit(1)
		if (!object) continue
		const kind = buildObjectPreview(object)?.kind
		if (!kind) continue
		const classified = classifyDraft(
			await loadDraftHistory(db, { workspaceId: params.workspaceId, objectId: id }),
			object.content,
		)
		if (!classified) continue
		const inserted = await db
			.insert(checkEvalCases)
			.values({
				workspaceId: params.workspaceId,
				kind,
				objectId: id,
				source: 'past_draft',
				proposedText: classified.proposedText,
				finalText: classified.finalText,
				personVerdict: classified.personVerdict,
			})
			.onConflictDoNothing()
			.returning({ id: checkEvalCases.id })
		added += inserted.length
	}
	return added
}
