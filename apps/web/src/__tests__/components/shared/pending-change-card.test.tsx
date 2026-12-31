import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
	change: null as unknown,
	mutate: vi.fn(),
}))

vi.mock('@/hooks/use-pending-item-changes', () => ({
	usePendingChange: () => ({ data: state.change, isError: false }),
	useResolvePendingChange: () => ({ mutate: state.mutate, isPending: false }),
}))

vi.mock('@/hooks/use-can-write', () => ({ useCanWrite: () => true }))

vi.mock('@/lib/workspace-context', () => ({
	useWorkspace: () => ({ workspaceId: 'ws-1', workspace: {} }),
}))

import { PendingChangeCard } from '@/components/shared/pending-change-card'
import { TestWrapper } from '../../setup'

const change = {
	id: 'c1',
	entity_type: 'agent',
	entity_id: 'a1',
	operation: 'update',
	status: 'pending',
	proposed_by: 'x',
	proposed_by_name: 'Planner',
	proposed_at: '2026-12-24T10:00:00.000Z',
	resolved_by: null,
	resolved_at: null,
	changes: [{ field: 'description', old: 'Reviews pull requests', new: 'Reviews and merges' }],
}

beforeEach(() => {
	state.change = null
	state.mutate.mockClear()
})

function renderCard(locked = true) {
	render(
		<TestWrapper>
			<PendingChangeCard kind="agent" id="a1" locked={locked} />
		</TestWrapper>,
	)
}

describe('PendingChangeCard', () => {
	it('shows old and new value, who asked, and approves in one tap', async () => {
		state.change = change
		renderCard()

		expect(screen.getByText('Outcome')).toBeInTheDocument()
		expect(screen.getByText('Reviews pull requests')).toBeInTheDocument()
		expect(screen.getByText('Reviews and merges')).toBeInTheDocument()
		expect(screen.getByText(/Planner asked for this/)).toBeInTheDocument()

		await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
		expect(state.mutate).toHaveBeenCalledWith({ id: 'c1', decision: 'approve' }, expect.any(Object))
	})

	it('rejects in one tap', async () => {
		state.change = change
		renderCard()
		await userEvent.click(screen.getByRole('button', { name: 'Reject' }))
		expect(state.mutate).toHaveBeenCalledWith({ id: 'c1', decision: 'reject' }, expect.any(Object))
	})

	it('says nothing is waiting on a locked item, and draws nothing on an unlocked one', () => {
		renderCard(true)
		expect(screen.getByText(/No change is waiting for approval/)).toBeInTheDocument()
	})

	it('draws nothing when the item is unlocked and nothing waits', () => {
		renderCard(false)
		expect(screen.queryByText(/waiting for approval/)).toBeNull()
	})

	it('shows only the current values for a reset', () => {
		state.change = {
			...change,
			operation: 'reset',
			changes: [{ field: 'system_prompt', old: 'Custom prompt', new: null }],
		}
		renderCard()
		expect(screen.getByText('Custom prompt')).toBeInTheDocument()
		expect(screen.getByText(/factory settings/)).toBeInTheDocument()
		expect(screen.queryByText('Asked for')).toBeNull()
	})
})
