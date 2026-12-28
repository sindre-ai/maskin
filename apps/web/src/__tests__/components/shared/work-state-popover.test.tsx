import { WorkStatePopover, workStateLine } from '@/components/shared/work-state-popover'
import type { BetStatusResult } from '@/lib/bet-status'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TestWrapper } from '../../setup'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

const opened = vi.fn()
const sessionClicked = vi.fn()
vi.mock('@/lib/analytics', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/analytics')>()),
	trackWorkStatePopoverOpened: (p: unknown) => opened(p),
	trackWorkStateOpenSessionClicked: (p: unknown) => sessionClicked(p),
}))

const sessions: Record<string, Record<string, unknown>> = {}
const logs: Record<string, unknown[]> = {}
let activityRows: Array<Record<string, unknown>> = []

vi.mock('@/hooks/use-sessions', () => ({
	useSession: (id: string | null) => ({ data: id ? sessions[id] : undefined }),
	useSessionLogs: (id: string | null, _ws: string, enabled = true) => ({
		data: id && enabled ? logs[id] : undefined,
	}),
}))
vi.mock('@/hooks/use-object-session-activity', () => ({
	useObjectSessionActivity: () => ({ data: { sessions: activityRows } }),
}))
vi.mock('@/hooks/use-actors', () => ({
	useActor: () => ({ data: { id: 'agent-1', name: 'Developer', type: 'agent' } }),
	useActors: () => ({ data: [{ id: 'agent-1', name: 'Developer', type: 'agent' }] }),
}))
vi.mock('@/hooks/use-events', () => ({ useEntityEvents: () => ({ data: [] }) }))
vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'me' }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
const createComment = vi.fn()
vi.mock('@/lib/api', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/api')>()),
	api: { events: { create: (...args: unknown[]) => createComment(...args) } },
}))

function stdoutText(text: string) {
	return {
		id: 1,
		sessionId: 's',
		stream: 'stdout',
		createdAt: null,
		content: JSON.stringify({
			type: 'assistant',
			message: { content: [{ type: 'text', text }] },
		}),
	}
}

function liveSession(id: string) {
	sessions[id] = {
		id,
		actorId: 'agent-1',
		startedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
		logsPrunedAt: null,
	}
	logs[id] = [stdoutText('Editing bet-status.ts')]
}

const running = (id: string, title: string, sessionId: string) => ({
	id,
	title,
	activeSessionId: sessionId,
	updatedAt: new Date().toISOString(),
})

const betWorking = (): BetStatusResult => ({
	state: 'progressing',
	pendingAction: { kind: 'progressing', tasks: [] },
	decisionsSoFar: [],
	runningTasks: [
		running('t1', 'Ship the popover', 's1'),
		running('t2', 'Review the popover', 's2'),
	],
	latestTask: null,
})

const betStalled = (): BetStatusResult => ({
	state: 'stalled',
	pendingAction: null,
	decisionsSoFar: [],
	runningTasks: [],
	latestTask: {
		id: 't9',
		title: 'Old task',
		activeSessionId: null,
		updatedAt: new Date(Date.now() - 3 * 24 * 3600_000).toISOString(),
	},
})

function renderPopover(result: BetStatusResult, driver?: string) {
	return render(
		<TestWrapper>
			<WorkStatePopover
				result={result}
				object={{ id: 'bet-1', type: 'bet', driver }}
				workspaceId="ws-1"
			/>
		</TestWrapper>,
	)
}

beforeEach(() => {
	opened.mockClear()
	sessionClicked.mockClear()
	for (const k of Object.keys(sessions)) delete sessions[k]
	for (const k of Object.keys(logs)) delete logs[k]
	activityRows = []
})

describe('workStateLine', () => {
	it('counts running tasks and words the silence', () => {
		expect(workStateLine(betWorking())).toBe('2 tasks running')
		expect(workStateLine(betStalled())).toBe('Silent for 3 days')
	})
})

describe('WorkStatePopover', () => {
	it('carries the state and the muted line in the trigger label', () => {
		renderPopover(betStalled())
		expect(
			screen.getByRole('button', { name: 'Work state: stalled. Silent for 3 days. Show details' }),
		).toBeInTheDocument()
	})

	it('opens on click, fires one event with the state and object type, and lists each running task with its own Open session', async () => {
		liveSession('s1')
		liveSession('s2')
		const user = userEvent.setup()
		renderPopover(betWorking())
		const trigger = screen.getByTestId('work-state-trigger')
		// Hover opens it; the click that follows must not count a second opening.
		await user.hover(trigger)
		await user.click(trigger)
		expect(await screen.findByText('Ship the popover')).toBeInTheDocument()
		expect(screen.getByText('Review the popover')).toBeInTheDocument()
		expect(screen.getAllByText('Started 12 min ago')).toHaveLength(2)
		expect(screen.getAllByText('Last output')).toHaveLength(2)
		expect(screen.getAllByRole('link', { name: 'Open session' })).toHaveLength(2)
		expect(opened).toHaveBeenCalledTimes(1)
		expect(opened).toHaveBeenCalledWith({ state: 'progressing', object_type: 'bet' })
	})

	it('fires the second event, from the popover, when Open session is clicked', async () => {
		liveSession('s1')
		liveSession('s2')
		const user = userEvent.setup()
		renderPopover(betWorking())
		await user.click(screen.getByTestId('work-state-trigger'))
		const [first] = await screen.findAllByRole('link', { name: 'Open session' })
		await user.click(first)
		expect(sessionClicked).toHaveBeenCalledTimes(1)
		expect(sessionClicked).toHaveBeenCalledWith({ state: 'progressing', object_type: 'bet' })
	})

	it('stalled with a kept session: Open last session and the last output', async () => {
		liveSession('s7')
		activityRows = [
			{
				session_id: 's7',
				agent_id: 'agent-1',
				started_at: '2026-12-20T10:00:00Z',
				logs_kept: true,
			},
		]
		const user = userEvent.setup()
		renderPopover(betStalled())
		await user.click(screen.getByTestId('work-state-trigger'))
		expect(await screen.findByRole('link', { name: 'Open last session' })).toBeInTheDocument()
		expect(screen.getByText('Last output')).toBeInTheDocument()
		expect(screen.getByRole('link', { name: 'Open task' })).toBeInTheDocument()
	})

	it('stalled with a session whose logs are gone: Open last session, but no Last output box', async () => {
		liveSession('s8')
		activityRows = [
			{
				session_id: 's8',
				agent_id: 'agent-1',
				started_at: '2026-11-01T10:00:00Z',
				logs_kept: false,
			},
		]
		const user = userEvent.setup()
		renderPopover(betStalled())
		await user.click(screen.getByTestId('work-state-trigger'))
		expect(await screen.findByRole('link', { name: 'Open last session' })).toBeInTheDocument()
		expect(screen.queryByText('Last output')).toBeNull()
	})

	it('stalled with no session linked: only Open task, no Last output box', async () => {
		const user = userEvent.setup()
		renderPopover(betStalled())
		await user.click(screen.getByTestId('work-state-trigger'))
		expect(await screen.findByRole('link', { name: 'Open task' })).toBeInTheDocument()
		expect(screen.queryByRole('link', { name: /Open (last )?session/ })).toBeNull()
		expect(screen.queryByText('Last output')).toBeNull()
	})

	it('stalled with a driver: Ask for an update posts one comment that mentions the driver', async () => {
		createComment.mockReset().mockResolvedValue({})
		const user = userEvent.setup()
		renderPopover(betStalled(), 'agent-1')
		await user.click(screen.getByTestId('work-state-trigger'))
		expect(
			await screen.findByText('Posts a comment on this bet that mentions the driver.'),
		).toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Ask for an update' }))
		await waitFor(() => expect(createComment).toHaveBeenCalledTimes(1))
		expect(createComment).toHaveBeenCalledWith('ws-1', {
			entity_id: 'bet-1',
			content: 'Hey Developer, this has been quiet for 3 days. Can you post a quick update?',
			mentions: ['agent-1'],
		})
		expect(await screen.findByText('Asked just now')).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Ask for an update' })).toBeNull()
	})

	it('no Ask for an update without a driver, or when the object is not stalled', async () => {
		const user = userEvent.setup()
		const first = renderPopover(betStalled())
		await user.click(screen.getByTestId('work-state-trigger'))
		expect(await screen.findByRole('link', { name: 'Open task' })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Ask for an update' })).toBeNull()
		first.unmount()
		liveSession('s1')
		liveSession('s2')
		renderPopover(betWorking(), 'agent-1')
		await user.click(screen.getByTestId('work-state-trigger'))
		expect(await screen.findAllByRole('link', { name: 'Open session' })).toHaveLength(2)
		expect(screen.queryByRole('button', { name: 'Ask for an update' })).toBeNull()
	})

	it('opens with Enter, and Escape closes it and returns focus to the trigger', async () => {
		const user = userEvent.setup()
		renderPopover(betStalled())
		const trigger = screen.getByTestId('work-state-trigger')
		await user.tab()
		expect(trigger).toHaveFocus()
		await user.keyboard('{Enter}')
		expect(trigger).toHaveAttribute('aria-expanded', 'true')
		await user.keyboard('{Escape}')
		await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
		await waitFor(() => expect(trigger).toHaveFocus())
	})
})
