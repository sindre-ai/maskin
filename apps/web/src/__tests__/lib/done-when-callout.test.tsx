import { doneWhenPlugin } from '@/lib/done-when-callout'
import { MarkdownRenderer } from '@maskin/markdown/react'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

const plugins = [doneWhenPlugin] as unknown as never[]

function paragraphs(content: string, withMentions = false) {
	const { container } = render(
		<MarkdownRenderer
			content={content}
			rehypePlugins={plugins}
			// Mentions switch the renderer to its own paragraph, which has to keep the class too.
			mentionActors={withMentions ? [] : undefined}
		/>,
	)
	return Array.from(container.querySelectorAll('p'))
}

describe('Done when callout', () => {
	it('tags a paragraph that starts with a bold Done when:', () => {
		const [first, second] = paragraphs('Some text.\n\n**Done when:** the page is live.')
		expect(first?.classList.contains('done-when')).toBe(false)
		expect(second?.classList.contains('done-when')).toBe(true)
	})

	it('accepts the colon outside the bold', () => {
		const [p] = paragraphs('**Done when**: it ships.')
		expect(p?.classList.contains('done-when')).toBe(true)
	})

	it('keeps the class on the paragraph the mention renderer draws', () => {
		const [p] = paragraphs('**Done when:** it ships.', true)
		expect(p?.classList.contains('done-when')).toBe(true)
	})

	it('leaves other bold openings and plain text alone', () => {
		const ps = paragraphs('**Note:** not it.\n\nDone when: plain text is not the callout.')
		expect(ps.some((p) => p.classList.contains('done-when'))).toBe(false)
	})
})
