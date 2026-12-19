import {
	CardBodyClamp,
	CardPropertiesLine,
	presentCardProperties,
} from '@/components/shared/chat-card-look'
import { MarkdownRenderer } from '@maskin/markdown/react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('card size of the markdown renderer', () => {
	const SAMPLE = '# Title\n\nSome copy.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n'

	it('puts the card look on the prose wrapper, as important rules that beat the chat message wrapper', () => {
		const { container } = render(<MarkdownRenderer content={SAMPLE} size="card" />)
		const prose = container.querySelector('.maskin-prose') as HTMLElement
		const classes = prose.className
		// 20px bold title, 13.5px muted paragraphs, left aligned ruled table.
		expect(classes).toContain('[&_h1]:text-[20px]!')
		expect(classes).toContain('[&_h1]:font-bold!')
		expect(classes).toContain('[&_p]:text-[13.5px]!')
		expect(classes).toContain('[&_p]:text-muted-foreground!')
		expect(classes).toContain('[&_th]:text-left!')
		expect(classes).toContain('[&_td]:border-border-subtle!')
		expect(prose.querySelector('h1')?.textContent).toBe('Title')
		expect(prose.querySelector('table')).not.toBeNull()
	})

	it('leaves the other sizes alone', () => {
		for (const size of ['sm', 'xs', 'doc'] as const) {
			const { container, unmount } = render(<MarkdownRenderer content={SAMPLE} size={size} />)
			expect((container.querySelector('.maskin-prose') as HTMLElement).className).not.toContain(
				'[&_h1]:text-[20px]!',
			)
			unmount()
		}
	})
})

describe('CardBodyClamp', () => {
	const CLAMP = 304

	describe('with a body taller than the cut', () => {
		beforeEach(() => {
			vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(CLAMP + 300)
			vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(CLAMP)
		})
		afterEach(() => vi.restoreAllMocks())

		it('cuts the body with a fade and opens and closes it with Show all and Show less', async () => {
			const { container } = render(
				<CardBodyClamp resetKey="a">
					<p>long text</p>
				</CardBodyClamp>,
			)
			const box = container.querySelector('[data-card-body] .overflow-hidden')
			expect(box).not.toBeNull()
			expect(container.querySelector('[data-card-body-fade]')).not.toBeNull()
			const showAll = screen.getByRole('button', { name: 'Show all' })
			expect(showAll).toHaveAttribute('aria-expanded', 'false')

			await userEvent.click(showAll)
			expect(container.querySelector('[data-card-body] .overflow-hidden')).toBeNull()
			expect(container.querySelector('[data-card-body-fade]')).toBeNull()
			const showLess = screen.getByRole('button', { name: 'Show less' })
			expect(showLess).toHaveAttribute('aria-expanded', 'true')

			await userEvent.click(showLess)
			expect(container.querySelector('[data-card-body] .overflow-hidden')).not.toBeNull()
			expect(screen.getByRole('button', { name: 'Show all' })).toBeInTheDocument()
		})

		it('lifts the cut while focus is in the body (an open editor) and cuts again on blur', async () => {
			const { container } = render(
				<CardBodyClamp resetKey="a">
					<textarea aria-label="editor" />
				</CardBodyClamp>,
			)
			expect(container.querySelector('[data-card-body] .overflow-hidden')).not.toBeNull()

			await userEvent.click(screen.getByLabelText('editor'))
			expect(container.querySelector('[data-card-body] .overflow-hidden')).toBeNull()
			expect(container.querySelector('[data-card-body-fade]')).toBeNull()

			await userEvent.tab()
			expect(container.querySelector('[data-card-body] .overflow-hidden')).not.toBeNull()
		})

		it('cuts the body again after Show less even though the button holds focus', async () => {
			const { container } = render(
				<CardBodyClamp resetKey="a">
					<p>long text</p>
				</CardBodyClamp>,
			)
			await userEvent.click(screen.getByRole('button', { name: 'Show all' }))
			await userEvent.click(screen.getByRole('button', { name: 'Show less' }))
			expect(container.querySelector('[data-card-body] .overflow-hidden')).not.toBeNull()
		})

		it('clamps again when the text changes underneath', async () => {
			const { rerender } = render(
				<CardBodyClamp resetKey="a">
					<p>one</p>
				</CardBodyClamp>,
			)
			await userEvent.click(screen.getByRole('button', { name: 'Show all' }))
			expect(screen.getByRole('button', { name: 'Show less' })).toBeInTheDocument()
			rerender(
				<CardBodyClamp resetKey="b">
					<p>two</p>
				</CardBodyClamp>,
			)
			expect(screen.getByRole('button', { name: 'Show all' })).toBeInTheDocument()
		})
	})

	it('draws a short body with no fade and no link', () => {
		vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(80)
		vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(80)
		const { container } = render(
			<CardBodyClamp resetKey="a">
				<p>short</p>
			</CardBodyClamp>,
		)
		expect(container.querySelector('[data-card-body-fade]')).toBeNull()
		expect(screen.queryByRole('button')).toBeNull()
		vi.restoreAllMocks()
	})
})

describe('properties line', () => {
	it('skips empty values', () => {
		expect(
			presentCardProperties(['Driver Strategist', null, undefined, false, '', '49m ago']),
		).toEqual(['Driver Strategist', '49m ago'])
	})

	it('splits items with a dot and draws nothing when every item is empty', () => {
		const { container, rerender } = render(
			<CardPropertiesLine items={['Driver Strategist', null, 'Attached to Bet', '49m ago']} />,
		)
		const line = container.querySelector('[data-card-properties]') as HTMLElement
		expect(line.textContent).toBe('Driver Strategist·Attached to Bet·49m ago')
		expect(line.querySelectorAll('[aria-hidden]')).toHaveLength(2)
		expect(line.className).toContain('flex-wrap')
		expect(line.className).toContain('text-xs')

		rerender(<CardPropertiesLine items={[null, undefined, false, '']} />)
		expect(container.querySelector('[data-card-properties]')).toBeNull()
	})
})
