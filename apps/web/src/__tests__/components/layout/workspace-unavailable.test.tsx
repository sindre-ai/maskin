import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const navigate = vi.fn()
const logout = vi.fn()

vi.mock('@tanstack/react-router', () => ({
	useNavigate: () => navigate,
}))

vi.mock('@/hooks/use-auth', () => ({
	useAuth: () => ({ logout }),
}))

vi.mock('@/components/shared/route-error', () => ({
	RouteError: ({ error, onRetry }: { error: Error; onRetry?: () => void }) => (
		<button type="button" onClick={onRetry}>
			Route error: {error.message}
		</button>
	),
}))

import { WorkspaceUnavailable } from '@/components/layout/workspace-unavailable'

describe('WorkspaceUnavailable', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('shows the loading text while the workspace list is pending', () => {
		render(<WorkspaceUnavailable isPending error={null} onRetry={vi.fn()} />)
		expect(screen.getByText('Loading workspace...')).toBeInTheDocument()
		expect(screen.queryByRole('button')).not.toBeInTheDocument()
	})

	it('shows the no-access message with both buttons once the list loaded without the id', async () => {
		render(<WorkspaceUnavailable isPending={false} error={null} onRetry={vi.fn()} />)
		expect(screen.queryByText('Loading workspace...')).not.toBeInTheDocument()
		expect(
			screen.getByRole('heading', { name: 'You do not have access to this workspace' }),
		).toBeInTheDocument()

		await userEvent.click(screen.getByRole('button', { name: 'Switch workspace' }))
		expect(navigate).toHaveBeenCalledWith({ to: '/' })

		await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
		expect(logout).toHaveBeenCalledTimes(1)
	})

	it('shows the route error with a retry when the list failed to load', async () => {
		const onRetry = vi.fn()
		render(<WorkspaceUnavailable isPending={false} error={new Error('boom')} onRetry={onRetry} />)
		expect(screen.queryByText('You do not have access to this workspace')).not.toBeInTheDocument()
		await userEvent.click(screen.getByRole('button', { name: /Route error: boom/ }))
		expect(onRetry).toHaveBeenCalledTimes(1)
	})
})
