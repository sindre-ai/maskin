import {
	defaultReplyRecipient,
	isTimelineMessage,
	newRepliesDividerLabel,
	newestReplyLine,
	nextUnreadThread,
	sortThreadsUnreadFirst,
	threadParticipantIds,
	threadRootOfQueryKey,
	threadStateLabel,
	unreadPreviewsByRoot,
	unreadThreadCount,
	unreadThreadsOldestFirst,
} from '@/lib/message-threads'
import { queryKeys } from '@/lib/query-keys'
import { describe, expect, it } from 'vitest'

describe('isTimelineMessage', () => {
	it.each([
		['a top-level message (field absent)', {}, true],
		['a top-level message (null root)', { threadRootId: null }, true],
		['a reply', { threadRootId: 5 }, false],
		[
			'a reply that is not also in the channel',
			{ threadRootId: 5, threadAlsoInChannel: false },
			false,
		],
		['a reply also sent to the channel', { threadRootId: 5, threadAlsoInChannel: true }, true],
	])('%s', (_name, message, expected) => {
		expect(isTimelineMessage(message)).toBe(expected)
	})
})

describe('threadRootOfQueryKey', () => {
	it('returns null for a main-list messages key', () => {
		expect(threadRootOfQueryKey(queryKeys.conversations.messages('c1', { limit: 50 }))).toBeNull()
	})

	it('returns the root id for a thread messages key', () => {
		expect(threadRootOfQueryKey(queryKeys.conversations.threadMessages('c1', 42))).toBe(42)
	})

	it('returns null for keys without a filters object', () => {
		expect(threadRootOfQueryKey(queryKeys.conversations.messagesPrefix('c1'))).toBeNull()
		expect(threadRootOfQueryKey(queryKeys.conversations.detail('c1'))).toBeNull()
		expect(
			threadRootOfQueryKey(['conversations', 'detail', 'c1', 'messages', undefined]),
		).toBeNull()
	})
})

describe('defaultReplyRecipient', () => {
	const agentA = { actorId: 'agent-a', actorName: 'Forge', actorType: 'agent' }
	const agentB = { actorId: 'agent-b', actorName: 'Scout', actorType: 'agent' }
	const human = { actorId: 'human-1', actorName: 'Ada', actorType: 'human' }

	it('addresses the root author when it is an agent', () => {
		const root = { actorId: 'agent-a', actorName: 'Forge', actorType: 'agent' as const }
		expect(defaultReplyRecipient(root, [agentB], 'me')).toEqual({ id: 'agent-a', name: 'Forge' })
	})

	it('falls to the first agent participant when the root author is human', () => {
		const root = { actorId: 'human-1', actorName: 'Ada', actorType: 'human' as const }
		expect(defaultReplyRecipient(root, [human, agentB, agentA], 'me')).toEqual({
			id: 'agent-b',
			name: 'Scout',
		})
	})

	it('never addresses the sender', () => {
		const root = { actorId: 'agent-a', actorName: 'Forge', actorType: 'agent' as const }
		expect(defaultReplyRecipient(root, [agentA, agentB], 'agent-a')).toEqual({
			id: 'agent-b',
			name: 'Scout',
		})
	})

	it('returns null when no agent is involved', () => {
		const root = { actorId: 'human-1', actorName: 'Ada', actorType: 'human' as const }
		expect(defaultReplyRecipient(root, [human], 'me')).toBeNull()
	})
})

describe('threadParticipantIds', () => {
	it('lists the root author and each replier once, not the whole chat', () => {
		const root = { actorId: 'ada' }
		const replies = [{ actorId: 'forge' }, { actorId: 'scout' }, { actorId: 'forge' }]
		expect(threadParticipantIds(root, replies)).toEqual(['ada', 'forge', 'scout'])
	})

	it('lists only the root author for a thread with no replies', () => {
		expect(threadParticipantIds({ actorId: 'ada' }, [])).toEqual(['ada'])
	})

	it('folds in the summary stack for repliers on pages not loaded yet', () => {
		expect(
			threadParticipantIds(
				{ actorId: 'ada' },
				[{ actorId: 'forge' }],
				[{ actorId: 'ada' }, { actorId: 'scout' }],
			),
		).toEqual(['ada', 'forge', 'scout'])
	})
})

describe('threadStateLabel', () => {
	it('counts only the new replies, with the time, when some are unread', () => {
		expect(threadStateLabel({ replyCount: 5, unreadCount: 2 }, '14:52')).toBe(
			'2 new replies \u00b7 14:52',
		)
		expect(threadStateLabel({ replyCount: 5, unreadCount: 1 }, '13:40')).toBe(
			'1 new reply \u00b7 13:40',
		)
	})

	it('counts every reply and says last when none are unread', () => {
		expect(threadStateLabel({ replyCount: 3, unreadCount: 0 }, '14:52')).toBe(
			'3 replies \u00b7 last 14:52',
		)
		expect(threadStateLabel({ replyCount: 1, unreadCount: 0 }, null)).toBe('1 reply')
	})
})

describe('unreadThreadCount and sortThreadsUnreadFirst', () => {
	const thread = (id: string, unreadCount: number, lastReplyAt: string) => ({
		id,
		thread: { unreadCount, lastReplyAt },
	})
	const threads = [
		thread('old-read', 0, '2026-12-01T09:00:00Z'),
		thread('new-read', 0, '2026-12-01T12:00:00Z'),
		thread('old-unread', 2, '2026-12-01T08:00:00Z'),
		thread('new-unread', 1, '2026-12-01T11:00:00Z'),
	]

	it('counts the threads with news, not the replies', () => {
		expect(unreadThreadCount(threads)).toBe(2)
	})

	it('puts unread threads first, then the rest by last reply, newest first', () => {
		expect(sortThreadsUnreadFirst(threads).map((t) => t.id)).toEqual([
			'new-unread',
			'old-unread',
			'new-read',
			'old-read',
		])
	})
})

describe('the strip helpers', () => {
	const item = (rootId: number, unreadCount: number, text = 'hi') => ({
		root: { id: rootId },
		thread: { unreadCount },
		lastReply: { actorName: 'Developer', content: text },
	})
	const threads = [item(30, 1), item(10, 2), item(20, 0), item(40, 3)]

	it('lists the threads with news by root, oldest first', () => {
		expect(unreadThreadsOldestFirst(threads).map((t) => t.root.id)).toEqual([10, 30, 40])
	})

	it('goes to the oldest unread thread first, then on, then wraps round', () => {
		expect(nextUnreadThread(threads, null)?.root.id).toBe(10)
		expect(nextUnreadThread(threads, 10)?.root.id).toBe(30)
		expect(nextUnreadThread(threads, 30)?.root.id).toBe(40)
		expect(nextUnreadThread(threads, 40)?.root.id).toBe(10)
	})

	it('has nowhere to go when every thread is read', () => {
		expect(nextUnreadThread([item(1, 0)], null)).toBeNull()
	})

	it('writes the newest reply as "Name: text" on one line', () => {
		expect(
			newestReplyLine({ actorName: 'Developer', content: 'Pushed the fix.\n\nCheck it at 375.' }),
		).toBe('Developer: Pushed the fix. Check it at 375.')
		expect(newestReplyLine({ actorName: 'Developer', content: '   ' })).toBeNull()
		expect(newestReplyLine(null)).toBeNull()
	})

	it('gives a preview only to threads with news', () => {
		const previews = unreadPreviewsByRoot([item(10, 2, 'one'), item(20, 0, 'two')] as never)
		expect([...previews.entries()]).toEqual([[10, 'Developer: one']])
	})

	it('words the divider inside a thread', () => {
		expect(newRepliesDividerLabel(2, 5)).toBe('2 new')
		expect(newRepliesDividerLabel(2, 2)).toBe('2 new replies')
		expect(newRepliesDividerLabel(1, 1)).toBe('1 new reply')
	})
})
