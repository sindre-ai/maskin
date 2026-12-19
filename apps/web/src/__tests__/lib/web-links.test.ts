import { isOnlyCard, placeOwnLinks, splitOwnLinks, webLinkOf } from '@/lib/linked-objects'
import {
	type LinkPreview,
	isBareAddress,
	isReadyPreview,
	previewFor,
	webAddressText,
	webChipText,
} from '@/lib/web-links'
import { describe, expect, it } from 'vitest'

const WS = 'a7167fde-3f84-42ce-800d-2ba2362944ea'
const OBJ = 'b8278eef-4a95-43df-911e-3cb3473a55fb'

describe('webLinkOf', () => {
	it('reads the domain of a page on the web, without www', () => {
		expect(webLinkOf('https://www.example.com/a/b?c=1', WS)).toEqual({
			address: 'https://www.example.com/a/b?c=1',
			domain: 'example.com',
		})
		expect(webLinkOf('http://example.org', WS)?.domain).toBe('example.org')
	})

	it('leaves Maskin links, GitHub pull requests and issues and settings pages to their own chips', () => {
		expect(webLinkOf(`https://maskin.io/${WS}/objects/${OBJ}`, WS)).toBeNull()
		expect(webLinkOf('https://maskin.io/', WS)).toBeNull()
		expect(webLinkOf('https://github.com/sindre-ai/maskin/pull/12', WS)).toBeNull()
		expect(webLinkOf('https://github.com/sindre-ai/maskin/issues/3', WS)).toBeNull()
		expect(webLinkOf(`https://maskin.io/${WS}/settings/members`, WS)).toBeNull()
	})

	it('keeps other GitHub addresses, which have no chip, as web pages', () => {
		expect(webLinkOf('https://github.com/sindre-ai/maskin', WS)?.domain).toBe('github.com')
	})

	it('refuses anything that is not http or https, and addresses with a sign-in in them', () => {
		expect(webLinkOf('mailto:a@b.co', WS)).toBeNull()
		expect(webLinkOf('ftp://example.com/x', WS)).toBeNull()
		expect(webLinkOf('javascript:alert(1)', WS)).toBeNull()
		expect(webLinkOf('https://user:pass@example.com', WS)).toBeNull()
		expect(webLinkOf('not an address', WS)).toBeNull()
		expect(webLinkOf(undefined, WS)).toBeNull()
	})
})

describe('web link text', () => {
	it('drops the scheme and a trailing slash, and cuts a chip at 30 characters', () => {
		expect(webChipText('https://example.com/')).toBe('example.com')
		expect(webChipText('https://example.com/a-very-long-path/that-keeps-going/and-going')).toBe(
			'example.com/a-very-long-path/t…',
		)
		expect(webAddressText('https://example.com/a-very-long-path/that-keeps-going/and-going')).toBe(
			'example.com/a-very-long-path/that-keeps-going/and-going',
		)
	})

	it('tells an address typed into the message from words the sender linked', () => {
		expect(isBareAddress('https://example.com/a', 'https://example.com/a')).toBe(true)
		expect(isBareAddress('example.com/a', 'http://example.com/a')).toBe(true)
		expect(isBareAddress('https://example.com/a/', 'https://example.com/a')).toBe(true)
		expect(isBareAddress('the docs', 'https://example.com/a')).toBe(false)
	})
})

describe('previews', () => {
	const ready: LinkPreview = {
		url: 'https://example.com/a',
		status: 'ready',
		title: 'A page',
		description: 'About it',
	}

	it('finds the saved preview of an address, whatever the spelling of the host or a trailing slash', () => {
		expect(previewFor([ready], 'https://EXAMPLE.com/a/')).toBe(ready)
		expect(previewFor([ready], 'https://example.com/b')).toBeUndefined()
		expect(previewFor(undefined, 'https://example.com/a')).toBeUndefined()
	})

	it('draws a card only for a ready preview with a title or a description', () => {
		expect(isReadyPreview(ready)).toBe(true)
		expect(isReadyPreview({ ...ready, title: null })).toBe(true)
		expect(isReadyPreview({ ...ready, title: ' ', description: null })).toBe(false)
		expect(isReadyPreview({ ...ready, status: 'none' })).toBe(false)
		expect(isReadyPreview({ ...ready, status: 'removed' })).toBe(false)
		expect(isReadyPreview(undefined)).toBe(false)
	})
})

describe('web links in a message you wrote', () => {
	const place = (text: string) => placeOwnLinks(splitOwnLinks(text, WS, false, true))
	const kinds = (text: string) => place(text).map((p) => p.kind)

	it('makes a card of an address on a line of its own, and takes the line break next to it', () => {
		expect(place('have a look\nhttps://example.com/a\nthanks')).toEqual([
			{ kind: 'text', text: 'have a look' },
			{ kind: 'webcard', address: 'https://example.com/a', domain: 'example.com' },
			{ kind: 'text', text: 'thanks' },
		])
	})

	it('makes the whole message a card when the address is all there is', () => {
		const parts = place('https://example.com/a')
		expect(kinds('https://example.com/a')).toEqual(['webcard'])
		expect(isOnlyCard(parts)).toBe(true)
	})

	it('makes a chip of an address inside a sentence', () => {
		expect(kinds('look at https://example.com/a for the details')).toEqual([
			'text',
			'webchip',
			'text',
		])
	})

	it('makes a card of the first three addresses on lines of their own and chips of the rest', () => {
		const text = [1, 2, 3, 4].map((n) => `https://example.com/${n}`).join('\n')
		expect(kinds(text)).toEqual(['webcard', 'webcard', 'webcard', 'webchip'])
	})

	it('draws an address twice as a card once and a chip after', () => {
		expect(kinds('https://example.com/a\nhttps://example.com/a')).toEqual(['webcard', 'webchip'])
	})

	it('leaves an address as words when web links are off, and inside a markdown link', () => {
		expect(placeOwnLinks(splitOwnLinks('see https://example.com/a', WS))).toEqual([
			{ kind: 'text', text: 'see https://example.com/a' },
		])
		expect(kinds('read [the docs](https://example.com/docs) please')).toEqual(['text'])
	})

	it('keeps the GitHub chip for a pull request and the app chip for an object', () => {
		const parts = place(
			`https://github.com/sindre-ai/maskin/pull/12\nhttps://maskin.io/${WS}/objects/${OBJ}`,
		)
		expect(parts.map((p) => p.kind)).toEqual(['other', 'card'])
	})
})
