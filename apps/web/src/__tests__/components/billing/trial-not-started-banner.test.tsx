import { TrialNotStartedBanner } from '@/components/billing/trial-not-started-banner'
import { useBillingUsage } from '@/hooks/use-billing'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-billing', () => ({ useBillingUsage: vi.fn() }))

vi.mock('@tanstack/react-router', async () => {
	const { mockTanStackRouter } = await import('../../mocks/router')
	return mockTanStackRouter()
})

type Result = ReturnType<typeof useBillingUsage>
const usage = (trial_state: string) =>
	vi.mocked(useBillingUsage).mockReturnValue({
		data: { trial_state },
		isPending: false,
		isError: false,
	} as unknown as Result)

describe('TrialNotStartedBanner', () => {
	beforeEach(() => vi.clearAllMocks())

	it('publishes its height so the floating header starts below it, and clears it when it goes', () => {
		usage('awaiting_card')
		const { container, unmount } = render(<TrialNotStartedBanner workspaceId="ws-1" />)
		expect(screen.getByText(/Add a card to begin your 14 days/)).toBeInTheDocument()
		expect(container.style.getPropertyValue('--app-banner-h')).not.toBe('')
		unmount()
		expect(container.style.getPropertyValue('--app-banner-h')).toBe('')
	})

	it('shows nothing once the trial has started', () => {
		usage('active')
		const { container } = render(<TrialNotStartedBanner workspaceId="ws-1" />)
		expect(container).toBeEmptyDOMElement()
	})
})
