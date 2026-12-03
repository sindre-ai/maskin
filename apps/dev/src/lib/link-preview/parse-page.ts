import { type DefaultTreeAdapterMap, parse } from 'parse5'
import { depthLimitedAdapter } from '../html-text'

type Node = DefaultTreeAdapterMap['node']
type Element = DefaultTreeAdapterMap['element']

/** What a page says about itself, as plain text, before the picture and icon are copied. */
export interface PageFacts {
	title: string | null
	description: string | null
	siteName: string | null
	/** Absolute http or https addresses, or null. */
	imageUrl: string | null
	iconUrl: string | null
}

export const TITLE_MAX = 200
export const DESCRIPTION_MAX = 300
export const SITE_NAME_MAX = 100

// A page's head is all that is read. Past this much of the page, or past </head>, nothing is looked at.
const HEAD_READ_CHARS = 256 * 1024
const MAX_NESTING = 200

// Control, format (zero-width, direction marks, byte order mark) and line or paragraph separator characters.
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/** Plain text: tags and control characters gone, white space collapsed, cut to a length. */
export function plainText(raw: string | null | undefined, max: number): string | null {
	if (!raw) return null
	const text = raw
		.replace(UNSAFE_CHARACTERS, ' ')
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
	if (text === '') return null
	return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

const isElement = (n: Node): n is Element => 'tagName' in n

function children(n: Node): Node[] {
	return 'childNodes' in n ? (n.childNodes as Node[]) : []
}

function attr(e: Element, name: string): string | undefined {
	return e.attrs.find((a) => a.name === name)?.value
}

function textOf(n: Node): string {
	if ('value' in n && typeof n.value === 'string' && !isElement(n)) return n.value
	return children(n).map(textOf).join('')
}

/** An address from the page, made absolute against the page's own address. Only http and https. */
function absolute(raw: string | undefined, base: string): string | null {
	const value = raw?.trim()
	if (!value || value.length > 2048) return null
	try {
		const url = new URL(value, base)
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
		if (url.username || url.password) return null
		return url.href
	} catch {
		return null
	}
}

/**
 * Reads the title, description, site name, picture and icon a page names in its head. Open Graph
 * first, then Twitter, then the plain tags. Every string comes out as plain text. Returns null when
 * the page is too deeply nested to be a page a person wrote.
 */
export function parsePage(html: string, pageUrl: string): PageFacts | null {
	const headEnd = html.search(/<\/head\s*>/i)
	const source = html.slice(0, headEnd >= 0 ? Math.min(headEnd, HEAD_READ_CHARS) : HEAD_READ_CHARS)
	let doc: Node
	try {
		doc = parse(source, { treeAdapter: depthLimitedAdapter(MAX_NESTING) }) as Node
	} catch {
		return null
	}

	const meta = new Map<string, string>()
	let titleTag: string | null = null
	let icon: string | undefined
	let appleIcon: string | undefined
	const stack: Node[] = [doc]
	for (let node = stack.pop(); node; node = stack.pop()) {
		if (isElement(node)) {
			if (node.tagName === 'meta') {
				const key = (attr(node, 'property') ?? attr(node, 'name'))?.trim().toLowerCase()
				const content = attr(node, 'content')
				// The first one of a kind wins, as a reader of the page would see it.
				if (key && content !== undefined && !meta.has(key)) meta.set(key, content)
			} else if (node.tagName === 'title' && titleTag === null) {
				titleTag = textOf(node)
			} else if (node.tagName === 'link') {
				const rels = (attr(node, 'rel') ?? '').toLowerCase().split(/\s+/)
				const href = attr(node, 'href')
				if (rels.includes('apple-touch-icon') || rels.includes('apple-touch-icon-precomposed')) {
					appleIcon ??= href
				} else if (rels.includes('icon')) {
					icon ??= href
				}
			}
		}
		// Reverse so the walk reads the page top to bottom.
		const kids = children(node)
		for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i] as Node)
	}

	const pick = (...keys: string[]) => {
		for (const key of keys) {
			const value = plainText(meta.get(key), 1000)
			if (value) return meta.get(key)
		}
		return undefined
	}
	let host: string | null = null
	try {
		host = new URL(pageUrl).hostname.replace(/^www\./, '')
	} catch {
		host = null
	}
	return {
		title: plainText(pick('og:title', 'twitter:title') ?? titleTag, TITLE_MAX),
		description: plainText(
			pick('og:description', 'twitter:description', 'description'),
			DESCRIPTION_MAX,
		),
		siteName: plainText(meta.get('og:site_name'), SITE_NAME_MAX) ?? host,
		imageUrl: absolute(
			pick('og:image', 'og:image:url', 'twitter:image', 'twitter:image:src'),
			pageUrl,
		),
		iconUrl: absolute(icon ?? appleIcon, pageUrl) ?? absolute('/favicon.ico', pageUrl),
	}
}
