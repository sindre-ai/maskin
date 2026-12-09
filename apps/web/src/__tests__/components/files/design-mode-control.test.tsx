import {
	DesignModeControl,
	DesignModeHint,
	designModeHint,
} from '@/components/files/design-mode-control'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

describe('DesignModeControl', () => {
	it('shows Browse and Review with their labels, Browse pressed to start', () => {
		render(<DesignModeControl review={false} onChange={vi.fn()} />)
		const browse = screen.getByRole('button', { name: /Browse/ })
		const review = screen.getByRole('button', { name: /Review/ })
		expect(browse).toHaveAttribute('aria-pressed', 'true')
		expect(review).toHaveAttribute('aria-pressed', 'false')
		// The labels are text in the button, not hidden at any width.
		expect(browse).toHaveTextContent('Browse')
		expect(review).toHaveTextContent('Review')
	})

	it('presses Review when review is on', () => {
		render(<DesignModeControl review onChange={vi.fn()} />)
		expect(screen.getByRole('button', { name: /Review/ })).toHaveAttribute('aria-pressed', 'true')
		expect(screen.getByRole('button', { name: /Browse/ })).toHaveAttribute('aria-pressed', 'false')
	})

	it('reports the mode that was picked', () => {
		const onChange = vi.fn()
		render(<DesignModeControl review={false} onChange={onChange} />)
		fireEvent.click(screen.getByRole('button', { name: /Review/ }))
		expect(onChange).toHaveBeenLastCalledWith(true)
		fireEvent.click(screen.getByRole('button', { name: /Browse/ }))
		expect(onChange).toHaveBeenLastCalledWith(false)
	})

	it('turns Review off for someone who cannot write, and leaves Browse on', () => {
		render(<DesignModeControl review={false} onChange={vi.fn()} reviewDisabled />)
		expect(screen.getByRole('button', { name: /Review/ })).toBeDisabled()
		expect(screen.getByRole('button', { name: /Browse/ })).toBeEnabled()
	})
})

describe('the mode hint', () => {
	it('says the right thing for each of the three states', () => {
		expect(designModeHint(false, false)).toBe('Browse mode: use the mockup')
		expect(designModeHint(true, false)).toBe(
			'Review mode: click an element to mark it. Hold Alt to click through.',
		)
		expect(designModeHint(true, true)).toBe('Release Alt to mark again')
	})

	it('is a polite live region', () => {
		render(<DesignModeHint review alt={false} />)
		expect(screen.getByTestId('design-mode-hint').tagName).toBe('OUTPUT')
	})
})
