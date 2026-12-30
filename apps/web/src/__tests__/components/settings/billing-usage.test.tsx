import { render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PlanPercentProvider } from '@/components/billing/plan-percent-context'
import type { SessionUsageResponse } from '@/lib/api'
import { TestWrapper } from '../../setup'

vi.mock('@/lib/api', async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>()
	return {
		...actual,
		api: {
			actors: { list: vi.fn() },
			sessions: { usage: vi.fn() },
			billing: { usage: vi.fn(), usageBreakdown: vi.fn() },
		},
	}
})

import {
	BillingUsageDetails,
	BillingUsageSummary,
	type WorkspaceModelUsage,
	billingPeriodLabel,
	useWorkspaceModelUsage,
} from '@/components/settings/billing-usage'
import { api } from '@/lib/api'

const billingUsage = vi.mocked(api.billing.usage)
const usageBreakdown = vi.mocked(api.billing.usageBreakdown)

function buildUsage(overrides: Partial<WorkspaceModelUsage> = {}): WorkspaceModelUsage {
	return {
		isLoading: false,
		hasUsage: true,
		failedAgentCount: 0,
		isError: false,
		totalCostUsd: 12.5,
		totalSessions: 6,
		rows: [
			{ id: 'a-1', name: 'Research Agent', type: 'agent', costUsd: 10, sessions: 4, tokens: 12000 },
			{ id: 'a-2', name: 'Ops Agent', type: 'agent', costUsd: 2.5, sessions: 2, tokens: 3000 },
		],
		periodStart: new Date('2026-08-01T00:00:00.000Z'),
		resetsAt: new Date('2026-09-01T00:00:00.000Z'),
		...overrides,
	}
}

function buildTotals(overrides: Partial<SessionUsageResponse['totals']> = {}) {
	return {
		buckets: [],
		totals: {
			session_count: 0,
			total_cost_usd: 0,
			input_tokens: 0,
			output_tokens: 0,
			cache_tokens: 0,
			...overrides,
		},
	}
}

describe('BillingUsageSummary', () => {
	// Mockup 2803-2813 — the figure, the period, the reset. No meter: nothing in
	// the API says how much usage is included, so there is no denominator.
	it('renders the month total without a usage meter', () => {
		const { container } = render(<BillingUsageSummary usage={buildUsage()} workspaceId="ws-1" />)

		expect(screen.getByText('$12.50')).toBeInTheDocument()
		expect(screen.getByText('Model usage this month')).toBeInTheDocument()
		expect(billingPeriodLabel(buildUsage())).toMatch(/resets/)
		expect(container.querySelector('[style*="width"]')).toBeNull()
	})

	it('says nothing was recorded rather than showing $0.00', () => {
		render(
			<BillingUsageSummary
				workspaceId="ws-1"
				usage={buildUsage({ hasUsage: false, totalCostUsd: 0, totalSessions: 0, rows: [] })}
			/>,
		)

		expect(screen.getByText('No model usage recorded this month yet.')).toBeInTheDocument()
		expect(screen.queryByText('$0.00')).not.toBeInTheDocument()
	})

	// A failed usage query contributes 0, so the total silently under-reports the
	// bill. The figure may still be shown, but never as if it were complete.
	it('warns that the total is partial when some agents failed to load', () => {
		render(<BillingUsageSummary usage={buildUsage({ failedAgentCount: 2 })} workspaceId="ws-1" />)

		expect(screen.getByText('$12.50')).toBeInTheDocument()
		expect(screen.getByRole('status')).toHaveTextContent(
			"Couldn't load usage for 2 agents — the figures below are incomplete.",
		)
	})

	it('shows no total at all when every usage query failed', () => {
		render(
			<BillingUsageSummary
				workspaceId="ws-1"
				usage={buildUsage({
					isError: true,
					failedAgentCount: 2,
					hasUsage: false,
					totalCostUsd: 0,
					totalSessions: 0,
					rows: [],
				})}
			/>,
		)

		expect(screen.getByText('Model usage is unavailable right now.')).toBeInTheDocument()
		expect(screen.queryByText('$0.00')).not.toBeInTheDocument()
		// The load failure must not be reported as an absence of usage.
		expect(screen.queryByText('No model usage recorded this month yet.')).not.toBeInTheDocument()
	})
})

describe('BillingUsageDetails', () => {
	// Mockup 2841-2858 / v3 3l — per-agent rows and the workspace total, always shown.
	it('lists each agent with its sessions and cost', () => {
		render(<BillingUsageDetails usage={buildUsage()} workspaceId="ws-1" />)

		expect(screen.getByText('By agent')).toBeInTheDocument()
		expect(screen.getByText('Research Agent')).toBeInTheDocument()
		expect(screen.getByText('$10.00')).toBeInTheDocument()
		expect(screen.getByText('Ops Agent')).toBeInTheDocument()
		expect(screen.getByText('$2.50')).toBeInTheDocument()
		// The total is the sum of the rows, not a separate figure.
		expect(screen.getByText('$12.50')).toBeInTheDocument()
	})

	it('explains the empty case instead of rendering an empty table', () => {
		render(
			<BillingUsageDetails
				workspaceId="ws-1"
				usage={buildUsage({ hasUsage: false, totalCostUsd: 0, totalSessions: 0, rows: [] })}
			/>,
		)

		expect(screen.getByText(/No agent has finished a session this month/)).toBeInTheDocument()
	})

	it('distinguishes a load failure from an absence of usage', () => {
		render(
			<BillingUsageDetails
				workspaceId="ws-1"
				usage={buildUsage({
					isError: true,
					failedAgentCount: 2,
					hasUsage: false,
					totalCostUsd: 0,
					totalSessions: 0,
					rows: [],
				})}
			/>,
		)

		expect(
			screen.getByText(/This is a loading failure, not an absence of usage/),
		).toBeInTheDocument()
		expect(screen.queryByText(/No agent has finished a session this month/)).not.toBeInTheDocument()
	})
})

describe('percent display', () => {
	function withBilling(used: number, cap = 286) {
		vi.mocked(billingUsage).mockResolvedValue({
			plan: 'trial',
			status: 'active',
			usd_cents_used: used,
			hard_cap_usd_cents: cap,
			credit_balance_cents: 0,
			period_resets_in_ms: 3 * 86_400_000,
		} as never)
	}

	it('headlines the percent with a meter and no dollar figure', async () => {
		withBilling(143)
		render(
			<PlanPercentProvider value>
				<BillingUsageSummary usage={buildUsage()} workspaceId="ws-1" />
			</PlanPercentProvider>,
			{ wrapper: TestWrapper },
		)

		expect(await screen.findByText('50%')).toBeInTheDocument()
		expect(screen.getByText('of your plan used')).toBeInTheDocument()
		expect(screen.getByText('One-time usage. It does not renew.')).toBeInTheDocument()
		expect(screen.queryByText('$12.50')).not.toBeInTheDocument()
	})

	it('adds the 80% line once the warning colour starts', async () => {
		withBilling(250)
		render(
			<PlanPercentProvider value>
				<BillingUsageSummary usage={buildUsage()} workspaceId="ws-1" />
			</PlanPercentProvider>,
			{ wrapper: TestWrapper },
		)

		expect(
			await screen.findByText(
				'Work will wait at 100%. Buy a top-up or choose a plan to keep going.',
			),
		).toBeInTheDocument()
	})

	function withBreakdown(
		used: number,
		rows: { id: string | null; name: string; usd_cents: number }[],
		other = 0,
	) {
		usageBreakdown.mockResolvedValue({
			usd_cents_used: used,
			by_agent: { rows, other_usd_cents: other },
			by_model: { rows: [], other_usd_cents: 0 },
			by_flow: { rows: [], other_usd_cents: 0 },
		})
	}

	it('lists each agent as a slice of the headline percent, with no cost and no tokens', async () => {
		// $12.50 of a $25 limit is 50% on the headline; the agents' $10 and $2.50 are 40% and 10%.
		withBilling(1250, 2500)
		withBreakdown(1250, [
			{ id: 'a-1', name: 'Research Agent', usd_cents: 1000 },
			{ id: 'a-2', name: 'Ops Agent', usd_cents: 250 },
		])
		render(
			<PlanPercentProvider value>
				<BillingUsageDetails usage={buildUsage()} workspaceId="ws-1" />
			</PlanPercentProvider>,
			{ wrapper: TestWrapper },
		)

		expect(await screen.findByText('40%')).toBeInTheDocument()
		expect(screen.getByText('10%')).toBeInTheDocument()
		expect(await screen.findByText('50% of plan used')).toBeInTheDocument()
		expect(screen.queryByText(/\$|tokens|sessions/)).not.toBeInTheDocument()
	})

	it('keeps the rows adding up to the headline once spend is past the cap', async () => {
		// $25.76 spent against a $10.43 cap: the headline stops at 100%, so the rows split 100%, not 247%.
		withBilling(2576, 1043)
		withBreakdown(
			2576,
			[
				{ id: 'a-1', name: 'Knowledge Author', usd_cents: 1288 },
				{ id: 'a-2', name: 'Gig Scout', usd_cents: 644 },
			],
			644,
		)
		render(
			<PlanPercentProvider value>
				<BillingUsageDetails usage={buildUsage()} workspaceId="ws-1" />
			</PlanPercentProvider>,
			{ wrapper: TestWrapper },
		)

		expect(await screen.findByText('50%')).toBeInTheDocument()
		expect(screen.getAllByText('25%')).toHaveLength(2)
		expect(screen.getByText('Other agents')).toBeInTheDocument()
		expect(screen.getByText('100% of plan used')).toBeInTheDocument()
	})

	it('writes a small agent share as <1% and shows a dash while the plan limit is unknown', async () => {
		withBilling(1250, 2500)
		withBreakdown(1250, [
			{ id: 'a-1', name: 'Big Agent', usd_cents: 1249 },
			{ id: 'a-2', name: 'Tiny Agent', usd_cents: 1 },
		])
		const { unmount } = render(
			<PlanPercentProvider value>
				<BillingUsageDetails usage={buildUsage()} workspaceId="ws-1" />
			</PlanPercentProvider>,
			{ wrapper: TestWrapper },
		)
		expect(await screen.findByText('<1%')).toBeInTheDocument()
		unmount()

		vi.mocked(billingUsage).mockResolvedValue({
			plan: 'trial',
			status: 'active',
			usd_cents_used: 0,
			hard_cap_usd_cents: null,
			credit_balance_cents: 0,
			period_resets_in_ms: 0,
		} as never)
		render(
			<PlanPercentProvider value>
				<BillingUsageDetails usage={buildUsage()} workspaceId="ws-1" />
			</PlanPercentProvider>,
			{ wrapper: TestWrapper },
		)
		expect(await screen.findAllByText('—')).toHaveLength(2)
	})

	it('keeps the dollar view when the percent display is off', () => {
		render(<BillingUsageDetails usage={buildUsage()} workspaceId="ws-1" />, {
			wrapper: TestWrapper,
		})
		expect(screen.getByText('$10.00')).toBeInTheDocument()
		expect(screen.getByText(/12K tokens/)).toBeInTheDocument()
	})
})

describe('useWorkspaceModelUsage', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('sums the per-agent usage endpoint and drops agents that never ran', async () => {
		vi.mocked(api.actors.list).mockResolvedValue([
			{ id: 'a-1', type: 'agent', name: 'Research Agent' },
			{ id: 'a-2', type: 'agent', name: 'Idle Agent' },
			{ id: 'h-1', type: 'human', name: 'Sebastian' },
			// biome-ignore lint/suspicious/noExplicitAny: trimmed actor rows keep the fixture readable
		] as any)
		vi.mocked(api.sessions.usage).mockImplementation(async (_ws, params) =>
			params.actor_id === 'a-1'
				? (buildTotals({
						session_count: 4,
						total_cost_usd: 10,
						input_tokens: 1000,
					}) as SessionUsageResponse)
				: (buildTotals() as SessionUsageResponse),
		)

		const { result } = renderHook(() => useWorkspaceModelUsage('ws-1'), { wrapper: TestWrapper })

		await waitFor(() => expect(result.current.isLoading).toBe(false))

		expect(result.current.totalCostUsd).toBe(10)
		expect(result.current.totalSessions).toBe(4)
		expect(result.current.rows).toHaveLength(1)
		expect(result.current.rows[0]?.name).toBe('Research Agent')
		// Humans never carry session cost — they are not queried at all.
		// Agents arrive A to Z by name from the shared actors hook (Idle before Research).
		expect(vi.mocked(api.sessions.usage).mock.calls.map((c) => c[1].actor_id)).toEqual([
			'a-2',
			'a-1',
		])
	})
})

describe('prospecting line', () => {
	function withTier(prospecting: unknown, creditBalance = 0) {
		vi.mocked(billingUsage).mockResolvedValue({
			plan: 'starter',
			status: 'active',
			usd_cents_used: 143,
			hard_cap_usd_cents: 286,
			credit_balance_cents: creditBalance,
			period_resets_in_ms: 3 * 86_400_000,
			prospecting,
		} as never)
	}

	function renderSummary() {
		return render(
			<PlanPercentProvider value>
				<BillingUsageSummary usage={buildUsage()} workspaceId="ws-1" />
			</PlanPercentProvider>,
			{ wrapper: TestWrapper },
		)
	}

	it('shows no Prospecting line on a workspace without a tier, and the plan meter stays', async () => {
		withTier(null)
		renderSummary()

		expect(await screen.findByText('of your plan used')).toBeInTheDocument()
		expect(screen.queryByTestId('prospecting-usage')).not.toBeInTheDocument()
	})

	it.each([
		[0, 0],
		[50, 50],
		[100, 100],
	])('shows %i%% of the Prospecting lookups next to the plan meter', async (percent, shown) => {
		withTier({ percent_used: percent, lookups_wait: false })
		renderSummary()

		const line = await screen.findByTestId('prospecting-usage')
		expect(line).toHaveTextContent(`${shown}%`)
		expect(line).toHaveTextContent('of your Prospecting lookups used')
		expect(screen.getByText('of your plan used')).toBeInTheDocument()
		expect(screen.getByRole('progressbar', { name: 'Prospecting usage' })).toHaveAttribute(
			'aria-valuenow',
			String(shown),
		)
	})

	it('at 100% with no credit says lookups wait, with no kroner and no token counts', async () => {
		withTier({ percent_used: 100, lookups_wait: true })
		renderSummary()

		const line = await screen.findByTestId('prospecting-usage')
		expect(line).toHaveTextContent(
			'Lookups wait until next month. Upgrade your plan or add credit to keep going.',
		)
		expect(line.textContent).not.toMatch(/kr|DKK|\$|token/i)
	})

	it('at 100% while credit can still pay for a lookup shows the percent and no stop line', async () => {
		withTier({ percent_used: 100, lookups_wait: false }, 500)
		renderSummary()

		const line = await screen.findByTestId('prospecting-usage')
		expect(line).toHaveTextContent('100%')
		expect(line).not.toHaveTextContent('Lookups wait')
	})
})
