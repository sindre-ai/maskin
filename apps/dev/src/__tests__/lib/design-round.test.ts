import type { DesignMark } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { designRoundCounts, designRoundList } from '../../lib/design-round'

function mark(over: Partial<DesignMark> = {}): DesignMark {
	return {
		kind: 'comment',
		pageId: 'list',
		pageSource: 'hash',
		pageName: 'All items',
		elementText: 'Buy milk',
		bounds: { x: 0, y: 0, w: 0.1, h: 0.1 },
		...over,
	}
}

describe('designRoundList', () => {
	it('names the files and items a reviewer attached next to their element', () => {
		const out = designRoundList([
			{
				body: 'Make it wider',
				selector: 'body > h1',
				designMark: mark(),
				attachments: {
					files: [{ fileId: 'f-1', name: 'shot.png', mimeType: 'image/png', sizeBytes: 10 }],
					refs: [{ id: 'o-1', title: 'Header spec', type: 'task' }],
				},
			},
			{ body: 'Plain one', selector: 'body > p', designMark: mark() },
		])
		expect(out).toContain('  Files: shot.png (file id f-1)')
		expect(out).toContain('  Items: Header spec (task o-1)')
		// Only the first item has any.
		expect(out.match(/Files:/g)).toHaveLength(1)
	})

	it('is empty when no comment was made in design mode', () => {
		expect(designRoundList([{ body: 'pin', selector: 'div', designMark: null }])).toBe('')
	})

	it('lists items under their page, so the agent knows which screen each is on', () => {
		const out = designRoundList([
			{ body: 'Make it bigger', selector: 'body > ul > li:nth-of-type(2)', designMark: mark() },
			{
				body: 'Wrong colour',
				selector: 'body > h1',
				designMark: mark({ pageId: 'item', pageName: 'Item page', elementText: 'Milk' }),
			},
			{ body: 'And this', selector: 'body > ul > li:nth-of-type(3)', designMark: mark() },
		])
		expect(out).toBe(
			[
				'Page: All items',
				'- Make it bigger',
				'  Text: "Buy milk"',
				'  Element: body > ul > li:nth-of-type(2)',
				'- And this',
				'  Text: "Buy milk"',
				'  Element: body > ul > li:nth-of-type(3)',
				'Page: Item page',
				'- Wrong colour',
				'  Text: "Milk"',
				'  Element: body > h1',
			].join('\n'),
		)
	})

	it('says what a text change, a removal and a duplicate already did to the file', () => {
		const out = designRoundList([
			{
				body: 'generated',
				selector: 'body > h1',
				designMark: mark({ kind: 'edit', oldText: 'Hello', newText: 'Hi there' }),
			},
			{
				body: 'generated',
				selector: 'body > ul > li:nth-of-type(2)',
				designMark: mark({ kind: 'remove' }),
			},
			{
				body: 'generated',
				selector: 'body > ul > li:nth-of-type(3)',
				designMark: mark({ kind: 'duplicate' }),
			},
		])
		expect(out).toContain('- Text changed (already saved in the file): "Hello" to "Hi there"')
		expect(out).toContain('- Removed (already saved in the file). Close the leftover gap')
		expect(out).toContain('do not recreate it in later rounds')
		expect(out).toContain('- Duplicated (already saved in the file): the copy sits right after')
		expect(out).not.toContain('generated')
	})

	it('names a page-less item No page', () => {
		const out = designRoundList([
			{ body: 'x', selector: null, designMark: mark({ pageId: null, pageName: null }) },
		])
		expect(out.startsWith('Page: No page')).toBe(true)
	})

	it('stays bounded and says how many were left out', () => {
		const many = Array.from({ length: 200 }, (_, i) => ({
			body: `comment ${i} ${'y'.repeat(150)}`,
			selector: `body > div:nth-of-type(${i + 1})`,
			designMark: mark(),
		}))
		const out = designRoundList(many)
		expect(out.length).toBeLessThan(5500)
		expect(out).toMatch(/…and \d+ more marked elements in the round\.$/)
	})
})

describe('designRoundCounts', () => {
	it('is null for a round with no marks', () => {
		expect(designRoundCounts([{ body: 'a', selector: null, designMark: null }])).toBeNull()
	})

	it('counts marks and kinds only', () => {
		const counts = designRoundCounts([
			{ body: 'a', selector: null, designMark: mark() },
			{ body: 'b', selector: null, designMark: mark() },
			{ body: 'pin', selector: null, designMark: null },
		])
		expect(counts).toEqual({ changes: 2, comments: 2, kinds: { comment: 2 } })
	})

	it('counts each kind on its own and only counts comments as comments', () => {
		const counts = designRoundCounts([
			{ body: 'a', selector: null, designMark: mark() },
			{ body: 'b', selector: null, designMark: mark({ kind: 'edit' }) },
			{ body: 'c', selector: null, designMark: mark({ kind: 'remove' }) },
			{ body: 'd', selector: null, designMark: mark({ kind: 'remove' }) },
			{ body: 'e', selector: null, designMark: mark({ kind: 'duplicate' }) },
		])
		expect(counts).toEqual({
			changes: 5,
			comments: 1,
			kinds: { comment: 1, edit: 1, remove: 2, duplicate: 1 },
		})
	})
})
