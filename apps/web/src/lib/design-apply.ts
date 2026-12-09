// Design mode: write the reviewer's edits, removals and duplicates into the mockup's own HTML.
//
// The viewer shows the changes live in the frame, but the file is saved from its source, not
// from the frame: the frame holds our picker script, outlines and anything the mockup's own
// scripts built. Each change carries the element path the frame computed (see design-mode.ts),
// so every path is looked up in the source first and the changes are applied afterwards. That way
// a copy inserted by one change cannot shift the position another change points at.

export interface DesignFileChange {
	kind: 'edit' | 'remove' | 'duplicate'
	path: string
	// kind edit only: what the element should say.
	newText?: string
}

export type ApplyResult =
	// `paths` answers the `others` argument one for one: where each element sits in the saved
	// file, or null when the change removed it (or one of its parents).
	| { ok: true; html: string; paths: (string | null)[] }
	// Positions in the list of changes whose element is not in the file. Nothing is applied.
	| { ok: false; missing: number[] }

function find(doc: Document, path: string): Element | null {
	try {
		return doc.querySelector(path)
	} catch {
		return null
	}
}

function esc(s: string): string {
	return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
		? CSS.escape(s)
		: s.replace(/[^a-zA-Z0-9_-]/g, '\\$&')
}

/**
 * The path of an element in a document, built the same way the frame script builds it
 * (design-mode.ts, pathOf): from body down, a unique id ends the walk, a tag with same-tag
 * siblings gets :nth-of-type. Kept in step by hand because the frame script cannot import it.
 */
export function elementPath(start: Element): string {
	const doc = start.ownerDocument
	const parts: string[] = []
	let el: Element | null = start
	while (el && el !== doc.documentElement) {
		if (el === doc.body) {
			parts.unshift('body')
			break
		}
		if (el.id && doc.querySelectorAll(`#${esc(el.id)}`).length === 1) {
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

/**
 * Applies the changes to the file's source. `others` are element paths the reviewer picked in the
 * live frame, before any change (comments, and the changes' own elements): they are looked up
 * first like the changes, then re-read from the saved document, because a delete or a copy
 * earlier in the page moves every later :nth-of-type.
 */
export function applyDesignChanges(
	html: string,
	changes: DesignFileChange[],
	others: string[] = [],
): ApplyResult {
	const doc = new DOMParser().parseFromString(html, 'text/html')
	const targets = changes.map((c) => find(doc, c.path))
	const otherTargets = others.map((path) => find(doc, path))
	const missing = targets.flatMap((t, i) => (t ? [] : [i]))
	if (missing.length > 0) return { ok: false, missing }

	changes.forEach((change, i) => {
		const el = targets[i] as Element
		if (change.kind === 'edit') {
			el.textContent = change.newText ?? ''
		} else if (change.kind === 'remove') {
			el.remove()
		} else {
			const copy = el.cloneNode(true) as Element
			// Two elements with one id would break the page's own scripts and links.
			copy.removeAttribute('id')
			for (const withId of Array.from(copy.querySelectorAll('[id]'))) withId.removeAttribute('id')
			el.after(copy)
		}
	})

	// Keep the doctype: the serialised document element does not include it.
	const doctype = html.match(/^\s*<!doctype[^>]*>/i)?.[0].trim()
	const out = doc.documentElement.outerHTML
	// A path that never resolved in the source stays as it was: there is nothing better to say.
	const paths = otherTargets.map((el, i) =>
		!el ? others[i] : doc.documentElement.contains(el) ? elementPath(el) : null,
	)
	return { ok: true, html: doctype ? `${doctype}\n${out}` : out, paths }
}
