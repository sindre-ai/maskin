import { ModeHint } from '@/components/files/mode-hint'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

describe('ModeHint', () => {
	it('says what Browse does', () => {
		render(<ModeHint review={false} />)
		expect(screen.getByTestId('mode-hint')).toHaveTextContent('Browse mode: use the mockup')
	})

	it('tells a reviewer in Review how to click through', () => {
		render(<ModeHint review />)
		expect(screen.getByTestId('mode-hint')).toHaveTextContent('Hold Alt to click through')
	})

	it('is announced politely and shows from lg up only', () => {
		render(<ModeHint review={false} />)
		const hint = screen.getByTestId('mode-hint')
		expect(hint).toHaveAttribute('aria-live', 'polite')
		expect(hint.className).toContain('hidden')
		expect(hint.className).toContain('lg:inline')
	})
})
