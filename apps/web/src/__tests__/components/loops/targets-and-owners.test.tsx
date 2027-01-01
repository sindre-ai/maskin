import { TargetsAndOwners } from '@/components/loops/targets-and-owners'
import type { ActorListItem, LoopSummary } from '@maskin/shared'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

const OWNER_ID = '11111111-1111-4111-8111-111111111111'

function buildLoop(overrides: Partial<LoopSummary> = {}): LoopSummary {
	return {
		id: 'loop-1',
		workspaceId: 'ws-1',
		name: 'Weekly demand',
		content: null,
		status: 'pilot',
		pill: 'pilot',
		entryCondition: null,
		closeCondition: null,
		tags: [],
		driverId: null,
		inProgressCount: 0,
		closedCount: 0,
		medianTimeToCloseMs: null,
		agentIds: [],
		triggerIds: [],
		waitingOnViewer: false,
		waitingCount: 0,
		targets: null,
		createdAt: null,
		updatedAt: null,
		...overrides,
	}
}

const OWNER: ActorListItem = {
	id: OWNER_ID,
	name: 'Sebk',
	type: 'human',
	// biome-ignore lint/suspicious/noExplicitAny: unused fields on the row
} as any

describe('TargetsAndOwners', () => {
	it('renders nothing when the loop has null targets', () => {
		const { container } = render(<TargetsAndOwners loop={buildLoop()} actors={[OWNER]} />)
		expect(container.firstChild).toBeNull()
	})

	it('renders nothing when the loop has an empty targets array', () => {
		const { container } = render(
			<TargetsAndOwners loop={buildLoop({ targets: [] })} actors={[OWNER]} />,
		)
		expect(container.firstChild).toBeNull()
	})

	it('renders the section header + one card per target when the loop has at least one target', () => {
		render(
			<TargetsAndOwners
				loop={buildLoop({
					targets: [
						{
							label: 'Posts published',
							source: 'posts published this month',
							actual: 6,
							target: 8,
							ownerActorId: OWNER_ID,
						},
						{
							label: 'LinkedIn impressions',
							source: 'metric:linkedin.impressions',
							actual: 4200,
							target: 5000,
						},
					],
				})}
				actors={[OWNER]}
			/>,
		)
		expect(screen.getByLabelText('Targets and owners')).toBeInTheDocument()
		expect(screen.getByText('Posts published')).toBeInTheDocument()
		expect(screen.getByText('LinkedIn impressions')).toBeInTheDocument()
		// One `Above target` pill (6/8 -> on target at 0.75 = behind pace default;
		// stronger to check specific pace verdicts below rather than here).
	})

	it('derives pace verdicts on render — never reads a persisted pace field', () => {
		render(
			<TargetsAndOwners
				loop={buildLoop({
					targets: [
						// Ratio 1.0 exactly — Above target
						{ label: 'Row A', source: 'plain', actual: 10, target: 10 },
						// Ratio 0.95 with default policy (window ≥ 0.9) — On target
						{ label: 'Row B', source: 'plain', actual: 95, target: 100 },
						// Ratio 0.5 — Behind pace
						{ label: 'Row C', source: 'plain', actual: 5, target: 10 },
						// actual = 0 with a positive target — Missed pace verdict
						{ label: 'Row D', source: 'plain', actual: 0, target: 10 },
					],
				})}
				actors={[]}
			/>,
		)
		expect(screen.getByText('Above target')).toBeInTheDocument()
		expect(screen.getByText('On target')).toBeInTheDocument()
		expect(screen.getByText('Behind pace')).toBeInTheDocument()
		expect(screen.getByText('Missed')).toBeInTheDocument()
	})

	it('honours pace_policy: strict — 0.95 reads Behind pace, not On target', () => {
		render(
			<TargetsAndOwners
				loop={buildLoop({
					targets: [
						{
							label: 'Strict target',
							source: 'plain',
							actual: 95,
							target: 100,
							pace_policy: 'strict',
						},
					],
				})}
				actors={[]}
			/>,
		)
		expect(screen.getByText('Behind pace')).toBeInTheDocument()
		expect(screen.queryByText('On target')).not.toBeInTheDocument()
	})

	it('renders each target card with the label, actual/target numbers, and pace pill', () => {
		render(
			<TargetsAndOwners
				loop={buildLoop({
					targets: [
						{
							label: 'Posts published',
							source: 'plain',
							actual: 6,
							target: 8,
							ownerActorId: OWNER_ID,
						},
					],
				})}
				actors={[OWNER]}
			/>,
		)
		expect(screen.getByText('Posts published')).toBeInTheDocument()
		expect(screen.getByText('6 of 8')).toBeInTheDocument()
		expect(screen.getByLabelText('Behind pace — 6 of 8')).toBeInTheDocument()
	})
	it('gives ahead / on-target / behind / missed visually distinct pills', () => {
		// The pills used to borrow the status palette, where `--st-opportunity-*`
		// ("Behind pace") and `--st-validated-*` ("Above target") are the SAME
		// violet in both colour schemes — so the one thing the pill exists to
		// say at a glance did not come through. Assert the four verdicts do not
		// collapse onto one class, and that behind/above specifically differ.
		render(
			<TargetsAndOwners
				loop={buildLoop({
					targets: [
						{ label: 'Ahead', source: 'manual', actual: 12, target: 10 },
						{ label: 'Holding', source: 'manual', actual: 10, target: 10 },
						{ label: 'Slipping', source: 'manual', actual: 4, target: 10 },
						{ label: 'Nothing yet', source: 'manual', actual: 0, target: 10 },
					],
				})}
				actors={[]}
			/>,
		)

		const above = screen.getByLabelText('Above target — 12 of 10').className
		const behind = screen.getByLabelText('Behind pace — 4 of 10').className
		const missed = screen.getByLabelText('Missed — 0 of 10').className

		expect(above).not.toBe(behind)
		expect(behind).not.toBe(missed)
		expect(above).toContain('text-success')
		expect(behind).toContain('text-warning')
		expect(missed).toContain('text-destructive')
	})
})

describe('TargetsAndOwners period', () => {
	const live = {
		label: 'Calls placed',
		source: 'metric:phone_sales.calls_this_week',
		actual: 7,
		target: 40,
		manual: false,
		windowed: true,
	}
	const typed = { label: 'Typed', source: 'by hand', actual: 3, target: 10, manual: true }

	it('shows the plain count and the target for a span that is not the target own, with no pill or bar', () => {
		render(
			<TargetsAndOwners
				loop={buildLoop({ targets: [live] })}
				actors={[]}
				period={{ id: 'today' }}
				onPeriodChange={() => {}}
			/>,
		)
		const card = screen.getByTestId('target-card')
		expect(card).toHaveTextContent('7')
		expect(card).not.toHaveTextContent('7 of 40')
		expect(card).toHaveTextContent('Target 40 per week')
		expect(card).not.toHaveTextContent('Missed')
		expect(card).not.toHaveTextContent('Behind pace')
	})

	it('keeps the pace pill when the period is the span of the target', () => {
		render(
			<TargetsAndOwners
				loop={buildLoop({ targets: [{ ...live, actual: 33 }] })}
				actors={[]}
				period={{ id: 'last_week' }}
				onPeriodChange={() => {}}
			/>,
		)
		expect(screen.getByTestId('target-card')).toHaveTextContent('33 of 40')
		expect(screen.getByText('Behind pace')).toBeInTheDocument()
	})

	it('reads a unit of day from the target', () => {
		render(
			<TargetsAndOwners
				loop={buildLoop({ targets: [{ ...live, period_unit: 'day', target: 10 }] })}
				actors={[]}
				period={{ id: 'last_week' }}
				onPeriodChange={() => {}}
			/>,
		)
		expect(screen.getByTestId('target-card')).toHaveTextContent('Target 10 per day')
	})

	it('ignores the picker for a hand-typed number and shows no picker when nothing is counted over it', () => {
		render(
			<TargetsAndOwners
				loop={buildLoop({ targets: [typed] })}
				actors={[]}
				period={{ id: 'today' }}
				onPeriodChange={() => {}}
			/>,
		)
		expect(screen.getByTestId('target-card')).toHaveTextContent('3 of 10')
		expect(screen.queryByTestId('period-picker-trigger')).toBeNull()
	})

	it('shows the picker in the Targets heading when a number is counted over the period', () => {
		render(
			<TargetsAndOwners
				loop={buildLoop({ targets: [live, typed] })}
				actors={[]}
				period={{ id: 'last_7_days' }}
				onPeriodChange={() => {}}
			/>,
		)
		expect(screen.getByTestId('period-picker-trigger')).toBeInTheDocument()
	})

	it('says when the numbers for a period could not be loaded, and offers Try again', () => {
		let tried = 0
		render(
			<TargetsAndOwners
				loop={buildLoop({ targets: [live] })}
				actors={[]}
				period={{ id: 'last_week' }}
				onPeriodChange={() => {}}
				failed
				onRetry={() => {
					tried += 1
				}}
			/>,
		)
		expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load numbers for this period.")
		screen.getByRole('button', { name: 'Try again' }).click()
		expect(tried).toBe(1)
	})
})
