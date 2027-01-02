import { AuxiliaryActionMenu } from '@/components/objects/auxiliary-action-menu'
import { ObjectLockControls, ObjectLockedBadge } from '@/components/objects/object-lock-controls'
import { render, screen } from '@testing-library/react'
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildObjectResponse } from '../../factories'
import { createWorkspaceWrapper } from '../../setup'

const { flagOn, mutate, pendingChange } = vi.hoisted(() => ({
	flagOn: { value: true },
	mutate: vi.fn(),
	pendingChange: { value: null as unknown },
}))

vi.mock('@/hooks/use-feature-flag', () => ({
	useFeatureFlag: (id: string) => id === 'item-lock' && flagOn.value,
}))
vi.mock('@/hooks/use-objects', () => ({
	useUpdateObject: () => ({ mutate, isPending: false }),
}))
vi.mock('@/hooks/use-subscriptions', () => ({
	useSubscribe: () => ({ mutate: vi.fn() }),
	useUnsubscribe: () => ({ mutate: vi.fn() }),
}))
vi.mock('@/hooks/use-pending-item-changes', () => ({
	usePendingChange: () => ({ data: pendingChange.value, isError: false }),
	useResolvePendingChange: () => ({ mutate: vi.fn(), isPending: false }),
}))

beforeEach(() => {
	flagOn.value = true
	pendingChange.value = null
	mutate.mockClear()
})

const wrapper = createWorkspaceWrapper()

async function openMenu(locked: boolean) {
	const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
	const object = buildObjectResponse({ type: 'task', metadata: { edit_locked: locked } })
	render(<AuxiliaryActionMenu object={object} onDeleteRequest={vi.fn()} workspaceId="ws-1" />, {
		wrapper,
	})
	await user.click(screen.getByRole('button', { name: /more actions/i }))
	return { user, object }
}

describe('Lock in the overflow menu', () => {
	it('sets the lock from the menu', async () => {
		const { user, object } = await openMenu(false)
		await user.click(await screen.findByRole('menuitem', { name: 'Lock' }))
		expect(mutate).toHaveBeenCalledWith(
			{ id: object.id, data: { metadata: { edit_locked: true } } },
			expect.objectContaining({ onError: expect.any(Function) }),
		)
	})

	it('clears the lock from the menu', async () => {
		const { user, object } = await openMenu(true)
		await user.click(await screen.findByRole('menuitem', { name: 'Unlock' }))
		expect(mutate).toHaveBeenCalledWith(
			{ id: object.id, data: { metadata: { edit_locked: false } } },
			expect.anything(),
		)
	})

	it('offers nothing while the item-lock flag is off', async () => {
		flagOn.value = false
		await openMenu(false)
		expect(screen.queryByRole('menuitem', { name: /lock/i })).toBeNull()
	})
})

describe('Lock on the page', () => {
	it('shows the Locked badge only while locked', () => {
		const locked = buildObjectResponse({ metadata: { edit_locked: true } })
		const { rerender } = render(<ObjectLockedBadge object={locked} />)
		expect(screen.getByTestId('locked-badge')).toBeInTheDocument()
		rerender(<ObjectLockedBadge object={buildObjectResponse({ metadata: {} })} />)
		expect(screen.queryByTestId('locked-badge')).toBeNull()
	})

	it('draws nothing for an unlocked item with no change waiting', () => {
		const { container } = render(
			<ObjectLockControls object={buildObjectResponse({ metadata: {} })} />,
			{ wrapper },
		)
		expect(screen.queryByRole('switch')).toBeNull()
		expect(screen.queryByRole('button', { name: /approve/i })).toBeNull()
		expect(container.textContent).toBe('')
	})

	it('keeps Approve and Reject on the page when a change is waiting', () => {
		pendingChange.value = {
			id: 'c1',
			entity_type: 'object',
			entity_id: 'obj-1',
			operation: 'update',
			status: 'pending',
			proposed_by: 'a1',
			proposed_by_name: 'Agent',
			proposed_at: '2027-01-01T00:00:00Z',
			resolved_by: null,
			resolved_at: null,
			changes: [{ field: 'title', old: 'A', new: 'B' }],
		}
		render(
			<ObjectLockControls object={buildObjectResponse({ metadata: { edit_locked: true } })} />,
			{ wrapper },
		)
		expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: /reject/i })).toBeInTheDocument()
	})
})
