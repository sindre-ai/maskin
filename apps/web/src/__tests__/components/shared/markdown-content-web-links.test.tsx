import { MarkdownContent } from '@/components/shared/markdown-content'
import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { TestWrapper } from '../../setup'

const WS = 'ws-1'

// Stand-ins: only where a web address is drawn as a card or a chip is under test here.
const renderCard = (_target: unknown, fallback: ReactNode) => <>{fallback}</>
const renderWebCard = (link: { address: string; domain: string }) => (
	<div data-testid="web-card">{`${link.domain} ${link.address}`}</div>
)
const renderWebChip = (link: { address: string }) => (
	<a data-testid="web-chip" href={link.address}>
		{link.address}
	</a>
)

function renderMessage(content: string, mode: 'full' | 'chips' = 'full', web = true) {
	return render(
		<MarkdownContent
			content={content}
			size="sm"
			linkedCards={{
				workspaceId: WS,
				mode,
				renderCard,
				renderWebCard: web ? renderWebCard : undefined,
				renderWebChip: web ? renderWebChip : undefined,
			}}
		/>,
		{ wrapper: TestWrapper },
	)
}

describe('web links in markdown', () => {
	it('draws an address on a line of its own as a card', () => {
		renderMessage('Have a look\n\nhttps://example.com/a\n\nthanks')
		expect(screen.getAllByTestId('web-card')).toHaveLength(1)
		expect(screen.getByTestId('web-card').textContent).toContain('example.com')
		expect(screen.queryByTestId('web-chip')).toBeNull()
	})

	it('draws an address on its own line inside a paragraph as a card, with the lines around it kept', () => {
		renderMessage('have a look\nhttps://example.com/a\nthanks')
		expect(screen.getAllByTestId('web-card')).toHaveLength(1)
		expect(screen.getByText(/have a look/)).toBeTruthy()
		expect(screen.getByText(/thanks/)).toBeTruthy()
	})

	it('draws an address inside a sentence as a chip', () => {
		renderMessage('see https://example.com/a for details')
		expect(screen.queryByTestId('web-card')).toBeNull()
		expect(screen.getAllByTestId('web-chip')).toHaveLength(1)
	})

	it('leaves words the sender linked as words, a link on its own line included', () => {
		renderMessage('[the docs](https://example.com/a)')
		expect(screen.queryByTestId('web-card')).toBeNull()
		expect(screen.queryByTestId('web-chip')).toBeNull()
		expect(screen.getByRole('link', { name: 'the docs' }).getAttribute('href')).toBe(
			'https://example.com/a',
		)
	})

	it('makes cards of three addresses and chips of the rest', () => {
		renderMessage([1, 2, 3, 4].map((n) => `https://example.com/${n}`).join('\n\n'))
		expect(screen.getAllByTestId('web-card')).toHaveLength(3)
		expect(screen.getAllByTestId('web-chip')).toHaveLength(1)
	})

	it('leaves a GitHub pull request to its own chip', () => {
		renderMessage('https://github.com/sindre-ai/maskin/pull/12')
		expect(screen.queryByTestId('web-card')).toBeNull()
		expect(screen.queryByTestId('web-chip')).toBeNull()
	})

	it('draws no card or chip in chips mode, where the card would be a box in a box', () => {
		renderMessage('https://example.com/a\n\nsee https://example.com/b', 'chips')
		expect(screen.queryByTestId('web-card')).toBeNull()
		expect(screen.queryByTestId('web-chip')).toBeNull()
	})

	it('leaves web addresses plain when the host gives no web renderers', () => {
		renderMessage('https://example.com/a', 'full', false)
		expect(screen.queryByTestId('web-card')).toBeNull()
		expect(screen.getByRole('link').getAttribute('href')).toBe('https://example.com/a')
	})
})
