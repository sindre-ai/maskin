import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	DESIGN_FRAME_SCRIPT,
	DESIGN_MODE_KEY_MESSAGE,
	DESIGN_SET_MESSAGE,
	readDesignChange,
	readDesignKeys,
	readDesignLocated,
	readDesignModeKey,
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

describe('readDesignModeKey and readDesignKeys', () => {
	it('knows only the two mode actions', () => {
		expect(readDesignModeKey({ action: 'toggle-review' })).toBe('toggle-review')
		expect(readDesignModeKey({ action: 'browse' })).toBe('browse')
		expect(readDesignModeKey({ action: 'delete' })).toBeNull()
		expect(readDesignModeKey({})).toBeNull()
	})

	it('reads held keys as strict booleans', () => {
		expect(readDesignKeys({ alt: true, shift: false })).toEqual({ alt: true, shift: false })
		expect(readDesignKeys({ alt: 'yes', shift: 1 })).toEqual({ alt: false, shift: false })
	})
})

// The frame script runs inside the mockup. Run it here in a frame of its own, with a button that
// stands for the mockup's own link, and read what it posts to the viewer. A frame per test keeps
// one test's script from listening in the next.
describe('the frame script: Browse, Review and the Alt hold', () => {
	let posted: Array<Record<string, unknown>> = []
	let pageClicks = 0
	let frame: HTMLIFrameElement
	let win: Window & typeof globalThis
	let button: HTMLButtonElement

	function load() {
		posted = []
		pageClicks = 0
		frame = document.createElement('iframe')
		document.body.appendChild(frame)
		win = frame.contentWindow as Window & typeof globalThis
		win.document.body.innerHTML = '<button id="tab">History</button>'
		button = win.document.getElementById('tab') as HTMLButtonElement
		button.addEventListener('click', () => {
			pageClicks += 1
		})
		// The frame's parent is the test window: catch what it posts there.
		vi.spyOn(window, 'postMessage').mockImplementation(((message: unknown) => {
			posted.push(message as Record<string, unknown>)
		}) as typeof window.postMessage)
		win.eval(DESIGN_FRAME_SCRIPT.replace(/^<script>/, '').replace(/<\/script>$/, ''))
	}
	function setReview(on: boolean) {
		win.dispatchEvent(new win.MessageEvent('message', { data: { type: DESIGN_SET_MESSAGE, on } }))
	}
	function click(init: MouseEventInit = {}) {
		button.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, ...init }))
	}
	function key(type: 'keydown' | 'keyup', init: KeyboardEventInit) {
		win.document.dispatchEvent(new win.KeyboardEvent(type, { bubbles: true, ...init }))
	}
	const selects = () => posted.filter((m) => m.type === 'maskin:design:select')
	const modeKeys = () =>
		posted.filter((m) => m.type === DESIGN_MODE_KEY_MESSAGE).map((m) => m.action)
	const cursor = () =>
		win.document.head.querySelector('style[data-maskin-design]')?.textContent ?? ''

	afterEach(() => {
		vi.restoreAllMocks()
		frame?.remove()
	})

	it('leaves clicks to the mockup in Browse', () => {
		load()
		click()
		expect(pageClicks).toBe(1)
		expect(selects()).toHaveLength(0)
	})

	it('marks one element in Browse while Alt and Shift are held, and the mockup does not hear it', () => {
		load()
		click({ altKey: true, shiftKey: true })
		expect(pageClicks).toBe(0)
		expect(selects()).toHaveLength(1)
	})

	it('does not mark in Browse with Alt alone', () => {
		load()
		click({ altKey: true })
		expect(pageClicks).toBe(1)
		expect(selects()).toHaveLength(0)
	})

	it('marks on a click in Review and keeps it from the mockup', () => {
		load()
		setReview(true)
		click()
		expect(pageClicks).toBe(0)
		expect(selects()).toHaveLength(1)
	})

	it('lets a click through in Review while Alt is held, and marks again after', () => {
		load()
		setReview(true)
		click({ altKey: true })
		expect(pageClicks).toBe(1)
		expect(selects()).toHaveLength(0)
		click()
		expect(pageClicks).toBe(1)
		expect(selects()).toHaveLength(1)
	})

	it('shows a crosshair where a click marks and a hand where it passes through', () => {
		load()
		expect(cursor()).toBe('')
		setReview(true)
		expect(cursor()).toContain('crosshair')
		key('keydown', { key: 'Alt', altKey: true })
		expect(cursor()).toContain('pointer')
		key('keyup', { key: 'Alt' })
		expect(cursor()).toContain('crosshair')
		setReview(false)
		expect(cursor()).toBe('')
	})

	it('asks for Review on R, and for Browse on B and on Esc once nothing is marked', () => {
		load()
		key('keydown', { key: 'r' })
		expect(modeKeys()).toEqual(['toggle-review'])
		// B and Esc mean nothing in Browse.
		key('keydown', { key: 'b' })
		key('keydown', { key: 'Escape' })
		expect(modeKeys()).toEqual(['toggle-review'])
		setReview(true)
		key('keydown', { key: 'b' })
		key('keydown', { key: 'Escape' })
		expect(modeKeys()).toEqual(['toggle-review', 'browse', 'browse'])
	})

	it('lets go of a marked element on Esc before it leaves Review', () => {
		load()
		setReview(true)
		click()
		key('keydown', { key: 'Escape' })
		expect(posted.some((m) => m.type === 'maskin:design:cleared')).toBe(true)
		expect(modeKeys()).toEqual([])
	})
})
