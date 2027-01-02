import { WorkStateFilterRow } from '@/components/objects/work-state-filter-row'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { vi } from 'vitest'

const COUNTS = { progressing: 3, waiting_on_human: 1, stalled: 2, idle: 4, done: 5 }

describe('WorkStateFilterRow', () => {
	it('renders the scope chips, Any state and five counted state chips as toggle buttons', () => {
		render(
			<WorkStateFilterRow
				scope="all"
				onScopeChange={() => {}}
				state="stalled"
				onStateChange={() => {}}
				counts={COUNTS}
			/>,
		)
		expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
		expect(screen.getByRole('button', { name: 'Bets' })).toHaveAttribute('aria-pressed', 'false')
		expect(screen.getByRole('button', { name: 'Tasks' })).toHaveAttribute('aria-pressed', 'false')
		expect(screen.getByRole('button', { name: 'Any state' })).toHaveAttribute(
			'aria-pressed',
			'false',
		)
		const stalled = screen.getByRole('button', { name: /Stalled/ })
		expect(stalled).toHaveAttribute('aria-pressed', 'true')
		expect(stalled).toHaveTextContent('2')
		expect(stalled.className).toContain('bg-brand-subtle')
		expect(screen.getByRole('button', { name: /Working/ })).toHaveTextContent('3')
		expect(screen.getByRole('button', { name: /Waiting on a person/ })).toHaveTextContent('1')
		expect(screen.getByRole('button', { name: /Idle/ })).toHaveTextContent('4')
		expect(screen.getByRole('button', { name: /Done/ })).toHaveTextContent('5')
		expect(screen.getByText('in this list')).toBeInTheDocument()
	})

	it('shows no counts and no "in this list" while counts are not ready', () => {
		render(
			<WorkStateFilterRow
				scope="bet"
				onScopeChange={() => {}}
				state={undefined}
				onStateChange={() => {}}
				counts={undefined}
			/>,
		)
		expect(screen.getByRole('button', { name: 'Stalled' })).toBeInTheDocument()
		expect(screen.queryByText('in this list')).not.toBeInTheDocument()
		expect(screen.getByRole('button', { name: 'Any state' })).toHaveAttribute(
			'aria-pressed',
			'true',
		)
	})

	it('presses and unpresses a state, and clears with Any state', async () => {
		const onStateChange = vi.fn()
		const onScopeChange = vi.fn()
		const user = userEvent.setup()
		const { rerender } = render(
			<WorkStateFilterRow
				scope="all"
				onScopeChange={onScopeChange}
				state={undefined}
				onStateChange={onStateChange}
				counts={COUNTS}
			/>,
		)
		await user.click(screen.getByRole('button', { name: /Stalled/ }))
		expect(onStateChange).toHaveBeenLastCalledWith('stalled')
		await user.click(screen.getByRole('button', { name: 'Tasks' }))
		expect(onScopeChange).toHaveBeenLastCalledWith('task')
		rerender(
			<WorkStateFilterRow
				scope="all"
				onScopeChange={onScopeChange}
				state="stalled"
				onStateChange={onStateChange}
				counts={COUNTS}
			/>,
		)
		await user.click(screen.getByRole('button', { name: /Stalled/ }))
		expect(onStateChange).toHaveBeenLastCalledWith(undefined)
		await user.click(screen.getByRole('button', { name: 'Any state' }))
		expect(onStateChange).toHaveBeenLastCalledWith(undefined)
	})
})
