import type { Database } from '@maskin/db'
import {
	events,
	forYouDismissals,
	forYouWithdrawals,
	notifications,
	objects,
	sessions,
} from '@maskin/db/schema'
import { FOR_YOU_KIND, parseCommentDecision, parseForYouMetadata } from '@maskin/shared'
import { and, eq, gte, inArray, sql } from 'drizzle-orm'
import { TERMINAL_STATUSES } from '../services/session-lifecycle'
import { foldCommentAmendments } from './comment-amendments'

/**
 * Object statuses after which an ask about the object no longer needs anyone.
 * Workspace statuses are configurable, so this is the union of the closed
 * states the built-in object types use.
 */
export const CLOSED_OBJECT_STATUSES = [
	'done',
	'completed',
	'succeeded',
	'failed',
	'cancelled',
	'canceled',
	'closed',
	'archived',
	'shipped',
	'dismissed',
	// The workspace task status for work that was dropped. An agent that discards the task a
	// card was about must not leave the card behind.
	'discarded',
	'rejected',
]

/**
 * Ids of the decision comments among `comments` whose drafts have all been dealt with: every
 * draft names an object, and every one of those objects is closed (sent and done, skipped or
 * discarded). Sending or skipping a draft closes its task, never the card, so without this a
 * card stays on For You after its last message has gone. A card with no drafts, a draft that is
 * only text or a file, or one task still open is not finished.
 */
export async function findFinishedDraftCards(
	db: Database,
	workspaceId: string,
	comments: Array<typeof events.$inferSelect>,
): Promise<Set<number>> {
	const draftIdsByComment = new Map<number, string[] | null>()
	for (const comment of comments) {
		const data = (comment.data ?? {}) as Record<string, unknown>
		const decision = parseCommentDecision(data.decision)
		const drafts = [...(decision?.draft ? [decision.draft] : []), ...(decision?.drafts ?? [])]
		if (drafts.length === 0) continue
		draftIdsByComment.set(
			Number(comment.id),
			drafts.every((d) => d.object_id) ? drafts.map((d) => d.object_id as string) : null,
		)
	}
	const draftObjectIds = [...new Set([...draftIdsByComment.values()].flatMap((ids) => ids ?? []))]
	if (draftObjectIds.length === 0) return new Set()

	const rows = await db
		.select({ id: objects.id, status: objects.status })
		.from(objects)
		.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, draftObjectIds)))
	const closed = new Set(
		rows.filter((o) => CLOSED_OBJECT_STATUSES.includes(o.status ?? '')).map((o) => o.id),
	)
	const finished = new Set<number>()
	for (const [commentId, ids] of draftIdsByComment) {
		if (ids?.every((id) => closed.has(id))) finished.add(commentId)
	}
	return finished
}

/** A reply by the viewer: its id, and the id of the thread it was posted into. */
export type ViewerReply = { id: number; threadRoot: number }

/**
 * Threaded replies the viewer posted on `entityIds` after `sinceEventId`. A free comment (no
 * parent) is not here: it answers nothing. The server collapses every reply to the root of its
 * thread (see POST /api/events), so a reply to a card and a reply to a reply under it both
 * carry the card as their parent, and an option tap is such a reply: the web feed card and the
 * iOS action handler post the option with the card's event id as the parent.
 */
export async function findViewerReplies(
	db: Database,
	workspaceId: string,
	actorId: string,
	entityIds: string[],
	sinceEventId: number,
): Promise<ViewerReply[]> {
	if (entityIds.length === 0) return []
	const rows = await db
		.select({ id: events.id, parent: sql<string | null>`${events.data}->>'parentEventId'` })
		.from(events)
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.action, 'commented'),
				eq(events.actorId, actorId),
				inArray(events.entityId, entityIds),
				gte(events.id, sinceEventId),
				sql`${events.data}->>'parentEventId' IS NOT NULL`,
			),
		)
	return rows.flatMap((r) => {
		const threadRoot = Number(r.parent)
		return Number.isFinite(threadRoot) && threadRoot > 0 ? [{ id: Number(r.id), threadRoot }] : []
	})
}

/**
 * Whether the viewer answered the card raised by `comment`: a threaded reply into the comment's
 * own thread, posted after it. A comment with no parent is its own thread root. Only a reply
 * counts, so a free comment on the object does not, and a reply to an older card on the same
 * object does not retire a newer card. When a card is itself a reply inside a longer thread, a
 * reply posted after it in that thread counts, because replies are stored against the root and
 * do not say which sibling they answered.
 */
export function isCardAnswered(
	comment: typeof events.$inferSelect,
	replies: ViewerReply[],
): boolean {
	const parent = Number((comment.data as { parentEventId?: unknown } | null)?.parentEventId)
	const root = Number.isFinite(parent) && parent > 0 ? parent : Number(comment.id)
	return replies.some((r) => r.threadRoot === root && r.id > Number(comment.id))
}

/** Source comments the viewer pressed Dismiss on, among `sourceIds`. */
export async function findDismissedSourceIds(
	db: Database,
	workspaceId: string,
	actorId: string,
	sourceIds: number[],
): Promise<Set<number>> {
	if (sourceIds.length === 0) return new Set()
	const rows = await db
		.select({ id: forYouDismissals.sourceCommentId })
		.from(forYouDismissals)
		.where(
			and(
				eq(forYouDismissals.workspaceId, workspaceId),
				eq(forYouDismissals.actorId, actorId),
				inArray(forYouDismissals.sourceCommentId, sourceIds),
			),
		)
	return new Set(rows.map((r) => Number(r.id)))
}

/**
 * Source comments whose card was withdrawn, among `sourceIds`. Global, not per person: the
 * writing agent (or the Chief of Staff) retired the card, so nobody is shown it.
 */
export async function findWithdrawnSourceIds(
	db: Database,
	workspaceId: string,
	sourceIds: number[],
): Promise<Set<number>> {
	if (sourceIds.length === 0) return new Set()
	const rows = await db
		.select({ id: forYouWithdrawals.sourceCommentId })
		.from(forYouWithdrawals)
		.where(
			and(
				eq(forYouWithdrawals.workspaceId, workspaceId),
				inArray(forYouWithdrawals.sourceCommentId, sourceIds),
			),
		)
	return new Set(rows.map((r) => Number(r.id)))
}

/**
 * Newest event id per entity, for the entities that have any. One index probe per entity
 * (`events_ws_entity_id_idx` is ordered by id), instead of `max(id) GROUP BY entity_id`, which
 * reads every entity's whole event history.
 */
export async function findNewestEventIds(
	db: Database,
	workspaceId: string,
	entityIds: string[],
): Promise<Map<string, number>> {
	const newest = new Map<string, number>()
	const ids = [...new Set(entityIds)]
	if (ids.length === 0) return newest
	const rows = await db.execute<{ entity_id: string; id: string | number }>(sql`
		SELECT x.entity_id, e.id
		FROM unnest(${sql.raw('ARRAY[')}${sql.join(
			ids.map((id) => sql`${id}::uuid`),
			sql`, `,
		)}${sql.raw(']')}) AS x(entity_id)
		JOIN LATERAL (
			SELECT id FROM events
			WHERE workspace_id = ${workspaceId} AND entity_id = x.entity_id
			ORDER BY id DESC
			LIMIT 1
		) e ON true
	`)
	for (const r of rows) newest.set(r.entity_id, Number(r.id ?? 0))
	return newest
}

/** Whether a comment asks the person for a call: a decision block, which is also where drafts live. */
function carriesDecision(comment: typeof events.$inferSelect | undefined): boolean {
	const data = (comment?.data ?? {}) as Record<string, unknown>
	return parseCommentDecision(data.decision) !== null
}

export type ForYouCard = {
	row: typeof notifications.$inferSelect
	meta: NonNullable<ReturnType<typeof parseForYouMetadata>>
}

export type VisibleForYou = {
	/** Cards that are still live, in the order the For You list shows them. */
	cards: ForYouCard[]
	objectById: Map<string, typeof objects.$inferSelect>
	sourceById: Map<number, typeof events.$inferSelect>
	/** Newest event on each object a source-less card names; what reading it moves the position to. */
	newestEventByEntity: Map<string, number>
}

/** What decides whether a For You card shows, loaded once for a batch of cards. */
export type ForYouContext = {
	objectById: Map<string, typeof objects.$inferSelect>
	/** Session id to its status and the actor it belongs to. */
	sessionById: Map<string, { status: string; actorId: string }>
	sourceById: Map<number, typeof events.$inferSelect>
	finishedDraftCards: Set<number>
	viewerReplies: ViewerReply[]
	dismissedIds: Set<number>
	withdrawnIds: Set<number>
}

/** The parts of a notification row the visibility rules read. */
export type ForYouCardRow = Pick<
	typeof notifications.$inferSelect,
	'objectId' | 'sessionId' | 'sourceActorId'
>

type ForYouCandidate = { row: ForYouCardRow; meta: ForYouCard['meta'] }

/** Reads everything `forYouHiddenReason` needs for `candidates`, in a few queries. */
export async function loadForYouContext(
	db: Database,
	workspaceId: string,
	actorId: string,
	candidates: ForYouCandidate[],
): Promise<ForYouContext> {
	const objectIds = [
		...new Set(candidates.flatMap((x) => (x.row.objectId ? [x.row.objectId] : []))),
	]
	const sessionIds = [
		...new Set(candidates.flatMap((x) => (x.row.sessionId ? [x.row.sessionId] : []))),
	]

	const [objectRows, sessionRows] = await Promise.all([
		objectIds.length
			? db
					.select()
					.from(objects)
					.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, objectIds)))
			: [],
		sessionIds.length
			? db
					.select({ id: sessions.id, status: sessions.status, actorId: sessions.actorId })
					.from(sessions)
					.where(and(eq(sessions.workspaceId, workspaceId), inArray(sessions.id, sessionIds)))
			: [],
	])
	const objectById = new Map(objectRows.map((o) => [o.id, o]))
	const sessionById = new Map(
		sessionRows.map((s) => [s.id, { status: s.status, actorId: s.actorId }]),
	)

	// Source comments, and any reply by the viewer after them, in two queries.
	const sourceIds = candidates.flatMap((x) =>
		x.meta.source_comment_id !== undefined ? [x.meta.source_comment_id] : [],
	)
	const sourceRows = sourceIds.length
		? await foldCommentAmendments(
				db,
				await db
					.select()
					.from(events)
					.where(and(eq(events.workspaceId, workspaceId), inArray(events.id, sourceIds))),
			)
		: []
	const sourceById = new Map(sourceRows.map((e) => [e.id, e]))

	// Four independent reads, at most four in flight: the pool is small and shared.
	const [finishedDraftCards, viewerReplies, dismissedIds, withdrawnIds] = await Promise.all([
		findFinishedDraftCards(db, workspaceId, sourceRows),
		findViewerReplies(
			db,
			workspaceId,
			actorId,
			objectIds,
			Math.min(...sourceIds, Number.MAX_SAFE_INTEGER),
		),
		findDismissedSourceIds(db, workspaceId, actorId, sourceIds),
		findWithdrawnSourceIds(db, workspaceId, sourceIds),
	])
	return {
		objectById,
		sessionById,
		sourceById,
		finishedDraftCards,
		viewerReplies,
		dismissedIds,
		withdrawnIds,
	}
}

/**
 * Why a For You card does not show, in words the writer can act on, or null when it shows. The
 * list filters with this, and the create route refuses a card that has a reason, so a card the
 * list would silently drop is never accepted in the first place.
 */
export function forYouHiddenReason(
	{ row, meta }: ForYouCandidate,
	ctx: ForYouContext,
): string | null {
	const sourceId = meta.source_comment_id
	const session = row.sessionId ? ctx.sessionById.get(row.sessionId) : undefined
	// Only the session of the agent that wrote the card is tied to it. A session id that belongs
	// to another agent (the one that asked the writer to post the card) says nothing about
	// whether the card is still live, so it must not hide it.
	if (
		session &&
		(TERMINAL_STATUSES as readonly string[]).includes(session.status) &&
		session.actorId === row.sourceActorId
	) {
		// An ended session has nobody left to answer a question, but a card that asks for
		// an approval or carries a draft is still the person's to act on.
		const source = sourceId !== undefined ? ctx.sourceById.get(sourceId) : undefined
		if (!carriesDecision(source)) {
			return 'its session_id names a session that has ended and its source comment carries no decision. Leave session_id out, or point source_comment_id at a comment with a decision block'
		}
	}
	// Retired by its writer or the Chief of Staff. Outside the object branch below, so a
	// card with a source comment but no object is dropped too.
	if (sourceId !== undefined && ctx.withdrawnIds.has(sourceId)) {
		return `its source comment ${sourceId} was withdrawn, so every card pointing at it is hidden. Point source_comment_id at a live comment`
	}
	// No expiry check here: a curated item is a pointer the Chief of Staff keeps fresh, not the
	// card itself, so a passed deadline on its source comment does not retire it. Cards that
	// really carry a deadline are filtered by their own expiry check in for-you-items.
	// Every message the card offered has been sent or skipped: nothing left to approve.
	if (sourceId !== undefined && ctx.finishedDraftCards.has(sourceId)) {
		return `every draft on its source comment ${sourceId} has been sent or skipped, so there is nothing left to approve`
	}
	if (row.objectId) {
		const obj = ctx.objectById.get(row.objectId)
		// Deleted (FK set null would have cleared it) or closed: nothing left to decide.
		if (!obj) return 'its object is not in this workspace'
		if (CLOSED_OBJECT_STATUSES.includes(obj.status ?? '')) {
			return `its object is ${obj.status}, which is closed, so there is nothing left to decide`
		}
		// The ask names the state it assumed ("move to active" assumes "proposed").
		// Once the object is anywhere else, the ask is already moot.
		if (meta.only_while_status && !meta.only_while_status.includes(obj.status ?? '')) {
			return `its object is ${obj.status}, not one of only_while_status (${meta.only_while_status.join(', ')})`
		}
		if (sourceId !== undefined) {
			// Only an answer or a Dismiss retires a card that has a source comment. Opening
			// the page moves the read position, and a free comment is not an answer. A card
			// with no source comment has no answer to give: Dismiss sets its status, which
			// the list query already filters on.
			if (ctx.dismissedIds.has(sourceId)) {
				return `the person already dismissed source comment ${sourceId}, and a dismissal hides every card that points at it. Point source_comment_id at a new comment`
			}
			const source = ctx.sourceById.get(sourceId)
			if (source && isCardAnswered(source, ctx.viewerReplies)) {
				return `the person already replied to source comment ${sourceId}. Point source_comment_id at a new comment`
			}
		}
	}
	return null
}

/**
 * The For You cards `GET /api/for-you` shows for one actor in one workspace: pending/seen
 * `needs_input` rows of kind FOR_YOU_KIND, minus the ones that `forYouHiddenReason` rules out
 * (an ended session of the card's own writer, a closed or moved-on object, a withdrawal, a
 * Dismiss or an answer). Shared with the briefing and
 * lifecycle pushes so a push never counts something the app does not show. A card with a source
 * comment is retired only by a threaded reply to it (an option tap is one), by Dismiss, or by a
 * withdrawal from its writer or the Chief of Staff; the
 * read position and free comments no longer count. A card with no source comment is retired
 * only by Dismiss; reading its object does not retire it.
 */
export async function loadVisibleForYou(
	db: Database,
	workspaceId: string,
	actorId: string,
): Promise<VisibleForYou> {
	const rows = await db
		.select()
		.from(notifications)
		.where(
			and(
				eq(notifications.workspaceId, workspaceId),
				eq(notifications.targetActorId, actorId),
				eq(notifications.type, 'needs_input'),
				inArray(notifications.status, ['pending', 'seen']),
				sql`${notifications.metadata}->>'kind' = ${FOR_YOU_KIND}`,
			),
		)

	const candidates = rows.flatMap((row) => {
		const meta = parseForYouMetadata(row.metadata)
		return meta ? [{ row, meta }] : []
	})
	if (candidates.length === 0) {
		return {
			cards: [],
			objectById: new Map(),
			sourceById: new Map(),
			newestEventByEntity: new Map(),
		}
	}

	const ctx = await loadForYouContext(db, workspaceId, actorId, candidates)
	const { objectById, sourceById } = ctx
	const noSource = candidates.filter(
		({ row, meta }) => row.objectId && meta.source_comment_id === undefined,
	)

	// What reading a source-less curated item moves the position to: the newest activity on its
	// object. Reading does not retire the item; only Dismiss, a closed object or a moved-on
	// status does.
	const newestEventByEntity = await findNewestEventIds(
		db,
		workspaceId,
		noSource.map(({ row }) => row.objectId as string),
	)

	const cards = candidates
		.filter((candidate) => forYouHiddenReason(candidate, ctx) === null)
		.sort(
			(a, b) =>
				a.meta.rank - b.meta.rank ||
				(b.row.createdAt?.getTime() ?? 0) - (a.row.createdAt?.getTime() ?? 0),
		)

	return { cards, objectById, sourceById, newestEventByEntity }
}
