import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const indexHtml = readFileSync(join(__dirname, '../../../index.html'), 'utf8')

function metaContent(attribute: 'name' | 'property', key: string): string | undefined {
	const pattern = new RegExp(`<meta\\s+${attribute}="${key}"\\s+content="([^"]*)"`, 'i')
	return indexHtml.match(pattern)?.[1]
}

describe('default share card for app links', () => {
	it('describes the app for link crawlers', () => {
		expect(metaContent('name', 'description')).toBeTruthy()
	})

	it('carries an Open Graph card, with an absolute image at the share size', () => {
		expect(metaContent('property', 'og:type')).toBe('website')
		expect(metaContent('property', 'og:site_name')).toBe('Maskin')
		expect(metaContent('property', 'og:title')).toBeTruthy()
		expect(metaContent('property', 'og:description')).toBeTruthy()
		expect(metaContent('property', 'og:image')).toMatch(/^https:\/\/maskin\.io\/.+\.png$/)
		expect(metaContent('property', 'og:image:width')).toBe('1200')
		expect(metaContent('property', 'og:image:height')).toBe('630')
		expect(metaContent('property', 'og:image:alt')).toBeTruthy()
	})

	it('carries a Twitter summary card', () => {
		expect(metaContent('name', 'twitter:card')).toBe('summary_large_image')
		expect(metaContent('name', 'twitter:title')).toBeTruthy()
		expect(metaContent('name', 'twitter:description')).toBeTruthy()
		expect(metaContent('name', 'twitter:image')).toMatch(/^https:\/\/maskin\.io\/.+\.png$/)
	})

	it('never pins og:url, so every app link keeps its own address', () => {
		expect(indexHtml).not.toMatch(/<meta\s+property="og:url"/i)
	})

	it('keeps the static title as the loading fallback the tab-title hook restores', () => {
		expect(indexHtml).toMatch(/<title>Maskin Workspace<\/title>/)
	})
})
