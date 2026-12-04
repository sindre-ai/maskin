import { describe, expect, it } from 'vitest'
import { DESIGN_FRAME_SCRIPT, readDesignPage, readDesignSelection } from '../../lib/design-mode'
import { prepareViewerHtml } from '../../lib/mini-app'

describe('readDesignPage', () => {
	it('keeps a page with a known source', () => {
		expect(readDesignPage({ id: 'list', source: 'hash', name: 'All items' })).toEqual({
			id: 'list',
			source: 'hash',
			name: 'All items',
		})
	})

	it('drops an id with an unknown source and caps long values', () => {
		expect(readDesignPage({ id: 'x', source: 'url' }).id).toBeNull()
		expect(readDesignPage({ id: 'h'.repeat(500), source: 'heading' }).id?.length).toBe(200)
		expect(readDesignPage(null)).toEqual({ id: null, source: null, name: null })
	})
})

describe('readDesignSelection', () => {
	it('needs a path and caps the text at 300 characters', () => {
		expect(readDesignSelection({})).toBeNull()
		const sel = readDesignSelection({
			path: 'body > ul > li:nth-of-type(2)',
			text: 't'.repeat(900),
			tag: 'li',
			bounds: { x: 1, y: 2, w: 3, h: 4 },
			page: { id: 'list', source: 'hash', name: 'All items' },
		})
		expect(sel?.text.length).toBe(300)
		expect(sel?.bounds).toEqual({ x: 1, y: 2, w: 3, h: 4 })
	})
})

describe('prepareViewerHtml design option', () => {
	const html = '<!doctype html><html><head></head><body><h1>Hi</h1></body></html>'

	it('adds the picker script only when asked', () => {
		expect(prepareViewerHtml(html)).not.toContain('maskin:design:select')
		expect(prepareViewerHtml(html, { design: true })).toContain(DESIGN_FRAME_SCRIPT)
	})

	it('has no stray closing script tag inside the injected script', () => {
		const body = DESIGN_FRAME_SCRIPT.slice('<script>'.length, -'</script>'.length)
		expect(body.toLowerCase()).not.toContain('</script')
	})
})
