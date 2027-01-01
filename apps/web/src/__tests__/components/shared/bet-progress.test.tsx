import { BetProgressCard, BetProgressCell, BetProgressLine } from '@/components/shared/bet-progress'
import type { BetProgress } from '@/lib/bet-status'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

const FOUR_OF_NINE: BetProgress = {
	total: 9,
	done: 4,
	working: 2,
	waiting: 1,
	stalled: 0,
	notStarted: 2,
}
const EMPTY: BetProgress = { total: 0, done: 0, working: 0, waiting: 0, stalled: 0, notStarted: 0 }
const ALL_DONE: BetProgress = {
	total: 3,
	done: 3,
	working: 0,
	waiting: 0,
	stalled: 0,
	notStarted: 0,
}

describe('BetProgressCell', () => {
	it('shows the bar as an image labelled "4 of 9 tasks done" and the 4/9 count', () => {
		render(<BetProgressCell progress={FOUR_OF_NINE} />)
		expect(screen.getByRole('img', { name: '4 of 9 tasks done' })).toBeInTheDocument()
		expect(screen.getByText('4/9')).toBeInTheDocument()
	})

	it('renders nothing for a bet with no tasks', () => {
		const { container } = render(<BetProgressCell progress={EMPTY} />)
		expect(container).toBeEmptyDOMElement()
	})
})

describe('BetProgressLine', () => {
	it('reads "4/9 done" for the phone layout', () => {
		render(<BetProgressLine progress={FOUR_OF_NINE} />)
		expect(screen.getByText('4/9 done')).toBeInTheDocument()
	})
})

describe('BetProgressCard', () => {
	it('shows the sentence, the stacked bar and a legend without empty segments', () => {
		render(<BetProgressCard progress={FOUR_OF_NINE} />)
		expect(screen.getByText('4 of 9 tasks done')).toBeInTheDocument()
		expect(screen.getByRole('img', { name: '4 of 9 tasks done' })).toBeInTheDocument()
		expect(screen.getByText('4 done')).toBeInTheDocument()
		expect(screen.getByText('2 working')).toBeInTheDocument()
		expect(screen.getByText('1 waiting on a person')).toBeInTheDocument()
		expect(screen.getByText('2 not started')).toBeInTheDocument()
	})

	it('says "No tasks yet" and draws no bar for a bet without tasks', () => {
		render(<BetProgressCard progress={EMPTY} />)
		expect(screen.getByText('No tasks yet')).toBeInTheDocument()
		expect(screen.queryByRole('img')).not.toBeInTheDocument()
	})

	it('fills the whole bar with the success color when every task is done', () => {
		render(<BetProgressCard progress={ALL_DONE} />)
		const bar = screen.getByRole('img', { name: '3 of 3 tasks done' })
		expect(bar.children).toHaveLength(1)
		expect(bar.firstElementChild).toHaveClass('bg-success')
		expect(bar.firstElementChild).toHaveStyle({ width: '100%' })
		expect(screen.queryByText(/not started/)).not.toBeInTheDocument()
	})
})
