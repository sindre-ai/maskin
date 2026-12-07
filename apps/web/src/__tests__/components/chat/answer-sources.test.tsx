import { AnswerSources } from '@/components/chat/answer-sources'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

describe('AnswerSources', () => {
	it('ends with the source names and the as-of day and time', () => {
		render(
			<AnswerSources
				sources={{
					version: 1,
					items: [
						{ name: 'Tasks list, done in the last 7 days', as_of: '2026-12-05T20:16:00+00:00' },
					],
				}}
			/>,
		)
		const footer = screen.getByTestId('answer-sources')
		expect(footer).toHaveTextContent('Sources: Tasks list, done in the last 7 days')
		expect(footer).toHaveTextContent(/· As of .*\d{2}:\d{2}$/)
	})

	it('names every source and uses the oldest time', () => {
		render(
			<AnswerSources
				sources={{
					version: 1,
					items: [
						{ name: 'Tasks list', as_of: '2026-12-05T20:16:00+00:00' },
						{ name: 'Bets list', as_of: '2026-12-01T08:05:00+00:00' },
					],
				}}
			/>,
		)
		const footer = screen.getByTestId('answer-sources')
		expect(footer).toHaveTextContent('Sources: Tasks list, Bets list')
		expect(footer.textContent).toMatch(/1 Dec|Dec 1/)
		expect(footer.textContent).not.toMatch(/5 Dec|Dec 5/)
	})

	it('draws nothing when the answer carries no sources', () => {
		const { container } = render(<AnswerSources />)
		expect(container).toBeEmptyDOMElement()
	})
})
