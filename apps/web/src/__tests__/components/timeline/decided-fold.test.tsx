import {
	DecidedFold,
	decidedSummary,
	findDecisionAnswer,
	isDecidedFoldEligible,
} from '@/components/timeline/decided-fold'
import type { EventResponse } from '@/lib/api'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { buildEventResponse } from '../../factories'
import { createWorkspaceWrapper } from '../../setup'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({
		data: [
			{ id: 'actor-1', name: 'Ada', type: 'human' },
			{ id: 'human-1', name: 'Sebastian', type: 'human' },
		],
	}),
	useActor: () => ({ data: undefined }),
}))

vi.mock('@/hooks/use-sessions', () => ({
	useMentionSessionsForObject: () => ({ data: [] }),
}))

vi.mock('@/hooks/use-events', () => ({
	useCreateComment: () => ({ mutate: () => {}, isPending: false }),
	useUpdateComment: () => ({ mutate: () => {}, isPending: false }),
	useDeleteComment: () => ({ mutate: () => {}, isPending: false }),
}))

function decisionEvent(overrides: Partial<EventResponse> = {}): EventResponse {
	return buildEventResponse({
		id: overrides.id ?? 42,
		action: 'commented',
		entityType: 'bet',
		entityId: 'obj-1',
		actorId: 'actor-1',
		createdAt: '2026-01-01T12:00:00Z',
		...overrides,
		data: {
			...(overrides.data ?? {}),
			content: 'Please pick one',
			decision: {
				title: 'Ship the onboarding cut?',
				summary: '3 of 5 signups stall on step 2. I have drafted the copy already.',
				ask: 'This changes what every new customer sees first, so I will not ship it alone.',
				options: [
					{
						label: '7-day window',
						consequences: ['Ships with cycle 1', 'Adds 18 tickets'],
						recommended: true,
					},
					{
						label: 'Hold',
						consequences: ['Nothing ships this cycle', 'Keeps losing activations'],
					},
				],
			},
		},
	})
}

function replyEvent(content: string, createdAt: string, id = 100): EventResponse {
	return buildEventResponse({
		id,
		action: 'commented',
		entityType: 'bet',
		entityId: 'obj-1',
		createdAt,
		data: { content, parentEventId: 42 },
	})
}

describe('findDecisionAnswer', () => {
	it('returns the reply whose text names an option label', () => {
		const event = decisionEvent()
		const answer = replyEvent('7-day window', '2026-01-01T13:00:00Z')
		expect(findDecisionAnswer(event, [answer])).toBe(answer)
	})

	it('returns null when no reply matches an option label', () => {
		const event = decisionEvent()
		const chatter = replyEvent('interesting', '2026-01-01T13:00:00Z')
		expect(findDecisionAnswer(event, [chatter])).toBeNull()
	})

	it('returns null on a comment that carries no decision', () => {
		const plain = buildEventResponse({ id: 7, action: 'commented' })
		expect(findDecisionAnswer(plain, [])).toBeNull()
	})
})

function answeredReply(
	content: string,
	answer: Record<string, unknown>,
	createdAt = '2026-01-01T13:00:00Z',
): EventResponse {
	return buildEventResponse({
		id: 100,
		action: 'commented',
		entityType: 'bet',
		entityId: 'obj-1',
		actorId: 'human-1',
		createdAt,
		data: {
			content,
			parentEventId: 42,
			answer: { card_event_id: 42, answered_at: createdAt, ...answer },
		},
	})
}

describe('decidedSummary', () => {
	it('reads the chosen option, who and when from the answer record on a tap', () => {
		const reply = answeredReply('7-day window', {
			via: 'tap',
			option_label: '7-day window',
			option_position: 1,
		})
		expect(decidedSummary(decisionEvent(), [reply])).toEqual({
			answerText: '7-day window',
			actorId: 'human-1',
			at: '2026-01-01T13:00:00Z',
		})
	})

	it('shows the first line of a typed answer', () => {
		const reply = answeredReply('Ship it Monday\nand tell support', {
			via: 'typed',
			option_label: null,
			option_position: null,
		})
		expect(decidedSummary(decisionEvent(), [reply])?.answerText).toBe('Ship it Monday')
	})

	it('shows No answer on a card that lapsed', () => {
		const event = decisionEvent({
			data: {
				answer: {
					card_event_id: 42,
					via: 'lapsed',
					option_label: null,
					option_position: null,
					answered_at: '2026-01-01T20:00:00Z',
				},
			},
		})
		expect(decidedSummary(event, [])).toEqual({
			answerText: 'No answer',
			actorId: null,
			at: '2026-01-01T20:00:00Z',
		})
	})

	it('falls back to the reply text for an answer from before the record existed', () => {
		const old = replyEvent('Hold', '2026-01-01T13:00:00Z')
		expect(decidedSummary(decisionEvent(), [old])?.answerText).toBe('Hold')
	})

	it('is null while the card is open', () => {
		expect(decidedSummary(decisionEvent(), [])).toBeNull()
	})
})

describe('isDecidedFoldEligible', () => {
	const now = Date.parse('2026-01-02T00:00:00Z')

	it('is true when the answer is at least 1 hour old', () => {
		const event = decisionEvent()
		const answer = replyEvent('Hold', '2026-01-01T22:00:00Z') // 2h ago
		expect(isDecidedFoldEligible(event, [answer], now)).toBe(true)
	})

	it('is false when the answer landed less than 1 hour ago', () => {
		const event = decisionEvent()
		const answer = replyEvent('Hold', '2026-01-01T23:30:00Z') // 30m ago
		expect(isDecidedFoldEligible(event, [answer], now)).toBe(false)
	})

	it('is false for unresolved decisions', () => {
		const event = decisionEvent()
		expect(isDecidedFoldEligible(event, [], now)).toBe(false)
	})
})

describe('DecidedFold row', () => {
	beforeEach(() => {
		window.localStorage.clear()
	})

	it('names who answered next to the question and the option', () => {
		const reply = answeredReply('Hold', { via: 'tap', option_label: 'Hold', option_position: 2 })
		render(
			<DecidedFold
				event={decisionEvent()}
				replies={[reply]}
				workspaceId="ws-1"
				objectId="obj-1"
				isUnread={false}
			/>,
			{ wrapper: createWorkspaceWrapper() },
		)
		expect(screen.getByText(/Ship the onboarding cut\? Hold · Sebastian/)).toBeInTheDocument()
	})

	it('shows No answer on a lapsed card', () => {
		const event = decisionEvent({
			data: {
				answer: {
					card_event_id: 42,
					via: 'lapsed',
					option_label: null,
					option_position: null,
					answered_at: '2026-01-01T20:00:00Z',
				},
			},
		})
		render(
			<DecidedFold
				event={event}
				replies={[]}
				workspaceId="ws-1"
				objectId="obj-1"
				isUnread={false}
			/>,
			{ wrapper: createWorkspaceWrapper() },
		)
		expect(screen.getByText(/Ship the onboarding cut\? No answer/)).toBeInTheDocument()
	})

	it('renders Decided, title, answer, time and the comment count folded by default', () => {
		const event = decisionEvent()
		const answer = replyEvent('Hold', '2026-01-01T13:00:00Z')

		render(
			<DecidedFold
				event={event}
				replies={[answer]}
				workspaceId="ws-1"
				objectId="obj-1"
				isUnread={false}
			/>,
			{ wrapper: createWorkspaceWrapper() },
		)

		expect(screen.getByText('Decided')).toBeInTheDocument()
		expect(screen.getByText(/Ship the onboarding cut\? Hold/)).toBeInTheDocument()
		expect(screen.getByText('Show 2 comments')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: /Expand decided/ })).toHaveAttribute(
			'aria-expanded',
			'false',
		)
	})

	it('expands to the full comment on click and persists the choice in localStorage', async () => {
		const user = userEvent.setup()
		const event = decisionEvent({ id: 999 })
		const answer = replyEvent('Hold', '2026-01-01T13:00:00Z', 1000)

		render(
			<DecidedFold
				event={event}
				replies={[answer]}
				workspaceId="ws-1"
				objectId="obj-1"
				isUnread={false}
			/>,
			{ wrapper: createWorkspaceWrapper() },
		)

		await user.click(screen.getByRole('button', { name: /Expand decided/ }))

		expect(screen.queryByText('Decided')).toBeNull()
		expect(window.localStorage.getItem('timeline-decided-fold:999')).toBe('open')

		// Clicking the fold caret re-folds and drops the key from localStorage.
		await user.click(screen.getByRole('button', { name: /Fold/ }))
		expect(screen.getByText('Decided')).toBeInTheDocument()
		expect(window.localStorage.getItem('timeline-decided-fold:999')).toBeNull()
	})

	it('seeds folded state per-decision from localStorage', () => {
		const event = decisionEvent({ id: 555 })
		const answer = replyEvent('Hold', '2026-01-01T13:00:00Z', 556)
		window.localStorage.setItem('timeline-decided-fold:555', 'open')

		render(
			<DecidedFold
				event={event}
				replies={[answer]}
				workspaceId="ws-1"
				objectId="obj-1"
				isUnread={false}
			/>,
			{ wrapper: createWorkspaceWrapper() },
		)

		// Row rendered unfolded; Decided label (fold-only) is absent.
		expect(screen.queryByText('Decided')).toBeNull()
		expect(screen.getByRole('button', { name: /Fold/ })).toBeInTheDocument()
	})
})
