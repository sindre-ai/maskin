/**
 * Field extraction with no model inside. For each named field it collects candidate snippets
 * from structured page data, meta tags and plain text, each with its source and fetch date.
 * The calling agent picks the value. A field with no candidate is reported as missing.
 */

import { parseHTML } from 'linkedom'
import type { Doc } from './dom.js'

export interface Candidate {
	snippet: string
	source_url: string
	fetched_on: string
	where: string
}

export interface FieldResult {
	field: string
	status: 'found' | 'missing'
	candidates: Candidate[]
}

export interface PageData {
	title: string
	description: string
	canonical: string
	language: string
	json_ld_types: string[]
	phone_links: string[]
	email_links: string[]
	contact_links: { text: string; href: string }[]
}

const MAX_CANDIDATES = 8
const MAX_SNIPPET = 240

const ALIASES: Record<string, string[]> = {
	name: ['name', 'legalname', 'alternatename', 'sitename'],
	title: ['jobtitle', 'title', 'headline', 'position'],
	role: ['jobtitle', 'role', 'position'],
	phone: ['telephone', 'phone', 'tel', 'mobile', 'faxnumber'],
	telephone: ['telephone', 'phone', 'tel', 'mobile'],
	email: ['email', 'mail'],
	price: ['price', 'lowprice', 'highprice', 'pricerange'],
	address: ['address', 'streetaddress', 'addresslocality', 'postalcode'],
	description: ['description'],
	url: ['url', 'sameas'],
}

const PHONE_TEXT = /(?:\+|00)?\d[\d\s().-]{6,}\d/g
const EMAIL_TEXT = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g
const PRICE_TEXT =
	/(?:(?:kr\.?|DKK|EUR|USD|GBP|SEK|NOK|€|\$|£)\s?\d[\d.,]*|\d[\d.,]*\s?(?:kr\.?|DKK|EUR|USD|GBP|SEK|NOK|€|\$|£))/gi
const DATE_LIKE = /^(\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})$/
const CONTACT_LINK = /contact|kontakt|about|om-?os|team|people|medarbejder|impressum|support/i

// Words that carry no meaning when a field is written as a phrase ("price per plan").
const STOP_WORDS = new Set([
	'per',
	'of',
	'the',
	'a',
	'an',
	'and',
	'for',
	'in',
	'on',
	'each',
	'by',
	'to',
])
const PRICE_WORDS = new Set(['price', 'pricing', 'cost', 'fee', 'rate'])
const PLAN_WORDS = new Set(['plan', 'tier', 'package', 'edition'])
const NAME_WORDS = new Set(['name', 'title', 'label'])
// Lines that sit near a plan name on a pricing card but are not the name.
const CARD_NOISE =
	/^(save|popular|recommended|most|best|new|monthly|yearly|annual|annually|billed|discount|get|start|per|price|pricing|cost|total|saving|savings)\b/i
const PRICE_LINE =
	/^#{0,6}\s*(?:(?:kr\.?|DKK|EUR|USD|GBP|SEK|NOK|€|\$|£)\s?\d[\d.,]*|\d[\d.,]*\s?(?:kr\.?|DKK|EUR|USD|GBP|SEK|NOK|€|\$|£)|quote on request|contact (?:us|sales)|custom pricing)\s*$/i
const UNIT_LINE = /^(per|\/|a |billed|monthly|yearly|annually|one-time)/i
const CARD_LOOKBACK = 6

function clip(value: string): string {
	return value.replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET)
}

/** Content words of a field written as a phrase, lower case, plural s dropped. */
function contentWords(text: string): string[] {
	const words = text.toLowerCase().match(/\p{L}+/gu) ?? []
	return words
		.filter((w) => !STOP_WORDS.has(w))
		.map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
}

function looksLikePlanName(line: string): boolean {
	const text = line.replace(/^#+\s*/, '').trim()
	if (!text || text.split(/\s+/).length > 4) return false
	if (!/^\p{L}/u.test(text) || /[$€£\[\]()|]/.test(text)) return false
	return !CARD_NOISE.test(text)
}

/**
 * Pricing cards as they come out of the page text: a short plan name, then a few lines later
 * a price line, optionally followed by a unit line ("per seat per month").
 */
function planCards(lines: string[]): { line: number; name: string; price: string; unit: string }[] {
	const cards: { line: number; name: string; price: string; unit: string }[] = []
	let lastPrice = -1
	lines.forEach((raw, i) => {
		if (!raw || !PRICE_LINE.test(raw)) return
		let name = ''
		let seen = 0
		for (let j = i - 1; j > lastPrice && seen < CARD_LOOKBACK; j--) {
			const line = lines[j] ?? ''
			if (!line) continue
			seen++
			if (looksLikePlanName(line)) {
				name = line.replace(/^#+\s*/, '').trim()
				break
			}
		}
		lastPrice = i
		if (!name) return
		const next = lines.slice(i + 1).find((l) => l.length > 0) ?? ''
		cards.push({
			line: i + 1,
			name,
			price: raw.replace(/^#+\s*/, '').trim(),
			unit: UNIT_LINE.test(next) && next.length <= 60 ? next : '',
		})
	})
	return cards
}

function normalise(field: string): string {
	return field.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function flattenJsonLd(doc: Doc): { type: string; key: string; value: string }[] {
	const out: { type: string; key: string; value: string }[] = []
	const walk = (node: unknown, type: string, depth: number) => {
		if (depth > 6) return
		if (Array.isArray(node)) {
			for (const n of node) walk(n, type, depth + 1)
			return
		}
		if (!node || typeof node !== 'object') return
		const obj = node as Record<string, unknown>
		const own = typeof obj['@type'] === 'string' ? (obj['@type'] as string) : type
		for (const [key, value] of Object.entries(obj)) {
			if (key.startsWith('@') && key !== '@graph') continue
			if (typeof value === 'string' || typeof value === 'number') {
				out.push({ type: own, key: normalise(key), value: String(value) })
			} else walk(value, own, depth + 1)
		}
	}
	for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
		try {
			walk(JSON.parse(script.textContent ?? ''), 'item', 0)
		} catch {
			// A broken block is skipped.
		}
	}
	return out
}

function jsonLdTypes(doc: Doc): string[] {
	const types = new Set<string>()
	const walk = (node: unknown, depth: number) => {
		if (depth > 6) return
		if (Array.isArray(node)) {
			for (const n of node) walk(n, depth + 1)
			return
		}
		if (!node || typeof node !== 'object') return
		const obj = node as Record<string, unknown>
		const t = obj['@type']
		for (const one of Array.isArray(t) ? t : [t]) if (typeof one === 'string') types.add(one)
		for (const value of Object.values(obj)) walk(value, depth + 1)
	}
	for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
		try {
			walk(JSON.parse(script.textContent ?? ''), 0)
		} catch {
			// Skipped.
		}
	}
	return [...types].slice(0, 20)
}

function meta(doc: Doc, key: string): string {
	const el =
		doc.querySelector(`meta[property="${key}"]`) ?? doc.querySelector(`meta[name="${key}"]`)
	return (el?.getAttribute('content') ?? '').trim()
}

export function pageData(html: string, baseUrl: string): PageData {
	const { document: doc } = parseHTML(html)
	const links = [...doc.querySelectorAll('a[href]')]
	const abs = (href: string) => {
		try {
			return new URL(href, baseUrl).toString()
		} catch {
			return ''
		}
	}
	const phones = new Set<string>()
	const emails = new Set<string>()
	const contact = new Map<string, string>()
	for (const a of links) {
		const href = (a.getAttribute('href') ?? '').trim()
		if (/^tel:/i.test(href)) phones.add(href.replace(/^tel:/i, '').trim())
		else if (/^mailto:/i.test(href)) {
			emails.add(
				href
					.replace(/^mailto:/i, '')
					.split('?')[0]
					?.trim() ?? '',
			)
		} else if (/^https?:|^\//.test(href) || !/^[a-z]+:/i.test(href)) {
			const text = clip(a.textContent ?? '')
			if (CONTACT_LINK.test(href) || CONTACT_LINK.test(text)) {
				const full = abs(href)
				if (full && !contact.has(full)) contact.set(full, text)
			}
		}
	}
	return {
		title: clip(doc.querySelector('title')?.textContent ?? ''),
		description: clip(meta(doc, 'description') || meta(doc, 'og:description')),
		canonical: abs(doc.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? ''),
		language: doc.documentElement?.getAttribute('lang') ?? '',
		json_ld_types: jsonLdTypes(doc),
		phone_links: [...phones].filter(Boolean).slice(0, 10),
		email_links: [...emails].filter(Boolean).slice(0, 10),
		contact_links: [...contact].slice(0, 10).map(([href, text]) => ({ text, href })),
	}
}

export interface ExtractInput {
	html: string | null
	text: string
	sourceUrl: string
	fetchedOn: string
}

export function extractFields(input: ExtractInput, fields: string[]): FieldResult[] {
	const doc = input.html ? parseHTML(input.html).document : null
	const structured = doc ? flattenJsonLd(doc) : []
	const lines = input.text.split('\n').map((l) => l.trim())
	const links = doc ? [...doc.querySelectorAll('a[href]')] : []

	return fields.map((field) => {
		const key = normalise(field)
		const keys = new Set([key, ...(ALIASES[key] ?? [])])
		const found: Candidate[] = []
		const seen = new Set<string>()
		const add = (snippet: string, where: string) => {
			const clean = clip(snippet)
			if (!clean || seen.has(clean) || found.length >= MAX_CANDIDATES) return
			seen.add(clean)
			found.push({
				snippet: clean,
				source_url: input.sourceUrl,
				fetched_on: input.fetchedOn,
				where,
			})
		}

		for (const item of structured) {
			if (keys.has(item.key)) add(item.value, `structured data: ${item.type}.${item.key}`)
		}
		if (doc) {
			for (const k of keys) {
				for (const el of doc.querySelectorAll(`[itemprop="${k}"]`)) {
					add(el.getAttribute('content') ?? el.textContent ?? '', `microdata: ${k}`)
				}
			}
			if (key === 'name') add(meta(doc, 'og:site_name'), 'meta: og:site_name')
			if (key === 'name' || key === 'title') {
				add(meta(doc, 'og:title'), 'meta: og:title')
				add(doc.querySelector('title')?.textContent ?? '', 'page title')
				add(doc.querySelector('h1')?.textContent ?? '', 'first heading')
			}
			if (key === 'description') add(meta(doc, 'description'), 'meta: description')
		}
		if (key === 'phone' || key === 'telephone') {
			for (const a of links) {
				const href = a.getAttribute('href') ?? ''
				if (/^tel:/i.test(href)) add(href.replace(/^tel:/i, ''), 'tel link')
			}
			for (const m of input.text.match(PHONE_TEXT) ?? []) {
				if (m.replace(/\D/g, '').length >= 8 && !DATE_LIKE.test(m.trim())) add(m, 'page text')
			}
		}
		if (key === 'email') {
			for (const a of links) {
				const href = a.getAttribute('href') ?? ''
				if (/^mailto:/i.test(href))
					add(href.replace(/^mailto:/i, '').split('?')[0] ?? '', 'mailto link')
			}
			for (const m of input.text.match(EMAIL_TEXT) ?? []) add(m, 'page text')
		}
		if (key === 'price') {
			lines.forEach((line, i) => {
				for (const m of line.match(PRICE_TEXT) ?? [])
					add(`${m} (${clip(line).slice(0, 120)})`, `text line ${i + 1}`)
			})
		}
		// Label proximity: a line that names the field, such as "Weight: 2.5 kg".
		const word = field.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		if (word) {
			const label = new RegExp(`(^|[^\\p{L}])${word}([^\\p{L}]|$)`, 'iu')
			lines.forEach((line, i) => {
				if (line.length > 0 && line.length <= 400 && label.test(line))
					add(line, `text line ${i + 1}`)
			})
		}

		// A field written as a phrase ("price per plan", "AI credits") rarely appears word for word.
		// Only when nothing was found above, match on its content words instead.
		if (found.length === 0) fallback(field, lines, add)

		return { field, status: found.length > 0 ? 'found' : 'missing', candidates: found }
	})
}

function fallback(field: string, lines: string[], add: (snippet: string, where: string) => void) {
	const words = contentWords(field)
	if (words.length === 0) return
	const wantsPrice = words.some((w) => PRICE_WORDS.has(w))
	const wantsPlan = words.some((w) => PLAN_WORDS.has(w))
	const wantsName = words.some((w) => NAME_WORDS.has(w))

	if (wantsPlan && (wantsPrice || wantsName)) {
		for (const card of planCards(lines)) {
			if (wantsPrice) {
				add(
					`${card.name}: ${card.price}${card.unit ? ` ${card.unit}` : ''}`,
					`plan card, text line ${card.line}`,
				)
			} else add(card.name, `plan card, text line ${card.line}`)
		}
	}
	if (wantsPrice) {
		lines.forEach((line, i) => {
			for (const m of line.match(PRICE_TEXT) ?? [])
				add(`${m} (${clip(line).slice(0, 120)})`, `text line ${i + 1}`)
		})
	}

	const lineWords = lines.map((line) =>
		line.length > 0 && line.length <= 400 ? new Set(contentWords(line)) : new Set<string>(),
	)
	lineWords.forEach((set, i) => {
		if (words.every((w) => set.has(w))) add(lines[i] ?? '', `text line ${i + 1}`)
	})
	// Last resort for two or more words: the final word alone ("AI credits" finds "credits").
	const head = words[words.length - 1]
	if (words.length > 1 && head && head.length >= 4) {
		lineWords.forEach((set, i) => {
			if (set.has(head)) add(lines[i] ?? '', `text line ${i + 1} (matches "${head}" only)`)
		})
	}
}
