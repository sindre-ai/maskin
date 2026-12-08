import { describe, expect, it } from 'vitest'
import {
	DESIGN_FRAME_SCRIPT,
	readDesignChange,
	readDesignLocated,
	readDesignPage,
	readDesignScreens,
	readDesignSelection,
} from '../../lib/design-mode'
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

describe('readDesignChange', () => {
	const base = {
		id: 'c1',
		kind: 'edit',
		path: 'body > h1',
		text: 'Hello',
		oldText: 'Hello',
		newText: 'Hi',
		tag: 'h1',
		bounds: { x: 1, y: 2, w: 3, h: 4 },
		page: { id: 'list', source: 'hash', name: 'All items' },
	}

	it('reads a change and keeps the new text up to 1000 characters', () => {
		const c = readDesignChange({ ...base, newText: 'n'.repeat(2000) })
		expect(c?.kind).toBe('edit')
		expect(c?.newText.length).toBe(1000)
		expect(c?.page.id).toBe('list')
	})

	it('refuses an unknown kind, or a change with no id or path', () => {
		expect(readDesignChange({ ...base, kind: 'comment' })).toBeNull()
		expect(readDesignChange({ ...base, id: '' })).toBeNull()
		expect(readDesignChange({ ...base, path: '' })).toBeNull()
	})

	it('reads the editable and root flags of a selection, false unless true', () => {
		const sel = readDesignSelection({ path: 'body', editable: true, isRoot: true })
		expect(sel?.editable).toBe(true)
		expect(sel?.isRoot).toBe(true)
		expect(readDesignSelection({ path: 'body', editable: 'yes' })?.editable).toBe(false)
	})
})

describe('the frame script', () => {
	it('knows the edit, remove, duplicate and revert requests and reports changes and undo', () => {
		for (const name of ['edit', 'remove', 'duplicate', 'revert', 'change', 'undo']) {
			expect(DESIGN_FRAME_SCRIPT).toContain(`maskin:design:${name}`)
		}
	})
})

describe('readDesignLocated', () => {
	it('needs a key and reads the two answers as strict booleans', () => {
		expect(readDesignLocated({ pageFound: true })).toBeNull()
		expect(readDesignLocated({ key: 'c1', pageFound: true, elementFound: false })).toEqual({
			key: 'c1',
			pageFound: true,
			elementFound: false,
		})
		expect(readDesignLocated({ key: 'c1', pageFound: 'yes' })).toEqual({
			key: 'c1',
			pageFound: false,
			elementFound: false,
		})
	})
})

describe('readDesignScreens', () => {
	it('keeps the ids that are text and drops the rest', () => {
		expect(readDesignScreens({ ids: ['list', 3, '', 'item'] })).toEqual(['list', 'item'])
		expect(readDesignScreens({})).toEqual([])
	})
})
