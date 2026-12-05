import { describe, expect, it } from 'vitest'
import { extractAnswerSources } from '../../lib/answer-sources'

const sources = {
	version: 1,
	items: [{ name: 'Tasks list, done in the last 7 days', as_of: '2026-12-05T20:16:00+01:00' }],
}
const line = (value: unknown) => `<!--sources ${JSON.stringify(value)}-->`

describe('extractAnswerSources', () => {
	it('takes a valid last line out of the text and returns the sources', () => {
		expect(extractAnswerSources(`21 tasks.\n${line(sources)}`)).toEqual({
			text: '21 tasks.',
			sources,
		})
	})

	it('leaves text without the line exactly as it was', () => {
		expect(extractAnswerSources('Plain answer.')).toEqual({ text: 'Plain answer.', sources: null })
	})

	it('removes the line but returns no sources when it is not in the saved shape', () => {
		for (const bad of [{ version: 1, items: [] }, { version: 2, items: sources.items }, 'x']) {
			expect(extractAnswerSources(`Answer.\n${line(bad)}`)).toEqual({
				text: 'Answer.',
				sources: null,
			})
		}
		expect(extractAnswerSources('Answer.\n<!--sources {not json-->')).toEqual({
			text: 'Answer.',
			sources: null,
		})
	})

	it('only reads the last line, not a mention in the middle', () => {
		const text = `Use ${line(sources)} to cite.\nMore text.`
		expect(extractAnswerSources(text)).toEqual({ text, sources: null })
	})

	it('does not post an empty answer when the line is all there is', () => {
		const text = line(sources)
		expect(extractAnswerSources(text)).toEqual({ text, sources: null })
	})
})
