import { AgentActivityToday } from '@/components/agents/agent-activity-today'
import type { ActivityTodayView as Activity } from '@/lib/api'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const cancel = vi.fn()
const save = vi.fn()
let activity: Activity | undefined
vi.mock('@/hooks/use-mandates', () => ({
	useActivityToday: () => ({
		data: activity,
		isLoading: false,
		error: null,
		refetch: vi.fn(),
	}),
	useCancelWaitingCall: () => ({ mutate: cancel, isPending: false, variables: undefined }),
	useSetAgentLimits: () => ({ mutate: save, isPending: false }),
}))

let role = 'owner'
vi.mock('@/lib/workspace-context', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/workspace-context')>()),
	useWorkspace: () => ({ workspace: { role }, workspaceId: 'ws-1' }),
}))
vi.mock('@/lib/auth', () => ({ getStoredActor: () => ({ id: 'human-1', type: 'human' }) }))

function day(over: Partial<Activity> = {}): Activity {
	return {
		agent_id: 'agent-1',
		day: '2027-01-02',
		paused: false,
		counts: [{ capability: 'email', tag: 'send', used: 7, limit: 20 }],
		spend: { used_kr: 120, limit_kr: 500 },
		cancel_window_minutes: 15,
		set: { send_cap: null, spend_cap: null, cancel_window_minutes: null },
		waiting: [],
		counted: [],
		...over,
	}
}

describe('AgentActivityToday', () => {
	beforeEach(() => {
		role = 'owner'
		cancel.mockReset()
		save.mockReset()
	})

	it('shows the counts against the caps and the spend', () => {
		activity = day()
		render(<AgentActivityToday agentId="agent-1" />)
		expect(screen.getByText('7 of 20')).toBeInTheDocument()
		expect(screen.getByText('120 of 500 kr')).toBeInTheDocument()
		expect(screen.getByText('A call waits 15 minutes before it goes out.')).toBeInTheDocument()
	})

	it('says so when nothing was sent or spent', () => {
		activity = day({ counts: [], spend: { used_kr: 0, limit_kr: null } })
		render(<AgentActivityToday agentId="agent-1" />)
		expect(screen.getByText('Nothing sent or spent today.')).toBeInTheDocument()
	})

	it('cancels a waiting call', async () => {
		activity = day({
			waiting: [
				{
					id: 'held-1',
					kind: 'tool_call',
					tool_name: 'send_invoice_email',
					release_at: '2027-01-02T10:00:00.000Z',
					status_line: 'Goes out in 4 minutes',
					cancel: true,
				},
			],
		})
		render(<AgentActivityToday agentId="agent-1" />)
		await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
		expect(cancel).toHaveBeenCalledWith('held-1', expect.anything())
	})

	it('shows the Limits button to an admin or owner only', () => {
		activity = day()
		const { unmount } = render(<AgentActivityToday agentId="agent-1" />)
		expect(screen.getByRole('button', { name: 'Limits' })).toBeInTheDocument()
		unmount()
		role = 'member'
		render(<AgentActivityToday agentId="agent-1" />)
		expect(screen.queryByRole('button', { name: 'Limits' })).not.toBeInTheDocument()
	})

	it('sends the picked limits', async () => {
		activity = day()
		render(<AgentActivityToday agentId="agent-1" />)
		await userEvent.click(screen.getByRole('button', { name: 'Limits' }))
		await userEvent.click(screen.getByRole('button', { name: 'Save limits' }))
		// Untouched fields go back as null (the default), a picked one as its number.
		expect(save).toHaveBeenCalledWith(
			{ send_cap: null, spend_cap: null, cancel_window_minutes: null },
			expect.anything(),
		)
	})

	it('maps each picked option to its number', async () => {
		activity = day()
		render(<AgentActivityToday agentId="agent-1" />)
		await userEvent.click(screen.getByRole('button', { name: 'Limits' }))
		await userEvent.click(screen.getByLabelText('Sends a day'))
		await userEvent.click(await screen.findByRole('option', { name: '50 a day' }))
		await userEvent.click(screen.getByLabelText('Spend a day'))
		await userEvent.click(await screen.findByRole('option', { name: '2000 kr a day' }))
		await userEvent.click(screen.getByLabelText('Time to cancel'))
		await userEvent.click(await screen.findByRole('option', { name: '5 minutes' }))
		await userEvent.click(screen.getByRole('button', { name: 'Save limits' }))
		expect(save).toHaveBeenCalledWith(
			{ send_cap: 50, spend_cap: 2000, cancel_window_minutes: 5 },
			expect.anything(),
		)
	})
})
