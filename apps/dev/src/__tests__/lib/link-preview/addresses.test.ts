import { describe, expect, it } from 'vitest'
import { previewAddresses } from '../../../lib/link-preview/addresses'

describe('previewAddresses', () => {
	it('takes an address on a line of its own, in the order written, each once', () => {
		const content =
			'Have a look\nhttps://example.com/a\n\nhttps://example.org\nhttps://example.com/a'
		expect(previewAddresses(content)).toEqual(['https://example.com/a', 'https://example.org'])
	})

	it('leaves an address inside a sentence and words someone linked', () => {
		expect(previewAddresses('see https://example.com/a for more')).toEqual([])
		expect(previewAddresses('[the docs](https://example.com/docs)')).toEqual([])
	})

	it('reads only the first 3 addresses of a message', () => {
		const content = [1, 2, 3, 4, 5].map((n) => `https://example.com/${n}`).join('\n')
		expect(previewAddresses(content)).toEqual([
			'https://example.com/1',
			'https://example.com/2',
			'https://example.com/3',
		])
	})

	it('skips Maskin addresses and GitHub pull requests and issues, which keep their chips', () => {
		const content = [
			'https://maskin.io/ws/objects/abc',
			'https://app.maskin.io/ws/settings',
			'https://github.com/sindre-ai/maskin/pull/12',
			'https://github.com/sindre-ai/maskin/issues/7',
		].join('\n')
		expect(previewAddresses(content)).toEqual([])
		// Any other GitHub address is an ordinary page.
		expect(previewAddresses('https://github.com/sindre-ai/maskin')).toEqual([
			'https://github.com/sindre-ai/maskin',
		])
		// A lookalike host is not Maskin.
		expect(previewAddresses('https://notmaskin.io/x')).toEqual(['https://notmaskin.io/x'])
	})

	it('only takes http and https, and nothing inside a code block or with a login', () => {
		expect(previewAddresses('ftp://example.com/file')).toEqual([])
		expect(previewAddresses('javascript:alert(1)')).toEqual([])
		expect(previewAddresses('https://user:pw@example.com')).toEqual([])
		expect(previewAddresses('```\nhttps://example.com/in-code\n```')).toEqual([])
		expect(previewAddresses('<https://example.com/angled>')).toEqual(['https://example.com/angled'])
	})
})
