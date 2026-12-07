import { TargetCard, targetReadDate } from '@/components/loops/target-card'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

describe('TargetCard figures', () => {
	it('shows large figures with a thousands separator', () => {
		render(
			<TargetCard target={{ label: 'DKK awarded', source: 'plain', actual: 0, target: 992880 }} />,
		)
		const group = (1000).toLocaleString().replace(/\d/g, '')
		expect(screen.getByText(`0 of 992${group}880`)).toBeInTheDocument()
	})
})

describe('TargetCard basis line', () => {
	it('shows the source text so a reader can see when the number was read', () => {
		render(
			<TargetCard
				target={{
					label: 'Commitments',
					source: 'Week of 23 Nov: 2 of 26 commitment-days kept',
					actual: 2,
					target: 26,
					manual: true,
				}}
			/>,
		)
		expect(screen.getByTestId('target-basis')).toHaveTextContent(
			'Week of 23 Nov: 2 of 26 commitment-days kept',
		)
	})

	it('shows nothing for a metric: or event: key', () => {
		const { rerender } = render(
			<TargetCard
				target={{
					label: 'Impressions',
					source: 'metric:linkedin.impressions',
					actual: 1,
					target: 2,
				}}
			/>,
		)
		expect(screen.queryByTestId('target-basis')).toBeNull()
		rerender(
			<TargetCard target={{ label: 'Demos', source: 'event:demo-booked', actual: 1, target: 2 }} />,
		)
		expect(screen.queryByTestId('target-basis')).toBeNull()
	})
})

describe('TargetCard read date', () => {
	const hand = { label: 'Commitments', source: 'Weekly count', actual: 2, target: 26, manual: true }

	it('shows the read date instead of the word manual', () => {
		render(<TargetCard target={{ ...hand, readAt: '2026-12-02T09:00:00.000Z' }} />)
		expect(screen.getByTestId('target-read-date')).toHaveTextContent('Read 2 Dec')
		expect(screen.queryByText('manual')).toBeNull()
	})

	it('keeps the word manual when no read date is known', () => {
		render(<TargetCard target={hand} />)
		expect(screen.getByText('manual')).toBeInTheDocument()
		expect(screen.queryByTestId('target-read-date')).toBeNull()
	})

	it('shows no marker for a live-counted target', () => {
		render(<TargetCard target={{ ...hand, manual: false, readAt: '2026-12-02T09:00:00.000Z' }} />)
		expect(screen.queryByText('manual')).toBeNull()
		expect(screen.queryByTestId('target-read-date')).toBeNull()
	})

	it('turns stale after 14 days', () => {
		const target = { ...hand, readAt: '2026-12-02T09:00:00.000Z' }
		expect(targetReadDate(target, new Date('2026-12-16T08:00:00.000Z'))?.stale).toBe(false)
		expect(targetReadDate(target, new Date('2026-12-16T10:00:00.000Z'))?.stale).toBe(true)
	})
})
