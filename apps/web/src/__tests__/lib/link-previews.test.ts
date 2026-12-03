import {
	LINK_PREVIEW_WAIT_MS,
	type LinkPreview,
	domainOf,
	linkPreviewsOf,
	previewFor,
	sentAtOf,
	webCardName,
	webCardState,
	webChipName,
	webChipText,
} from '@/lib/link-previews'
import { describe, expect, it } from 'vitest'

const entry = (patch: Partial<LinkPreview> = {}): LinkPreview => ({
	url: 'https://example.com/a',
	status: 'ready',
	title: 'A page',
	description: 'About it',
	image_url: '/img/a.png',
	...patch,
})

describe('linkPreviewsOf', () => {
	it('reads the entries a message carries and drops anything that is not one', () => {
		const good = entry()
		expect(
			linkPreviewsOf({
				link_previews: [good, null, 'x', { url: 1 }, { url: 'u', status: 'weird' }],
			}),
		).toEqual([good])
		expect(linkPreviewsOf(null)).toEqual([])
		expect(linkPreviewsOf({})).toEqual([])
		expect(linkPreviewsOf({ link_previews: 'nope' })).toEqual([])
	})

	it('finds the entry of an address, or none', () => {
		const list = [entry(), entry({ url: 'https://example.org' })]
		expect(previewFor(list, 'https://example.org')?.url).toBe('https://example.org')
		expect(previewFor(list, 'https://nope.dev')).toBeNull()
		expect(previewFor(undefined, 'https://example.org')).toBeNull()
	})
})

describe('web chip text', () => {
	it('drops the scheme and a trailing slash', () => {
		expect(webChipText('https://example.com/')).toBe('example.com')
		expect(webChipText('http://example.com/docs')).toBe('example.com/docs')
	})

	it('cuts at 30 characters', () => {
		const text = webChipText('https://example.com/a/very/long/path/that/keeps/going')
		expect(text).toBe(`${'example.com/a/very/long/path/that/keeps/going'.slice(0, 30)}…`)
		expect(Array.from(text.replace('…', '')).length).toBeLessThanOrEqual(30)
	})

	it('names the chip and the card for assistive tech', () => {
		expect(webChipName('https://example.com')).toBe('https://example.com, opens in a new tab')
		expect(webCardName('https://www.example.com/a', entry())).toBe(
			'Open A page on example.com, opens in a new tab',
		)
		expect(webCardName('https://example.com/a', null)).toBe(
			'Open https://example.com/a, opens in a new tab',
		)
		expect(domainOf('https://www.example.com/a')).toBe('example.com')
	})
})

describe('webCardState', () => {
	const sent = Date.parse('2026-12-03T10:00:00Z')

	it('is loading while a pending entry is younger than six seconds, then no preview', () => {
		const pending = entry({ status: 'pending', title: null })
		expect(webCardState(pending, sent, sent + 1000)).toBe('loading')
		expect(webCardState(pending, sent, sent + LINK_PREVIEW_WAIT_MS - 1)).toBe('loading')
		expect(webCardState(pending, sent, sent + LINK_PREVIEW_WAIT_MS)).toBe('none')
		expect(webCardState(pending, null, sent)).toBe('none')
	})

	it('is ready with a picture, no image without one', () => {
		expect(webCardState(entry(), sent, sent + 9000)).toBe('ready')
		expect(webCardState(entry({ image_url: null }), sent, sent + 9000)).toBe('no-image')
		expect(webCardState(entry({ title: null, image_url: null }), sent, sent + 9000)).toBe(
			'no-image',
		)
	})

	it('is no preview when the page gave nothing, whatever the reason', () => {
		expect(webCardState(entry({ status: 'none' }), sent, sent)).toBe('none')
		expect(webCardState(entry({ title: null, description: null }), sent, sent)).toBe('none')
		expect(webCardState(null, sent, sent)).toBe('none')
	})
})

describe('sentAtOf', () => {
	it('reads a message time, and nothing from a missing or broken one', () => {
		expect(sentAtOf('2026-12-03T10:00:00Z')).toBe(Date.parse('2026-12-03T10:00:00Z'))
		expect(sentAtOf(null)).toBeNull()
		expect(sentAtOf('later')).toBeNull()
	})
})
