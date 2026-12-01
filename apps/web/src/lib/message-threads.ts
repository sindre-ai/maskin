import type { MessageResponse, ReplyThreadParticipant, ReplyThreadSummary } from '@/lib/api'

/**
 * Whether a message belongs in the main timeline. The server returns replies
 * mixed into the newest-first pages, so the client keeps top-level messages and
 * the replies that were also sent to the channel.
 */
export function isTimelineMessage(
	message: Pick<MessageResponse, 'threadRootId' | 'threadAlsoInChannel'>,
): boolean {
	return message.threadRootId == null || message.threadAlsoInChannel === true
}

/**
 * The root a messages query key is scoped to: the numeric `thread_root_id` when
 * the filters object (index 4) carries one, otherwise null. Main-list keys
 * (`{ limit }`) and unrelated keys give null.
 */
export function threadRootOfQueryKey(key: readonly unknown[]): number | null {
	const filters = key[4]
	if (typeof filters !== 'object' || filters === null) return null
	const root = (filters as { thread_root_id?: unknown }).thread_root_id
	return typeof root === 'number' ? root : null
}

/**
 * Who a reply is addressed to by default: the root's author when it is an agent
 * other than the sender, otherwise the first agent participant other than the
 * sender. Agents only, never humans.
 */
export function defaultReplyRecipient(
	root: Pick<MessageResponse, 'actorId' | 'actorName' | 'actorType'>,
	participants: readonly ReplyThreadParticipant[],
	selfId: string | null | undefined,
): { id: string; name: string } | null {
	if (root.actorType === 'agent' && root.actorId !== selfId) {
		return { id: root.actorId, name: root.actorName }
	}
	const agent = participants.find((p) => p.actorType === 'agent' && p.actorId !== selfId)
	return agent ? { id: agent.actorId, name: agent.actorName } : null
}

/**
 * The actors who are in one reply thread: the root's author, then everyone who has replied, once
 * each, in the order they appear. The summary's stack is folded in because it covers repliers on
 * pages that are not loaded yet.
 */
export function threadParticipantIds(
	root: Pick<MessageResponse, 'actorId'>,
	replies: readonly Pick<MessageResponse, 'actorId'>[],
	summaryParticipants: readonly Pick<ReplyThreadParticipant, 'actorId'>[] = [],
): string[] {
	return [
		...new Set([
			root.actorId,
			...replies.map((r) => r.actorId),
			...summaryParticipants.map((p) => p.actorId),
		]),
	]
}

/** "3 replies", or "2 new replies" when some are unread. */
export function replyPillLabel(
	summary: Pick<ReplyThreadSummary, 'replyCount' | 'unreadCount'>,
): string {
	const unread = summary.unreadCount > 0
	const count = unread ? summary.unreadCount : summary.replyCount
	return `${count} ${unread ? 'new ' : ''}${count === 1 ? 'reply' : 'replies'}`
}

/** The reply count a person has not seen, or the total when nothing is new. */
function replyCountWord(count: number): string {
	return `${count} ${count === 1 ? 'reply' : 'replies'}`
}

/**
 * The pill and the Threads list row say the same thing: "2 new replies · 14:52" when some are
 * unread (the number is the replies not yet seen), "3 replies · last 14:52" when none are. `time`
 * is the clock text of the last reply, already formatted; without one the time part is left out.
 */
export function threadStateLabel(
	summary: Pick<ReplyThreadSummary, 'replyCount' | 'unreadCount'>,
	time?: string | null,
	options: { lastWord?: boolean } = {},
): string {
	const unread = summary.unreadCount > 0
	const head = unread
		? `${summary.unreadCount} new ${summary.unreadCount === 1 ? 'reply' : 'replies'}`
		: replyCountWord(summary.replyCount)
	if (!time) return head
	return unread || options.lastWord === false
		? `${head} \u00b7 ${time}`
		: `${head} \u00b7 last ${time}`
}

/** Replies the person has not seen across a set of threads, as the number of threads with news. */
export function unreadThreadCount(
	threads: readonly { thread: Pick<ReplyThreadSummary, 'unreadCount'> }[],
): number {
	return threads.filter((t) => t.thread.unreadCount > 0).length
}

/** Unread threads first, then the rest by last reply, newest first. Stable for equal keys. */
export function sortThreadsUnreadFirst<
	T extends { thread: Pick<ReplyThreadSummary, 'unreadCount' | 'lastReplyAt'> },
>(threads: readonly T[]): T[] {
	return threads
		.map((t, index) => ({ t, index }))
		.sort((a, b) => {
			const ua = a.t.thread.unreadCount > 0 ? 1 : 0
			const ub = b.t.thread.unreadCount > 0 ? 1 : 0
			if (ua !== ub) return ub - ua
			const ta = a.t.thread.lastReplyAt ? Date.parse(a.t.thread.lastReplyAt) : 0
			const tb = b.t.thread.lastReplyAt ? Date.parse(b.t.thread.lastReplyAt) : 0
			if (ta !== tb) return tb - ta
			return a.index - b.index
		})
		.map((x) => x.t)
}

/** "14:52" for a timestamp: the wall clock the message bubbles use, in the browser's locale. */
export function clockLabel(iso: string | null | undefined): string | null {
	if (!iso) return null
	const date = new Date(iso)
	if (Number.isNaN(date.getTime())) return null
	return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
}
