import { ApiError } from '@/lib/api'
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

	it('falls back for a bare code, a generic status or stack text', () => {
		expect(errorSentence(new Error('INTERNAL_ERROR'), 'Failed')).toBe('Failed')
		expect(errorSentence(new Error('bad_request'), 'Failed')).toBe('Failed')
		expect(errorSentence(new Error('Request validation failed'), 'Failed')).toBe('Failed')
		expect(errorSentence(new Error('boom\n    at run (/app/x.js:1:2)'), 'Failed')).toBe('Failed')
	})

	it('turns too many files into the action that fixes it', () => {
		const err = new ApiError(400, 'Request validation failed', {
			'metadata.attachments': ['Array must contain at most 30 element(s)'],
		})
		expect(errorSentence(err, 'Failed to send message')).toBe(
			'You can attach up to 30 files at a time. Attach fewer, then send again.',
		)
	})

	it('names the field in plain words and drops the path', () => {
		const long = new ApiError(400, 'Request validation failed', {
			'body.display_name': ['String must contain at most 80 character(s)'],
		})
		expect(errorSentence(long, 'Failed')).toBe(
			'The display name is too long: 80 characters at most. Shorten it, then try again.',
		)
		const missing = new ApiError(400, 'Request validation failed', { title: ['Required'] })
		expect(errorSentence(missing, 'Failed')).toBe(
			'The title is required. Fill it in, then try again.',
		)
	})

	it('uses the sentence for a known code when the message is a bare code', () => {
		const err = new ApiError(413, 'FILE_TOO_LARGE')
		err.code = 'FILE_TOO_LARGE'
		expect(errorSentence(err, 'Failed')).toBe('That file is too large. Pick a smaller one.')
	})

	it('keeps a readable server message on an ApiError', () => {
		const err = new ApiError(409, 'A view with that name already exists')
		err.code = 'CONFLICT'
		expect(errorSentence(err, 'Failed')).toBe('A view with that name already exists')
	})
})
