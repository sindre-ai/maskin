// 1_000 / 4_900 / 20_000 (USD cents) below mirror TRIAL_HARD_CAP_DEFAULT_USD_CENTS /
// PRO_HARD_CAP_DEFAULT_USD_CENTS / TEAM_HARD_CAP_DEFAULT_USD_CENTS in
// apps/dev/src/lib/billing-defaults.ts and the .env.example
// MASKIN_*_HARD_CAP_USD_CENTS defaults. Keep in sync when bumping.
import { PlanPercentProvider } from '@/components/billing/plan-percent-context'
import {
	BillingSection,
	cameFromCapNotice,
	formatCredits,
	formatResetsIn,
} from '@/components/settings/billing-section'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TestWrapper } from '../../setup'

vi.mock('@/lib/api', () => ({
	api: {
		billing: {
			usage: vi.fn(),
			checkout: vi.fn(),
			buyCredits: vi.fn(),
		},
		workspaces: {
			members: {
				list: vi.fn(),
			},
		},
	},
}))

import { api } from '@/lib/api'

const baseUsage = {
	plan: 'trial' as const,
	status: 'active' as const,
	usd_cents_used: 0,
	hard_cap_usd_cents: 714,
	period_start: null,
	period_resets_in_ms: 30 * 24 * 60 * 60 * 1000,
	stripe_customer_id: null,
	stripe_subscription_id: null,
	credit_balance_cents: 0,
	credit_topup_available: true,
	linkedin_identity_addon: null,
}

describe('cameFromCapNotice', () => {
	it('is true only for the link in the plan-used-up mail', () => {
		expect(cameFromCapNotice('?surface=email&block=plan_limit')).toBe(true)
		expect(cameFromCapNotice('?block=plan_limit&surface=email&x=1')).toBe(true)
		expect(cameFromCapNotice('')).toBe(false)
		expect(cameFromCapNotice('?surface=email')).toBe(false)
		expect(cameFromCapNotice('?surface=email&block=other')).toBe(false)
	})
})

describe('formatCredits', () => {
	it('renders cents as a dollar amount', () => {
		expect(formatCredits(0)).toBe('$0.00')
		expect(formatCredits(125)).toBe('$1.25')
		expect(formatCredits(2_000)).toBe('$20.00')
	})
})

describe('formatResetsIn', () => {
	it('returns days when more than 24h remain', () => {
		expect(formatResetsIn(5 * 24 * 60 * 60 * 1000)).toBe('resets in 5d')
	})
	it('returns empty when under a day (sub-day uses PeriodCountdown instead)', () => {
		expect(formatResetsIn(3 * 60 * 60 * 1000)).toBe('')
	})
	it('returns empty when null or zero', () => {
		expect(formatResetsIn(null)).toBe('')
		expect(formatResetsIn(0)).toBe('')
	})
})

describe('BillingSection', () => {
	beforeEach(() => {
		vi.mocked(api.billing.usage).mockReset()
		vi.mocked(api.billing.checkout).mockReset()
		vi.mocked(api.workspaces.members.list).mockReset()
		// Three people and one agent: the agent must not count as a seat.
		vi.mocked(api.workspaces.members.list).mockResolvedValue([
			{ actorId: 'a1', role: 'owner', joinedAt: null, name: 'Ada', type: 'human' },
			{ actorId: 'a2', role: 'member', joinedAt: null, name: 'Bo', type: 'human' },
			{ actorId: 'a3', role: 'member', joinedAt: null, name: 'Cy', type: 'human' },
			{ actorId: 'ag', role: 'member', joinedAt: null, name: 'Agent', type: 'agent' },
		])
	})

	it('renders trial plan with an upgrade button per paid plan and the usage line', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			usd_cents_used: 125,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		expect(await screen.findByText('18% of plan used')).toBeInTheDocument()
		// Free (non-paid-active) plans start with the comparison grid expanded.
		for (const plan of ['Starter', 'Standard', 'Pro', 'Ultra']) {
			expect(screen.getByRole('button', { name: `Upgrade to ${plan}` })).toBeInTheDocument()
		}
		expect(screen.queryByRole('button', { name: 'Upgrade to Team' })).not.toBeInTheDocument()
		expect(
			screen.queryByRole('button', { name: /Switch to bring-your-own/ }),
		).not.toBeInTheDocument()
	})

	it('shows the trial banner with the days left and a Choose a plan action', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			period_resets_in_ms: 4.2 * 24 * 60 * 60 * 1000,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		expect(await screen.findByText('Trial ends in 5 days')).toBeInTheDocument()
		expect(screen.getByText('Choose a plan to keep agents running.')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Choose a plan' })).toBeInTheDocument()
	})

	it('opens the plan comparison from Choose a plan when it was collapsed', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue(baseUsage)

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Trial ends in 30 days')
		await user.click(screen.getByRole('button', { name: 'Hide plans' }))
		expect(screen.queryByRole('button', { name: 'Upgrade to Pro' })).not.toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Choose a plan' }))
		expect(screen.getByRole('button', { name: 'Upgrade to Pro' })).toBeInTheDocument()
	})

	it('shows no trial banner on a paid plan', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			hard_cap_usd_cents: 5_886,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		expect(screen.queryByTestId('trial-banner')).not.toBeInTheDocument()
	})

	it('shows Trial and the first charge for a paid plan that is on a Stripe trial', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'standard',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			trial: {
				ends_at: Date.UTC(2026, 11, 31, 10, 52) / 1000,
				first_charge: { amount_minor: 87_700, amount_excl_tax_minor: 87_700, currency: 'dkk' },
			},
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		expect(await screen.findByText('Trial')).toBeInTheDocument()
		expect(screen.queryByText('Active')).not.toBeInTheDocument()
		expect(screen.getByText(/Trial ends 31 Dec 2026/)).toBeInTheDocument()
		expect(screen.getByText(/First charge .*877,00.* before VAT/)).toBeInTheDocument()
	})

	it('shows Active and no trial notice for a paid plan that is not trialing', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'standard',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			trial: null,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		expect(await screen.findByText('Active')).toBeInTheDocument()
		expect(screen.queryByText(/First charge/)).not.toBeInTheDocument()
	})

	it('renders Pro plan with an Ultra upgrade + Switch-to-BYO + Manage in Stripe', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			usd_cents_used: 250,
			hard_cap_usd_cents: 5_886,
			period_start: Date.now() - 7 * 24 * 60 * 60 * 1000,
			period_resets_in_ms: 23 * 24 * 60 * 60 * 1000,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		expect(screen.getByText('4% of plan used')).toBeInTheDocument()
		expect(screen.getByText(/resets in 23d/)).toBeInTheDocument()
		expect(screen.getByRole('button', { name: /Manage in Stripe/ })).toBeInTheDocument()

		// Paid+active plans start with the comparison grid collapsed.
		expect(screen.queryByRole('button', { name: 'Upgrade to Ultra' })).not.toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Compare plans' }))

		expect(screen.getByRole('button', { name: 'Upgrade to Ultra' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Downgrade to Free' })).toBeInTheDocument()
		// Only dearer plans are offered: not the one it is on, not the cheaper one.
		expect(screen.queryByRole('button', { name: 'Upgrade to Pro' })).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Upgrade to Starter' })).not.toBeInTheDocument()
		// Team is no longer sold, so it is not offered at all.
		expect(screen.queryByRole('button', { name: 'Upgrade to Team' })).not.toBeInTheDocument()
	})

	it('renders a legacy Team workspace with its old price and the dearer plans only', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'team',
			status: 'active',
			hard_cap_usd_cents: 1_571,
			usd_cents_used: 100,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Team — 549 kr/mo')
		await user.click(screen.getByRole('button', { name: 'Compare plans' }))

		// Team is legacy: no Team card. Starter (179) and Standard (349) are
		// cheaper than the old Team price (549), so only Pro and Ultra are offered.
		expect(screen.queryByRole('button', { name: 'Upgrade to Team' })).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Upgrade to Starter' })).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Upgrade to Pro' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Upgrade to Ultra' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Downgrade to Free' })).toBeInTheDocument()
	})

	it('labels a Starter workspace and shows its cap', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'starter',
			status: 'active',
			hard_cap_usd_cents: 529,
			usd_cents_used: 100,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Starter — 179 kr/user/mo')
		expect(screen.getByText('19% of plan used')).toBeInTheDocument()
	})

	it('labels a Standard workspace and shows its cap', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'standard',
			status: 'active',
			hard_cap_usd_cents: 1_043,
			usd_cents_used: 100,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Standard — 349 kr/user/mo')
		expect(screen.getByText('10% of plan used')).toBeInTheDocument()
	})

	it('labels an Ultra workspace, shows its cap and offers no upgrade', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'ultra',
			status: 'active',
			hard_cap_usd_cents: 14_800,
			usd_cents_used: 100,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Ultra — 4.995 kr/mo')
		expect(screen.getByText('1% of plan used')).toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Compare plans' }))
		expect(screen.queryByRole('button', { name: /Upgrade/ })).not.toBeInTheDocument()
	})

	it('renders BYO plan with the upgrade options + no usage bar', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'enterprise',
			status: 'canceled',
			hard_cap_usd_cents: null,
			period_resets_in_ms: null,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Enterprise')
		expect(screen.getByText(/Using your own Claude subscription/)).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Upgrade to Pro' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Upgrade to Ultra' })).toBeInTheDocument()
		expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
	})

	it('marks Enterprise as the current plan for an active BYO workspace, not Trial', async () => {
		// The shape `GET /api/billing/usage` now returns for a enterprise-entitled
		// workspace that never connected a BYO credential: plan enterprise, status
		// active (the stored default). Previously the endpoint reported `trial`
		// here, which put "Current plan" on the Trial card and offered the
		// entitled workspace paid upgrades it has no use for.
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'enterprise',
			status: 'active',
			period_resets_in_ms: null,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Enterprise')
		// Exactly one "Current plan" button, and it belongs to the Enterprise card.
		const current = screen.getAllByRole('button', { name: 'Current plan' })
		expect(current).toHaveLength(1)
		// `closest('div')` is the PlanCard root — the button is its direct child.
		const currentCard = current[0].closest('div')
		expect(currentCard?.textContent).toContain('ENTERPRISE')
		expect(currentCard?.textContent).not.toContain('FREE')
		expect(screen.queryByRole('button', { name: 'Upgrade to Pro' })).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Upgrade to Ultra' })).not.toBeInTheDocument()
		expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
	})

	it('redirects to Stripe checkout url on upgrade click', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue(baseUsage)
		vi.mocked(api.billing.checkout).mockResolvedValue({
			url: 'https://checkout.stripe.com/c/cs_test_1',
			session_id: 'cs_test_1',
		})

		const original = window.location
		// jsdom's Location object is read-only; replace it with a writable stand-in
		// so the component's `window.location.href = url` doesn't blow up.
		Object.defineProperty(window, 'location', {
			writable: true,
			value: { ...original, href: 'http://localhost/settings/keys', assign: vi.fn() },
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		// Wait for the members query so the click sends the real seat count.
		await screen.findByText('3 users · 2.985 kr/mo')
		await user.click(await screen.findByRole('button', { name: 'Upgrade to Pro' }))

		await vi.waitFor(() => {
			expect(api.billing.checkout).toHaveBeenCalledWith(
				'ws-1',
				expect.objectContaining({ plan: 'pro', seat_count: 3 }),
			)
		})
		await vi.waitFor(() => {
			expect(window.location.href).toBe('https://checkout.stripe.com/c/cs_test_1')
		})

		Object.defineProperty(window, 'location', { writable: true, value: original })
	})

	it('opens the Switch-to-BYO dialog on click and explains the BYO flow', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		await user.click(screen.getByRole('button', { name: 'Compare plans' }))
		await user.click(screen.getByRole('button', { name: 'Downgrade to Free' }))
		expect(screen.getByRole('dialog')).toBeInTheDocument()
		expect(screen.getByText(/lose access to Maskin's hosted LLM/)).toBeInTheDocument()
	})

	it('says usage, not token credits, in the Switch-to-BYO dialog when the percent display is on', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<PlanPercentProvider value>
					<BillingSection workspaceId="ws-1" enterprise />
				</PlanPercentProvider>
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		await user.click(screen.getByRole('button', { name: 'Compare plans' }))
		await user.click(screen.getByRole('button', { name: 'Downgrade to Free' }))
		const dialog = screen.getByRole('dialog')
		expect(within(dialog).getByText(/your remaining usage for this period/)).toBeInTheDocument()
		expect(within(dialog).queryByText(/token/i)).not.toBeInTheDocument()
	})

	it('shows Cancel subscription (not Downgrade to Free) on the Trial card when enterprise is false', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise={false} />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		await user.click(screen.getByRole('button', { name: 'Compare plans' }))

		expect(screen.queryByRole('button', { name: 'Downgrade to Free' })).not.toBeInTheDocument()
		await user.click(screen.getByRole('button', { name: 'Cancel subscription' }))
		expect(screen.getByRole('dialog')).toBeInTheDocument()
		expect(screen.getByText(/go back to the free trial plan/)).toBeInTheDocument()
	})

	it('shows a disabled "Current plan" button on the plan card matching the active plan', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			usd_cents_used: 125,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('18% of plan used')
		const currentPlanButton = screen.getByRole('button', { name: 'Current plan' })
		expect(currentPlanButton).toBeDisabled()
	})

	it('shows the credit balance and Buy usage credits button, non-alarming bar with a balance available', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			usd_cents_used: 6_000,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			credit_balance_cents: 4_000,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		expect(screen.getByText('Usage credits from top-ups left')).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Buy usage credits' })).toBeInTheDocument()
		// A spendable balance is expected, already-paid-for usage — the bar must not read as an error.
		const bar = screen.getByRole('progressbar')
		expect(bar.className).not.toContain('bg-error')
	})

	it('hides the Buy usage credits button when top-up is unavailable but still shows a remaining balance', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			credit_balance_cents: 4_000,
			credit_topup_available: false,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		expect(screen.getByText('Usage credits from top-ups left')).toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Buy usage credits' })).not.toBeInTheDocument()
	})

	it('hides the whole credits row when top-up is unavailable and the balance is zero', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			credit_balance_cents: 0,
			credit_topup_available: false,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		expect(screen.queryByText(/^\$[\d.,]+ usage credits$/)).not.toBeInTheDocument()
		expect(screen.queryByRole('button', { name: 'Buy usage credits' })).not.toBeInTheDocument()
	})

	it('does not advertise buying usage credits on the plan cards', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		await user.click(screen.getByRole('button', { name: 'Compare plans' }))
		expect(screen.getAllByText('Usage included each month').length).toBeGreaterThan(0)
		expect(screen.queryByText(/kr of usage|on the house/)).not.toBeInTheDocument()
		expect(screen.queryByText(/Buy usage credits any time/)).not.toBeInTheDocument()
	})

	it('shows the hard-blocked (error) bar when over cap with a zero credit balance', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			usd_cents_used: 6_000,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			credit_balance_cents: 0,
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		expect(screen.getByText('Need more usage? Top up any time.')).toBeInTheDocument()
		const bar = screen.getByRole('progressbar')
		expect(bar.className).toContain('bg-error')
	})

	it('buys usage credits and redirects to the Stripe checkout url', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			credit_balance_cents: 0,
		})
		vi.mocked(api.billing.buyCredits).mockResolvedValue({
			url: 'https://checkout.stripe.com/c/cs_credit_1',
			session_id: 'cs_credit_1',
		})

		const original = window.location
		Object.defineProperty(window, 'location', {
			writable: true,
			value: { ...original, href: 'http://localhost/settings/keys', assign: vi.fn() },
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		await user.click(screen.getByRole('button', { name: 'Buy usage credits' }))
		expect(await screen.findByRole('dialog')).toBeInTheDocument()

		await user.click(screen.getByRole('button', { name: '799 kr' }))
		await user.click(screen.getByRole('button', { name: 'Buy 799 kr' }))

		await vi.waitFor(() => {
			expect(api.billing.buyCredits).toHaveBeenCalledWith(
				'ws-1',
				expect.objectContaining({ amount_dkk: 799 }),
			)
		})
		await vi.waitFor(() => {
			expect(window.location.href).toBe('https://checkout.stripe.com/c/cs_credit_1')
		})

		Object.defineProperty(window, 'location', { writable: true, value: original })
	})

	it('toggles the plan comparison grid via Compare plans / Hide plans', async () => {
		const user = userEvent.setup()
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('Pro — 995 kr/user/mo')
		expect(screen.queryByRole('button', { name: 'Downgrade to Free' })).not.toBeInTheDocument()

		await user.click(screen.getByRole('button', { name: 'Compare plans' }))
		expect(screen.getByRole('button', { name: 'Downgrade to Free' })).toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Hide plans' })).toBeInTheDocument()

		await user.click(screen.getByRole('button', { name: 'Hide plans' }))
		expect(screen.queryByRole('button', { name: 'Downgrade to Free' })).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Compare plans' })).toBeInTheDocument()
	})

	it('does not render the LinkedIn Identity add-on line when the backend returns null', async () => {
		// Ship-default: flag off OR zero connected identities → backend returns
		// `linkedin_identity_addon: null` → nothing about LinkedIn appears in
		// the plan surface at all.
		vi.mocked(api.billing.usage).mockResolvedValue({ ...baseUsage })
		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)
		await screen.findByText('0% of plan used')
		expect(screen.queryByText('LinkedIn Identity')).not.toBeInTheDocument()
		expect(screen.queryByTestId('linkedin-identity-addon')).not.toBeInTheDocument()
	})

	it('renders LinkedIn Identity with count × the Stripe unit price and the buyer-framing copy', async () => {
		// The line renders exactly what the backend sends, price and currency
		// included: the backend reads them from the Stripe Price it bills.
		// The buyer-framing paragraph is copied verbatim from bet §Pricing so
		// buyers see the same framing at the moment they're asked to pay.
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			linkedin_identity_addon: {
				count: 2,
				unit_price_cents: 17_900,
				currency: 'dkk',
				monthly_total_cents: 35_800,
			},
		})

		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)

		await screen.findByText('LinkedIn Identity')
		expect(screen.getByText(/^DKK.179\/mo × 2 = DKK.358\.00$/)).toBeInTheDocument()
		expect(screen.getByText(/^DKK.179\/month covers connectivity to LinkedIn/)).toBeInTheDocument()
		expect(screen.queryByText(/\$49/)).not.toBeInTheDocument()
	})

	it('renders the LinkedIn Identity line in dollars when Stripe prices it in USD', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			linkedin_identity_addon: {
				count: 2,
				unit_price_cents: 4900,
				currency: 'usd',
				monthly_total_cents: 9800,
			},
		})
		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)
		await screen.findByText('LinkedIn Identity')
		expect(screen.getByText('$49/mo × 2 = $98.00')).toBeInTheDocument()
	})

	it('shows the trial and its end date on the LinkedIn Identity line when the add-on is trialing', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'trial',
			status: 'active',
			linkedin_identity_addon: {
				count: 1,
				unit_price_cents: 17_900,
				currency: 'dkk',
				monthly_total_cents: 17_900,
				trial: {
					ends_at: 1_798_675_200,
					first_charge: { amount_minor: 17_900, amount_excl_tax_minor: 17_900, currency: 'dkk' },
				},
			},
		})
		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)
		await screen.findByText('LinkedIn Identity')
		const notice = await screen.findByTestId('linkedin-addon-trial-notice')
		expect(notice).toHaveTextContent(/Trial ends 31 Dec 2026/)
		expect(notice).toHaveTextContent(/First charge/)
	})

	it('shows no trial on the LinkedIn Identity line when the add-on is not trialing', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			linkedin_identity_addon: {
				count: 1,
				unit_price_cents: 17_900,
				currency: 'dkk',
				monthly_total_cents: 17_900,
				trial: null,
			},
		})
		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)
		await screen.findByText('LinkedIn Identity')
		expect(screen.queryByTestId('linkedin-addon-trial-notice')).not.toBeInTheDocument()
	})

	it('states the count and no price when the Stripe price could not be read', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			linkedin_identity_addon: {
				count: 2,
				unit_price_cents: null,
				currency: null,
				monthly_total_cents: null,
			},
		})
		render(
			<TestWrapper>
				<BillingSection workspaceId="ws-1" enterprise />
			</TestWrapper>,
		)
		await screen.findByText('LinkedIn Identity')
		expect(screen.getByText('× 2')).toBeInTheDocument()
		expect(screen.getByText(/^The add-on covers connectivity to LinkedIn/)).toBeInTheDocument()
		expect(screen.queryByText(/\$49/)).not.toBeInTheDocument()
	})

	it('uses the approved usage wording on the LinkedIn Identity line when the percent display is on', async () => {
		vi.mocked(api.billing.usage).mockResolvedValue({
			...baseUsage,
			plan: 'pro',
			status: 'active',
			hard_cap_usd_cents: 5_886,
			stripe_customer_id: 'cus_x',
			stripe_subscription_id: 'sub_x',
			linkedin_identity_addon: {
				count: 2,
				unit_price_cents: 17_900,
				currency: 'dkk',
				monthly_total_cents: 35_800,
			},
		})

		render(
			<TestWrapper>
				<PlanPercentProvider value>
					<BillingSection workspaceId="ws-1" enterprise />
				</PlanPercentProvider>
			</TestWrapper>,
		)

		await screen.findByText('LinkedIn Identity')
		expect(
			screen.getByText(
				'The add-on covers the LinkedIn connection. Your plan usage continues to cover only what the model reasons through.',
			),
		).toBeInTheDocument()
		expect(screen.queryByText(/token bucket/)).not.toBeInTheDocument()
	})

	describe('returning from Stripe Checkout', () => {
		afterEach(() => {
			vi.useRealTimers()
			window.history.replaceState(null, '', '/')
		})

		// The server caches GET /api/billing/usage for 2s
		// (BILLING_USAGE_CACHE_TTL_MS in apps/dev/src/lib/billing-usage-cache.ts).
		// A retry at or under that can be answered by the read the first refetch
		// just made, before the webhook landed. Pin the retry clearly past it.
		it('retries the usage refetch only after the server cache has expired', async () => {
			vi.useFakeTimers()
			window.history.replaceState(null, '', '/settings?billing=success')
			vi.mocked(api.billing.usage).mockResolvedValue(baseUsage)

			render(
				<TestWrapper>
					<BillingSection workspaceId="ws-1" enterprise />
				</TestWrapper>,
			)
			await vi.advanceTimersByTimeAsync(100)
			const settled = vi.mocked(api.billing.usage).mock.calls.length

			await vi.advanceTimersByTimeAsync(2_500)
			expect(vi.mocked(api.billing.usage).mock.calls.length).toBe(settled)

			await vi.advanceTimersByTimeAsync(1_000)
			expect(vi.mocked(api.billing.usage).mock.calls.length).toBe(settled + 1)
		})
	})
})
