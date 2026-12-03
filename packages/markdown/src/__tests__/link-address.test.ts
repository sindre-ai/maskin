import { describe, expect, it } from 'vitest'
import { pastedLinkAddress } from '../link-address'

describe('pastedLinkAddress', () => {
	it('accepts http, https and mailto addresses as they are', () => {
		expect(pastedLinkAddress('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1#c')
		expect(pastedLinkAddress('http://example.com')).toBe('http://example.com')
		expect(pastedLinkAddress('mailto:team@example.com')).toBe('mailto:team@example.com')
	})

	it('gives a bare domain with a dot https', () => {
		expect(pastedLinkAddress('example.com')).toBe('https://example.com')
		expect(pastedLinkAddress('docs.example.co.uk/guide?x=1')).toBe(
			'https://docs.example.co.uk/guide?x=1',
		)
	})

	it('ignores the line break a copied address often carries', () => {
		expect(pastedLinkAddress('https://example.com\n')).toBe('https://example.com')
	})

	it('refuses anything that is not one address', () => {
		for (const text of [
			'',
			'   ',
			'docs',
			'two words',
			'https://example.com and more',
			'https://example.com\nhttps://example.org',
			'ftp://example.com',
			'javascript:alert(1)',
			'mailto:',
		]) {
			expect(pastedLinkAddress(text), text).toBeNull()
		}
	})
})
