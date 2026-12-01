import type { MessageResponse } from '@/lib/api'
import { findChatMatches } from '@/lib/chat-search'
import { describe, expect, it } from 'vitest'

const msg = (over: Partial<MessageResponse> & { id: number; content: string }): MessageResponse =>
	({
		conversationId: 'c1',
		actorId: 'a1',
		kind: 'message',
		deletedAt: null,
		threadRootId: null,
		threadAlsoInChannel: false,
		...over,
	}) as MessageResponse

describe('findChatMatches', () => {
	const messages = [
		msg({ id: 1, content: 'Launch plan for Monday' }),
		msg({ id: 2, content: 'unrelated' }),
		msg({ id: 3, content: 'the LAUNCH moved' }),
	]

	it('finds matches ignoring case, oldest first', () => {
		expect(findChatMatches(messages, 'launch')).toEqual([1, 3])
	})

	it('returns nothing for an empty or blank word', () => {
		expect(findChatMatches(messages, '')).toEqual([])
		expect(findChatMatches(messages, '   ')).toEqual([])
	})

	it('passes over system rows, deleted messages, optimistic bubbles and thread-only replies', () => {
		const rows = [
			msg({ id: 4, content: 'launch system', kind: 'system' as MessageResponse['kind'] }),
			msg({ id: 5, content: 'launch deleted', deletedAt: '2026-12-01T10:00:00Z' }),
			msg({ id: -1, content: 'launch optimistic' }),
			msg({ id: 6, content: 'launch in thread', threadRootId: 1 }),
			msg({ id: 7, content: 'launch also in channel', threadRootId: 1, threadAlsoInChannel: true }),
		]
		expect(findChatMatches(rows, 'launch')).toEqual([7])
	})
})
