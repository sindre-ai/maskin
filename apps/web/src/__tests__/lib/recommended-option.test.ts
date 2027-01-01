import { splitRecommended } from '@/lib/recommended-option'
import { describe, expect, it } from 'vitest'

// The same cases as QuestionRecommendationTests on iPhone, so the two stay one rule.
describe('splitRecommended', () => {
	it('drops a trailing (Recommended) from the drawn text and marks the option', () => {
		expect(splitRecommended({ label: 'Add the domain (Recommended)' })).toEqual({
			text: 'Add the domain',
			recommended: true,
		})
		expect(splitRecommended({ label: 'Hold [recommended]' })).toEqual({
			text: 'Hold',
			recommended: true,
		})
	})

	it('marks an option that has the flag, keeping its label as it is', () => {
		expect(splitRecommended({ label: 'Hold', recommended: true })).toEqual({
			text: 'Hold',
			recommended: true,
		})
	})

	it('leaves a plain label alone', () => {
		expect(splitRecommended({ label: 'Prod' })).toEqual({ text: 'Prod', recommended: false })
	})

	it('keeps a label that is only the marker, so an option is never drawn empty', () => {
		expect(splitRecommended({ label: '(Recommended)' })).toEqual({
			text: '(Recommended)',
			recommended: false,
		})
	})
})
