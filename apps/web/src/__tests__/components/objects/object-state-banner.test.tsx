import { ObjectStateBanner, WorkStateChip } from '@/components/objects/object-state-banner'
import type { ObjectWorkState } from '@/hooks/use-object-work-state'
import { fireEvent, render, screen } from '@testing-library/react'
import { vi } from 'vitest'
import { buildObjectResponse } from '../../factories'

// A Link that fills the route params into the href, so a test can prove which session is linked.
vi.mock('@tanstack/react-router', () => ({
	Link: ({
		children,
		to,
		params,
		...rest
	}: {
		children: React.ReactNode
		to: string
		params?: Record<string, string>
	}) => {
		let href = to
		for (const [key, value] of Object.entries(params ?? {})) href = href.replace(`$${key}`, value)
		return (
			<a href={href} {...rest}>
				{children}
			</a>
		)
	},
	useNavigate: () => vi.fn(),
	useRouter: () => ({ invalidate: vi.fn() }),
}))

vi.mock('@/hooks/use-sessions', () => ({
	useSession: (id: string | null) => ({
		data: id
			? {
					id,
					actorId: 'agent-1',
					startedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
					createdAt: null,
					currentActivity: 'Editing bet-status.ts',
				}
			: undefined,
	}),
}))

vi.mock('@/hooks/use-object-session-activity', () => ({
	useObjectSessionActivity: () => ({ data: undefined }),
}))

vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: [{ id: 'agent-1', name: 'Developer', type: 'agent' }] }),
	useActor: (id: string) => ({
		data: id === 'agent-1' ? { id: 'agent-1', name: 'Developer', type: 'agent' } : undefined,
	}),
}))

function ready(
	result: ObjectWorkState['result'],
	extra: Partial<ObjectWorkState> = {},
): ObjectWorkState {
	return { status: 'ready', result, tasks: [], parentBet: null, retry: vi.fn(), ...extra }
}

const WS = 'ws-1'

describe('ObjectStateBanner', () => {
	it('names one agent and one session on a working task', () => {
		const object = buildObjectResponse({ type: 'task', activeSessionId: 'sess-1' })
		render(
			<ObjectStateBanner
				object={object}
				workspaceId={WS}
				workState={ready({ state: 'working', line: null, stalledMs: null })}
				onAnswer={vi.fn()}
			/>,
		)
		expect(screen.getByText('Developer working')).toBeInTheDocument()
		expect(screen.getByText(/started 12 min ago/)).toBeInTheDocument()
		expect(screen.getByRole('link', { name: 'Open session' })).toHaveAttribute(
			'href',
			`/${WS}/sessions/sess-1`,
		)
	})

	it('says when a stalled task was claimed and that nothing came since', () => {
		render(
			<ObjectStateBanner
				object={buildObjectResponse({ type: 'task', status: 'in_progress', driver: 'agent-1' })}
				workspaceId={WS}
				workState={ready({
					state: 'stalled',
					line: 'Silent for 2 days',
					stalledMs: 2 * 24 * 60 * 60 * 1000,
				})}
				onAnswer={vi.fn()}
			/>,
		)
		expect(
			screen.getByText(/Developer claimed this 2 days ago\. No update since\./),
		).toBeInTheDocument()
	})

	it('lists at most three running tasks on a bet, then how many more', () => {
		const tasks = ['a', 'b', 'c', 'd', 'e'].map((id) =>
			buildObjectResponse({ id, type: 'task', title: `Task ${id}`, activeSessionId: `s-${id}` }),
		)
		render(
			<ObjectStateBanner
				object={buildObjectResponse({ type: 'bet' })}
				workspaceId={WS}
				workState={ready(
					{
						state: 'working',
						line: '5 tasks running',
						stalledMs: null,
						total: 5,
						done: 0,
						byState: {
							working: tasks.map((t) => ({ id: t.id }) as never),
							waiting: [],
							stalled: [],
							idle: [],
							done: [],
						},
					},
					{ tasks },
				)}
				onAnswer={vi.fn()}
			/>,
		)
		expect(screen.getAllByRole('link', { name: 'Open session' })).toHaveLength(3)
		expect(screen.getByText('+ 2 more')).toBeInTheDocument()
	})

	it('shows the queued line with a clock and no spinner', () => {
		const object = buildObjectResponse({ type: 'task', activeSessionId: 'sess-1' })
		const { container } = render(
			<ObjectStateBanner
				object={object}
				workspaceId={WS}
				workState={ready({ state: 'idle', line: 'Queued', stalledMs: null })}
				onAnswer={vi.fn()}
			/>,
		)
		expect(screen.getByText(/accepted, waiting for a free runner/)).toBeInTheDocument()
		expect(screen.queryByText(/is thinking/i)).not.toBeInTheDocument()
		expect(container.querySelector('.animate-spin, [role="progressbar"]')).toBeNull()
	})

	it('offers Open last session on a stalled task and leaves the update slot empty', () => {
		const object = buildObjectResponse({
			type: 'task',
			status: 'in_progress',
			last_session: {
				id: 'sess-0',
				status: 'failed',
				agent_id: 'agent-1',
				started_at: null,
				failure_reason: null,
				chat_id: null,
				created_by_actor_id: 'agent-1',
			},
		})
		render(
			<ObjectStateBanner
				object={object}
				workspaceId={WS}
				workState={ready({ state: 'stalled', line: 'Last session failed', stalledMs: 1000 })}
				onAnswer={vi.fn()}
			/>,
		)
		expect(screen.getByText('Stalled')).toBeInTheDocument()
		expect(screen.getByRole('link', { name: 'Open last session' })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /ask for an update/i })).not.toBeInTheDocument()
	})

	it('shows Answer it for an open ask and calls the handler', () => {
		const onAnswer = vi.fn()
		render(
			<ObjectStateBanner
				object={buildObjectResponse({ type: 'task' })}
				workspaceId={WS}
				workState={ready({ state: 'waiting', line: null, stalledMs: null })}
				ask={{ text: 'Should a queued session count?', actorName: 'Developer' }}
				onAnswer={onAnswer}
			/>,
		)
		expect(screen.getByText('Developer asks')).toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Answer it' }))
		expect(onAnswer).toHaveBeenCalledTimes(1)
	})

	it('lists one row per running task on a bet, each with its own Open session', () => {
		const a = buildObjectResponse({
			id: 'task-a',
			type: 'task',
			title: 'Task A',
			activeSessionId: 's-a',
		})
		const b = buildObjectResponse({
			id: 'task-b',
			type: 'task',
			title: 'Task B',
			activeSessionId: 's-b',
		})
		render(
			<ObjectStateBanner
				object={buildObjectResponse({ type: 'bet' })}
				workspaceId={WS}
				workState={ready(
					{
						state: 'working',
						line: '2 tasks running',
						stalledMs: null,
						byState: {
							working: [{ id: 'task-a' }, { id: 'task-b' }] as never,
							waiting: [],
							stalled: [],
							idle: [],
							done: [],
						},
						total: 2,
						done: 0,
					},
					{ tasks: [a, b] },
				)}
				onAnswer={vi.fn()}
			/>,
		)
		expect(screen.getByText('2 tasks running')).toBeInTheDocument()
		expect(screen.getAllByRole('link', { name: 'Open session' })).toHaveLength(2)
	})

	it('shows unknown with Retry when the lookup failed, never idle', () => {
		const retry = vi.fn()
		render(
			<ObjectStateBanner
				object={buildObjectResponse({ type: 'bet' })}
				workspaceId={WS}
				workState={{ status: 'unknown', result: null, tasks: [], parentBet: null, retry }}
				onAnswer={vi.fn()}
			/>,
		)
		expect(screen.getByText('Work state unknown')).toBeInTheDocument()
		expect(screen.queryByText('Idle')).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
		expect(retry).toHaveBeenCalledTimes(1)
	})

	it('draws nothing for an idle insight', () => {
		const { container } = render(
			<ObjectStateBanner
				object={buildObjectResponse({ type: 'insight' })}
				workspaceId={WS}
				workState={ready({ state: 'idle', line: null, stalledMs: null })}
				onAnswer={vi.fn()}
			/>,
		)
		expect(container).toBeEmptyDOMElement()
	})
})

describe('WorkStateChip', () => {
	it('is a button with the state as a word and in its label, and opens the popover', () => {
		const object = buildObjectResponse({ type: 'task', status: 'in_progress' })
		render(
			<WorkStateChip
				object={object}
				workspaceId={WS}
				workState={ready({ state: 'stalled', line: 'Silent for 3 days', stalledMs: 1 })}
			/>,
		)
		const chip = screen.getByRole('button', {
			name: 'Work state: stalled. Silent for 3 days. Show details',
		})
		expect(chip).toHaveTextContent('Stalled')
		fireEvent.click(chip)
		expect(screen.getByRole('dialog', { name: 'Work state details' })).toBeInTheDocument()
	})

	it('stays a plain word with Retry when the lookup failed', () => {
		const retry = vi.fn()
		render(
			<WorkStateChip
				object={buildObjectResponse({ type: 'bet' })}
				workspaceId={WS}
				workState={{ status: 'unknown', result: null, tasks: [], parentBet: null, retry }}
				onRetry={retry}
			/>,
		)
		expect(screen.getByRole('img', { name: 'Work state: unknown.' })).toHaveTextContent('Unknown')
		expect(screen.queryByRole('button', { name: /show details/i })).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
		expect(retry).toHaveBeenCalledTimes(1)
	})
})
