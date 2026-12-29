import { PeriodPicker } from '@/components/loops/period-picker'
import type { FlowPeriod } from '@/lib/flow-period'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const NOW = new Date('2026-12-10T10:30:00Z')

function setup(value: FlowPeriod = { id: 'last_7_days' }) {
	const onChange = vi.fn()
	render(<PeriodPicker value={value} onChange={onChange} now={NOW} />)
	return onChange
}

describe('PeriodPicker', () => {
	it('shows the choice and its days on the button', () => {
		setup()
		const trigger = screen.getByTestId('period-picker-trigger')
		expect(trigger).toHaveTextContent('Last 7 days')
		expect(trigger).toHaveTextContent('4 to 10 Dec')
	})

	it('lists the nine choices, and picking one reports it once', () => {
		const onChange = setup()
		fireEvent.click(screen.getByTestId('period-picker-trigger'))
		for (const label of [
			'Today',
			'Yesterday',
			'This week',
			'Last week',
			'Last 7 days',
			'This month',
			'Last month',
			'Last 30 days',
			'Custom range',
		]) {
			expect(screen.getByRole('button', { name: new RegExp(`^${label}`) })).toBeInTheDocument()
		}
		fireEvent.click(screen.getByRole('button', { name: /^Last week/ }))
		expect(onChange).toHaveBeenCalledTimes(1)
		expect(onChange).toHaveBeenCalledWith({ id: 'last_week' })
	})

	it('reports nothing when the same choice is picked again', () => {
		const onChange = setup({ id: 'last_week' })
		fireEvent.click(screen.getByTestId('period-picker-trigger'))
		fireEvent.click(screen.getByRole('button', { name: /^Last week/ }))
		expect(onChange).not.toHaveBeenCalled()
	})

	it('takes a custom range on Apply, once, and refuses a range over 366 days', () => {
		const onChange = setup()
		fireEvent.click(screen.getByTestId('period-picker-trigger'))
		fireEvent.click(screen.getByRole('button', { name: /^Custom range/ }))
		const from = screen.getByLabelText('From')
		const to = screen.getByLabelText('To')
		const apply = screen.getByRole('button', { name: 'Apply' })
		expect(apply).toBeDisabled()

		fireEvent.change(from, { target: { value: '2025-01-01' } })
		fireEvent.change(to, { target: { value: '2026-12-10' } })
		expect(screen.getByRole('alert')).toHaveTextContent('Pick 366 days or fewer.')
		expect(apply).toBeDisabled()

		fireEvent.change(from, { target: { value: '2026-11-16' } })
		fireEvent.change(to, { target: { value: '2026-11-24' } })
		expect(apply).toBeEnabled()
		fireEvent.click(apply)
		expect(onChange).toHaveBeenCalledTimes(1)
		expect(onChange).toHaveBeenCalledWith({ id: 'custom', from: '2026-11-16', to: '2026-11-24' })
	})

	it('refuses a day after today', () => {
		setup()
		fireEvent.click(screen.getByTestId('period-picker-trigger'))
		fireEvent.click(screen.getByRole('button', { name: /^Custom range/ }))
		fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-08' } })
		fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-12-11' } })
		expect(screen.getByRole('alert')).toHaveTextContent('up to today')
		expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
	})
})
