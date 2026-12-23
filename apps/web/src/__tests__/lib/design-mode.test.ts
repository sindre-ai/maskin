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

describe('the frame script modes', () => {
	// The script runs in a real document of its own, the way it does inside the viewer's frame.
	async function openFrame(body: string) {
		const { JSDOM } = await import('jsdom')
		const dom = new JSDOM(
			`<!doctype html><html><head></head><body>${body}${DESIGN_FRAME_SCRIPT}</body></html>`,
			{ runScripts: 'dangerously', pretendToBeVisual: true },
		)
		const { window } = dom
		const messages: Array<Record<string, unknown>> = []
		window.addEventListener('message', (e: MessageEvent) => {
			if (e.data && typeof e.data.type === 'string') messages.push(e.data)
		})
		const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
		const setReview = async (on: boolean) => {
			window.postMessage({ type: 'maskin:design:set', on }, '*')
			await settle()
		}
		const ofType = (type: string) => messages.filter((m) => m.type === `maskin:design:${type}`)
		return { window, settle, setReview, ofType }
	}

	// jsdom does no layout, so every element reads as hidden unless it is given a size.
	async function reportedPage(body: string) {
		const { JSDOM } = await import('jsdom')
		const dom = new JSDOM(
			`<!doctype html><html><head></head><body>${body}${DESIGN_FRAME_SCRIPT}</body></html>`,
			{
				runScripts: 'dangerously',
				pretendToBeVisual: true,
				beforeParse(window) {
					Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', { get: () => 100 })
				},
			},
		)
		const pages: Array<Record<string, unknown>> = []
		dom.window.addEventListener('message', (e: MessageEvent) => {
			if (e.data?.type === 'maskin:design:page') pages.push(e.data.page)
		})
		await new Promise((resolve) => setTimeout(resolve, 50))
		return pages.at(-1)
	}

	it('names the screen by its own heading, not the page header that stays put', async () => {
		const page = await reportedPage(
			'<header><h1>For you</h1></header><main><h1>New interview</h1></main>',
		)
		expect(page).toMatchObject({ id: 'New interview', source: 'heading' })
	})

	it('falls back to the page header heading when the page has no other', async () => {
		const page = await reportedPage('<header><h1>For you</h1></header><main><p>Hi</p></main>')
		expect(page).toMatchObject({ id: 'For you', source: 'heading' })
	})

	it('lets every click through in Browse', async () => {
		const frame = await openFrame('<a id="go" href="#two">Go</a>')
		const seen: boolean[] = []
		frame.window.document.getElementById('go')?.addEventListener('click', (e) => {
			seen.push(e.defaultPrevented)
		})
		frame.window.document
			.getElementById('go')
			?.dispatchEvent(new frame.window.MouseEvent('click', { bubbles: true, cancelable: true }))
		await frame.settle()
		expect(seen).toEqual([false])
		expect(frame.ofType('select')).toHaveLength(0)
	})

	it('picks the element in Review and keeps the click from the mockup', async () => {
		const frame = await openFrame('<button id="go">Go</button>')
		await frame.setReview(true)
		let reached = 0
		const go = frame.window.document.getElementById('go')
		go?.addEventListener('click', () => {
			reached += 1
		})
		go?.dispatchEvent(new frame.window.MouseEvent('click', { bubbles: true, cancelable: true }))
		await frame.settle()
		expect(reached).toBe(0)
		expect(frame.ofType('select')).toHaveLength(1)
	})

	it('passes an Alt click through to the mockup in Review without picking', async () => {
		const frame = await openFrame('<button id="go">Go</button>')
		await frame.setReview(true)
		const clicks: boolean[] = []
		const go = frame.window.document.getElementById('go')
		go?.addEventListener('click', (e) => {
			clicks.push((e as MouseEvent).altKey)
		})
		go?.dispatchEvent(
			new frame.window.MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }),
		)
		await frame.settle()
		// The mockup gets one click, repeated without Alt so the browser does not read it as a download.
		expect(clicks).toEqual([false])
		expect(frame.ofType('select')).toHaveLength(0)
	})

	it('picks one element with Alt and Shift in Browse', async () => {
		const frame = await openFrame('<button id="go">Go</button>')
		let reached = 0
		const go = frame.window.document.getElementById('go')
		go?.addEventListener('click', () => {
			reached += 1
		})
		go?.dispatchEvent(
			new frame.window.MouseEvent('click', {
				bubbles: true,
				cancelable: true,
				altKey: true,
				shiftKey: true,
			}),
		)
		await frame.settle()
		expect(reached).toBe(0)
		expect(frame.ofType('select')).toHaveLength(1)
	})

	it('asks for Review with R, Browse with B, and Esc leaves Review after letting go of the element', async () => {
		const frame = await openFrame('<button id="go">Go</button>')
		const key = async (k: string) => {
			frame.window.document.body.dispatchEvent(
				new frame.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }),
			)
			await frame.settle()
		}
		await key('r')
		expect(frame.ofType('mode').at(-1)?.mode).toBe('review')
		await frame.setReview(true)
		await key('R')
		expect(frame.ofType('mode').at(-1)?.mode).toBe('browse')
		await key('b')
		expect(frame.ofType('mode')).toHaveLength(3)
		// An element is picked: the first Esc lets go of it and stays in Review.
		frame.window.document
			.getElementById('go')
			?.dispatchEvent(new frame.window.MouseEvent('click', { bubbles: true, cancelable: true }))
		await key('Escape')
		expect(frame.ofType('mode')).toHaveLength(3)
		expect(frame.ofType('cleared')).toHaveLength(1)
		await key('Escape')
		expect(frame.ofType('mode').at(-1)?.mode).toBe('browse')
	})

	it('shows a crosshair in Review and a hand while Alt is held', async () => {
		const frame = await openFrame('<p>Hi</p>')
		const cursor = () =>
			frame.window.document.querySelector('style[data-maskin-design]')?.textContent ?? ''
		expect(cursor()).toBe('')
		await frame.setReview(true)
		expect(cursor()).toContain('crosshair')
		frame.window.document.body.dispatchEvent(
			new frame.window.KeyboardEvent('keydown', { key: 'Alt', altKey: true, bubbles: true }),
		)
		expect(cursor()).toContain('pointer')
		frame.window.document.body.dispatchEvent(
			new frame.window.KeyboardEvent('keyup', { key: 'Alt', bubbles: true }),
		)
		expect(cursor()).toContain('crosshair')
		await frame.setReview(false)
		expect(cursor()).toBe('')
	})
})
