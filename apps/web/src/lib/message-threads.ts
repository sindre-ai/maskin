import type {
	MessageResponse,
	ReplyThreadListItem,
	ReplyThreadParticipant,
	ReplyThreadSummary,
} from '@/lib/api'
import { uiLocale } from '@/lib/ui-language'
import i18n from 'i18next'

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

/** The reply count a person has not seen, or the total when nothing is new. */
function replyCountWord(count: number): string {
	return i18n.t('chats:messageThreads.replies', { count })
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
		? i18n.t('chats:messageThreads.newReplies', { count: summary.unreadCount })
		: replyCountWord(summary.replyCount)
	if (!time) return head
	return unread || options.lastWord === false
		? i18n.t('chats:messageThreads.headAndTime', { head, time })
		: i18n.t('chats:messageThreads.headAndLastTime', { head, time })
}

/** Replies the person has not seen across a set of threads, as the number of threads with news. */
export function unreadThreadCount(
	threads: readonly { thread: Pick<ReplyThreadSummary, 'unreadCount'> }[],
): number {
	return threads.filter((t) => t.thread.unreadCount > 0).length
}

/** The threads with news, oldest root first: the order their chips sit in the chat. */
export function unreadThreadsOldestFirst<
	T extends { root: Pick<MessageResponse, 'id'>; thread: Pick<ReplyThreadSummary, 'unreadCount'> },
>(threads: readonly T[]): T[] {
	return threads.filter((t) => t.thread.unreadCount > 0).sort((a, b) => a.root.id - b.root.id)
}

/**
 * The thread the strip's Next goes to: the oldest unread one after `afterRootId`, wrapping to the
 * oldest when there is none further on (or nothing was visited yet).
 */
export function nextUnreadThread<
	T extends { root: Pick<MessageResponse, 'id'>; thread: Pick<ReplyThreadSummary, 'unreadCount'> },
>(threads: readonly T[], afterRootId: number | null): T | null {
	const unread = unreadThreadsOldestFirst(threads)
	if (unread.length === 0) return null
	return (
		(afterRootId === null ? undefined : unread.find((t) => t.root.id > afterRootId)) ?? unread[0]
	)
}

/** "Developer: Pushed the fix." for a thread's newest reply, or null when it has no text to show. */
export function newestReplyLine(
	lastReply: Pick<MessageResponse, 'actorName' | 'content'> | null | undefined,
): string | null {
	if (!lastReply) return null
	const text = lastReply.content.replace(/\s+/g, ' ').trim()
	return text ? `${lastReply.actorName}: ${text}` : null
}

/** The newest-reply line of every thread that has news, by root id, for the chips in the chat. */
export function unreadPreviewsByRoot(
	threads: readonly Pick<ReplyThreadListItem, 'root' | 'thread' | 'lastReply'>[],
): Map<number, string> {
	const out = new Map<number, string>()
	for (const t of threads) {
		if (t.thread.unreadCount === 0) continue
		const line = newestReplyLine(t.lastReply)
		if (line) out.set(t.root.id, line)
	}
	return out
}

/** The text of the in-thread divider: "{n} new" before the first unread reply of a long thread. */
export function newRepliesDividerLabel(unread: number, replyCount: number): string {
	if (unread >= replyCount) return i18n.t('leftovers:mergechat.newRepliesAll', { count: unread })
	return i18n.t('leftovers:mergechat.newReplies', { n: unread })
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
	return date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit', hour12: false })
}
