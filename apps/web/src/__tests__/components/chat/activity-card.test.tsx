import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildActorResponse } from '../../factories'
import { TestWrapper } from '../../setup'

vi.mock('@/hooks/use-actors', () => ({
	useActor: vi.fn(() => ({ data: buildActorResponse({ name: 'Workspace Coach', type: 'agent' }) })),
}))

const stopMutate = vi.fn()
vi.mock('@/hooks/use-sessions', () => ({
	useSession: vi.fn(() => ({ data: undefined })),
	useStopSession: () => ({ mutate: stopMutate, isPending: false }),
}))

const retryMutate = vi.fn()
vi.mock('@/hooks/use-conversation', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-conversation')>()),
	useRetryMessage: () => ({ mutate: retryMutate, isPending: false }),
}))

const trackStop = vi.fn()
vi.mock('@/lib/analytics', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/analytics')>()),
	trackChatStopClicked: (...args: unknown[]) => trackStop(...args),
}))

import { ActivityCard } from '@/components/chat/activity-card'
import { MessageActivity } from '@/components/chat/message-activity'
import type { MessageTurnActivity } from '@/hooks/use-conversation-activity'

function buildTurn(overrides: Partial<MessageTurnActivity> = {}): MessageTurnActivity {
	return { sessionId: 'sess-1', actorId: 'agent-1', steps: [], inProgress: false, ...overrides }
}

const readSteps: MessageTurnActivity['steps'] = [
	{ id: '1', kind: 'thinking', text: 'Thinking…' },
	{ id: '2', kind: 'tool_use', text: 'Read', tool: 'Read' },
	{ id: '3', kind: 'tool_use', text: 'Get comments', tool: 'mcp__maskin__get_comments' },
]

afterEach(() => {
	localStorage.removeItem('ff:chat-activity-v2')
	vi.clearAllMocks()
})

describe('ActivityCard', () => {
	it('shows the agent, one plain state line and Stop on a live turn', () => {
		render(
			<ActivityCard workspaceId="ws-1" turn={buildTurn({ inProgress: true, steps: readSteps })} />,
			{
				wrapper: TestWrapper,
			},
		)
		expect(screen.getAllByText('Workspace Coach').length).toBeGreaterThan(0)
		expect(screen.getByText('Reading comments')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Stop Workspace Coach' })).toBeInTheDocument()
		expect(screen.queryByText(/working/i)).not.toBeInTheDocument()
	})

	it('says Thinking when the latest step is a thought', () => {
		render(
			<ActivityCard
				workspaceId="ws-1"
				turn={buildTurn({
					inProgress: true,
					steps: [readSteps[1] as never, { id: 't', kind: 'thinking', text: 'Thinking…' }],
				})}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByText('Thinking')).toBeInTheDocument()
	})

	it('still sends the Stop click event from the card', () => {
		render(
			<ActivityCard workspaceId="ws-1" turn={buildTurn({ inProgress: true, steps: readSteps })} />,
			{
				wrapper: TestWrapper,
			},
		)
		fireEvent.click(screen.getByRole('button', { name: 'Stop Workspace Coach' }))
		expect(trackStop).toHaveBeenCalledWith(expect.objectContaining({ session_id: 'sess-1' }))
		expect(stopMutate).toHaveBeenCalledWith('sess-1')
	})

	it('hides Stop while the session is booting', () => {
		render(
			<ActivityCard workspaceId="ws-1" turn={buildTurn({ inProgress: true, starting: true })} />,
			{
				wrapper: TestWrapper,
			},
		)
		expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument()
	})

	it('opens one Steps list of plain sentences with no raw tool name', () => {
		render(
			<ActivityCard workspaceId="ws-1" turn={buildTurn({ inProgress: true, steps: readSteps })} />,
			{
				wrapper: TestWrapper,
			},
		)
		expect(screen.queryByLabelText('Steps')).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Steps · 3' }))
		const list = screen.getByLabelText('Steps')
		expect(list).toHaveTextContent('Thought')
		expect(list).toHaveTextContent('Read a file')
		expect(list).toHaveTextContent('Looked things up')
		expect(list).not.toHaveTextContent('get_comments')
		expect(list).not.toHaveTextContent('mcp__')
	})

	it('ends a finished turn in one line, Worked · n steps, with no duration', () => {
		render(<ActivityCard workspaceId="ws-1" turn={buildTurn({ steps: readSteps })} />, {
			wrapper: TestWrapper,
		})
		expect(screen.getByText('Worked · 3 steps')).toBeInTheDocument()
	})

	it('says Worked · 1 step for a single step', () => {
		render(
			<ActivityCard workspaceId="ws-1" turn={buildTurn({ steps: [readSteps[1] as never] })} />,
			{
				wrapper: TestWrapper,
			},
		)
		expect(screen.getByText('Worked · 1 step')).toBeInTheDocument()
	})

	it('renders nothing for a finished turn with no steps', () => {
		const { container } = render(<ActivityCard workspaceId="ws-1" turn={buildTurn()} />, {
			wrapper: TestWrapper,
		})
		expect(container).toBeEmptyDOMElement()
	})

	it('puts the Steps toggle before Stop on one row of a live card', () => {
		render(
			<ActivityCard workspaceId="ws-1" turn={buildTurn({ inProgress: true, steps: readSteps })} />,
			{ wrapper: TestWrapper },
		)
		const steps = screen.getByRole('button', { name: 'Steps · 3' })
		const stop = screen.getByRole('button', { name: 'Stop Workspace Coach' })
		expect(steps.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
		expect(steps.parentElement).toBe(stop.closest('div.flex'))
	})

	const failedTurn = buildTurn({
		failed: true,
		steps: [{ id: 'e', kind: 'error', text: 'Credit balance exhausted' }],
	})

	it('says the agent could not finish, with the reason, a closed Steps and no Stop', () => {
		render(<ActivityCard workspaceId="ws-1" turn={failedTurn} />, { wrapper: TestWrapper })
		expect(screen.getByRole('alert')).toHaveTextContent('Workspace Coach couldn’t finish.')
		expect(screen.getByText('Credit balance exhausted')).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /Stop/ })).not.toBeInTheDocument()
		expect(screen.queryByLabelText('Steps')).not.toBeInTheDocument()
	})

	it('lists a failed step as Hit an error, never the raw error text', () => {
		render(<ActivityCard workspaceId="ws-1" turn={failedTurn} />, { wrapper: TestWrapper })
		fireEvent.click(screen.getByRole('button', { name: 'Steps · 1' }))
		const list = screen.getByLabelText('Steps')
		expect(list).toHaveTextContent('Hit an error')
		expect(list).not.toHaveTextContent('Credit balance exhausted')
	})

	it('asks the agent again from Try again on a failed card', () => {
		const onRetried = vi.fn()
		retryMutate.mockImplementation((_vars, opts) => opts.onSuccess())
		render(
			<ActivityCard
				workspaceId="ws-1"
				turn={failedTurn}
				retry={{ conversationId: 'conv-1', messageId: 7, onRetried }}
			/>,
			{ wrapper: TestWrapper },
		)
		fireEvent.click(screen.getByRole('button', { name: 'Try Workspace Coach again' }))
		expect(retryMutate).toHaveBeenCalledWith(
			{ messageId: 7, agentId: 'agent-1' },
			expect.objectContaining({ onSuccess: onRetried }),
		)
		expect(onRetried).toHaveBeenCalled()
	})

	it('has no Try again without a message to answer, or on a stopped card', () => {
		const { unmount } = render(<ActivityCard workspaceId="ws-1" turn={failedTurn} />, {
			wrapper: TestWrapper,
		})
		expect(screen.queryByRole('button', { name: /again/ })).not.toBeInTheDocument()
		unmount()
		render(
			<ActivityCard
				workspaceId="ws-1"
				turn={buildTurn({
					interrupted: true,
					stopped: true,
					steps: [{ id: 's', kind: 'error', text: 'x' }],
				})}
				retry={{ conversationId: 'conv-1', messageId: 7, onRetried: vi.fn() }}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.queryByRole('button')).not.toBeInTheDocument()
	})

	it('falls back to the plain start-up reason when a failure has no record', () => {
		render(<ActivityCard workspaceId="ws-1" turn={buildTurn({ failed: true })} />, {
			wrapper: TestWrapper,
		})
		expect(screen.getByText('The session could not be started.')).toBeInTheDocument()
	})

	it('says You stopped the agent after a stop, with no long dash', () => {
		const { container } = render(
			<ActivityCard
				workspaceId="ws-1"
				turn={buildTurn({
					interrupted: true,
					stopped: true,
					steps: [{ id: 's', kind: 'error', text: 'x' }],
				})}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByText('You stopped Workspace Coach.')).toBeInTheDocument()
		expect(screen.getByText('Send another message to continue.')).toBeInTheDocument()
		expect(container.textContent).not.toContain('—')
	})

	it('explains a timed-out turn in plain sentences', () => {
		render(
			<ActivityCard
				workspaceId="ws-1"
				turn={buildTurn({
					interrupted: true,
					timedOut: true,
					steps: [{ id: 't', kind: 'error', text: 'x' }],
				})}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(
			screen.getByText(
				'Send another message to continue. The next one starts a fresh session with the recent history.',
			),
		).toBeInTheDocument()
	})
})

describe('MessageActivity flag', () => {
	const live = buildTurn({ inProgress: true, steps: readSteps })

	it('keeps the old row with the flag off', () => {
		render(<MessageActivity workspaceId="ws-1" turn={live} />, { wrapper: TestWrapper })
		expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Show steps' })).toBeInTheDocument()
	})

	it('draws the card with the flag on', () => {
		localStorage.setItem('ff:chat-activity-v2', 'on')
		render(<MessageActivity workspaceId="ws-1" turn={live} />, { wrapper: TestWrapper })
		expect(screen.getByRole('button', { name: 'Stop Workspace Coach' })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Show steps' })).not.toBeInTheDocument()
	})
})
