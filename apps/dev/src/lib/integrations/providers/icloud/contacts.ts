import ICAL from 'ical.js'
import { ICloudError } from './client'
import {
	type Collection,
	type DavContext,
	type DavObject,
	discoverCollections,
	isObjectId,
	reportContactById,
	reportContacts,
} from './dav'

/**
 * Read-only contacts calls: search, and read one. Apple does the matching and the answer is capped;
 * nothing downloads an address book. Contact text (names, notes) was typed by the person or
 * whoever shared the card, so it is untrusted.
 */

export const DEFAULT_CONTACT_LIMIT = 10
export const MAX_CONTACT_LIMIT = 25
/** Cards read from one address book before the rest are left out. */
const MAX_CARDS_PER_BOOK = 500
const MAX_VALUES = 20
const MAX_NOTE_CHARS = 2_000

export interface ContactSummary {
	addressbook_id: string
	contact_id: string
	name: string | null
	organization: string | null
	emails: string[]
	phones: string[]
}

export interface ContactDetail extends ContactSummary {
	nickname: string | null
	job_title: string | null
	addresses: string[]
	urls: string[]
	birthday: string | null
	categories: string[]
	note: string | null
	note_truncated: boolean
}

export interface ContactsResult {
	items: ContactSummary[]
	/** True when more contacts matched than the limit or Apple's answer was cut: narrow the search. */
	has_more: boolean
}

function values(card: ICAL.Component, name: string): string[] {
	return card
		.getAllProperties(name)
		.slice(0, MAX_VALUES)
		.map((p) => String(p.getFirstValue() ?? '').trim())
		.filter(Boolean)
}

function one(card: ICAL.Component, name: string): string | null {
	const v = card.getFirstPropertyValue(name)
	const text = Array.isArray(v) ? v.filter(Boolean).join(' ') : String(v ?? '')
	return text.trim() || null
}

function parseCard(data: string): ICAL.Component | null {
	try {
		const card = new ICAL.Component(ICAL.parse(data))
		return card.name === 'vcard' ? card : null
	} catch {
		return null
	}
}

function nameOf(card: ICAL.Component): string | null {
	const formatted = one(card, 'fn')
	if (formatted) return formatted
	// A card with no formatted name: build one from the structured name (family; given; ...).
	const n = card.getFirstPropertyValue('n')
	if (Array.isArray(n)) {
		const [family, given] = n as string[]
		return [given, family].filter(Boolean).join(' ').trim() || null
	}
	return null
}

function summarize(card: ICAL.Component, book: Collection, objectId: string): ContactSummary {
	return {
		addressbook_id: book.id,
		contact_id: objectId,
		name: nameOf(card),
		organization: one(card, 'org'),
		emails: values(card, 'email'),
		phones: values(card, 'tel'),
	}
}

function contains(item: ContactSummary, needle: string): boolean {
	return [item.name ?? '', item.organization ?? '', ...item.emails, ...item.phones]
		.join('\n')
		.toLowerCase()
		.includes(needle)
}

/** Contacts whose name, organisation, email or phone contains the text, by name. */
export async function searchContacts(
	ctx: DavContext,
	input: { text: string; limit?: number },
): Promise<ContactsResult> {
	const text = input.text.trim()
	if (!text) throw new ICloudError('INVALID_INPUT', 'Say what to search for.')
	const limit = Math.min(
		Math.max(Math.trunc(input.limit ?? DEFAULT_CONTACT_LIMIT), 1),
		MAX_CONTACT_LIMIT,
	)
	const needle = text.toLowerCase()
	const books = await discoverCollections(ctx, 'addressbook')

	const found: ContactSummary[] = []
	let cut = false
	let failed = 0
	const state: { rejected: ICloudError | null } = { rejected: null }
	await Promise.all(
		books.map(async (book) => {
			let objects: DavObject[]
			try {
				objects = await reportContacts(ctx, book, text)
			} catch (err) {
				if (err instanceof ICloudError && err.code === 'AUTH_REJECTED') state.rejected = err
				failed += 1
				return
			}
			if (objects.length > MAX_CARDS_PER_BOOK) cut = true
			for (const object of objects.slice(0, MAX_CARDS_PER_BOOK)) {
				const card = parseCard(object.data)
				if (!card) continue
				const item = summarize(card, book, object.id)
				// Checked here as well, so a server that ignored the filter cannot flood the answer.
				if (contains(item, needle)) found.push(item)
			}
		}),
	)
	if (state.rejected) throw state.rejected
	if (books.length > 0 && failed === books.length) {
		throw new ICloudError('NOT_REACHABLE', 'Apple contacts could not be reached.')
	}

	found.sort((a, b) =>
		(a.name ?? '￿').localeCompare(b.name ?? '￿', undefined, {
			sensitivity: 'base',
			numeric: true,
		}),
	)
	return { items: found.slice(0, limit), has_more: found.length > limit || cut }
}

/** One contact with everything a card holds except the photo. */
export async function getContact(
	ctx: DavContext,
	addressbookId: string,
	contactId: string,
): Promise<ContactDetail> {
	if (!isObjectId(contactId)) {
		throw new ICloudError(
			'INVALID_INPUT',
			'That is not a contact id. Use the addressbook_id and contact_id from a search.',
		)
	}
	// The id must be one of this account's own address books. It is never used as an address.
	const books = await discoverCollections(ctx, 'addressbook')
	const book = books.find((b) => b.id === addressbookId)
	if (!book) {
		throw new ICloudError(
			'NOT_FOUND',
			'There is no address book with that id. Use the addressbook_id from a search.',
		)
	}
	const object = await reportContactById(ctx, book, contactId)
	const card = object ? parseCard(object.data) : null
	if (!object || !card) {
		throw new ICloudError('NOT_FOUND', 'There is no contact with that id in that address book.')
	}
	const note = (one(card, 'note') ?? '').slice(0, MAX_NOTE_CHARS)
	const noteFull = one(card, 'note') ?? ''
	return {
		...summarize(card, book, object.id),
		nickname: one(card, 'nickname'),
		job_title: one(card, 'title'),
		addresses: card
			.getAllProperties('adr')
			.slice(0, MAX_VALUES)
			.map((p) => {
				const v = p.getFirstValue()
				return (Array.isArray(v) ? v : [v]).filter(Boolean).join(', ')
			})
			.filter(Boolean),
		urls: values(card, 'url'),
		birthday: one(card, 'bday'),
		categories: card
			.getAllProperties('categories')
			.flatMap((p) => p.getValues())
			.map((v) => String(v).trim())
			.filter(Boolean)
			.slice(0, MAX_VALUES),
		note: note || null,
		note_truncated: noteFull.length > MAX_NOTE_CHARS,
	}
}
