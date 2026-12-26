import { AgentDetailHeader } from '@/components/agents/agent-detail-header'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildActorResponse } from '../../factories'
import { createWorkspaceWrapper } from '../../setup'

// The Run / Pause control now lives in the nav row (mockup 2351) — it is
// published by AgentDetailView via `PageHeader actions`, not drawn here.
// Its behaviour is covered in agent-detail-view.test.tsx.

const updateMutate = vi.fn()

vi.mock('@/hooks/use-actors', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/hooks/use-actors')>()),
	useUpdateActor: () => ({ mutate: updateMutate, isPending: false }),
}))

vi.mock('@tanstack/react-router', async (importOriginal) => ({
	...(await importOriginal<typeof import('@tanstack/react-router')>()),
	Link: ({ children }: { children: React.ReactNode }) => <a href="/flow">{children}</a>,
}))

const loopsMock = vi.hoisted(() => ({ data: [] as unknown[] }))
vi.mock('@/hooks/use-loops', () => ({ useLoops: () => ({ data: loopsMock.data }) }))

beforeEach(() => {
	loopsMock.data = []
	updateMutate.mockReset()
})

describe('AgentDetailHeader', () => {
	it('renders name, status pill and the "Owns" line', () => {
		const agent = buildActorResponse({
			id: 'agent-1',
			type: 'agent',
			name: 'Planner',
			description: 'Shapes the next bet',
			agentState: 'idle',
		})
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper({ name: 'Product Team' }),
		})
		expect(screen.getByRole('heading', { name: 'Planner' })).toBeInTheDocument()
		expect(screen.getByText(/^Owns/)).toBeInTheDocument()
		expect(screen.getByText('Shapes the next bet')).toBeInTheDocument()
		expect(screen.queryByText('Works in')).toBeNull()
		expect(screen.getByText('Idle')).toBeInTheDocument()
	})

	it('offers an Add row without the Owns label when the agent owns nothing yet', () => {
		const agent = buildActorResponse({ name: 'Unclaimed', description: null, type: 'agent' })
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper(),
		})
		expect(screen.getByRole('button', { name: 'Edit outcome' })).toHaveTextContent(
			'Add what this agent owns',
		)
		expect(screen.queryByText(/^Owns/)).toBeNull()
		expect(screen.queryByText('No outcome set yet')).toBeNull()
	})

	it('hides the Owns row from a viewer when the agent owns nothing yet', () => {
		const agent = buildActorResponse({ name: 'Unclaimed', description: null, type: 'agent' })
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper({ role: 'viewer' }),
		})
		expect(screen.queryByText(/^Owns/)).toBeNull()
		expect(screen.queryByText('Add what this agent owns')).toBeNull()
		expect(screen.queryByRole('button', { name: 'Edit outcome' })).toBeNull()
	})

	it('still shows what the agent owns to a viewer', () => {
		const agent = buildActorResponse({
			name: 'Planner',
			description: 'Shapes the bet',
			type: 'agent',
		})
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper({ role: 'viewer' }),
		})
		expect(screen.getByText(/^Owns/)).toBeInTheDocument()
		expect(screen.getByText('Shapes the bet')).toBeInTheDocument()
		// No edit rights, so no dashed "you can edit this" underline.
		expect(screen.getByText('Shapes the bet').closest('.border-dashed')).toBeNull()
	})

	it('draws the dashed underline under text only for someone who can edit', () => {
		const agent = buildActorResponse({
			name: 'Planner',
			description: 'Shapes the bet',
			type: 'agent',
		})
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper(),
		})
		expect(screen.getByText('Shapes the bet').closest('.border-dashed')).not.toBeNull()
	})

	it('draws no dashed underline under a loop-managed agent that has text', () => {
		const agent = buildActorResponse({
			name: 'Managed',
			description: 'Runs the flow',
			type: 'agent',
			installedLoopId: '11111111-1111-4111-8111-111111111111',
		})
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper(),
		})
		expect(screen.getByText('Runs the flow').closest('.border-dashed')).toBeNull()
	})

	it('draws a running agent as a pill with a pulsing dot', () => {
		const agent = buildActorResponse({
			id: 'agent-run',
			type: 'agent',
			name: 'Runner',
			agentState: 'running',
		})
		const { container } = render(<AgentDetailHeader agent={agent} portrait="running" />, {
			wrapper: createWorkspaceWrapper(),
		})
		const status = screen.getByText('Running')
		expect(status.className).toContain('bg-status-in_progress-bg')
		expect(container.querySelector('.animate-pulse')).not.toBeNull()
	})

	it('lists the flows the agent works in, A to Z, and hides the row when there are none', () => {
		const agent = buildActorResponse({ id: 'agent-flows', type: 'agent', name: 'Planner' })
		loopsMock.data = [
			{ id: 'l2', name: 'Zeta flow', agentIds: ['agent-flows'] },
			{ id: 'l1', name: 'Alpha flow', agentIds: ['agent-flows'] },
			{ id: 'l3', name: 'Someone else', agentIds: ['other'] },
		]
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper(),
		})
		const chips = screen.getAllByRole('link').map((a) => a.textContent)
		expect(chips).toEqual(['Alpha flow', 'Zeta flow'])
	})

	it('does not pulse when the agent is idle', () => {
		const agent = buildActorResponse({ id: 'agent-idle', type: 'agent', name: 'Idler' })
		const { container } = render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper(),
		})
		expect(container.querySelector('.animate-pulse')).toBeNull()
	})

	it('saves a renamed agent when the inline name field is committed', async () => {
		const user = userEvent.setup()
		const agent = buildActorResponse({ id: 'agent-edit', type: 'agent', name: 'Planner' })
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper(),
		})

		await user.click(screen.getByRole('button', { name: 'Edit agent name' }))
		const input = screen.getByRole('textbox', { name: 'Agent name' })
		await user.clear(input)
		await user.type(input, 'Strategist{Enter}')

		expect(updateMutate).toHaveBeenCalledWith(
			{ id: 'agent-edit', data: { name: 'Strategist' } },
			expect.anything(),
		)
	})

	it('saves the outcome when the inline description field is committed', async () => {
		const user = userEvent.setup()
		const agent = buildActorResponse({
			id: 'agent-out',
			type: 'agent',
			name: 'Planner',
			description: null,
		})
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper(),
		})

		await user.click(screen.getByRole('button', { name: 'Edit outcome' }))
		await user.type(screen.getByRole('textbox', { name: 'Outcome' }), 'Ships the weekly bet{Enter}')

		expect(updateMutate).toHaveBeenCalledWith(
			{ id: 'agent-out', data: { description: 'Ships the weekly bet' } },
			expect.anything(),
		)
	})

	it('discards the draft on Escape without saving', async () => {
		const user = userEvent.setup()
		const agent = buildActorResponse({ id: 'agent-esc', type: 'agent', name: 'Planner' })
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper(),
		})

		await user.click(screen.getByRole('button', { name: 'Edit agent name' }))
		await user.type(screen.getByRole('textbox', { name: 'Agent name' }), 'zzz{Escape}')

		expect(updateMutate).not.toHaveBeenCalled()
		expect(screen.getByRole('heading', { name: 'Planner' })).toBeInTheDocument()
	})

	it('keeps a loop-managed agent read-only', () => {
		const agent = buildActorResponse({
			id: 'agent-managed',
			type: 'agent',
			name: 'Managed',
			installedLoopId: '11111111-1111-4111-8111-111111111111',
		})
		render(<AgentDetailHeader agent={agent} portrait="idle" />, {
			wrapper: createWorkspaceWrapper(),
		})
		expect(screen.queryByRole('button', { name: 'Edit agent name' })).toBeNull()
	})
})
