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
	| { ok: true; html: string }
	// Positions in the list of changes whose element is not in the file. Nothing is applied.
	| { ok: false; missing: number[] }

function find(doc: Document, path: string): Element | null {
	try {
		return doc.querySelector(path)
	} catch {
		return null
	}
}

export function applyDesignChanges(html: string, changes: DesignFileChange[]): ApplyResult {
	const doc = new DOMParser().parseFromString(html, 'text/html')
	const targets = changes.map((c) => find(doc, c.path))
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
	return { ok: true, html: doctype ? `${doctype}\n${out}` : out }
}
