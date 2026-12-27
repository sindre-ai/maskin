import type { ConversationListItemResponse } from '@/lib/api'
import {
	CHAT_PILLS,
	chatRowLines,
	chatType,
	groupChats,
	matchesPill,
	operatorBeingTyped,
	pillCounts,
	previewMarker,
	trackedMarker,
} from '@/lib/chat-list-v2'
import { describe, expect, it } from 'vitest'

const NOW = new Date('2026-11-16T12:00:00')

function chat(overrides: Partial<ConversationListItemResponse> = {}): ConversationListItemResponse {
	return {
		id: 'c1',
		workspaceId: 'ws',
		title: 'Chat',
		createdBy: 'me',
		lastMessageAt: '2026-11-16T09:00:00',
		createdAt: '2026-11-01T09:00:00',
		updatedAt: null,
		pinned: false,
		archived: false,
		unread_count: 0,
		snippet: null,
		snippet_actor_id: null,
		snippet_actor_name: null,
		working_actor_ids: [],
		participants: [
			{ actorId: 'me', actorName: 'Me', actorType: 'human', joinedAt: null, addedBy: null },
			{ actorId: 'a1', actorName: 'Forge', actorType: 'agent', joinedAt: null, addedBy: null },
		],
		...overrides,
	}
}

describe('previewMarker', () => {
	it('puts error before working, never two, and ignores the server needs_you flag', () => {
		const working = [{ agent_id: 'a1', session_id: 's1' }]
		expect(previewMarker(chat({ working }))).toBe('working')
		expect(previewMarker(chat({ needs_you: true }))).toBe('none')
		expect(
			previewMarker(
				chat({ working, needs_you: true, error: { reason: 'other', last_person_message_id: 4 } }),
			),
		).toBe('error')
		expect(previewMarker(chat())).toBe('none')
	})

	it('reads an older server (no new fields) as no marker', () => {
		expect(previewMarker(chat())).toBe('none')
	})
})

describe('trackedMarker', () => {
	it('falls back to unread, then later, then none', () => {
		expect(trackedMarker(chat({ unread_count: 2 }))).toBe('unread')
		expect(trackedMarker(chat({ later: true }))).toBe('later')
		expect(trackedMarker(chat())).toBe('none')
		expect(trackedMarker(chat({ unread_count: 1, needs_you: true }))).toBe('unread')
	})
})

describe('pills', () => {
	const rows = [
		chat({ id: 'a', needs_you: true }),
		chat({ id: 'b', error: { reason: 'usage_limit', last_person_message_id: 9 } }),
		chat({ id: 'c', unread_count: 3 }),
		chat({ id: 'd', working: [{ agent_id: 'a1', session_id: 's1' }] }),
		chat({ id: 'e', later: true, unread_count: 1, needs_you: true }),
		chat({ id: 'f' }),
		chat({ id: 'topic', subjectType: 'object', subjectId: 'bet-1' }),
	]

	it('has no Needs you pill and keeps Later chats out of every other pill', () => {
		expect(CHAT_PILLS.map((p) => p.label)).toEqual(['All', 'Direct', 'Unread', 'Working', 'Later'])
		expect(pillCounts(rows)).toEqual({ all: 6, direct: 5, unread: 1, working: 1, later: 1 })
	})

	it('lists a chat under Direct by the shared type rule, the same as the Type grouping', () => {
		const direct = rows.filter((c) => matchesPill(c, 'direct')).map((c) => c.id)
		expect(direct).toEqual(['a', 'b', 'c', 'd', 'f'])
		// A direct chat on Later leaves Direct, like every other pill.
		expect(matchesPill(chat({ later: true }), 'direct')).toBe(false)
		for (const c of rows) {
			if (c.later) continue
			expect(matchesPill(c, 'direct')).toBe(chatType(c) === 'direct')
		}
	})

	it('lists a Later chat only under Later', () => {
		const later = rows.filter((c) => matchesPill(c, 'later')).map((c) => c.id)
		expect(later).toEqual(['e'])
	})
})

describe('groupChats', () => {
	it('groups by date as Pinned, Today, Yesterday, Earlier with the unparseable time in Earlier', () => {
		const groups = groupChats(
			[
				chat({ id: 'p', pinned: true }),
				chat({ id: 't' }),
				chat({ id: 'y', lastMessageAt: '2026-11-15T23:00:00' }),
				chat({ id: 'e', lastMessageAt: '2026-11-01T10:00:00' }),
				chat({ id: 'x', lastMessageAt: null, createdAt: null }),
			],
			'date',
			{ now: NOW },
		)
		expect(groups.map((g) => [g.label, g.items.map((c) => c.id)])).toEqual([
			['Pinned', ['p']],
			['Today', ['t']],
			['Yesterday', ['y']],
			['Earlier', ['e', 'x']],
		])
	})

	it('has no Needs you group under Group by Status: a stopped chat sits in Unread or Earlier', () => {
		const groups = groupChats(
			[
				chat({ id: 'ask', needs_you: true }),
				chat({ id: 'stopped', error: { reason: 'connection', last_person_message_id: 1 } }),
				chat({ id: 'quiet' }),
				chat({ id: 'new', unread_count: 1 }),
			],
			'status',
			{ now: NOW },
		)
		expect(groups.map((g) => [g.label, g.items.map((c) => c.id)])).toEqual([
			['Unread', ['new']],
			['Earlier', ['ask', 'stopped', 'quiet']],
		])
	})

	it('groups by type as Direct, Topic, Group, each heading with its count', () => {
		const groups = groupChats(
			[
				chat({ id: 'dm' }),
				chat({ id: 'topic', subjectType: 'loop', subjectId: 'loop-1' }),
				chat({
					id: 'grp',
					participants: [
						...chat().participants,
						{ actorId: 'a2', actorName: 'Sage', actorType: 'agent', joinedAt: null, addedBy: null },
					],
				}),
			],
			'type',
			{ now: NOW, viewerId: 'me' },
		)
		expect(groups.map((g) => [g.label, g.items.map((c) => c.id)])).toEqual([
			['Direct chats · 1', ['dm']],
			['Topic chats · 1', ['topic']],
			['Group chats · 1', ['grp']],
		])
	})

	it('groups by agent and by tag, one group per chat, the unnamed last', () => {
		const rows = [
			chat({ id: '1', tags: ['growth'] }),
			chat({ id: '2', tags: [] }),
			chat({ id: '3', tags: ['growth', 'ops'] }),
		]
		expect(
			groupChats(rows, 'tag', { viewerId: 'me' }).map((g) => [g.label, g.items.length]),
		).toEqual([
			['growth', 2],
			['No tag', 1],
		])
		expect(
			groupChats(rows, 'agent', { viewerId: 'me' }).map((g) => [g.label, g.items.length]),
		).toEqual([['Forge', 3]])
	})

	it('gives Group by None one group with no heading', () => {
		const groups = groupChats([chat()], 'none')
		expect(groups).toHaveLength(1)
		expect(groups[0].label).toBe('')
	})
})

describe('operatorBeingTyped', () => {
	it('finds the operator being typed at the end of the text', () => {
		expect(operatorBeingTyped('billing is:un')).toEqual({ operator: 'is', partial: 'un', start: 8 })
		expect(operatorBeingTyped('agent:fo')).toEqual({ operator: 'agent', partial: 'fo', start: 0 })
		expect(operatorBeingTyped('FROM:')).toEqual({ operator: 'from', partial: '', start: 0 })
	})

	it('reads a finished word, plain words and an unknown key as nothing being typed', () => {
		expect(operatorBeingTyped('from:forge ')).toBeNull()
		expect(operatorBeingTyped('billing')).toBeNull()
		expect(operatorBeingTyped('foo:ba')).toBeNull()
	})
})

describe('chatRowLines', () => {
	it('leads a topical chat with its subject and puts the agent names under it', () => {
		expect(
			chatRowLines({ title: 'Importer fix', isDirect: false, names: ['Chief of Staff'] }),
		).toEqual({ primary: 'Importer fix', secondary: 'Chief of Staff', secondaryIsNames: true })
	})

	it('keeps the name alone for a direct message', () => {
		expect(
			chatRowLines({ title: 'Chief of Staff', isDirect: true, names: ['Chief of Staff'] }),
		).toEqual({ primary: 'Chief of Staff', secondary: null, secondaryIsNames: false })
	})

	it('does not repeat the name for a chat titled after its agent', () => {
		expect(
			chatRowLines({ title: 'Chief of Staff', isDirect: false, names: ['Chief of Staff'] }),
		).toEqual({ primary: 'Chief of Staff', secondary: null, secondaryIsNames: false })
	})

	it('keeps the names first and the title under them while the title is the placeholder', () => {
		expect(chatRowLines({ title: 'New chat', isDirect: false, names: ['Relay', 'Sage'] })).toEqual({
			primary: 'Relay, Sage',
			secondary: 'New chat',
			secondaryIsNames: false,
		})
	})

	it('treats the default title built from the members as no subject, like the iPhone list', () => {
		const names = ['Relay', 'Sage', 'Forge', 'Atlas']
		expect(chatRowLines({ title: 'Relay, Sage, Forge +1', isDirect: false, names })).toEqual({
			primary: 'Relay, Sage, Forge, Atlas',
			secondary: 'Relay, Sage, Forge +1',
			secondaryIsNames: false,
		})
	})
})
