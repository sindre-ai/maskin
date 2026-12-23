import type { MessageResponse } from '@/lib/api'
import { dockAskCards } from '@/lib/dock-ask-cards'
import { formatQuestionsAsMarkdown } from '@maskin/shared'
import { describe, expect, it } from 'vitest'

const QUESTION = {
	session_id: '11111111-1111-1111-1111-111111111111',
	questions: [
		{
			question: 'Should I build slice 1?',
			header: 'Slice',
			multi_select: false,
			options: [{ label: 'Yes' }, { label: 'No' }],
		},
	],
}

function msg(id: number, overrides: Partial<MessageResponse> = {}): MessageResponse {
	return {
		id,
		conversationId: 'conv-1',
		actorId: 'agent-1',
		actorName: 'Designer',
		actorType: 'agent',
		kind: 'message',
		content: `words ${id}`,
		metadata: null,
		editedAt: null,
		sessionId: 's1',
		createdAt: null,
		...overrides,
	}
}

const card = (id: number, overrides: Partial<MessageResponse> = {}) =>
	msg(id, {
		content: formatQuestionsAsMarkdown(QUESTION.questions),
		metadata: { question: QUESTION },
		...overrides,
	})

const ids = (rows: ReturnType<typeof dockAskCards>) =>
	rows.map((r) => [r.message.id, r.card?.id ?? null])

describe('dockAskCards', () => {
	it('puts the reply first and the card under it when the card was posted first', () => {
		const list = [card(1), msg(2)]
		expect(ids(dockAskCards(list, list))).toEqual([[2, 1]])
	})

	it('keeps the same pair when the reply already comes first', () => {
		const list = [msg(1), card(2)]
		expect(ids(dockAskCards(list, list))).toEqual([[1, 2]])
	})

	it('leaves a card with no reply next to it as its own row', () => {
		const list = [msg(1, { actorId: 'me', actorType: 'human', sessionId: null }), card(2)]
		expect(ids(dockAskCards(list, list))).toEqual([
			[1, null],
			[2, null],
		])
	})

	it("does not join the next turn's reply to an old card when the person answered in between", () => {
		const answer = msg(2, { actorId: 'me', actorType: 'human', sessionId: null })
		const list = [card(1), answer, msg(3, { sessionId: 's2' })]
		expect(ids(dockAskCards(list, list))).toEqual([
			[1, null],
			[2, null],
			[3, null],
		])
	})

	it('does not join a card and a reply from different sessions', () => {
		const list = [card(1), msg(2, { sessionId: 's2' })]
		expect(ids(dockAskCards(list, list))).toEqual([
			[1, null],
			[2, null],
		])
	})

	it('does not join a card and a reply from different agents', () => {
		const list = [card(1), msg(2, { actorId: 'agent-2' })]
		expect(ids(dockAskCards(list, list))).toEqual([
			[1, null],
			[2, null],
		])
	})

	it('does not join across a hidden message that is not drawn', () => {
		const nudge = msg(2, {
			actorId: 'me',
			actorType: 'human',
			metadata: { hidden_from_chat: true },
		})
		const timeline = [card(1), nudge, msg(3)]
		const visible = [timeline[0], timeline[2]]
		expect(ids(dockAskCards(visible, timeline))).toEqual([
			[1, null],
			[3, null],
		])
	})

	it('leaves a card that carries words of its own as it is', () => {
		const list = [card(1, { content: 'Slice 1 is ready, shall I go?' }), msg(2)]
		expect(ids(dockAskCards(list, list))).toEqual([
			[1, null],
			[2, null],
		])
	})

	it('never docks a helper question', () => {
		const helper = card(1, {
			metadata: { question: { ...QUESTION, reply_to_session: true } },
		})
		const list = [helper, msg(2)]
		expect(ids(dockAskCards(list, list))).toEqual([
			[1, null],
			[2, null],
		])
	})

	it('does not dock a card under a reply that is itself a card', () => {
		const list = [card(1), msg(2, { metadata: { keychain_request: {} as never } })]
		expect(ids(dockAskCards(list, list))).toEqual([
			[1, null],
			[2, null],
		])
	})

	it('docks the card to the reply nearest it when two cards come first', () => {
		const list = [card(1), card(2), msg(3)]
		expect(ids(dockAskCards(list, list))).toEqual([
			[1, null],
			[3, 2],
		])
	})
})
