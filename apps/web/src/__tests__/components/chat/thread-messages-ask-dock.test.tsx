import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'me', name: 'Me', type: 'human' }) }))

vi.mock('@/lib/api', () => ({
	api: {
		conversations: {
			get: vi.fn(),
			messages: vi.fn(),
		},
	},
}))

import { ThreadMessages } from '@/components/chat/thread-messages'
import type { MessageResponse } from '@/lib/api'
import { api } from '@/lib/api'
import { formatQuestionsAsMarkdown } from '@maskin/shared'

const QUESTION = {
	session_id: '11111111-1111-1111-1111-111111111111',
	questions: [
		{
			question: 'Should I prototype slices 1 and 2?',
			header: 'Slices',
			multi_select: false,
			options: [{ label: 'Prototype both' }, { label: 'Only slice 1' }],
		},
	],
}

function buildMessage(id: number, overrides: Partial<MessageResponse> = {}): MessageResponse {
	return {
		id,
		conversationId: 'conv-1',
		actorId: 'agent-1',
		actorName: 'Product Designer',
		actorType: 'agent',
		kind: 'message',
		content: `message ${id}`,
		metadata: null,
		editedAt: null,
		sessionId: 'session-1',
		createdAt: new Date(2026, 0, 1, 0, 0, id).toISOString(),
		...overrides,
	}
}

const card = (id: number, overrides: Partial<MessageResponse> = {}) =>
	buildMessage(id, {
		content: formatQuestionsAsMarkdown(QUESTION.questions),
		metadata: { question: QUESTION },
		...overrides,
	})

const reply = (id: number, overrides: Partial<MessageResponse> = {}) =>
	buildMessage(id, { content: 'Four problems, two slices.', ...overrides })

function mockMessages(...newestFirst: MessageResponse[]) {
	vi.mocked(api.conversations.messages).mockResolvedValue({
		messages: newestFirst,
		has_more: false,
	} as never)
}

function renderThread() {
	render(<ThreadMessages conversationId="conv-1" workspaceId="ws-1" />, { wrapper: TestWrapper })
}

function isBefore(a: HTMLElement, b: HTMLElement) {
	return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
}

describe('ThreadMessages — ask card connected to its words', () => {
	beforeEach(() => {
		vi.mocked(api.conversations.get).mockReset()
		vi.mocked(api.conversations.messages).mockReset()
		vi.mocked(api.conversations.get).mockResolvedValue({
			id: 'conv-1',
			participants: [],
			last_read_message_id: null,
		} as never)
	})

	it('shows the words first, the card right under them and one name', async () => {
		// The card was posted first (id 1), the reply when the turn ended (id 2).
		mockMessages(reply(2), card(1))
		renderThread()

		const words = await screen.findByText('Four problems, two slices.')
		const option = screen.getByRole('button', { name: 'Prototype both' })
		expect(isBefore(words, option)).toBe(true)
		expect(screen.getAllByText('Product Designer')).toHaveLength(1)
	})

	it('docks the card under the words as a soft grey card that only says Waiting for you', async () => {
		mockMessages(reply(2), card(1))
		renderThread()

		const words = await screen.findByText('Four problems, two slices.')
		const waiting = await screen.findByText('Waiting for you')
		const dockedCard = screen.getByTestId('message-activity-waiting')
		expect(isBefore(words, waiting)).toBe(true)
		expect(dockedCard).toContainElement(waiting)
		// No border and no tan: the card colour fill, option rows on the card colour.
		// Whole-token match: a borderless row carries border-0, which is not a border.
		const hasBorder = (el: HTMLElement) => el.className.split(/\s+/).includes('border')
		expect(dockedCard.className).toContain('bg-secondary')
		expect(hasBorder(dockedCard)).toBe(false)
		expect(dockedCard.className).not.toMatch(/ask-surface|ask-border/)
		const option = screen.getByRole('button', { name: 'Prototype both' })
		expect(option.className).toContain('bg-card')
		expect(hasBorder(option)).toBe(false)
	})

	it('shows a card with no reply alone under its own name', async () => {
		mockMessages(card(1))
		renderThread()

		expect(await screen.findByRole('button', { name: 'Prototype both' })).toBeInTheDocument()
		// The message header, and the name on the Waiting for you card that holds the open question.
		expect(screen.getAllByText('Product Designer')).toHaveLength(2)
	})

	it('keeps an old card apart from the next turn when the person answered in between', async () => {
		const answer = buildMessage(2, {
			actorId: 'me',
			actorName: 'Me',
			actorType: 'human',
			sessionId: null,
			content: 'Prototype both',
		})
		mockMessages(reply(3, { sessionId: 'session-2' }), answer, card(1))
		renderThread()

		expect(await screen.findByText('Four problems, two slices.')).toBeInTheDocument()
		// Two agent turns, two names. The old card is answered, so it is one summary row.
		expect(screen.getAllByText('Product Designer')).toHaveLength(2)
		expect(screen.queryByRole('button', { name: 'Only slice 1' })).not.toBeInTheDocument()
	})
})
