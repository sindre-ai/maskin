import { describe, expect, it } from 'vitest'
import { applyDesignChanges } from '../../lib/design-apply'

function htmlOf(r: ReturnType<typeof applyDesignChanges>): string {
	if (!r.ok) throw new Error('expected the changes to apply')
	return r.html
}

const page =
	'<!doctype html><html><head><title>T</title></head><body><h1>Hello</h1><ul><li id="a">One</li><li>Two</li><li>Three</li></ul></body></html>'

describe('applyDesignChanges', () => {
	it('edits the text of the element at the path', () => {
		const html = htmlOf(
			applyDesignChanges(page, [{ kind: 'edit', path: 'body > h1', newText: 'Goodbye' }]),
		)
		expect(html).toContain('<h1>Goodbye</h1>')
		expect(html.startsWith('<!doctype html>')).toBe(true)
	})

	it('removes an element', () => {
		const html = htmlOf(
			applyDesignChanges(page, [{ kind: 'remove', path: 'body > ul > li:nth-of-type(2)' }]),
		)
		expect(html).not.toContain('Two')
		expect(html).toContain('Three')
	})

	it('duplicates right after the original and drops the copy id', () => {
		const html = htmlOf(applyDesignChanges(page, [{ kind: 'duplicate', path: '#a' }]))
		expect(html).toContain('<li id="a">One</li><li>One</li><li>Two</li>')
	})

	it('finds every element before changing any, so a copy does not shift later paths', () => {
		const html = htmlOf(
			applyDesignChanges(page, [
				{ kind: 'duplicate', path: 'body > ul > li:nth-of-type(1)' },
				{ kind: 'edit', path: 'body > ul > li:nth-of-type(2)', newText: '2nd' },
			]),
		)
		expect(html).toContain('<li>One</li><li>2nd</li><li>Three</li>')
	})

	it('applies nothing and names the changes whose element is missing', () => {
		const r = applyDesignChanges(page, [
			{ kind: 'remove', path: 'body > h1' },
			{ kind: 'remove', path: 'body > section:nth-of-type(4)' },
			{ kind: 'edit', path: 'not a selector (', newText: 'x' },
		])
		expect(r).toEqual({ ok: false, missing: [1, 2] })
	})
})
