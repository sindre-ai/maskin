import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildActorListItem, buildSessionResponse } from '../factories'

const {
	useActorsMock,
	useActiveWorkspaceSessionsMock,
	useFeatureFlagMock,
	useWorkspaceSessionsMock,
	useWorkspaceSessionStatsMock,
	trackRosterRenderedMock,
} = vi.hoisted(() => ({
	useActorsMock: vi.fn(),
	useActiveWorkspaceSessionsMock: vi.fn(),
	useFeatureFlagMock: vi.fn(),
	useWorkspaceSessionsMock: vi.fn(),
	useWorkspaceSessionStatsMock: vi.fn(),
	trackRosterRenderedMock: vi.fn(),
}))

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../mocks/router')
	return {
		...mockTanStackRouter(),
		createFileRoute: () => (options: Record<string, unknown>) => options,
	}
})

vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	// Keep the real WorkspaceContext: useCanWrite reads it directly.
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({ workspaceId: 'ws-1', workspace: { id: 'ws-1' } }),
}))

vi.mock('@/hooks/use-loops', () => ({ useLoops: () => ({ data: [] }) }))
vi.mock('@/hooks/use-actors', () => ({ useActors: (wsId?: string) => useActorsMock(wsId) }))
vi.mock('@/hooks/use-feature-flag', () => ({
	useFeatureFlag: (id: string) => useFeatureFlagMock(id),
}))
vi.mock('@/lib/analytics', () => ({
	trackAgentsRosterRendered: (p: unknown) => trackRosterRenderedMock(p),
}))
vi.mock('@/hooks/use-sessions', () => ({
	useActiveWorkspaceSessions: (...args: unknown[]) => useActiveWorkspaceSessionsMock(...args),
	useWorkspaceSessions: (...args: unknown[]) => useWorkspaceSessionsMock(...args),
	useWorkspaceSessionStats: (wsId?: string) => useWorkspaceSessionStatsMock(wsId),
}))
vi.mock('@/components/layout/page-header', () => ({
	PageHeader: ({ title, subtitle }: { title: string; subtitle?: string }) => (
		<h1>
			{title}
			{subtitle ? <span>{subtitle}</span> : null}
		</h1>
	),
}))
vi.mock('@/components/shared/create-picker', () => ({
	CreatePicker: () => null,
	isCreateShortcut: () => false,
}))
vi.mock('@/components/shared/route-error', () => ({ RouteError: () => <div>Error</div> }))
vi.mock('@/components/shared/empty-state', () => ({
	EmptyState: ({ title, action }: { title: string; action?: React.ReactNode }) => (
		<div>
			{title}
			{action}
		</div>
	),
}))
vi.mock('@/components/shared/loading-skeleton', () => ({
	ListSkeleton: () => <div data-testid="list-skeleton" />,
}))

type ViewCapture = { lastProps: Record<string, unknown> | null }
const viewCapture = globalThis as unknown as { __agentsViewCapture: ViewCapture }
viewCapture.__agentsViewCapture = { lastProps: null }
// The list is stubbed out: these tests are about what the route computes, not
// how the list renders it. The real component pulls in its own queries and
// would fail without a QueryClientProvider.
function captureViewProps(props: Record<string, unknown>) {
	;(globalThis as unknown as { __agentsViewCapture: ViewCapture }).__agentsViewCapture.lastProps =
		props
	return <div data-testid="agents-index-view" />
}
vi.mock('@/components/agents/agents-index-view', () => ({
	AgentsIndexView: captureViewProps,
	AgentsSearch: () => null,
}))

import { Route } from '@/routes/_authed/$workspaceId/agents/index'

const RouteOptions = Route as unknown as { component: React.FC }
const AgentsPage = RouteOptions.component

function mount() {
	return render(<AgentsPage />)
}

beforeEach(() => {
	viewCapture.__agentsViewCapture.lastProps = null
	useActorsMock.mockReset()
	useWorkspaceSessionsMock.mockReset()
	useWorkspaceSessionsMock.mockReturnValue({ data: [] })
	useWorkspaceSessionStatsMock.mockReset()
	useWorkspaceSessionStatsMock.mockReturnValue({ data: undefined })
	useFeatureFlagMock.mockReset()
	useFeatureFlagMock.mockReturnValue(false)
	useActiveWorkspaceSessionsMock.mockReset()
	useActiveWorkspaceSessionsMock.mockReturnValue({ data: undefined, isPending: true })
	trackRosterRenderedMock.mockReset()
})

describe('AgentsPage', () => {
	it('shows a row-shaped loading skeleton while actors are loading', () => {
		useActorsMock.mockReturnValue({ data: undefined, isLoading: true })
		mount()
		// The loaded surface is a row list, so the skeleton must preview rows.
		expect(screen.getByTestId('list-skeleton')).toBeInTheDocument()
		expect(screen.queryByTestId('agents-index-view')).not.toBeInTheDocument()
	})

	it('shows the zero state with a create action when the workspace has no agents', () => {
		useActorsMock.mockReturnValue({
			data: [buildActorListItem({ type: 'human' })],
			isLoading: false,
		})
		mount()
		expect(screen.getByText('Nobody on this team yet.')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Create an agent' })).toBeInTheDocument()
		expect(screen.queryByTestId('agents-index-view')).not.toBeInTheDocument()
	})

	it('publishes the bare title for the empty state and leaves it to the list otherwise', () => {
		useActorsMock.mockReturnValue({ data: [], isLoading: false })
		const { unmount } = mount()
		expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Agents')
		unmount()

		// With agents, the list publishes its own title, search and Display.
		useActorsMock.mockReturnValue({
			data: [buildActorListItem({ id: 'agent-a', type: 'agent' })],
			isLoading: false,
		})
		mount()
		expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument()
		expect(screen.getByTestId('agents-index-view')).toBeInTheDocument()
	})

	it('passes only agent-typed actors and their sessions to the index view', () => {
		const agentA = buildActorListItem({ id: 'agent-a', name: 'Alice', type: 'agent' })
		const agentB = buildActorListItem({ id: 'agent-b', name: 'Bob', type: 'agent' })
		const human = buildActorListItem({ id: 'human-1', name: 'Hana', type: 'human' })
		const sessions = [buildSessionResponse({ id: 's-1', actorId: 'agent-a' })]
		useActorsMock.mockReturnValue({ data: [agentA, human, agentB], isLoading: false })
		useWorkspaceSessionsMock.mockReturnValue({ data: sessions })
		mount()
		const props = viewCapture.__agentsViewCapture.lastProps
		expect(props).not.toBeNull()
		const agents = (props?.agents as { id: string }[]) ?? []
		expect(agents.map((a) => a.id).sort()).toEqual(['agent-a', 'agent-b'])
		expect(props?.workspaceId).toBe('ws-1')
		expect(props?.sessions).toEqual(sessions)
	})

	it('reads counts from the stats hook and never walks the session history', () => {
		const agentA = buildActorListItem({ id: 'agent-a', type: 'agent' })
		const stats = [
			{
				actor_id: 'agent-a',
				total: 59_500,
				active: 0,
				total_cost_usd: 12.5,
				last_30d_cost_usd: 3,
				latest_status: 'completed',
				latest_session_at: '2026-10-29T07:00:00.000Z',
			},
		]
		useActorsMock.mockReturnValue({ data: [agentA], isLoading: false })
		useWorkspaceSessionStatsMock.mockReturnValue({ data: stats })
		mount()
		expect(viewCapture.__agentsViewCapture.lastProps?.stats).toEqual(stats)
		expect(useWorkspaceSessionStatsMock).toHaveBeenCalledWith('ws-1')
		// One 100-newest list, no paged option: the page issues a constant number of session requests.
		for (const call of useWorkspaceSessionsMock.mock.calls) expect(call).toEqual(['ws-1'])
	})

	describe('with agent-status-live off', () => {
		it('waits for the recent list before painting and never asks for the active set', () => {
			useActorsMock.mockReturnValue({
				data: [buildActorListItem({ id: 'agent-a', type: 'agent' })],
				isLoading: false,
			})
			useWorkspaceSessionsMock.mockReturnValue({ data: undefined, isLoading: true })
			mount()
			expect(screen.getByTestId('list-skeleton')).toBeInTheDocument()
			expect(useFeatureFlagMock).toHaveBeenCalledWith('agent-status-live')
			// The hook is called, but told to stay off, so no request goes out.
			expect(useActiveWorkspaceSessionsMock).toHaveBeenCalledWith('ws-1', false)
		})

		it('does not hand the view an active set or a pending status', () => {
			useActorsMock.mockReturnValue({
				data: [buildActorListItem({ id: 'agent-a', type: 'agent' })],
				isLoading: false,
			})
			useActiveWorkspaceSessionsMock.mockReturnValue({
				data: [{ actorId: 'agent-a' }],
				isPending: false,
			})
			mount()
			const props = viewCapture.__agentsViewCapture.lastProps
			expect(props?.activeSessions).toBeUndefined()
			expect(props?.statusPending).toBe(false)
		})
	})

	describe('with agent-status-live on', () => {
		beforeEach(() => {
			useFeatureFlagMock.mockImplementation((id: string) => id === 'agent-status-live')
		})

		it('paints the roster while the recent list is still loading, status pending', () => {
			useActorsMock.mockReturnValue({
				data: [buildActorListItem({ id: 'agent-a', type: 'agent' })],
				isLoading: false,
			})
			useWorkspaceSessionsMock.mockReturnValue({ data: undefined, isLoading: true })
			useActiveWorkspaceSessionsMock.mockReturnValue({ data: undefined, isPending: true })
			mount()
			expect(screen.queryByTestId('list-skeleton')).not.toBeInTheDocument()
			expect(screen.getByTestId('agents-index-view')).toBeInTheDocument()
			const props = viewCapture.__agentsViewCapture.lastProps
			expect(props?.statusPending).toBe(true)
			expect(props?.activeSessions).toBeUndefined()
			expect(useActiveWorkspaceSessionsMock).toHaveBeenCalledWith('ws-1', true)
			expect(trackRosterRenderedMock).not.toHaveBeenCalled()
		})

		it('hands the active set to the view once it answers and reports the render once', () => {
			const agentA = buildActorListItem({ id: 'agent-a', type: 'agent' })
			const agentB = buildActorListItem({ id: 'agent-b', type: 'agent' })
			const human = buildActorListItem({ id: 'human-1', type: 'human' })
			const activeSessions = [
				{ id: 's-1', actorId: 'agent-a', status: 'running' },
				// A queued agent is not working, so the roster event does not count it.
				{ id: 's-3', actorId: 'agent-b', status: 'queued' },
				{ id: 's-2', actorId: 'human-1', status: 'running' },
			]
			useActorsMock.mockReturnValue({ data: [agentA, agentB, human], isLoading: false })
			useActiveWorkspaceSessionsMock.mockReturnValue({ data: activeSessions, isPending: false })
			const { rerender } = mount()
			const props = viewCapture.__agentsViewCapture.lastProps
			expect(props?.activeSessions).toEqual(activeSessions)
			expect(props?.statusPending).toBe(false)

			rerender(<AgentsPage />)
			expect(trackRosterRenderedMock).toHaveBeenCalledTimes(1)
			expect(trackRosterRenderedMock).toHaveBeenCalledWith(
				expect.objectContaining({
					workspace_id: 'ws-1',
					agent_count: 2,
					active_count: 1,
					agent_status_live: true,
					duration_ms: expect.any(Number),
				}),
			)
		})

		it('keeps the roster usable and stops waiting when the active set fails', () => {
			useActorsMock.mockReturnValue({
				data: [buildActorListItem({ id: 'agent-a', type: 'agent' })],
				isLoading: false,
			})
			useActiveWorkspaceSessionsMock.mockReturnValue({
				data: undefined,
				isPending: false,
				isError: true,
			})
			mount()
			const props = viewCapture.__agentsViewCapture.lastProps
			expect(props?.statusPending).toBe(false)
			expect(props?.activeSessions).toBeUndefined()
			expect(trackRosterRenderedMock).toHaveBeenCalledTimes(1)
		})

		it('treats an empty active set as everyone idle, not as pending', () => {
			useActorsMock.mockReturnValue({
				data: [buildActorListItem({ id: 'agent-a', type: 'agent' })],
				isLoading: false,
			})
			useActiveWorkspaceSessionsMock.mockReturnValue({ data: [], isPending: false })
			mount()
			const props = viewCapture.__agentsViewCapture.lastProps
			expect(props?.activeSessions).toEqual([])
			expect(props?.statusPending).toBe(false)
		})
	})
})
