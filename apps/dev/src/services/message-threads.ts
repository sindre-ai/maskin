import type { Database } from '@maskin/db'
import {
	actors,
	conversationParticipants,
	conversations,
	messageThreadReads,
	messages,
} from '@maskin/db/schema'
import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

export type ThreadParticipant = { actorId: string; actorName: string; actorType: string }

export type ThreadSummary = {
	replyCount: number
	lastReplyId: number
	lastReplyAt: string | null
	/** Replies by others newer than the caller's thread read cursor. */
	unreadCount: number
	/** Root author first, then repliers in first-reply order; at most `PARTICIPANT_LIMIT`. */
	participants: ThreadParticipant[]
}

const PARTICIPANT_LIMIT = 3

/**
 * Replies a person can read. A helper's result handed back to an agent and a card button's
 * nudge are delivered to the agent but hidden by both clients, so they are not counted,
 * not unread, and their author is not in the avatar stack.
 */
const shownInThread = sql`(${messages.metadata}->>'helper_return') IS NULL AND coalesce(${messages.metadata}->>'hidden_from_chat', 'false') <> 'true'`

/**
 * Reply counts, unread counts and avatar stacks for a set of thread roots.
 * Roots with no replies are absent from the result.
 */
export async function loadThreadSummaries(
	db: Database,
	callerId: string,
	roots: { id: number; actorId: string }[],
): Promise<Map<number, ThreadSummary>> {
	const out = new Map<number, ThreadSummary>()
	if (roots.length === 0) return out
	const rootIds = roots.map((r) => r.id)

	const agg = await db
		.select({
			rootId: messages.threadRootId,
			replyCount: sql<number>`count(*)::int`,
			lastReplyId: sql<number>`max(${messages.id})::int`,
			lastReplyAt: sql<Date | null>`max(${messages.createdAt})`,
			unreadCount: sql<number>`count(*) FILTER (WHERE ${messages.actorId} <> ${callerId} AND ${messages.id} > COALESCE(${messageThreadReads.lastReadMessageId}, 0))::int`,
		})
		.from(messages)
		.leftJoin(
			messageThreadReads,
			and(
				eq(messageThreadReads.rootMessageId, messages.threadRootId),
				eq(messageThreadReads.actorId, callerId),
			),
		)
		.where(and(inArray(messages.threadRootId, rootIds), shownInThread))
		.groupBy(messages.threadRootId)

	const repliers = await db
		.select({
			rootId: messages.threadRootId,
			actorId: actors.id,
			actorName: actors.name,
			actorType: actors.type,
		})
		.from(messages)
		.innerJoin(actors, eq(actors.id, messages.actorId))
		.where(and(inArray(messages.threadRootId, rootIds), shownInThread))
		.orderBy(messages.id)

	const rootAuthorIds = [...new Set(roots.map((r) => r.actorId))]
	const authors = await db
		.select({ actorId: actors.id, actorName: actors.name, actorType: actors.type })
		.from(actors)
		.where(inArray(actors.id, rootAuthorIds))
	const authorById = new Map(authors.map((a) => [a.actorId, a]))

	const stacks = new Map<number, ThreadParticipant[]>()
	for (const root of roots) {
		const a = authorById.get(root.actorId)
		stacks.set(root.id, a ? [a] : [])
	}
	for (const r of repliers) {
		if (r.rootId === null) continue
		const stack = stacks.get(r.rootId)
		if (!stack || stack.length >= PARTICIPANT_LIMIT) continue
		if (stack.some((p) => p.actorId === r.actorId)) continue
		stack.push({ actorId: r.actorId, actorName: r.actorName, actorType: r.actorType })
	}

	for (const a of agg) {
		if (a.rootId === null) continue
		const last = a.lastReplyAt ? new Date(a.lastReplyAt) : null
		out.set(a.rootId, {
			replyCount: a.replyCount,
			lastReplyId: a.lastReplyId,
			lastReplyAt: last ? last.toISOString() : null,
			unreadCount: a.unreadCount,
			participants: stacks.get(a.rootId) ?? [],
		})
	}
	return out
}

/**
 * The caller has joined the thread a reply sits in: they wrote its root, wrote a reply in it, or
 * were mentioned in the root or a reply. Meant for a query over `messages` that has set
 * `thread_root_id`; the thread's messages are the root and every reply to it.
 */
function callerJoinedThread(callerId: string) {
	return sql`EXISTS (
		SELECT 1 FROM messages thread_member
		WHERE (thread_member.id = ${messages.threadRootId} OR thread_member.thread_root_id = ${messages.threadRootId})
		AND (thread_member.actor_id = ${callerId} OR thread_member.metadata->'mentions' @> ${JSON.stringify([callerId])}::jsonb)
	)`
}

/**
 * Replies the caller has not seen in the threads of each chat: the sum of every thread's own new
 * count (loadThreadSummaries), so the number on a chat's row and the pills inside it always agree.
 * A chat with none is absent from the result. Replies by the caller never count.
 * Only threads the caller has joined count (see callerJoinedThread): news in a thread they never
 * took part in is not something they can act on.
 */
export async function loadUnreadThreadReplyCounts(
	db: Database,
	callerId: string,
	conversationIds: string[],
): Promise<Map<string, number>> {
	if (conversationIds.length === 0) return new Map()
	const rows = await db
		.select({
			conversationId: messages.conversationId,
			unreadCount: sql<number>`count(*)::int`,
		})
		.from(messages)
		.leftJoin(
			messageThreadReads,
			and(
				eq(messageThreadReads.rootMessageId, messages.threadRootId),
				eq(messageThreadReads.actorId, callerId),
			),
		)
		.where(
			and(
				inArray(messages.conversationId, conversationIds),
				isNotNull(messages.threadRootId),
				ne(messages.actorId, callerId),
				sql`${messages.id} > COALESCE(${messageThreadReads.lastReadMessageId}, 0)`,
				shownInThread,
				callerJoinedThread(callerId),
			),
		)
		.groupBy(messages.conversationId)
	return new Map(rows.map((r) => [r.conversationId, r.unreadCount]))
}

/**
 * Root ids of the threads the caller is in — they wrote the root or replied to
 * it — across conversations they are an active participant of in the workspace,
 * most recently active first.
 */
export async function listCallerThreadRootIds(
	db: Database,
	args: { callerId: string; workspaceId: string; limit: number; conversationId?: string },
): Promise<number[]> {
	const root = alias(messages, 'root')
	const rows = await db
		.select({ rootId: messages.threadRootId })
		.from(messages)
		.innerJoin(root, eq(root.id, messages.threadRootId))
		.innerJoin(conversations, eq(conversations.id, messages.conversationId))
		.innerJoin(
			conversationParticipants,
			and(
				eq(conversationParticipants.conversationId, conversations.id),
				eq(conversationParticipants.actorId, args.callerId),
				isNull(conversationParticipants.leftAt),
			),
		)
		.where(
			and(
				eq(conversations.workspaceId, args.workspaceId),
				// A deleted chat has no threads to show.
				isNull(conversations.deletedAt),
				isNotNull(messages.threadRootId),
				...(args.conversationId ? [eq(conversations.id, args.conversationId)] : []),
			),
		)
		.groupBy(messages.threadRootId, root.actorId)
		// Everything in one chat (the caller's participation, joined above, is what lets them see it);
		// otherwise only threads the caller started or replied in.
		.having(
			args.conversationId
				? undefined
				: sql`bool_or(${messages.actorId} = ${args.callerId}) OR ${root.actorId} = ${args.callerId}`,
		)
		.orderBy(desc(sql`max(${messages.id})`))
		.limit(args.limit)
	return rows.flatMap((r) => (r.rootId === null ? [] : [r.rootId]))
}
