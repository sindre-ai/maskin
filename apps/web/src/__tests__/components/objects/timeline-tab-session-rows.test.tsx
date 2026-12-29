import { TimelineTab } from '@/components/objects/timeline-tab'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useObjectSessionActivity } from '@/hooks/use-object-session-activity'
import { useObjectGraph } from '@/hooks/use-objects'
import { render, screen } from '@testing-library/react'
import { buildObjectResponse } from '../../factories'
import { createWorkspaceWrapper } from '../../setup'

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})
vi.mock('@/hooks/use-feature-flag', () => ({ useFeatureFlag: vi.fn() }))
vi.mock('@/hooks/use-object-session-activity', () => ({ useObjectSessionActivity: vi.fn() }))
vi.mock('@/hooks/use-objects', () => ({
	useObjectGraph: vi.fn(),
	useObject: () => ({ data: undefined, isLoading: false }),
}))
vi.mock('@/hooks/use-sessions', () => ({
	useSession: () => ({ data: undefined }),
	useSessionLogs: () => ({ data: [] }),
}))
vi.mock('@/hooks/use-subscriptions', () => ({
	useMarkRead: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@/hooks/use-actors', () => ({
	useActors: () => ({ data: [{ id: 'agent-1', name: 'Developer', type: 'agent' }] }),
	useActor: () => ({ data: undefined }),
}))

const object = buildObjectResponse({ id: 'obj-1', type: 'task', title: 'Fix login' })
const activity = {
	sessions: [
		{
			session_id: 's1',
			agent_id: 'agent-1',
			status: 'completed',
			started_at: '2026-12-01T10:00:00Z',
			finished_at: '2026-12-01T10:30:00Z',
			outcome: 'completed' as const,
			failure_reason: null,
			result: { event_id: 4, text: 'Opened the pull request' },
			logs_kept: true,
		},
		{
			session_id: 's0',
			agent_id: 'agent-1',
			status: 'failed',
			started_at: '2026-11-30T10:00:00Z',
			finished_at: '2026-11-30T10:05:00Z',
			outcome: 'failed' as const,
			failure_reason: 'The run ran out of time',
			result: null,
			logs_kept: false,
		},
	],
}

beforeEach(() => {
	vi.mocked(useObjectGraph).mockReturnValue({
		data: { object, relationships: [], connected_objects: [], events: [], files: [] },
	} as never)
	vi.mocked(useObjectSessionActivity).mockReturnValue({ data: activity } as never)
})

describe('TimelineTab structured session rows', () => {
	it('with the flag on, shows started, finished and ended-without-result rows with the result block', () => {
		vi.mocked(useFeatureFlag).mockReturnValue(true)
		render(<TimelineTab object={object} />, { wrapper: createWorkspaceWrapper() })

		const rows = screen.getAllByTestId('session-row')
		expect(rows.map((r) => r.getAttribute('data-phase'))).toEqual([
			'finished',
			'started',
			'ended-without-result',
			'started',
		])
		expect(screen.getByText('finished a session')).toBeInTheDocument()
		expect(screen.getByText(/session ended without a result/)).toBeInTheDocument()
		expect(screen.getByText('The run ran out of time')).toBeInTheDocument()
		expect(screen.getByText(/Opened the pull request/)).toBeInTheDocument()
		// Every row carries a Session chip, never an unknown one.
		expect(screen.getAllByRole('link', { name: /Session/ })).toHaveLength(4)
		expect(screen.queryByText(/unknown/i)).toBeNull()
	})

	it('shows a running session as one live row, with no started row beside it', () => {
		vi.mocked(useFeatureFlag).mockReturnValue(true)
		vi.mocked(useObjectSessionActivity).mockReturnValue({
			data: {
				sessions: [
					{
						session_id: 'live',
						agent_id: 'agent-1',
						status: 'running',
						started_at: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
						finished_at: null,
						outcome: null,
						failure_reason: null,
						result: null,
						logs_kept: true,
					},
				],
			},
		} as never)
		render(<TimelineTab object={object} />, { wrapper: createWorkspaceWrapper() })

		const rows = screen.getAllByTestId('session-row')
		expect(rows).toHaveLength(1)
		expect(rows[0]).toHaveAttribute('data-phase', 'live')
		expect(screen.getByText('is working on this')).toBeInTheDocument()
		expect(screen.getByText('now')).toBeInTheDocument()
		expect(screen.getByText(/for 12 min/)).toBeInTheDocument()
		expect(screen.queryByText('started a session')).toBeNull()
	})

	it('with the flag off, renders as before and never asks for the session activity', () => {
		vi.mocked(useFeatureFlag).mockReturnValue(false)
		render(<TimelineTab object={object} />, { wrapper: createWorkspaceWrapper() })

		expect(screen.queryByTestId('session-row')).toBeNull()
		expect(screen.getByText('No activity yet.')).toBeInTheDocument()
		expect(useObjectSessionActivity).toHaveBeenCalledWith(expect.any(String), 'obj-1', {
			enabled: false,
		})
	})
})
