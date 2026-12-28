import { PlanLimitBanner } from '@/components/billing/plan-limit-banner'
import { useAskBillingOwner, useBillingUsage } from '@/hooks/use-billing'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { useWorkspaceMembers } from '@/hooks/use-workspaces'
import type { WorkspaceWithRole } from '@/lib/api'
import { WorkspaceContext } from '@/lib/workspace-context'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-billing', () => ({
	useBillingUsage: vi.fn(),
	useAskBillingOwner: vi.fn(),
	useStripeCheckout: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
	useBillingCancel: () => ({ mutate: vi.fn(), isPending: false, isError: false }),
}))
vi.mock('@/hooks/use-feature-flag', () => ({ useFeatureFlag: vi.fn() }))
vi.mock('@/hooks/use-workspaces', () => ({ useWorkspaceMembers: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

const members = [
	{ actorId: 'a-owner', role: 'owner', joinedAt: null, name: 'Olga Owner', type: 'human' },
	{ actorId: 'a-payer', role: 'admin', joinedAt: null, name: 'Pia Payer', type: 'human' },
	{ actorId: 'a-me', role: 'member', joinedAt: null, name: 'Me Member', type: 'human' },
]

function renderBanner(role: string, billingOwnerId: string | null = 'a-payer') {
	const workspace = { id: 'ws-1', role, billingOwnerId } as unknown as WorkspaceWithRole
	return render(
		<WorkspaceContext.Provider
			value={{ workspace, workspaceId: 'ws-1', sseStatus: 'open' as never }}
		>
			<PlanLimitBanner workspaceId="ws-1" />
		</WorkspaceContext.Provider>,
	)
}

const mutate = vi.fn()
function ask(over: Record<string, unknown> = {}) {
	vi.mocked(useAskBillingOwner).mockReturnValue({
		mutate,
		isPending: false,
		isSuccess: false,
		...over,
	} as unknown as ReturnType<typeof useAskBillingOwner>)
}

describe('Ask billing owner on the plan-used-up banner', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(useBillingUsage).mockReturnValue({
			data: {
				plan: 'trial',
				status: 'active',
				usd_cents_used: 286,
				hard_cap_usd_cents: 286,
				credit_balance_cents: 0,
				period_resets_in_ms: 3 * 86_400_000,
			},
		} as unknown as ReturnType<typeof useBillingUsage>)
		vi.mocked(useWorkspaceMembers).mockReturnValue({ data: members } as unknown as ReturnType<
			typeof useWorkspaceMembers
		>)
		vi.mocked(useFeatureFlag).mockReturnValue(true)
		ask()
	})

	it('shows a member the billing owner by name instead of the plan button, and asks on tap', () => {
		renderBanner('member')

		expect(screen.queryByRole('button', { name: 'Choose a plan' })).not.toBeInTheDocument()
		fireEvent.click(screen.getByRole('button', { name: 'Ask Pia' }))
		expect(mutate).toHaveBeenCalledTimes(1)
	})

	it('falls back to the first owner when no billing owner is set', () => {
		renderBanner('member', null)

		expect(screen.getByRole('button', { name: 'Ask Olga' })).toBeInTheDocument()
	})

	it('turns into a plain line once asked, so it cannot be tapped again', () => {
		ask({ isSuccess: true })
		renderBanner('member')

		expect(screen.getByText('Asked Pia')).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /Ask/ })).not.toBeInTheDocument()
	})

	it('keeps the plan button for an admin, who can buy', () => {
		renderBanner('admin')

		expect(screen.getByRole('button', { name: 'Choose a plan' })).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: /Ask/ })).not.toBeInTheDocument()
	})

	it('keeps the plan button with the flag off', () => {
		vi.mocked(useFeatureFlag).mockReturnValue(false)
		renderBanner('member')

		expect(screen.getByRole('button', { name: 'Choose a plan' })).toBeInTheDocument()
	})
})
