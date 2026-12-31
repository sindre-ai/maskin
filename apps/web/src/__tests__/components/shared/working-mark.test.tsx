import { WorkingMark } from '@/components/shared/working-mark'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

describe('WorkingMark', () => {
	it('shows the word Working in the signal colour with three bars', () => {
		const { container } = render(<WorkingMark />)
		const mark = screen.getByText('Working')
		expect(mark).toHaveClass('text-brand')
		expect(container.querySelectorAll('[aria-hidden="true"] > span')).toHaveLength(3)
	})

	it('hides the bars from screen readers and only moves them when motion is allowed', () => {
		const { container } = render(<WorkingMark />)
		const bars = container.querySelector('[aria-hidden="true"]') as HTMLElement
		expect(bars).toBeInTheDocument()
		for (const bar of Array.from(bars.children)) {
			expect(bar.className).toContain('motion-safe:animate-working-bars')
			expect(bar.className).not.toMatch(/(^|\s)animate-/)
		}
	})

	it('says Working and never "Working now", and has no pulsing dot', () => {
		const { container } = render(<WorkingMark />)
		expect(container).not.toHaveTextContent('Working now')
		expect(container.querySelector('.animate-pulse')).toBeNull()
	})
})
