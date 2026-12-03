import { describe, expect, it } from 'vitest'
import { parsePage, plainText } from '../../../lib/link-preview/parse-page'

const PAGE = 'https://www.example.com/blog/post'

describe('parsePage', () => {
	it('prefers Open Graph, then Twitter, then the plain tags', () => {
		const facts = parsePage(
			`<html><head><title>Plain title</title>
			<meta name="description" content="Plain description">
			<meta name="twitter:title" content="Twitter title">
			<meta property="og:title" content="OG title">
			<meta property="og:description" content="OG description">
			<meta property="og:site_name" content="Example Blog">
			<meta property="og:image" content="/img/cover.png">
			<link rel="shortcut icon" href="/fav.png"></head><body>x</body></html>`,
			PAGE,
		)
		expect(facts).toEqual({
			title: 'OG title',
			description: 'OG description',
			siteName: 'Example Blog',
			imageUrl: 'https://www.example.com/img/cover.png',
			iconUrl: 'https://www.example.com/fav.png',
		})
	})

	it('falls back to the title tag, the site name from the host and /favicon.ico', () => {
		const facts = parsePage('<html><head><title> Just a title </title></head></html>', PAGE)
		expect(facts).toEqual({
			title: 'Just a title',
			description: null,
			siteName: 'example.com',
			imageUrl: null,
			iconUrl: 'https://www.example.com/favicon.ico',
		})
	})

	it('returns plain text: tags, entities and control characters are not carried', () => {
		const facts = parsePage(
			'<head><meta property="og:title" content="&lt;script&gt;alert(1)&lt;/script&gt;Hello\u0007  &amp; welcome">' +
				'<meta property="og:description" content="Line one\n\n  line two"></head>',
			PAGE,
		)
		expect(facts?.title).toBe('alert(1) Hello & welcome')
		expect(facts?.description).toBe('Line one line two')
	})

	it('cuts long text and keeps only http and https addresses for pictures', () => {
		const facts = parsePage(
			`<head><meta property="og:title" content="${'a'.repeat(500)}">
			<meta property="og:image" content="javascript:alert(1)"></head>`,
			PAGE,
		)
		expect(facts?.title?.length).toBe(200)
		expect(facts?.imageUrl).toBeNull()
		expect(
			parsePage(
				'<head><meta property="og:image" content="data:image/png;base64,AAAA"></head>',
				PAGE,
			)?.imageUrl,
		).toBeNull()
	})

	it('does not read past the head', () => {
		const facts = parsePage(
			'<head><title>Head</title></head><body><meta property="og:title" content="Body"></body>',
			PAGE,
		)
		expect(facts?.title).toBe('Head')
	})

	it('gives up on a page nested too deep to be a page a person wrote', () => {
		expect(parsePage(`<head>${'<div>'.repeat(5000)}</head>`, PAGE)).toBeNull()
	})
})

describe('plainText', () => {
	it('is null for nothing, and collapses white space', () => {
		expect(plainText(undefined, 10)).toBeNull()
		expect(plainText('  \n ', 10)).toBeNull()
		expect(plainText('a \n b', 10)).toBe('a b')
	})
})
