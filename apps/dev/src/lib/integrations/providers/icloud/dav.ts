import { ICLOUD_CALDAV_URL, ICLOUD_CARDDAV_URL, ICloudError } from './client'
import type { ICloudCredentials } from './credentials'

/**
 * Read-only calendar and contacts calls over CalDAV and CardDAV. Two HTTP methods exist in this
 * file, PROPFIND and REPORT, and both only ask questions: nothing here issues a PUT, DELETE, POST,
 * MKCOL, PROPPATCH, MOVE or COPY, and no body it builds changes anything on Apple's side.
 *
 * The login is sent only to https addresses on icloud.com. Apple answers with the address of the
 * server that holds a person's data (for example p12-caldav.icloud.com), so addresses from Apple's
 * replies are followed, but only after they pass the same check. A reply that points anywhere else
 * is treated as "Apple could not be reached", never followed.
 */

const TIMEOUT_MS = 15_000
const MAX_RESPONSE_CHARS = 5 * 1024 * 1024
const MAX_REDIRECTS = 3
/** Most collections (calendars or address books) one call will look into. */
export const MAX_COLLECTIONS = 20

const NS_DAV = 'DAV:'
const NS_CALDAV = 'urn:ietf:params:xml:ns:caldav'
const NS_CARDDAV = 'urn:ietf:params:xml:ns:carddav'

export type DavFetch = typeof fetch

/** https on icloud.com or a subdomain, with no login written into the address. */
export function isAppleDavUrl(url: URL): boolean {
	return (
		url.protocol === 'https:' &&
		!url.username &&
		!url.password &&
		(url.hostname === 'icloud.com' || url.hostname.endsWith('.icloud.com'))
	)
}

function checkedUrl(raw: string, base?: string): URL {
	let url: URL
	try {
		url = new URL(raw, base)
	} catch {
		throw new ICloudError('NOT_REACHABLE', 'Apple answered with an address that cannot be used.')
	}
	if (!isAppleDavUrl(url)) {
		throw new ICloudError('NOT_REACHABLE', 'Apple answered with an address that cannot be used.')
	}
	return url
}

// ---------------------------------------------------------------------------------------------
// XML. Apple's replies are machine-written multistatus documents. These helpers read them without
// caring which prefix (d:, D:, c:, card:) a server uses for a namespace.
// ---------------------------------------------------------------------------------------------

const XML_ENTITIES: Record<string, string> = {
	'&lt;': '<',
	'&gt;': '>',
	'&amp;': '&',
	'&quot;': '"',
	'&apos;': "'",
}

function decodeEntities(s: string): string {
	return s
		.replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => safeCodePoint(Number.parseInt(h, 16)))
		.replace(/&#(\d+);/g, (_, d: string) => safeCodePoint(Number.parseInt(d, 10)))
		.replace(/&(?:lt|gt|amp|quot|apos);/g, (m) => XML_ENTITIES[m] ?? m)
}

function safeCodePoint(n: number): string {
	try {
		return String.fromCodePoint(n)
	} catch {
		return ''
	}
}

/** The text inside an element: CDATA as written, other text with entities decoded, tags dropped. */
export function textOf(inner: string): string {
	let out = ''
	const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<[^>]*>|([^<]+)/g
	for (const m of inner.matchAll(re)) {
		if (m[1] !== undefined) out += m[1]
		else if (m[2] !== undefined) out += decodeEntities(m[2])
	}
	return out
}

/** The inside of every non-empty element with this local name, in document order. */
export function elements(xml: string, local: string): string[] {
	const re = new RegExp(
		`<(?:[A-Za-z0-9_-]+:)?${local}(?:\\s[^>]*?)?(?<!/)>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?${local}\\s*>`,
		'g',
	)
	return [...xml.matchAll(re)].map((m) => m[1] ?? '')
}

/** True when an element (empty or not) with this local name appears. */
export function hasElement(xml: string, local: string): boolean {
	return new RegExp(`<(?:[A-Za-z0-9_-]+:)?${local}(?:\\s[^>]*?)?/?>`).test(xml)
}

export interface DavResponse {
	href: string
	/** The properties Apple said it has (status 200), as raw XML. */
	props: string
}

/** The responses of a multistatus document, each with its href and its found properties. */
export function parseMultistatus(xml: string): DavResponse[] {
	const out: DavResponse[] = []
	for (const block of elements(xml, 'response')) {
		const href = elements(block, 'href')[0]
		if (href === undefined) continue
		const found = elements(block, 'propstat')
			.filter((ps) => /\b200\b/.test(textOf(elements(ps, 'status')[0] ?? '')))
			.map((ps) => elements(ps, 'prop')[0] ?? '')
			.join('')
		out.push({ href: textOf(href).trim(), props: found })
	}
	return out
}

// ---------------------------------------------------------------------------------------------
// Requests.
// ---------------------------------------------------------------------------------------------

export type DavMethod = 'PROPFIND' | 'REPORT'

export interface DavContext {
	credentials: ICloudCredentials
	fetchImpl?: DavFetch
}

function basicAuth(c: ICloudCredentials): string {
	return `Basic ${Buffer.from(`${c.apple_id}:${c.app_password}`).toString('base64')}`
}

/**
 * One question to Apple. 401 and 403 are Apple refusing the login (the caller says "reconnect");
 * anything else that is not a clean multistatus is "could not be reached", which never says
 * anything about the login.
 */
export async function davRequest(
	ctx: DavContext,
	method: DavMethod,
	url: string,
	body: string,
	depth: '0' | '1',
): Promise<{ url: URL; xml: string }> {
	const fetchImpl = ctx.fetchImpl ?? fetch
	let target = checkedUrl(url)
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		let res: Response
		try {
			res = await fetchImpl(target.href, {
				method,
				headers: {
					Authorization: basicAuth(ctx.credentials),
					Depth: depth,
					'Content-Type': 'application/xml; charset=utf-8',
				},
				body,
				redirect: 'manual',
				signal: AbortSignal.timeout(TIMEOUT_MS),
			})
		} catch {
			throw new ICloudError('NOT_REACHABLE', 'Apple could not be reached.')
		}
		if (res.status === 401 || res.status === 403) {
			throw new ICloudError(
				'AUTH_REJECTED',
				'Apple did not accept the Apple ID and app password. Ask a person to reconnect iCloud.',
			)
		}
		if (res.status >= 301 && res.status <= 308 && res.status !== 304) {
			const location = res.headers.get('location')
			if (!location) throw new ICloudError('NOT_REACHABLE', 'Apple could not be reached.')
			target = checkedUrl(location, target.href)
			continue
		}
		if (res.status === 404) throw new ICloudError('NOT_FOUND', 'Apple has nothing at that place.')
		if (res.status !== 207 && res.status !== 200) {
			throw new ICloudError('NOT_REACHABLE', 'Apple could not be reached.')
		}
		let xml: string
		try {
			xml = await res.text()
		} catch {
			throw new ICloudError('NOT_REACHABLE', 'Apple could not be reached.')
		}
		if (xml.length > MAX_RESPONSE_CHARS) {
			throw new ICloudError(
				'NOT_REACHABLE',
				'Apple answered with more than one call can handle. Narrow the request.',
			)
		}
		return { url: target, xml }
	}
	throw new ICloudError('NOT_REACHABLE', 'Apple could not be reached.')
}

const propfind = (props: string, extraNs = '') =>
	`<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="${NS_DAV}"${extraNs}><d:prop>${props}</d:prop></d:propfind>`

export interface Collection {
	/** The collection's path on Apple's server. The only id an agent is given for it. */
	id: string
	name: string
	url: string
}

export type CollectionKind = 'calendar' | 'addressbook'

function hrefOf(xml: string): string | null {
	const h = elements(xml, 'href')[0]
	const text = h === undefined ? '' : textOf(h).trim()
	return text || null
}

/**
 * Find a person's calendars or address books: root -> principal -> home set -> collections.
 * Three questions, then one listing. Only collections that hold events (or contacts) come back,
 * so a reminders list, an inbox or an outbox is skipped.
 */
export async function discoverCollections(
	ctx: DavContext,
	kind: CollectionKind,
): Promise<Collection[]> {
	const root = kind === 'calendar' ? ICLOUD_CALDAV_URL : ICLOUD_CARDDAV_URL
	const homeProp =
		kind === 'calendar'
			? `<c:calendar-home-set xmlns:c="${NS_CALDAV}"/>`
			: `<c:addressbook-home-set xmlns:c="${NS_CARDDAV}"/>`
	const homeTag = kind === 'calendar' ? 'calendar-home-set' : 'addressbook-home-set'

	const rootReply = await davRequest(
		ctx,
		'PROPFIND',
		root,
		propfind('<d:current-user-principal/>'),
		'0',
	)
	const principalHref = hrefOf(
		elements(
			parseMultistatus(rootReply.xml)
				.map((r) => r.props)
				.join(''),
			'current-user-principal',
		)[0] ?? '',
	)
	if (!principalHref) {
		throw new ICloudError('NOT_REACHABLE', 'Apple did not say where this account keeps its data.')
	}
	const principalUrl = checkedUrl(principalHref, rootReply.url.href)

	const principalReply = await davRequest(
		ctx,
		'PROPFIND',
		principalUrl.href,
		propfind(homeProp),
		'0',
	)
	const homeHref = hrefOf(
		elements(
			parseMultistatus(principalReply.xml)
				.map((r) => r.props)
				.join(''),
			homeTag,
		)[0] ?? '',
	)
	if (!homeHref) {
		throw new ICloudError('NOT_REACHABLE', 'Apple did not say where this account keeps its data.')
	}
	const homeUrl = checkedUrl(homeHref, principalReply.url.href)

	const listing = await davRequest(
		ctx,
		'PROPFIND',
		homeUrl.href,
		propfind(
			`<d:displayname/><d:resourcetype/>${
				kind === 'calendar' ? `<c:supported-calendar-component-set xmlns:c="${NS_CALDAV}"/>` : ''
			}`,
		),
		'1',
	)
	const collections: Collection[] = []
	for (const r of parseMultistatus(listing.xml)) {
		const resourceType = elements(r.props, 'resourcetype')[0] ?? ''
		if (!hasElement(resourceType, kind)) continue
		if (kind === 'calendar') {
			// A set of components that does not include events is a list of reminders or tasks.
			const components = elements(r.props, 'supported-calendar-component-set')[0]
			if (components !== undefined && !/name="VEVENT"/i.test(components)) continue
		}
		let url: URL
		try {
			url = checkedUrl(r.href, listing.url.href)
		} catch {
			continue
		}
		collections.push({
			id: url.pathname,
			name: textOf(elements(r.props, 'displayname')[0] ?? '').trim() || '(no name)',
			url: url.href,
		})
	}
	collections.sort((a, b) =>
		a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }),
	)
	return collections.slice(0, MAX_COLLECTIONS)
}

export interface DavObject {
	/** The file name of the object inside its collection, for example ABC.ics. */
	id: string
	data: string
}

const OBJECT_ID_RE = /^[A-Za-z0-9._@%+=~-]{1,200}\.(?:ics|vcf)$/

/** True for a bare file name an agent may pass back, never a path or an address. */
export function isObjectId(value: string): boolean {
	return OBJECT_ID_RE.test(value)
}

function objectsOf(xml: string, dataTag: 'calendar-data' | 'address-data'): DavObject[] {
	const out: DavObject[] = []
	for (const r of parseMultistatus(xml)) {
		const raw = elements(r.props, dataTag)[0]
		if (raw === undefined) continue
		const data = textOf(raw).trim()
		if (!data) continue
		const last = r.href.split('/').filter(Boolean).pop() ?? ''
		out.push({ id: decodeURIComponentSafe(last), data })
	}
	return out
}

function decodeURIComponentSafe(s: string): string {
	try {
		return decodeURIComponent(s)
	} catch {
		return s
	}
}

const REPORT_NS = ` xmlns:c="${NS_CALDAV}"`

/** "20261224T000000Z", the one time format a CalDAV time range takes. */
export function davTime(d: Date): string {
	return d
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d{3}/, '')
}

/**
 * Events that fall in a window, as Apple expands them: a repeating event comes back as one entry
 * per occurrence in the window, with times in UTC.
 */
export async function reportEvents(
	ctx: DavContext,
	collection: Collection,
	start: Date,
	end: Date,
): Promise<DavObject[]> {
	const range = `start="${davTime(start)}" end="${davTime(end)}"`
	const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="${NS_DAV}"${REPORT_NS}><d:prop><d:getetag/><c:calendar-data><c:expand ${range}/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range ${range}/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`
	const reply = await davRequest(ctx, 'REPORT', collection.url, body, '1')
	return objectsOf(reply.xml, 'calendar-data')
}

/** One event as stored, not expanded, so the repeat rule and every detail are there. */
export async function reportEventById(
	ctx: DavContext,
	collection: Collection,
	objectId: string,
): Promise<DavObject | null> {
	if (!isObjectId(objectId)) return null
	const href = `${collection.id.replace(/\/?$/, '/')}${encodeURIComponent(objectId)}`
	const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-multiget xmlns:d="${NS_DAV}"${REPORT_NS}><d:prop><d:getetag/><c:calendar-data/></d:prop><d:href>${xmlEscape(href)}</d:href></c:calendar-multiget>`
	const reply = await davRequest(ctx, 'REPORT', collection.url, body, '1')
	return objectsOf(reply.xml, 'calendar-data')[0] ?? null
}

const CARD_NS = ` xmlns:card="${NS_CARDDAV}"`
/** The vCard fields a search or a read asks Apple for. No photo, so a card stays small. */
const SEARCH_CARD_PROPS = ['UID', 'FN', 'N', 'ORG', 'EMAIL', 'TEL']
const FULL_CARD_PROPS = [
	'VERSION',
	'UID',
	'FN',
	'N',
	'NICKNAME',
	'ORG',
	'TITLE',
	'EMAIL',
	'TEL',
	'ADR',
	'URL',
	'BDAY',
	'NOTE',
	'CATEGORIES',
]

const addressData = (props: string[]) =>
	`<card:address-data>${props.map((p) => `<card:prop name="${p}"/>`).join('')}</card:address-data>`

export function xmlEscape(s: string): string {
	return s
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;')
}

/**
 * Contacts whose name, email, phone or organisation contains the text. Apple does the matching;
 * the caller still checks every card it gets back, so a server that ignores the filter cannot
 * make a search return everything.
 */
export async function reportContacts(
	ctx: DavContext,
	book: Collection,
	text: string,
): Promise<DavObject[]> {
	const match = (prop: string) =>
		`<card:prop-filter name="${prop}"><card:text-match collation="i;unicode-casemap" match-type="contains">${xmlEscape(text)}</card:text-match></card:prop-filter>`
	const body = `<?xml version="1.0" encoding="utf-8"?><card:addressbook-query xmlns:d="${NS_DAV}"${CARD_NS}><d:prop><d:getetag/>${addressData(SEARCH_CARD_PROPS)}</d:prop><card:filter test="anyof">${['FN', 'EMAIL', 'TEL', 'ORG'].map(match).join('')}</card:filter></card:addressbook-query>`
	const reply = await davRequest(ctx, 'REPORT', book.url, body, '1')
	return objectsOf(reply.xml, 'address-data')
}

export async function reportContactById(
	ctx: DavContext,
	book: Collection,
	objectId: string,
): Promise<DavObject | null> {
	if (!isObjectId(objectId)) return null
	const href = `${book.id.replace(/\/?$/, '/')}${encodeURIComponent(objectId)}`
	const body = `<?xml version="1.0" encoding="utf-8"?><card:addressbook-multiget xmlns:d="${NS_DAV}"${CARD_NS}><d:prop><d:getetag/>${addressData(FULL_CARD_PROPS)}</d:prop><d:href>${xmlEscape(href)}</d:href></card:addressbook-multiget>`
	const reply = await davRequest(ctx, 'REPORT', book.url, body, '1')
	return objectsOf(reply.xml, 'address-data')[0] ?? null
}
