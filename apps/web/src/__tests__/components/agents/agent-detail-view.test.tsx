import { AgentDetailView } from '@/components/agents/agent-detail-view'
import { ApiError } from '@/lib/api'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildActorResponse, buildSessionResponse } from '../../factories'
import { createWorkspaceWrapper } from '../../setup'

const deleteMutate = vi.fn()
const pauseMutate = vi.fn()
const navigateMock = vi.fn()

vi.mock('@/hooks/use-actors', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-actors')>()),
	useDeleteActor: () => ({ mutate: deleteMutate, isPending: false }),
	useUpdateActor: () => ({ mutate: vi.fn(), isPending: false }),
	useAgentRun: () => ({ mutate: vi.fn(), isPending: false }),
	useAgentPause: () => ({ mutate: pauseMutate, isPending: false }),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const sessionsMock = vi.hoisted(() => ({ data: [] as unknown[] }))
const createSessionMutate = vi.hoisted(() => vi.fn())

vi.mock('@/hooks/use-sessions', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-sessions')>()),
	useActorSessions: () => ({ data: sessionsMock.data }),
	useCreateSession: () => ({ mutate: createSessionMutate, isPending: false }),
	useStopSession: () => ({ mutate: vi.fn(), isPending: false }),
	useActiveWorkspaceSessions: () => ({ data: undefined }),
}))
vi.mock('@/hooks/use-loops', () => ({ useLoops: () => ({ data: [] }) }))

vi.mock('@tanstack/react-router', async (importOriginal) => ({
	...(await importOriginal<typeof import('@tanstack/react-router')>()),
	useNavigate: () => navigateMock,
}))

// The detail view publishes its actions to the app-shell PageHeader. Render
// those actions inline (via the wrapper's outlet) so the delete affordance is
// asserted where it actually surfaces to the user.
vi.mock('@/components/agents/agent-usage-block', () => ({
	AgentUsageBlock: () => null,
}))
vi.mock('@/components/agents/agent-triggers-section', () => ({
	AgentTriggersSection: () => null,
}))
vi.mock('@/components/agents/agent-instructions-section', () => ({
	AgentInstructionsSection: () => null,
}))
vi.mock('@/components/agents/agent-skills-section', () => ({
	AgentSkillsSection: () => null,
}))
vi.mock('@/components/agents/agent-driving-section', () => ({
	AgentDrivingSection: () => null,
}))
vi.mock('@/components/agents/agent-access-section', () => ({ AgentAccessSection: () => null }))
vi.mock('@/components/agents/agent-extensions-section', () => ({
	AgentExtensionsSection: () => null,
}))
vi.mock('@/components/agents/agent-computer-section', () => ({
	AgentComputerSection: () => <p>Computer section</p>,
}))
vi.mock('@/components/agents/agent-call-button', () => ({
	AgentCallButton: ({ label }: { label?: string }) => <button type="button">{label}</button>,
}))
vi.mock('@/components/agents/agent-overview', () => ({
	AgentOverview: () => <p>Overview section</p>,
}))
vi.mock('@/components/agents/agent-setup-line', () => ({
	AgentSetupLine: ({ onOpen }: { onOpen: (section: 'skills') => void }) => (
		<button type="button" onClick={() => onOpen('skills')}>
			Setup line
		</button>
	),
}))

beforeEach(() => {
	sessionsMock.data = []
	createSessionMutate.mockReset()
	deleteMutate.mockReset()
	pauseMutate.mockReset()
	vi.mocked(toast.error).mockClear()
	navigateMock.mockReset()
})

const renderView = (
	agent: ReturnType<typeof buildActorResponse>,
	props: Partial<React.ComponentProps<typeof AgentDetailView>> = {},
	workspace: Record<string, unknown> = {},
) =>
	render(<AgentDetailView agent={agent} {...props} />, {
		wrapper: createWorkspaceWrapper(workspace, { renderPageHeader: true }),
	})

const openMenu = (user: ReturnType<typeof userEvent.setup>) =>
	user.click(screen.getByRole('button', { name: 'More actions' }))

describe('AgentDetailView delete action', () => {
	it('keeps Delete agent in the ··· menu, not as a bar button', async () => {
		const user = userEvent.setup()
		renderView(buildActorResponse({ id: 'agent-1', type: 'agent', name: 'Planner' }))
		expect(screen.queryByRole('button', { name: 'Delete agent' })).toBeNull()
		await openMenu(user)
		expect(await screen.findByRole('menuitem', { name: 'Delete agent' })).toBeInTheDocument()
	})

	it('asks for inline confirmation before firing the mutation', async () => {
		const user = userEvent.setup()
		renderView(buildActorResponse({ id: 'agent-2', type: 'agent', name: 'Planner' }))

		await openMenu(user)
		await user.click(await screen.findByRole('menuitem', { name: 'Delete agent' }))

		expect(screen.getByText('Delete this agent?')).toBeInTheDocument()
		expect(deleteMutate).not.toHaveBeenCalled()

		await user.click(screen.getByRole('button', { name: 'Confirm' }))

		expect(deleteMutate).toHaveBeenCalledTimes(1)
		expect(deleteMutate.mock.calls[0][0]).toEqual({ id: 'agent-2', name: 'Planner' })
	})

	it('closes the confirm and navigates to the agents index right away, without waiting for the delete', async () => {
		const user = userEvent.setup()
		const workspaceId = '11111111-1111-4111-8111-111111111111'
		renderView(
			buildActorResponse({ id: 'agent-3', type: 'agent', name: 'Planner' }),
			{},
			{ id: workspaceId },
		)

		await openMenu(user)
		await user.click(await screen.findByRole('menuitem', { name: 'Delete agent' }))
		await user.click(screen.getByRole('button', { name: 'Confirm' }))

		// deleteMutate never calls back, so this navigation is not tied to onSuccess.
		expect(deleteMutate).toHaveBeenCalledTimes(1)
		expect(navigateMock).toHaveBeenCalledWith({
			to: '/$workspaceId/agents',
			params: { workspaceId },
		})
		expect(screen.queryByText('Delete this agent?')).toBeNull()
	})

	it('cancels the confirm without firing the mutation', async () => {
		const user = userEvent.setup()
		renderView(buildActorResponse({ id: 'agent-4', type: 'agent', name: 'Planner' }))

		await openMenu(user)
		await user.click(await screen.findByRole('menuitem', { name: 'Delete agent' }))
		await user.click(screen.getByRole('button', { name: 'Cancel' }))

		expect(deleteMutate).not.toHaveBeenCalled()
		expect(screen.queryByText('Delete this agent?')).toBeNull()
	})

	it('hides the delete affordance for system agents', async () => {
		const user = userEvent.setup()
		renderView(
			buildActorResponse({
				id: 'system-agent',
				type: 'agent',
				name: 'Workspace Coach',
				isSystem: true,
			}),
		)
		await openMenu(user)
		expect(await screen.findByRole('menuitem', { name: 'Disable agent' })).toBeInTheDocument()
		expect(screen.queryByRole('menuitem', { name: 'Delete agent' })).toBeNull()
	})
})

describe('AgentDetailView message and disabled banner', () => {
	it('sends the header Message button to the agent chat', async () => {
		const user = userEvent.setup()
		const workspaceId = '11111111-1111-4111-8111-111111111111'
		renderView(
			buildActorResponse({ id: 'agent-5', type: 'agent', name: 'Planner' }),
			{},
			{ id: workspaceId },
		)

		await user.click(screen.getByRole('button', { name: 'Message' }))

		expect(navigateMock).toHaveBeenCalledWith({
			to: '/$workspaceId/chats/new',
			params: { workspaceId },
			search: { agentId: 'agent-5', agentName: 'Planner' },
		})
	})

	it('explains a disabled agent and shows nothing for an active one', () => {
		const { unmount } = renderView(
			buildActorResponse({ id: 'agent-6', type: 'agent', name: 'Planner', agentState: 'paused' }),
		)
		expect(screen.getByText(/Disabled\. Running sessions were held/)).toBeInTheDocument()
		unmount()

		renderView(buildActorResponse({ id: 'agent-7', type: 'agent', name: 'Planner' }))
		expect(screen.queryByText(/Disabled\. Running sessions/)).toBeNull()
	})
})

describe('AgentDetailView tabs and status', () => {
	const agent = buildActorResponse({ id: 'agent-8', type: 'agent', name: 'Reviewer' })

	it('draws Overview, Setup, Triggers, Items and Computer as tabs, with no Sessions tab and no counts', () => {
		sessionsMock.data = [buildSessionResponse({ id: 's1', actorId: agent.id, status: 'completed' })]
		renderView(agent, { tab: 'computer' })
		const tabs = within(screen.getByRole('tablist', { name: 'Agent sections' }))
			.getAllByRole('tab')
			.map((t) => t.textContent)
		expect(tabs).toEqual(['Overview', 'Setup', 'Triggers', 'Items', 'Computer'])
		expect(screen.getByRole('tab', { name: 'Computer' })).toHaveAttribute('aria-selected', 'true')
		expect(screen.getByText('Computer section')).toBeInTheDocument()
	})

	it('reports a tab change to the route', async () => {
		const user = userEvent.setup()
		const onTabChange = vi.fn()
		renderView(agent, { tab: 'setup', onTabChange })
		await user.click(screen.getByRole('tab', { name: 'Triggers' }))
		expect(onTabChange).toHaveBeenCalledWith('triggers')
	})

	it('opens Overview when the route carries no tab, not the tab left open on the previous agent', async () => {
		const user = userEvent.setup()
		const onTabChange = vi.fn()
		const wrapper = createWorkspaceWrapper({}, { renderPageHeader: true })
		const { rerender } = render(
			<AgentDetailView agent={agent} tab="triggers" onTabChange={onTabChange} />,
			{ wrapper },
		)
		expect(screen.getByRole('tab', { name: 'Triggers' })).toHaveAttribute('aria-selected', 'true')
		// Another agent, opened without ?tab=: the route's tab is undefined.
		rerender(<AgentDetailView agent={agent} onTabChange={onTabChange} />)
		expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
		await user.click(screen.getByRole('tab', { name: 'Triggers' }))
		expect(onTabChange).toHaveBeenCalledWith('triggers')
	})

	it('shows the failed banner for the newest failed run and Retry starts the same prompt again', async () => {
		const user = userEvent.setup()
		sessionsMock.data = [
			buildSessionResponse({
				id: 's-old',
				actorId: agent.id,
				status: 'completed',
				actionPrompt: 'Review PR 1',
				createdAt: '2026-01-01T10:00:00Z',
			}),
			buildSessionResponse({
				id: 's-failed',
				actorId: agent.id,
				status: 'failed',
				actionPrompt: 'Review PR 2',
				triggerId: null,
				createdAt: '2026-01-02T10:00:00Z',
			}),
		]
		renderView(agent)
		const banner = screen.getByTestId('agent-failed-banner')
		expect(within(banner).getByText('Reviewer stopped on its last run')).toBeInTheDocument()

		await user.click(within(banner).getByRole('button', { name: 'Retry' }))

		expect(createSessionMutate).toHaveBeenCalledTimes(1)
		expect(createSessionMutate.mock.calls[0][0]).toEqual({
			actor_id: agent.id,
			action_prompt: 'Review PR 2',
		})
	})

	it('has no banner when the newest run succeeded after an older failure', () => {
		sessionsMock.data = [
			buildSessionResponse({
				id: 's-bad',
				actorId: agent.id,
				status: 'failed',
				createdAt: '2026-01-01T10:00:00Z',
			}),
			buildSessionResponse({
				id: 's-good',
				actorId: agent.id,
				status: 'completed',
				createdAt: '2026-01-02T10:00:00Z',
			}),
		]
		renderView(agent)
		expect(screen.queryByTestId('agent-failed-banner')).toBeNull()
	})

	it('opens on Overview', () => {
		renderView(agent)
		expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
		expect(screen.getByText('Overview section')).toBeInTheDocument()
	})

	it('opens Setup from the setup line under the name', async () => {
		const user = userEvent.setup()
		const onTabChange = vi.fn()
		renderView(agent, { tab: 'overview', onTabChange })
		await user.click(screen.getByRole('button', { name: 'Setup line' }))
		expect(onTabChange).toHaveBeenCalledWith('setup')
	})
})

describe('AgentDetailView disable action', () => {
	it('disables the agent from the ··· menu', async () => {
		const user = userEvent.setup()
		renderView(buildActorResponse({ id: 'agent-9', type: 'agent', name: 'Planner' }))
		await openMenu(user)
		await user.click(await screen.findByRole('menuitem', { name: 'Disable agent' }))
		expect(pauseMutate).toHaveBeenCalledTimes(1)
		expect(pauseMutate.mock.calls[0][0]).toBe('agent-9')
	})

	it('shows the reason the server gave when disabling fails', async () => {
		const user = userEvent.setup()
		pauseMutate.mockImplementation((_id, opts) =>
			opts.onError(new ApiError(400, 'Agent is already paused')),
		)
		renderView(buildActorResponse({ id: 'agent-3', type: 'agent', name: 'Planner' }))

		await openMenu(user)
		await user.click(await screen.findByRole('menuitem', { name: 'Disable agent' }))
		expect(toast.error).toHaveBeenCalledWith('Agent is already paused')
	})

	it('falls back to the generic line when the error has no server message', async () => {
		const user = userEvent.setup()
		pauseMutate.mockImplementation((_id, opts) => opts.onError(new Error('')))
		renderView(buildActorResponse({ id: 'agent-4', type: 'agent', name: 'Planner' }))

		await openMenu(user)
		await user.click(await screen.findByRole('menuitem', { name: 'Disable agent' }))
		expect(toast.error).toHaveBeenCalledWith("Couldn't disable Planner")
	})
})
