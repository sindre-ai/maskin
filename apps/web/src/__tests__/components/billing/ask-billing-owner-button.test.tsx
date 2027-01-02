import { PlanLimitBanner } from '@/components/billing/plan-limit-banner'
import { TrialExpiredBanner } from '@/components/billing/trial-expired-banner'
import { useAskBillingOwner, useBillingUsage } from '@/hooks/use-billing'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-billing', () => ({
	useBillingUsage: vi.fn(),
	useAskBillingOwner: vi.fn(),
	useStripeCheckout: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
	useBillingCancel: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

const mutate = vi.fn()
function ask(over: Record<string, unknown> = {}) {
	vi.mocked(useAskBillingOwner).mockReturnValue({
		mutate,
		isPending: false,
		isSuccess: false,
		...over,
	} as unknown as ReturnType<typeof useAskBillingOwner>)
}
function usage(over: Record<string, unknown>) {
	vi.mocked(useBillingUsage).mockReturnValue({
		data: {
			plan: 'trial',
			status: 'active',
			usd_cents_used: 286,
			hard_cap_usd_cents: 286,
			credit_balance_cents: 0,
			period_resets_in_ms: 3 * 86_400_000,
			...over,
		},
	} as unknown as ReturnType<typeof useBillingUsage>)
}

describe('Ask billing owner on the plan-used-up banner', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		ask()
	})

	it('shows a member the billing owner by name instead of the plan button, and asks on tap', () => {
		usage({ ask_owner: { owner_name: 'Pia Payer' } })
		render(<PlanLimitBanner workspaceId="ws-1" />)

		expect(screen.queryByRole('button', { name: 'Choose a plan' })).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Ask Pia' }))
		expect(mutate).toHaveBeenCalledTimes(1)
	})

	it('names nobody when the owner has no name on file', () => {
		usage({ ask_owner: { owner_name: null } })
		render(<PlanLimitBanner workspaceId="ws-1" />)

		expect(screen.getByRole('button', { name: 'Ask the owner' })).toBeInTheDocument()
	})

	it('turns into a plain line once asked, so it cannot be tapped again', () => {
		ask({ isSuccess: true })
		usage({ ask_owner: { owner_name: 'Pia Payer' } })
		render(<PlanLimitBanner workspaceId="ws-1" />)

		expect(screen.getByText('Asked Pia')).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /Ask/ })).not.toBeInTheDocument()
	})

	it('keeps the plan button when the server sends no ask_owner (admin, or flag off)', () => {
		usage({})
		render(<PlanLimitBanner workspaceId="ws-1" />)

		expect(screen.getByRole('button', { name: 'Choose a plan' })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /Ask/ })).not.toBeInTheDocument()
	})
})

describe('Ask billing owner on the expired-plan banner', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		ask()
	})

	it('shows a member Ask <name> instead of Check billing', () => {
		usage({ period_resets_in_ms: 0, ask_owner: { owner_name: 'Pia Payer' } })
		render(<TrialExpiredBanner workspaceId="ws-1" />)

		expect(screen.queryByRole('button', { name: 'Check billing' })).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Ask Pia' })).toBeInTheDocument()
	})

	it('keeps Check billing without ask_owner', () => {
		usage({ period_resets_in_ms: 0 })
		render(<TrialExpiredBanner workspaceId="ws-1" />)

		expect(screen.getByRole('button', { name: 'Check billing' })).toBeInTheDocument()
	})
})
