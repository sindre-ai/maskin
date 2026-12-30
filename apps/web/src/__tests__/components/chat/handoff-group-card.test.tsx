import { HandoffGroupCard } from '@/components/chat/handoff-group-card'
import type { SpawnedSession } from '@/lib/api'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

const shownMock = vi.fn()
vi.mock('@/lib/analytics', () => ({
	trackHandoffCardShown: (p: unknown) => shownMock(p),
}))

function session(id: string, overrides: Partial<SpawnedSession> = {}): SpawnedSession {
	return {
		id,
		status: 'completed',
		actorId: `agent-${id}`,
		actorName: `Agent ${id}`,
		actionPrompt: `Task ${id}\n\nDo the thing for ${id}.`,
		createdAt: null,
		startedAt: null,
		completedAt: null,
		durationMs: 61_000,
		result: null,
		currentActivity: null,
		depends_on_session_ids: [],
		awaiting: null,
		...overrides,
	}
}

const renderCard = (sessions: SpawnedSession[], onView = vi.fn()) =>
	render(<HandoffGroupCard workspaceId="ws-1" sessions={sessions} onViewThread={onView} />, {
		wrapper: TestWrapper,
	})

describe('HandoffGroupCard', () => {
	beforeEach(() => shownMock.mockClear())

	it('counts a card once, with its first session id and handoff count, however often it renders', () => {
		const sessions = [session('shown-a'), session('shown-b', { status: 'pending' })]
		const { rerender, unmount } = renderCard(sessions)
		rerender(<HandoffGroupCard workspaceId="ws-1" sessions={sessions} onViewThread={vi.fn()} />)
		expect(shownMock).toHaveBeenCalledTimes(1)
		expect(shownMock).toHaveBeenCalledWith({ firstSessionId: 'shown-a', subAgentCount: 2 })
		unmount()
		renderCard(sessions)
		expect(shownMock).toHaveBeenCalledTimes(1)
	})

	it('counts nothing when no handoff is in a showable state', () => {
		renderCard([session('hidden-a', { status: 'stopped' })])
		expect(shownMock).not.toHaveBeenCalled()
	})

	it('shows three handoffs as one card with a header and one row each', () => {
		renderCard([
			session('a'),
			session('b', { status: 'running', startedAt: new Date().toISOString() }),
			session('c'),
		])
		expect(screen.getAllByTestId('handoff-group-card')).toHaveLength(1)
		expect(screen.getByText('Handed to 3 agents · 1 working')).toBeInTheDocument()
		expect(screen.getAllByRole('listitem')).toHaveLength(3)
	})

	it('has no header line for one handoff', () => {
		renderCard([session('a')])
		expect(screen.queryByText(/^Handed to/)).not.toBeInTheDocument()
		expect(screen.getAllByRole('listitem')).toHaveLength(1)
	})

	it('keeps a done row folded and opens it on a tap to show the whole task', () => {
		renderCard([session('a')])
		const row = screen.getByRole('button', { name: /done$/ })
		expect(row).toHaveAttribute('aria-expanded', 'false')
		expect(screen.queryByRole('button', { name: 'View session' })).not.toBeInTheDocument()
		fireEvent.click(row)
		expect(row).toHaveAttribute('aria-expanded', 'true')
		expect(screen.getByRole('button', { name: 'View session' })).toBeInTheDocument()
	})

	it('opens a failed row from the start, with the reason and View session', () => {
		const onView = vi.fn()
		renderCard([session('a', { status: 'failed', result: { error: 'Out of credit' } })], onView)
		expect(screen.getByText('Out of credit')).toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'View session' }))
		expect(onView).toHaveBeenCalledWith('a')
	})

	it('opens a row that waits for you with the question', () => {
		renderCard([
			session('a', {
				status: 'running',
				awaiting: {
					message_id: 4,
					question: {
						session_id: 's',
						questions: [{ question: 'Ship it?', header: 'Ship', multi_select: false, options: [] }],
					},
				},
			}),
		])
		expect(screen.getByText('Waiting')).toBeInTheDocument()
		expect(screen.getByText('Ship it?')).toBeInTheDocument()
	})

	it('keeps the request hidden until Show full request is tapped, and never repeats the title', () => {
		renderCard([
			session('a', {
				actionPrompt: 'Draft the note\n\nSee [the plan](https://example.com/plan) first.',
			}),
		])
		fireEvent.click(screen.getByRole('button', { name: /done$/ }))
		expect(screen.queryByTestId('handoff-request')).not.toBeInTheDocument()
		expect(screen.queryByText(/See/)).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Show full request' }))
		const request = screen.getByTestId('handoff-request')
		expect(request).toHaveTextContent('See the plan first.')
		expect(request).not.toHaveTextContent('Draft the note')
		expect(request).not.toHaveTextContent('https://example.com/plan')
		expect(screen.getByRole('link', { name: 'the plan' })).toHaveAttribute(
			'href',
			'https://example.com/plan',
		)
		fireEvent.click(screen.getByRole('button', { name: 'Hide full request' }))
		expect(screen.queryByTestId('handoff-request')).not.toBeInTheDocument()
	})

	it('shows what a working row is doing now above the request line', () => {
		renderCard([
			session('a', {
				status: 'running',
				startedAt: new Date().toISOString(),
				currentActivity: 'Reading the brief',
			}),
		])
		fireEvent.click(screen.getByRole('button', { name: /working$/ }))
		const activity = screen.getAllByText('Reading the brief').at(-1) as HTMLElement
		const toggle = screen.getByRole('button', { name: 'Show full request' })
		expect(activity.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})

	it('keeps the request behind the line on a failed row too', () => {
		renderCard([session('a', { status: 'failed', result: { error: 'Out of credit' } })])
		expect(screen.getByText('Out of credit')).toBeInTheDocument()
		expect(screen.queryByTestId('handoff-request')).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Show full request' })).toBeInTheDocument()
	})

	it('puts the agent and the state word on line 1 and the task on line 2, no uppercase pill', () => {
		renderCard([session('a')])
		const row = screen.getByRole('button', { name: /done$/ })
		const [first, second] = Array.from(
			row.querySelectorAll('span.flex-col > span'),
		) as HTMLElement[]
		expect(first).toHaveTextContent('Agent aDone')
		expect(second).toHaveTextContent('Task a · 1m')
		const state = screen.getByText('Done')
		expect(state.className).not.toMatch(/uppercase|font-mono|bg-/)
	})

	it('shows what a working row is doing on line 2 and colours only the state word', () => {
		renderCard([
			session('a', {
				status: 'running',
				startedAt: new Date().toISOString(),
				currentActivity: 'Reading the brief',
			}),
		])
		const row = screen.getByRole('button', { name: /working$/ })
		expect(row).toHaveTextContent('Reading the brief')
		expect(screen.getByText('Working').className).toMatch(/text-brand/)
		// The one Working mark: three bars before the word, no capsule or pill.
		const mark = screen.getByText('Working')
		expect(mark.querySelectorAll('[aria-hidden="true"] > span')).toHaveLength(3)
		expect(mark.className).not.toMatch(/uppercase|font-mono|bg-/)
	})

	it('colours Waiting and Failed in the warning colour', () => {
		renderCard([session('a', { status: 'failed', result: { error: 'Out of credit' } })])
		expect(screen.getByText('Failed').className).toMatch(/text-warning/)
	})
})
