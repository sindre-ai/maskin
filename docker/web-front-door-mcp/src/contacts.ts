/**
 * Contact links the readable text left out. The article reader keeps what looks like the main
 * article, so a contact page with staff cards, a hidden accordion or a block in the footer can
 * come back with a few lines while its markup holds ten mailto links. This finds every mailto
 * and tel link in the page markup whose address is not in the text, with the text of the small
 * block around it (name, title, phone). No model, no browser, nothing saved.
 */

import { parseHTML } from 'linkedom'
import type { Doc } from './dom.js'

export interface ContactBlock {
	kind: 'email' | 'phone'
	/** The address or number as written in the link. */
	value: string
	/** The words around the link, one line, clipped. */
	block: string
}

/** Most links listed, so a page with hundreds of addresses cannot flood the answer. */
const MAX_BLOCKS = 40
/** Longest block text kept for one link. */
const MAX_BLOCK_CHARS = 300
/** A block is not widened past this much text, so a whole staff list is never one block. */
const MAX_PARENT_CHARS = 400
const MAX_CLIMB = 6
/** Links missing from the text at which the plain read is judged too thin and the browser is tried. */
export const CONTACT_GAP_LINKS = 2

type El = Doc['body']
type Scope = Pick<El, 'querySelectorAll'>
type Link = { kind: 'email' | 'phone'; value: string; key: string; el: El }

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
const digits = (s: string) => s.replace(/\D/g, '')

function linkOf(a: El): Omit<Link, 'el'> | null {
	const href = (a.getAttribute('href') ?? '').trim()
	if (/^mailto:/i.test(href)) {
		let value = href.replace(/^mailto:/i, '').split('?')[0] ?? ''
		try {
			value = decodeURIComponent(value)
		} catch {
			// Keep it as written.
		}
		value = value.trim()
		return value.includes('@') ? { kind: 'email', value, key: value.toLowerCase() } : null
	}
	if (/^tel:/i.test(href)) {
		const value = href.replace(/^tel:/i, '').trim()
		const key = digits(value)
		return key.length >= 6 ? { kind: 'phone', value, key } : null
	}
	return null
}

function linksIn(scope: Scope): Link[] {
	const out: Link[] = []
	for (const el of scope.querySelectorAll('a[href]') as Iterable<El>) {
		const link = linkOf(el)
		if (link) out.push({ ...link, el })
	}
	return out
}

/** The text already holds this link, as a visible address, a link target or a number. */
function inText(link: Pick<Link, 'kind' | 'value' | 'key'>, text: string, textDigits: string) {
	return link.kind === 'email'
		? text.toLowerCase().includes(link.key)
		: // A link with a country code (+45 12 34 56 78) matches the same number written without it.
			textDigits.includes(link.key.length > 8 ? link.key.slice(-8) : link.key)
}

/** Every mailto and tel link of the page whose address is not in the text, once each. */
function missing(doc: Doc, text: string): Link[] {
	const textDigits = digits(text)
	const seen = new Set<string>()
	const out: Link[] = []
	for (const link of linksIn(doc)) {
		const id = `${link.kind}:${link.key}`
		if (seen.has(id)) continue
		seen.add(id)
		if (!inText(link, text, textDigits)) out.push(link)
	}
	return out
}

/**
 * The small block around a link: climb while the parent still holds at most one address and one
 * number and little text, so a card with a name, title, phone and email is one block but a whole
 * staff list is not.
 */
function blockOf(link: Link): string {
	let node = link.el
	for (let i = 0; i < MAX_CLIMB; i++) {
		const parent = node.parentElement as El | null
		if (!parent || parent.tagName === 'BODY' || parent.tagName === 'HTML') break
		if (squash(parent.textContent ?? '').length > MAX_PARENT_CHARS) break
		const inside = linksIn(parent)
		const emails = new Set(inside.filter((l) => l.kind === 'email').map((l) => l.key))
		const phones = new Set(inside.filter((l) => l.kind === 'phone').map((l) => l.key))
		if (emails.size > 1 || phones.size > 1) break
		node = parent
	}
	const text = squash(node.textContent ?? '')
	return text.length > MAX_BLOCK_CHARS ? `${text.slice(0, MAX_BLOCK_CHARS)}...` : text
}

/** How many mailto and tel links the text leaves out. Cheap check that decides the browser retry. */
export function contactGap(html: string, text: string): number {
	return missing(parseHTML(html).document, text).length
}

export function contactBlocks(html: string, text: string): ContactBlock[] {
	return missing(parseHTML(html).document, text)
		.slice(0, MAX_BLOCKS)
		.map((link) => ({ kind: link.kind, value: link.value, block: blockOf(link) }))
}

/** The list of contact links the text leaves out, ready to follow the text, or empty when none. */
export function contactSection(text: string, html: string): string {
	const blocks = contactBlocks(html, text)
	if (blocks.length === 0) return ''
	const lines = blocks.map((b) => {
		const label = b.kind === 'email' ? 'email' : 'phone'
		const around = b.block && b.block !== b.value ? ` | ${b.block}` : ''
		return `- ${label}: ${b.value}${around}`
	})
	return `\n\n## Contact links in the page markup, not in the text above\n\n${lines.join('\n')}`
}
