import { errorSentence } from '@/lib/error-sentence'
import { describe, expect, it } from 'vitest'

describe('errorSentence', () => {
	it('returns the reason the server gave', () => {
		expect(errorSentence(new Error('Too many files'), 'Failed')).toBe('Too many files')
	})

	it('falls back when the message is empty or blank', () => {
		expect(errorSentence(new Error(''), 'Failed')).toBe('Failed')
		expect(errorSentence(new Error('  '), 'Failed')).toBe('Failed')
	})

	it('falls back for something that is not an Error', () => {
		expect(errorSentence('boom', 'Failed')).toBe('Failed')
		expect(errorSentence(undefined, 'Failed')).toBe('Failed')
	})
})
