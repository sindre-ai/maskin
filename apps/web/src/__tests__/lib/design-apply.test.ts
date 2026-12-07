import { describe, expect, it } from 'vitest'
import { applyDesignChanges, elementPath } from '../../lib/design-apply'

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

	describe('paths of the elements picked before the changes', () => {
		const cards =
			'<!doctype html><html><body><div class="cards">' +
			'<div><p>Same</p></div><div><p>Same</p></div><div><p>Same</p></div>' +
			'</div></body></html>'

		function pathsOf(r: ReturnType<typeof applyDesignChanges>): (string | null)[] {
			if (!r.ok) throw new Error('expected the changes to apply')
			return r.paths
		}

		it('moves a comment path up when a card before it is deleted', () => {
			const third = 'body > div > div:nth-of-type(3) > p'
			const r = applyDesignChanges(
				cards,
				[{ kind: 'remove', path: 'body > div > div:nth-of-type(1)' }],
				[third],
			)
			const [moved] = pathsOf(r)
			expect(moved).toBe('body > div > div:nth-of-type(2) > p')
			// It names an element that exists in the saved file, and it is the third card, not the second.
			const saved = new DOMParser().parseFromString(htmlOf(r), 'text/html')
			expect(saved.querySelectorAll('.cards > div').length).toBe(2)
			expect(saved.querySelector(moved as string)).toBe(saved.querySelectorAll('.cards > div p')[1])
		})

		it('moves a comment path down when a card before it is duplicated', () => {
			const r = applyDesignChanges(
				cards,
				[{ kind: 'duplicate', path: 'body > div > div:nth-of-type(1)' }],
				['body > div > div:nth-of-type(3) > p'],
			)
			expect(pathsOf(r)).toEqual(['body > div > div:nth-of-type(4) > p'])
		})

		it('gives null for an element the changes removed, or one inside it', () => {
			const r = applyDesignChanges(
				cards,
				[{ kind: 'remove', path: 'body > div > div:nth-of-type(2)' }],
				['body > div > div:nth-of-type(2)', 'body > div > div:nth-of-type(2) > p'],
			)
			expect(pathsOf(r)).toEqual([null, null])
		})

		it('leaves a path that did not resolve in the source as it was', () => {
			const r = applyDesignChanges(cards, [], ['body > section'])
			expect(pathsOf(r)).toEqual(['body > section'])
		})
	})

	it('builds paths the way the frame does: a unique id ends the walk', () => {
		const doc = new DOMParser().parseFromString(page, 'text/html')
		expect(elementPath(doc.querySelector('#a') as Element)).toBe('#a')
		expect(elementPath(doc.querySelectorAll('li')[2] as Element)).toBe(
			'body > ul > li:nth-of-type(3)',
		)
		expect(elementPath(doc.querySelector('h1') as Element)).toBe('body > h1')
	})
})
