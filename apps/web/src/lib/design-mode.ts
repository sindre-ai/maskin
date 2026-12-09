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
// The screens that exist in the mockup, and the answer to a request to show one item.
export const DESIGN_SCREENS_MESSAGE = 'maskin:design:screens'
export const DESIGN_LOCATED_MESSAGE = 'maskin:design:located'
// A change made in the frame (text edit, remove, duplicate), and a request to undo the last one.
export const DESIGN_CHANGE_MESSAGE = 'maskin:design:change'
export const DESIGN_UNDO_MESSAGE = 'maskin:design:undo'
// Held Alt and Shift keys, both ways: the frame tells the viewer what it heard, and the viewer
// passes on what it heard, so the cursor and the hint agree wherever the focus is.
export const DESIGN_KEYS_MESSAGE = 'maskin:design:keys'
// A mode key pressed inside the frame (R, B or Esc), for the viewer to act on.
export const DESIGN_MODE_KEY_MESSAGE = 'maskin:design:mode-key'
// Viewer to frame.
export const DESIGN_SET_MESSAGE = 'maskin:design:set'
export const DESIGN_PARENT_MESSAGE = 'maskin:design:parent'
export const DESIGN_CLEAR_MESSAGE = 'maskin:design:clear'
export const DESIGN_EDIT_MESSAGE = 'maskin:design:edit'
export const DESIGN_REMOVE_MESSAGE = 'maskin:design:remove'
export const DESIGN_DUPLICATE_MESSAGE = 'maskin:design:duplicate'
export const DESIGN_REVERT_MESSAGE = 'maskin:design:revert'
// Show the page an item was made on and outline its element.
export const DESIGN_GOTO_MESSAGE = 'maskin:design:goto'

export type DesignModeKey = 'toggle-review' | 'browse'

export function readDesignModeKey(data: Record<string, unknown>): DesignModeKey | null {
	return data.action === 'toggle-review' || data.action === 'browse' ? data.action : null
}

/** Held modifier keys that change what a click does. */
export interface DesignKeys {
	alt: boolean
	shift: boolean
}

export function readDesignKeys(data: Record<string, unknown>): DesignKeys {
	return { alt: data.alt === true, shift: data.shift === true }
}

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
	// A leaf element with text of its own: the only kind whose text can be edited in place.
	editable: boolean
	// The page body: it can be commented on, but not removed or duplicated.
	isRoot: boolean
}

/** One saved item to show: the page it was made on and the path of its element. `key` names the
 *  request, so the answer can be tied back to the item. */
export interface DesignTarget {
	key: string
	pageId: string | null
	pageSource: DesignPageSource | null
	path: string | null
}

/** The frame's answer: whether the page could be shown, and whether the element is on it. */
export interface DesignLocated {
	key: string
	pageFound: boolean
	elementFound: boolean
}

export type DesignChangeKind = 'edit' | 'remove' | 'duplicate'

/** A change made inside the frame. `id` names it, so the viewer can ask the frame to revert it. */
export interface DesignChange {
	id: string
	kind: DesignChangeKind
	path: string
	text: string
	oldText: string
	newText: string
	tag: string
	bounds: { x: number; y: number; w: number; h: number }
	page: DesignPage
}

const MAX_TEXT = 300
const MAX_EDIT_TEXT = 1000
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
		editable: data.editable === true,
		isRoot: data.isRoot === true,
	}
}

export function readDesignLocated(data: Record<string, unknown>): DesignLocated | null {
	const key = str(data.key, 100)
	if (!key) return null
	return { key, pageFound: data.pageFound === true, elementFound: data.elementFound === true }
}

/** The ids of the [data-screen] screens in the mockup, as the frame reported them. */
export function readDesignScreens(data: Record<string, unknown>): string[] {
	return Array.isArray(data.ids)
		? data.ids.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, 200)
		: []
}

export function readDesignChange(data: Record<string, unknown>): DesignChange | null {
	const kind = data.kind
	if (kind !== 'edit' && kind !== 'remove' && kind !== 'duplicate') return null
	const id = str(data.id, 100)
	const path = str(data.path, 1000)
	if (!id || !path) return null
	const b = (data.bounds && typeof data.bounds === 'object' ? data.bounds : {}) as Record<
		string,
		unknown
	>
	return {
		id,
		kind,
		path,
		text: str(data.text, MAX_TEXT),
		oldText: str(data.oldText, MAX_EDIT_TEXT),
		newText: str(data.newText, MAX_EDIT_TEXT),
		tag: str(data.tag, 32),
		bounds: { x: num(b.x), y: num(b.y), w: num(b.w), h: num(b.h) },
		page: readDesignPage(data.page),
	}
}

// Runs inside the sandboxed frame. It is turned into text with toString() and injected, so it
// must not use anything from this module: only its own arguments and browser globals.
function designFrameMain(names: Record<string, string>) {
	const OUTLINE = '#6366f1'
	// Review mode is on. In Review a click marks an element unless Alt is held (it then passes
	// through to the mockup). In Browse a click is the mockup's own unless Alt and Shift are held
	// (one element is marked and the mode does not change).
	let review = false
	let altDown = false
	let shiftDown = false
	let selected: Element | null = null
	let lastPage = ''
	// True while the script clicks a link or tab of the mockup to show a page.
	let navigating = false
	// The element being typed into, and what it said before. Changes already made stay by id, so
	// the viewer can ask for any one of them to be put back.
	let editing: HTMLElement | null = null
	const changes: Record<string, () => void> = {}
	let counter = 0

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
					// Copies made here and our own outline boxes are not in the saved file, so they
					// must not shift the position of the elements that are.
					if (child.hasAttribute('data-maskin-clone') || child.hasAttribute('data-maskin-design'))
						continue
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

	function capturing(): boolean {
		return review ? !altDown : altDown && shiftDown
	}

	// The cursor tells the mode: a crosshair where a click marks, a hand where it passes through.
	// Browse leaves the mockup's own cursors alone.
	const cursorStyle = document.createElement('style')
	cursorStyle.setAttribute('data-maskin-design', '')
	function applyCursor() {
		const cursor = capturing() ? 'crosshair' : review ? 'pointer' : ''
		cursorStyle.textContent = cursor ? `html,html *{cursor:${cursor} !important}` : ''
		if (!cursorStyle.parentNode)
			(document.head || document.documentElement).appendChild(cursorStyle)
	}

	// Remember the held keys and tell the viewer when they change. `modifiers` reads them off an
	// event too, so a key pressed while another window had the focus is still caught.
	function setKeys(alt: boolean, shift: boolean) {
		if (alt === altDown && shift === shiftDown) return
		altDown = alt
		shiftDown = shift
		applyCursor()
		if (!capturing()) place(hoverBox, null)
		post(names.keys, { alt, shift })
	}

	function post(type: string, extra?: Record<string, unknown>) {
		try {
			parent.postMessage({ type, ...extra }, '*')
		} catch (_) {
			// The host is gone; nothing to report to.
		}
	}

	// The screens the mockup carries, so the viewer can tell when a saved item's screen is gone.
	let lastScreens = ''
	function reportScreens() {
		const ids: string[] = []
		for (const s of Array.from(document.querySelectorAll('[data-screen]'))) {
			const v = (s.getAttribute('data-screen') || '').slice(0, 200)
			if (v && ids.indexOf(v) < 0) ids.push(v)
		}
		const key = ids.join('\n')
		if (key === lastScreens) return
		lastScreens = key
		post(names.screens, { ids })
	}

	function isOnPage(id: string, source: string): boolean {
		if (source === 'hash')
			return (window.location.hash || '').replace(/^#\/?/, '').slice(0, 200) === id
		if (source === 'data-screen') {
			for (const s of Array.from(document.querySelectorAll('[data-screen]'))) {
				if (s.getAttribute('data-screen') === id && shown(s)) return true
			}
			return false
		}
		return heading(document) === id
	}

	// Ask the mockup to show a page the way a visitor would: a hash address, or a click on the
	// link or tab that leads to it. False when nothing leads there (the page was renamed or removed).
	function openPage(id: string, source: string): boolean {
		if (source === 'hash') {
			let target = ''
			for (const a of Array.from(document.querySelectorAll('a[href^="#"]'))) {
				const h = a.getAttribute('href') || ''
				if (h.replace(/^#\/?/, '') === id) {
					target = h
					break
				}
			}
			if (!target) {
				let known = false
				for (const s of Array.from(document.querySelectorAll('[data-screen]'))) {
					if (s.getAttribute('data-screen') === id) known = true
				}
				for (const el of Array.from(document.querySelectorAll('[id]'))) {
					if (el.id === id) known = true
				}
				if (!known) return false
				target = `#${id}`
			}
			window.location.hash = target
			return true
		}
		if (source === 'data-screen') {
			let exists = false
			for (const s of Array.from(document.querySelectorAll('[data-screen]'))) {
				if (s.getAttribute('data-screen') === id) exists = true
			}
			if (!exists) return false
		}
		const attrs = [
			'data-target',
			'data-goto',
			'data-go',
			'data-nav',
			'data-screen-target',
			'data-page',
		]
		const clickables = Array.from(
			document.querySelectorAll(
				'a,button,[role="tab"],[role="button"],[data-target],[data-goto],[data-go],[data-nav],[data-screen-target],[data-page]',
			),
		)
		for (const el of clickables) {
			if (el.hasAttribute('data-maskin-design') || !shown(el)) continue
			let match = false
			if (source === 'data-screen') {
				for (const a of attrs) if (el.getAttribute(a) === id) match = true
				const href = el.getAttribute('href') || ''
				if (href.charAt(0) === '#' && href.replace(/^#\/?/, '') === id) match = true
			} else {
				match = (el.textContent || '').replace(/\s+/g, ' ').trim() === id
			}
			if (match) {
				// Design mode turns a click into a pick; this one is the mockup's own navigation.
				navigating = true
				try {
					;(el as HTMLElement).click()
				} finally {
					navigating = false
				}
				return true
			}
		}
		return false
	}

	function goTo(d: Record<string, unknown>) {
		const key = typeof d.key === 'string' ? d.key : ''
		const id = typeof d.pageId === 'string' ? d.pageId : ''
		const source = typeof d.pageSource === 'string' ? d.pageSource : ''
		const path = typeof d.path === 'string' ? d.path : ''
		if (!key) return
		const answer = (pageFound: boolean) => {
			let el: Element | null = null
			if (pageFound && path) {
				try {
					el = document.querySelector(path)
				} catch (_) {
					el = null
				}
			}
			clear()
			if (el && shown(el)) {
				try {
					el.scrollIntoView({ block: 'center', inline: 'center' })
				} catch (_) {
					// Scrolling is a nicety; the outline below still marks the element.
				}
				place(selectBox, el)
				window.setTimeout(() => {
					if (!selected) place(selectBox, null)
				}, 3000)
			}
			post(names.located, { key, pageFound, elementFound: !!el })
		}
		if (!id || !source || isOnPage(id, source)) {
			answer(true)
			return
		}
		if (!openPage(id, source)) {
			answer(false)
			return
		}
		// A switch can take a moment (a hash change, a script that shows the screen).
		let tries = 0
		const wait = () => {
			if (isOnPage(id, source)) answer(true)
			else if (tries++ >= 12) answer(false)
			else window.setTimeout(wait, 50)
		}
		window.setTimeout(wait, 50)
	}

	function reportPage(force: boolean) {
		const info = pageInfo()
		const key = `${info.source}|${info.id}`
		if (!force && key === lastPage) return
		lastPage = key
		post(names.page, { page: info })
	}

	function isEditable(el: Element): boolean {
		return el.children.length === 0 && (el.textContent || '').trim().length > 0
	}

	function snippet(el: Element): string {
		return ((el as HTMLElement).innerText || el.textContent || '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 300)
	}

	function sendSelection() {
		if (!selected) return
		place(selectBox, selected)
		const r = selected.getBoundingClientRect()
		post(names.select, {
			editable: isEditable(selected),
			isRoot: selected === document.body,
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
		// A copy made in this session has no place in the saved file yet, so it cannot be picked.
		if (el.closest('[data-maskin-clone]')) return
		selected = el
		sendSelection()
	}

	function report(kind: string, el: Element, extra: Record<string, unknown>) {
		counter += 1
		const id = `c${Date.now().toString(36)}${counter}`
		const r = el.getBoundingClientRect()
		post(names.change, {
			id,
			kind,
			path: pathOf(el),
			text: snippet(el),
			tag: el.tagName.toLowerCase(),
			bounds: {
				x: r.left + window.pageXOffset,
				y: r.top + window.pageYOffset,
				w: r.width,
				h: r.height,
			},
			page: pageInfo(),
			...extra,
		})
		return id
	}

	function finishEdit(el: HTMLElement, before: string, keep: boolean) {
		el.removeEventListener('keydown', onEditKey, true)
		el.removeEventListener('blur', onEditBlur, true)
		el.removeAttribute('contenteditable')
		editing = null
		const after = (el.textContent || '').trim()
		if (!keep || !after || after === before.trim()) {
			el.textContent = before
			return
		}
		el.textContent = after
		const id = report('edit', el, {
			oldText: before.trim().slice(0, 1000),
			newText: after.slice(0, 1000),
		})
		changes[id] = () => {
			el.textContent = before
			if (selected === el) sendSelection()
		}
		if (selected === el) sendSelection()
	}
	let editBefore = ''
	function onEditKey(e: KeyboardEvent) {
		if (!editing) return
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault()
			e.stopPropagation()
			finishEdit(editing, editBefore, true)
		} else if (e.key === 'Escape') {
			e.preventDefault()
			e.stopPropagation()
			finishEdit(editing, editBefore, false)
		}
	}
	function onEditBlur() {
		if (editing) finishEdit(editing, editBefore, true)
	}

	function startEdit() {
		const el = selected as HTMLElement | null
		if (!el || editing || !isEditable(el)) return
		editing = el
		editBefore = el.textContent || ''
		place(hoverBox, null)
		el.setAttribute('contenteditable', 'plaintext-only')
		if (el.contentEditable !== 'plaintext-only') el.setAttribute('contenteditable', 'true')
		el.addEventListener('keydown', onEditKey, true)
		el.addEventListener('blur', onEditBlur, true)
		el.focus()
		const sel = window.getSelection()
		if (sel) {
			const range = document.createRange()
			range.selectNodeContents(el)
			sel.removeAllRanges()
			sel.addRange(range)
		}
	}

	function removeSelected() {
		const el = selected as HTMLElement | null
		if (!el || el === document.body || editing) return
		const before = el.style.getPropertyValue('display')
		const priority = el.style.getPropertyPriority('display')
		const id = report('remove', el, {})
		el.style.setProperty('display', 'none', 'important')
		changes[id] = () => {
			if (before) el.style.setProperty('display', before, priority)
			else el.style.removeProperty('display')
			if (!el.getAttribute('style')) el.removeAttribute('style')
			if (selected === el) sendSelection()
		}
		clear()
	}

	function duplicateSelected() {
		const el = selected
		if (!el || el === document.body || editing) return
		const copy = el.cloneNode(true) as Element
		copy.setAttribute('data-maskin-clone', '')
		// Two elements with one id would break the page's own scripts and links.
		copy.removeAttribute('id')
		for (const withId of Array.from(copy.querySelectorAll('[id]'))) withId.removeAttribute('id')
		const id = report('duplicate', el, {})
		el.after(copy)
		changes[id] = () => copy.remove()
		clear()
	}

	function revert(id: string) {
		const undo = changes[id]
		if (!undo) return
		delete changes[id]
		undo()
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
			setKeys(e.altKey, e.shiftKey)
			if (!capturing() || editing) return
			const el = document.elementFromPoint(e.clientX, e.clientY)
			place(hoverBox, el && !el.hasAttribute('data-maskin-design') ? el : null)
		},
		true,
	)
	// While a click marks, it picks the element and never reaches the mockup, so links and
	// buttons do not fire. Otherwise it is the mockup's own click and we stay out of its way.
	document.addEventListener(
		'click',
		(e) => {
			setKeys(e.altKey, e.shiftKey)
			if (!capturing() || navigating) return
			// A click inside the text being edited places the caret; it is not a new pick.
			if (editing?.contains(e.target as Node)) return
			e.preventDefault()
			e.stopPropagation()
			select(e.target as Element)
		},
		true,
	)
	// Double-click on text edits it in place.
	document.addEventListener(
		'dblclick',
		(e) => {
			setKeys(e.altKey, e.shiftKey)
			if (!capturing() || editing) return
			e.preventDefault()
			e.stopPropagation()
			select(e.target as Element)
			startEdit()
		},
		true,
	)
	document.addEventListener(
		'keydown',
		(e) => {
			if (e.key === 'Alt' || e.key === 'Shift') setKeys(e.altKey, e.shiftKey)
			if (typing(e.target)) return
			// Mode keys work in either mode, so Review can be started from inside the mockup.
			if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !editing) {
				if (e.key === 'r' || e.key === 'R') {
					e.preventDefault()
					post(names.modeKey, { action: 'toggle-review' })
					return
				}
				if ((e.key === 'b' || e.key === 'B') && review) {
					e.preventDefault()
					post(names.modeKey, { action: 'browse' })
					return
				}
			}
			if (!review && !selected) return
			if (e.key === 'Escape') {
				// Esc first lets go of the element, then leaves Review.
				if (selected) clear()
				else if (review) post(names.modeKey, { action: 'browse' })
			} else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
				// The viewer owns the list of changes, so it decides which one is last.
				e.preventDefault()
				post(names.undo)
			} else if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
				e.preventDefault()
				removeSelected()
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
	document.addEventListener('keyup', (e) => {
		if (e.key === 'Alt' || e.key === 'Shift') setKeys(e.altKey, e.shiftKey)
	})
	// A key released while another window had the focus never reports; do not stay stuck on.
	window.addEventListener('blur', () => setKeys(false, false))
	window.addEventListener('message', (e) => {
		const d = e.data
		if (!d || typeof d !== 'object') return
		if (d.type === names.set) {
			review = !!d.on
			applyCursor()
			if (!review) {
				selected = null
				place(selectBox, null)
				place(hoverBox, null)
			}
		} else if (d.type === names.keys) {
			altDown = d.alt === true
			shiftDown = d.shift === true
			applyCursor()
			if (!capturing()) place(hoverBox, null)
		} else if (d.type === names.parent) {
			const up = selected?.parentElement
			if (up && up !== document.documentElement) select(up)
		} else if (d.type === names.clear) {
			selected = null
			place(selectBox, null)
		} else if (d.type === names.edit) {
			startEdit()
		} else if (d.type === names.remove) {
			removeSelected()
		} else if (d.type === names.duplicate) {
			duplicateSelected()
		} else if (d.type === names.revert && typeof d.id === 'string') {
			revert(d.id)
		} else if (d.type === names.goto) {
			goTo(d)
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
			reportScreens()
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
		reportScreens()
		post(names.ready)
	}
	if (document.readyState === 'complete') start()
	else window.addEventListener('load', start)
}

const FRAME_NAMES = {
	change: DESIGN_CHANGE_MESSAGE,
	undo: DESIGN_UNDO_MESSAGE,
	edit: DESIGN_EDIT_MESSAGE,
	remove: DESIGN_REMOVE_MESSAGE,
	duplicate: DESIGN_DUPLICATE_MESSAGE,
	revert: DESIGN_REVERT_MESSAGE,
	ready: DESIGN_READY_MESSAGE,
	page: DESIGN_PAGE_MESSAGE,
	select: DESIGN_SELECT_MESSAGE,
	comment: DESIGN_COMMENT_MESSAGE,
	cleared: DESIGN_CLEARED_MESSAGE,
	set: DESIGN_SET_MESSAGE,
	keys: DESIGN_KEYS_MESSAGE,
	modeKey: DESIGN_MODE_KEY_MESSAGE,
	parent: DESIGN_PARENT_MESSAGE,
	clear: DESIGN_CLEAR_MESSAGE,
	goto: DESIGN_GOTO_MESSAGE,
	located: DESIGN_LOCATED_MESSAGE,
	screens: DESIGN_SCREENS_MESSAGE,
}

/** The script tag added to the mockup's document while the design-mode flag is on. */
export const DESIGN_FRAME_SCRIPT = `<script>(${designFrameMain.toString()})(${JSON.stringify(FRAME_NAMES)});</script>`
