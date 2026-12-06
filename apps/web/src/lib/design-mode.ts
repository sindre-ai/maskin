// Design mode in the file viewer (flag design-mode): pick a whole element of an HTML mockup.
//
// The mockup runs in a sandboxed frame with no same-origin access, so everything about the
// elements is read by a small script inside the frame and sent to the viewer by postMessage.
// The script draws the hover and selection outlines itself (it lives in the same document as
// the elements), and tells the viewer which page of the mockup is on screen.

export const DESIGN_READY_MESSAGE = 'maskin:design:ready'
export const DESIGN_PAGE_MESSAGE = 'maskin:design:page'
export const DESIGN_SELECT_MESSAGE = 'maskin:design:select'
export const DESIGN_COMMENT_MESSAGE = 'maskin:design:comment'
export const DESIGN_CLEARED_MESSAGE = 'maskin:design:cleared'
// Viewer to frame.
export const DESIGN_SET_MESSAGE = 'maskin:design:set'
export const DESIGN_PARENT_MESSAGE = 'maskin:design:parent'
export const DESIGN_CLEAR_MESSAGE = 'maskin:design:clear'

export type DesignPageSource = 'hash' | 'data-screen' | 'heading'

/** The page of the mockup on screen. All null for a mockup that shows no page marker. */
export interface DesignPage {
	id: string | null
	source: DesignPageSource | null
	name: string | null
}

/** A selected element, in the frame's own pixels (document space, not scaled by the viewer). */
export interface DesignSelection {
	path: string
	text: string
	tag: string
	bounds: { x: number; y: number; w: number; h: number }
	page: DesignPage
}

const MAX_TEXT = 300
const MAX_PAGE = 200

function str(value: unknown, max: number): string {
	return typeof value === 'string' ? value.slice(0, max) : ''
}

function num(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function readDesignPage(raw: unknown): DesignPage {
	const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
	const id = str(o.id, MAX_PAGE)
	const source = o.source === 'hash' || o.source === 'data-screen' || o.source === 'heading'
	return {
		id: id && source ? id : null,
		source: id && source ? (o.source as DesignPageSource) : null,
		name: str(o.name, MAX_PAGE) || null,
	}
}

export function readDesignSelection(data: Record<string, unknown>): DesignSelection | null {
	const path = str(data.path, 1000)
	if (!path) return null
	const b = (data.bounds && typeof data.bounds === 'object' ? data.bounds : {}) as Record<
		string,
		unknown
	>
	return {
		path,
		text: str(data.text, MAX_TEXT),
		tag: str(data.tag, 32),
		bounds: { x: num(b.x), y: num(b.y), w: num(b.w), h: num(b.h) },
		page: readDesignPage(data.page),
	}
}

// Runs inside the sandboxed frame. It is turned into text with toString() and injected, so it
// must not use anything from this module: only its own arguments and browser globals.
function designFrameMain(names: Record<string, string>) {
	const OUTLINE = '#6366f1'
	let active = false
	let selected: Element | null = null
	let lastPage = ''

	function box(solid: boolean): HTMLDivElement {
		const el = document.createElement('div')
		el.setAttribute('data-maskin-design', '')
		el.style.cssText = `position:absolute;pointer-events:none;z-index:2147483647;box-sizing:border-box;display:none;border:${
			solid ? '2px solid' : '1px dashed'
		} ${OUTLINE}`
		return el
	}
	const hoverBox = box(false)
	const selectBox = box(true)

	function mount() {
		const root = document.body || document.documentElement
		if (!hoverBox.parentNode) root.appendChild(hoverBox)
		if (!selectBox.parentNode) root.appendChild(selectBox)
	}

	function place(b: HTMLDivElement, el: Element | null) {
		if (!el) {
			b.style.display = 'none'
			return
		}
		mount()
		const r = el.getBoundingClientRect()
		b.style.display = 'block'
		b.style.left = `${r.left + window.pageXOffset}px`
		b.style.top = `${r.top + window.pageYOffset}px`
		b.style.width = `${r.width}px`
		b.style.height = `${r.height}px`
	}

	function esc(s: string): string {
		return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
			? CSS.escape(s)
			: s.replace(/[^a-zA-Z0-9_-]/g, '\\$&')
	}

	// Full path from body down. An id that is unique ends the walk early; a tag that has same-tag
	// siblings gets :nth-of-type, so one of several repeated cards resolves to exactly that card.
	function pathOf(start: Element): string {
		const parts: string[] = []
		let el: Element | null = start
		while (el && el !== document.documentElement) {
			if (el === document.body) {
				parts.unshift('body')
				break
			}
			if (el.id && document.querySelectorAll(`#${esc(el.id)}`).length === 1) {
				parts.unshift(`#${esc(el.id)}`)
				break
			}
			const tag = el.tagName.toLowerCase()
			let index = 1
			let siblings = 0
			const parent: Element | null = el.parentElement
			if (parent) {
				for (const child of Array.from(parent.children)) {
					if (child.tagName === el.tagName) {
						siblings += 1
						if (child === el) index = siblings
					}
				}
			}
			parts.unshift(siblings > 1 ? `${tag}:nth-of-type(${index})` : tag)
			el = parent
		}
		return parts.join(' > ')
	}

	function shown(el: Element): boolean {
		const h = el as HTMLElement
		return !!(h.offsetWidth || h.offsetHeight || el.getClientRects().length)
	}

	function heading(scope: ParentNode): string {
		const list = scope.querySelectorAll('h1,h2')
		for (const h of Array.from(list)) {
			if (shown(h)) {
				const t = (h.textContent || '').replace(/\s+/g, ' ').trim()
				if (t) return t.slice(0, 200)
			}
		}
		return ''
	}

	// Page identity, simplest stable source first: a hash in the mockup's address, then a
	// data-screen attribute on the visible screen, then the visible heading.
	function pageInfo() {
		const hash = (window.location.hash || '').replace(/^#\/?/, '').slice(0, 200)
		let screen: Element | null = null
		for (const s of Array.from(document.querySelectorAll('[data-screen]'))) {
			if (shown(s)) {
				screen = s
				break
			}
		}
		const name = heading(screen || document)
		if (hash) return { id: hash, source: 'hash', name: name || hash }
		const attr = screen ? (screen.getAttribute('data-screen') || '').slice(0, 200) : ''
		if (attr) return { id: attr, source: 'data-screen', name: name || attr }
		if (name) return { id: name, source: 'heading', name }
		return { id: null, source: null, name: null }
	}

	function post(type: string, extra?: Record<string, unknown>) {
		try {
			parent.postMessage({ type, ...extra }, '*')
		} catch (_) {
			// The host is gone; nothing to report to.
		}
	}

	function reportPage(force: boolean) {
		const info = pageInfo()
		const key = `${info.source}|${info.id}`
		if (!force && key === lastPage) return
		lastPage = key
		post(names.page, { page: info })
	}

	function sendSelection() {
		if (!selected) return
		place(selectBox, selected)
		const r = selected.getBoundingClientRect()
		post(names.select, {
			path: pathOf(selected),
			text: ((selected as HTMLElement).innerText || selected.textContent || '')
				.replace(/\s+/g, ' ')
				.trim()
				.slice(0, 300),
			tag: selected.tagName.toLowerCase(),
			bounds: {
				x: r.left + window.pageXOffset,
				y: r.top + window.pageYOffset,
				w: r.width,
				h: r.height,
			},
			page: pageInfo(),
		})
	}

	function select(el: Element | null) {
		if (!el || el === document.documentElement || el.hasAttribute('data-maskin-design')) return
		selected = el
		sendSelection()
	}

	function clear() {
		selected = null
		place(selectBox, null)
		place(hoverBox, null)
		post(names.cleared)
	}

	function typing(target: EventTarget | null): boolean {
		const t = target as HTMLElement | null
		return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
	}

	document.addEventListener(
		'mousemove',
		(e) => {
			if (!active) return
			const el = document.elementFromPoint(e.clientX, e.clientY)
			place(hoverBox, el && !el.hasAttribute('data-maskin-design') ? el : null)
		},
		true,
	)
	// In design mode a click picks the element and never reaches the mockup, so links and
	// buttons do not fire while you are marking.
	document.addEventListener(
		'click',
		(e) => {
			if (!active) return
			e.preventDefault()
			e.stopPropagation()
			select(e.target as Element)
		},
		true,
	)
	document.addEventListener(
		'keydown',
		(e) => {
			if (!active || typing(e.target)) return
			if (e.key === 'Escape') {
				clear()
			} else if (e.altKey && e.key === 'ArrowUp' && selected) {
				e.preventDefault()
				const up = selected.parentElement
				if (up && up !== document.documentElement) select(up)
			} else if ((e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey) {
				if (selected) {
					e.preventDefault()
					post(names.comment)
				}
			}
		},
		true,
	)
	window.addEventListener('message', (e) => {
		const d = e.data
		if (!d || typeof d !== 'object') return
		if (d.type === names.set) {
			active = !!d.on
			if (!active) {
				selected = null
				place(selectBox, null)
				place(hoverBox, null)
			}
		} else if (d.type === names.parent) {
			const up = selected?.parentElement
			if (up && up !== document.documentElement) select(up)
		} else if (d.type === names.clear) {
			selected = null
			place(selectBox, null)
		}
	})
	window.addEventListener('resize', () => {
		if (selected) sendSelection()
	})
	window.addEventListener('scroll', () => place(hoverBox, null), true)
	window.addEventListener('hashchange', () => reportPage(false))
	window.addEventListener('popstate', () => reportPage(false))
	// Screens that switch without a new address (tabs, show and hide) change the DOM or a click
	// toggles them: check shortly after either.
	let timer = 0
	const later = () => {
		window.clearTimeout(timer)
		timer = window.setTimeout(() => {
			reportPage(false)
			if (selected && !document.contains(selected)) clear()
		}, 80)
	}
	document.addEventListener('click', later, false)
	new MutationObserver(later).observe(document.documentElement, {
		attributes: true,
		childList: true,
		subtree: true,
	})
	const start = () => {
		reportPage(true)
		post(names.ready)
	}
	if (document.readyState === 'complete') start()
	else window.addEventListener('load', start)
}

const FRAME_NAMES = {
	ready: DESIGN_READY_MESSAGE,
	page: DESIGN_PAGE_MESSAGE,
	select: DESIGN_SELECT_MESSAGE,
	comment: DESIGN_COMMENT_MESSAGE,
	cleared: DESIGN_CLEARED_MESSAGE,
	set: DESIGN_SET_MESSAGE,
	parent: DESIGN_PARENT_MESSAGE,
	clear: DESIGN_CLEAR_MESSAGE,
}

/** The script tag added to the mockup's document while the design-mode flag is on. */
export const DESIGN_FRAME_SCRIPT = `<script>(${designFrameMain.toString()})(${JSON.stringify(FRAME_NAMES)});</script>`
