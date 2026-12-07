import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockUseMarketplaceLoop = vi.fn()

vi.mock('@/hooks/use-marketplace-loops', () => ({
	useMarketplaceLoop: (id: string) => mockUseMarketplaceLoop(id),
}))

vi.mock('@/components/shared/loading-skeleton', () => ({
	Skeleton: ({ className }: { className?: string }) => (
		<div data-testid="skeleton" className={className} />
	),
}))

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../mocks/router')
	return {
		...mockTanStackRouter(),
		createFileRoute: () => (options: Record<string, unknown>) => ({
			...options,
			useParams: () => ({ workspaceId: 'ws-1', loopId: 'loop-1' }),
		}),
		Navigate: ({
			to,
			params,
			replace,
		}: { to: string; params?: Record<string, string>; replace?: boolean }) => (
			<div
				data-testid="navigate"
				data-to={to}
				data-params={JSON.stringify(params)}
				data-replace={String(replace)}
			/>
		),
	}
})

import { Route } from '@/routes/_authed/$workspaceId/marketplace/$loopId/index'

const Redirect = (Route as unknown as { component: React.FC }).component

describe('old marketplace flow page', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('sends an old link to the install page for the same flow', () => {
		mockUseMarketplaceLoop.mockReturnValue({
			data: { loop: { id: 'loop-1', slug: 'meeting-loop', name: 'Meeting Flow' }, items: [] },
			isLoading: false,
			isError: false,
		})
		render(<Redirect />)
		const nav = screen.getByTestId('navigate')
		expect(mockUseMarketplaceLoop).toHaveBeenCalledWith('loop-1')
		expect(nav).toHaveAttribute('data-to', '/install/$slug')
		expect(nav).toHaveAttribute('data-params', JSON.stringify({ slug: 'meeting-loop' }))
		expect(nav).toHaveAttribute('data-replace', 'true')
	})

	it('shows a skeleton while the flow loads, without redirecting', () => {
		mockUseMarketplaceLoop.mockReturnValue({ data: undefined, isLoading: true, isError: false })
		render(<Redirect />)
		expect(screen.getAllByTestId('skeleton').length).toBeGreaterThan(0)
		expect(screen.queryByTestId('navigate')).not.toBeInTheDocument()
	})

	it('shows Not found when the flow is gone, without redirecting', () => {
		mockUseMarketplaceLoop.mockReturnValue({ data: undefined, isLoading: false, isError: false })
		render(<Redirect />)
		expect(screen.getByText('Not found')).toBeInTheDocument()
		expect(screen.queryByTestId('navigate')).not.toBeInTheDocument()
	})
})
