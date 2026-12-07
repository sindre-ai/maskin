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
	vi.clearAllMocks()
})

describe('ActivityCard', () => {
	it('shows one unboxed working line and Stop on a live turn', () => {
		render(
			<ActivityCard workspaceId="ws-1" turn={buildTurn({ inProgress: true, steps: readSteps })} />,
			{
				wrapper: TestWrapper,
			},
		)
		expect(screen.getByText('Working · reading comments')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Stop Workspace Coach' })).toBeInTheDocument()
		// No box: the row is not a card, so it has no border, fill or rounded corners.
		const row = screen.getByTestId('message-activity-live')
		expect(row.className).not.toMatch(/border|bg-card|rounded/)
		expect(row.firstElementChild?.className).not.toMatch(/border|bg-card|rounded-(?!full)/)
		// No ring, no blink: the avatar only drifts.
		// Only a ring drawn on an element counts: the Stop button's own focus-visible ring does not.
		const ringed = Array.from(row.querySelectorAll('*')).filter((el) =>
			Array.from(el.classList).some((c) => /^ring(-(?!offset)|$)/.test(c)),
		)
		expect(ringed).toHaveLength(0)
		expect(row.querySelector('[class*="animate-pulse"]')).toBeNull()
		expect(row.querySelector('[class*="animate-working-drift"]')).not.toBeNull()
	})

	it('starts the line with the agent name in a group chat', () => {
		render(
			<ActivityCard
				workspaceId="ws-1"
				groupChat
				turn={buildTurn({ inProgress: true, steps: readSteps })}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByText('Workspace Coach · reading comments')).toBeInTheDocument()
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
		expect(screen.getByText('Working · thinking')).toBeInTheDocument()
	})

	it('says Using and the tool name for a tool with no plain line', () => {
		render(
			<ActivityCard
				workspaceId="ws-1"
				turn={buildTurn({
					inProgress: true,
					steps: [
						{ id: 'x', kind: 'tool_use', text: 'Desktop run', tool: 'mcp__maskin__desktop_run' },
					],
				})}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByText('Working · using desktop_run')).toBeInTheDocument()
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

	it('opens one Steps list: a plain sentence, then the tool name', () => {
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
		expect(list).toHaveTextContent('get_comments')
		expect(list).not.toHaveTextContent('mcp__')
	})

	it('opens a tool row to show what it was given, and closes it again', () => {
		const steps: MessageTurnActivity['steps'] = [
			{
				id: '1',
				kind: 'tool_use',
				text: 'List objects',
				tool: 'mcp__maskin__list_objects',
				input: { type: 'task', status: 'todo' },
			},
			{ id: '2', kind: 'thinking', text: 'Thinking…' },
		]
		render(<ActivityCard workspaceId="ws-1" turn={buildTurn({ steps })} />, {
			wrapper: TestWrapper,
		})
		fireEvent.click(screen.getByRole('button', { name: 'Toggle Workspace Coach steps' }))
		expect(screen.queryByTestId('step-input')).not.toBeInTheDocument()
		const row = screen.getByRole('button', { name: 'Looked things up, list_objects' })
		fireEvent.click(row)
		const input = screen.getByTestId('step-input')
		expect(input).toHaveTextContent('list_objects')
		expect(input).toHaveTextContent('"status": "todo"')
		fireEvent.click(row)
		expect(screen.queryByTestId('step-input')).not.toBeInTheDocument()
		// A thought has no tool, so its row is not a button.
		expect(screen.queryByRole('button', { name: /^Thought/ })).not.toBeInTheDocument()
	})

	it('ends a finished turn in one line: a plain summary and how long it took', () => {
		render(
			<ActivityCard workspaceId="ws-1" turn={buildTurn({ steps: readSteps, seconds: 41 })} />,
			{
				wrapper: TestWrapper,
			},
		)
		// One thought, one file read, one lookup: the thought is not named.
		expect(screen.getByText('Looked something up, read a file · 41s')).toBeInTheDocument()
	})

	it('shows no duration when the turn had no known start or end', () => {
		render(<ActivityCard workspaceId="ws-1" turn={buildTurn({ steps: readSteps })} />, {
			wrapper: TestWrapper,
		})
		const line = screen.getByTestId('message-activity-done')
		expect(line).not.toHaveTextContent(/\d+s/)
	})

	it('says Worked · n steps when the steps have nothing worth naming', () => {
		render(
			<ActivityCard
				workspaceId="ws-1"
				turn={buildTurn({ steps: [{ id: '1', kind: 'thinking', text: 'Thinking…' }] })}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByText('Worked · 1 step')).toBeInTheDocument()
	})

	it('puts the time after the summary and gives the toggle its state', () => {
		render(
			<ActivityCard workspaceId="ws-1" turn={buildTurn({ steps: readSteps, seconds: 41 })} />,
			{
				wrapper: TestWrapper,
			},
		)
		expect(screen.getByText(/· 41s$/)).toBeInTheDocument()
		const toggle = screen.getByRole('button', { name: 'Toggle Workspace Coach steps' })
		expect(toggle).toHaveAttribute('aria-expanded', 'false')
		fireEvent.click(toggle)
		expect(toggle).toHaveAttribute('aria-expanded', 'true')
		expect(toggle.className).toContain('focus-visible:ring-2')
	})

	it('opens to one sentence per step with the tool name at the right', () => {
		render(<ActivityCard workspaceId="ws-1" turn={buildTurn({ steps: readSteps })} />, {
			wrapper: TestWrapper,
		})
		fireEvent.click(screen.getByRole('button', { name: 'Toggle Workspace Coach steps' }))
		const list = screen.getByLabelText('Steps')
		expect(list).toHaveTextContent('Read a file')
		const tool = screen.getByText('get_comments')
		// The tool name is its own element after the sentence, pushed to the right edge.
		expect(tool.className).toContain('font-mono')
		expect(tool.parentElement?.firstElementChild).not.toBe(tool)
		expect(list).not.toHaveTextContent('mcp__')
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

describe('MessageActivity', () => {
	it('draws the card', () => {
		render(
			<MessageActivity
				workspaceId="ws-1"
				turn={buildTurn({ inProgress: true, steps: readSteps })}
			/>,
			{ wrapper: TestWrapper },
		)
		expect(screen.getByRole('button', { name: 'Stop Workspace Coach' })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Show steps' })).not.toBeInTheDocument()
	})
})
