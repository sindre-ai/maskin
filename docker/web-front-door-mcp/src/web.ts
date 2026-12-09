/**
 * The three calls: search, read, extract. Every answer says where it came from and when it was
 * fetched. A block is reported as blocked with its reason, never worked around.
 */

import type { Config } from './config.js'
import { decodeBody, htmlToText, isPdf, looksLikeChallenge, pdfToText } from './content.js'
import { buildCrawlRequest, parseCrawlResponse } from './crawl4ai.js'
import type { Outcome } from './events.js'
import { bestExcerpts } from './excerpts.js'
import { type FieldResult, type PageData, extractFields, pageData } from './extract.js'
import { type FetchDeps, guardedFetch } from './fetcher.js'
import { RefusedError, assertPublicUrl } from './guard.js'
import type { Site, SiteLimiter } from './limiter.js'
import { blockedReason, engineReason } from './reasons.js'
import { type Robots, allowAll, denyAll, parseRobots } from './robots.js'
import {
	type SocialFields,
	parseSocial,
	socialScopeProblem,
	socialSite,
	socialWallReason,
} from './social.js'
import { type Template, type TemplateResult, applyTemplate } from './template.js'

export const SEARCH_NOT_AVAILABLE =
	'Search is not available yet: no search server is set up. Use web_read or web_extract on a page address you already have.'

export interface WebDeps {
	config: Config
	fetchDeps: FetchDeps
	limiter: SiteLimiter
	now: () => Date
	/** Used for the search backend and the optional browser reader, both trusted settings. */
	http: typeof fetch
}

export interface Done<T> {
	result: T
	outcome: Outcome
}

interface Loaded {
	kind: 'page' | 'pdf' | 'social' | 'archive'
	url: string
	fetchedOn: string
	site?: Site
	title: string
	text: string
	html: string | null
	social: SocialFields | null
	archive: { snapshot_date: string; snapshot_url: string } | null
	blockedReason: string | null
	/** True when live content was delivered. An archive copy of a blocked page is not live. */
	live: boolean
	/** True when the text and html come from the browser reader. */
	rendered: boolean
}

interface Blocked {
	kind: 'none'
	url: string
	fetchedOn: string
	site?: Site
	blockedReason: string
}

const ROBOTS_TTL_MS = 3_600_000
const ROBOTS_RETRY_MS = 300_000
const ROBOTS_REASON = 'The site asks in its robots.txt not to be read at this address'

const DEFAULT_CHARS = 30_000
const MAX_CHARS = 100_000

const TIME_RANGES = ['day', 'week', 'month', 'year']
const MAX_SITES = 10
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

function parseTimeRange(value: string | undefined): string | undefined {
	if (value === undefined) return undefined
	if (!TIME_RANGES.includes(value)) {
		throw new Error(`time_range must be one of ${TIME_RANGES.join(', ')}`)
	}
	return value
}

/** Plain domain names only, so a site can never carry search operators or a path into the query. */
function parseSites(value: string[] | undefined): string[] {
	if (value === undefined) return []
	if (value.length === 0 || value.length > MAX_SITES) {
		throw new Error(`sites must be a list of 1 to ${MAX_SITES} domain names`)
	}
	const hosts = value.map((raw) => {
		const host = raw
			.trim()
			.toLowerCase()
			.replace(/^www\./, '')
		if (!HOST.test(host)) throw new Error(`sites must be plain domain names, got: ${raw}`)
		return host
	})
	return [...new Set(hosts)]
}

const LANGUAGE = /^[a-z]{2}(?:-[A-Za-z]{2})?$/
/** Danish letters or the register's own name are a safe sign the query is Danish. */
const DANISH_QUERY = /[æøåÆØÅ]|\b(?:cvr|virksomhed(?:er)?|selskab(?:er)?|ejer|kommune)\b/i

function siteQuery(query: string, sites: string[]): string {
	if (sites.length === 0) return query
	const filter = sites.map((s) => `site:${s}`).join(' OR ')
	return `${sites.length > 1 ? `(${filter})` : filter} ${query}`
}

/** A result link must be an absolute http(s) address with a host. Some engines give http:///go/... */
function hasHost(link: unknown): link is string {
	// new URL() reads http:///go/x as host "go", so look at the text first.
	if (typeof link !== 'string' || !/^https?:\/\/[^/?#\s]/i.test(link)) return false
	try {
		const u = new URL(link)
		return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== ''
	} catch {
		return false
	}
}

function inSites(link: string, sites: string[]): boolean {
	let host: string
	try {
		host = new URL(link).hostname.toLowerCase()
	} catch {
		return false
	}
	return sites.some((s) => host === s || host.endsWith(`.${s}`))
}

/** The answer to a read with a question: the best passages, or a plain note that none matched. */
function excerptBody(title: string, text: string, query: string): Record<string, unknown> {
	const excerpts = bestExcerpts(text, query)
	return {
		title,
		query,
		text_length: text.length,
		excerpts,
		...(excerpts.length === 0
			? {
					note: 'No passage on this page matches the query. Try other words, or read the page without a query.',
				}
			: {}),
	}
}

function snapshotIso(stamp: string): string | null {
	const m = stamp.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/)
	return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : null
}

export class WebFrontDoor {
	private readonly robots = new Map<string, { rules: Robots; until: number }>()

	constructor(private readonly deps: WebDeps) {}

	private iso(): string {
		return this.deps.now().toISOString()
	}

	async search(args: {
		query: string
		limit?: number
		time_range?: string
		sites?: string[]
		language?: string
	}): Promise<Done<unknown>> {
		const query = args.query.trim()
		if (!query) throw new Error('query is required')
		const limit = Math.min(Math.max(Math.trunc(args.limit ?? 10), 1), 20)
		const timeRange = parseTimeRange(args.time_range)
		const sites = parseSites(args.sites)
		if (args.language !== undefined && !LANGUAGE.test(args.language)) {
			throw new Error('language must be a code like da or da-DK')
		}
		const language = args.language ?? (DANISH_QUERY.test(query) ? 'da-DK' : undefined)
		if (!this.deps.config.searxngUrl) throw new Error(SEARCH_NOT_AVAILABLE)
		const params = new URLSearchParams({ q: siteQuery(query, sites), format: 'json' })
		if (timeRange) params.set('time_range', timeRange)
		if (language) params.set('language', language)
		const url = `${this.deps.config.searxngUrl}/search?${params}`
		let response: Response
		try {
			response = await this.deps.http(url, {
				headers: { accept: 'application/json' },
				signal: AbortSignal.timeout(20_000),
			})
		} catch {
			throw new Error('The search backend did not answer')
		}
		if (response.status === 403) {
			throw new Error('The search backend refused JSON output. Switch json on in its settings.')
		}
		if (!response.ok) throw new Error(`The search backend answered ${response.status}`)
		const data = (await response.json()) as {
			results?: {
				title?: string
				url?: string
				content?: string
				engine?: string
				engines?: string[]
				publishedDate?: string | null
			}[]
			unresponsive_engines?: [string, string][]
		}
		const fetchedOn = this.iso()
		const returned = data.results ?? []
		const usable = returned.filter((r) => hasHost(r.url))
		const dropped = returned.length - usable.length
		const results = usable
			// Not every engine honours site:, so the sites list is enforced here as well.
			.filter((r) => sites.length === 0 || inSites(r.url as string, sites))
			.slice(0, limit)
			.map((r) => ({
				title: r.title ?? '',
				link: r.url as string,
				snippet: r.content ?? '',
				engine: r.engine ?? r.engines?.join(', ') ?? '',
				fetched_on: fetchedOn,
				// Engines without time range support ignore it, so show the date they gave, if any.
				...(timeRange && r.publishedDate ? { published_on: r.publishedDate } : {}),
			}))
		const unresponsive = (data.unresponsive_engines ?? []).map(([engine, reason]) => ({
			engine,
			reason,
		}))
		// Every engine failed: search is blocked from this server, which the bet watches for.
		const blocked = results.length === 0 && unresponsive.length > 0
		return {
			result: {
				query,
				...(timeRange ? { time_range: timeRange } : {}),
				...(sites.length > 0 ? { sites } : {}),
				...(language ? { language } : {}),
				...(dropped > 0 ? { dropped_broken_links: dropped } : {}),
				fetched_on: fetchedOn,
				count: results.length,
				results,
				...(blocked ? { blocked: true, unresponsive_engines: unresponsive } : {}),
			},
			outcome: {
				call: 'search',
				kind: 'search',
				ok: !blocked,
				blocked,
				...(blocked ? { reason: engineReason(data.unresponsive_engines ?? []) } : {}),
			},
		}
	}

	async read(args: { url: string; max_chars?: number; query?: string }): Promise<Done<unknown>> {
		const loaded = await this.load(args.url)
		const max = Math.min(Math.max(Math.trunc(args.max_chars ?? DEFAULT_CHARS), 1), MAX_CHARS)
		if (loaded.kind === 'none') return this.blockedDone('read', loaded)
		const blocked = loaded.blockedReason !== null
		const base = {
			url: loaded.url,
			fetched_on: loaded.fetchedOn,
			kind: loaded.kind,
			reader: readerOf(loaded.rendered),
			...(blocked ? { blocked: true, blocked_reason: loaded.blockedReason } : {}),
			...(loaded.archive ? { archive: loaded.archive } : {}),
		}
		const query = args.query?.trim()
		const body = loaded.social
			? { site: loaded.site, fields: loaded.social }
			: query
				? excerptBody(loaded.title, loaded.text, query)
				: {
						title: loaded.title,
						text: loaded.text.slice(0, max),
						truncated: loaded.text.length > max,
					}
		return {
			result: { ...base, ...body },
			outcome: {
				call: 'read',
				kind: loaded.kind,
				site: loaded.site,
				ok: loaded.live,
				blocked,
				reader: readerOf(loaded.rendered),
				...(loaded.blockedReason ? { reason: blockedReason(loaded.blockedReason) } : {}),
			},
		}
	}

	async extract(args: {
		url: string
		fields?: string[]
		template?: Template
	}): Promise<Done<unknown>> {
		const wanted = args.fields ?? []
		if (args.template && socialSite(safeUrl(args.url))) {
			throw new RefusedError(
				'A schema cannot be used on LinkedIn or Facebook, their fields are fixed',
			)
		}
		const loaded = await this.load(args.url)
		if (loaded.kind === 'none') return this.blockedDone('extract', loaded)
		const blocked = loaded.blockedReason !== null
		let fields: FieldResult[] = []
		let data: PageData | null = null
		let records: TemplateResult | undefined
		let rendered = loaded.rendered
		if (loaded.social) {
			fields = socialFieldResults(loaded, wanted)
		} else {
			if (wanted.length > 0) {
				fields = extractFields(
					{
						html: loaded.html,
						text: loaded.text,
						sourceUrl: loaded.url,
						fetchedOn: loaded.fetchedOn,
					},
					wanted,
				)
			}
			data = loaded.html ? pageData(loaded.html, loaded.url) : null
			if (args.template) {
				const applied = await this.applyToPage(loaded, args.template)
				records = applied.result
				rendered = rendered || applied.rendered
			}
		}
		return {
			result: {
				url: loaded.url,
				fetched_on: loaded.fetchedOn,
				kind: loaded.kind,
				reader: readerOf(rendered),
				...(blocked ? { blocked: true, blocked_reason: loaded.blockedReason } : {}),
				...(loaded.archive ? { archive: loaded.archive } : {}),
				fields,
				...(records ? { schema_result: records } : {}),
				page_data: data,
			},
			outcome: {
				call: 'extract',
				kind: loaded.kind,
				site: loaded.site,
				ok: loaded.live,
				blocked,
				reader: readerOf(rendered),
				...(loaded.blockedReason ? { reason: blockedReason(loaded.blockedReason) } : {}),
			},
		}
	}

	/**
	 * Applies the schema. A page that came back empty may be built by script, so try the browser
	 * reader once. `rendered` is true only when the browser's page was the one the schema ran on.
	 */
	private async applyToPage(
		loaded: Loaded,
		template: Template,
	): Promise<{ result: TemplateResult; rendered: boolean }> {
		const source = { sourceUrl: loaded.url, fetchedOn: loaded.fetchedOn }
		let result = applyTemplate(loaded.html, template, source)
		let rendered = false
		if (
			result.record_count === 0 &&
			loaded.html &&
			loaded.kind === 'page' &&
			!loaded.rendered &&
			this.deps.config.crawl4aiUrl
		) {
			const page = await this.render(loaded.url)
			if (page?.html) {
				result = applyTemplate(page.html, template, source)
				rendered = true
			}
		}
		return { result, rendered }
	}

	private blockedDone(call: 'read' | 'extract', b: Blocked): Done<unknown> {
		return {
			result: {
				url: b.url,
				fetched_on: b.fetchedOn,
				kind: 'none',
				blocked: true,
				blocked_reason: b.blockedReason,
				...(b.site ? { site: b.site } : {}),
				archive: null,
				...(call === 'extract' ? { fields: [], page_data: null } : {}),
			},
			outcome: {
				call,
				kind: 'none',
				site: b.site,
				ok: false,
				blocked: true,
				reason: blockedReason(b.blockedReason),
			},
		}
	}

	/** Reads one address. Refusals throw; blocks come back as data. */
	private async load(rawUrl: string): Promise<Loaded | Blocked> {
		let parsed: URL
		try {
			parsed = new URL(rawUrl)
		} catch {
			throw new RefusedError('Not a valid web address')
		}
		const site = socialSite(parsed) ?? undefined
		if (site) {
			const problem = socialScopeProblem(site, parsed)
			if (problem) throw new RefusedError(problem)
			const slot = this.deps.limiter.acquire(site)
			if (!slot.ok) {
				return this.fromArchive(
					parsed.toString(),
					site,
					`${slot.reason} (try again in ${slot.retryAfterSeconds} seconds)`,
				)
			}
		}

		if (!site && !(await this.robotsAllow(parsed))) {
			return {
				kind: 'none',
				url: parsed.toString(),
				fetchedOn: this.iso(),
				blockedReason: ROBOTS_REASON,
			}
		}

		// A redirect from another site into LinkedIn or Facebook gets the same scope check and
		// the same rate caps as a direct read, before that address is requested.
		let counted: Site | undefined = site
		const beforeHop = (hop: URL) => {
			const hopSite = socialSite(hop)
			if (!hopSite || hopSite === counted) return
			const problem = socialScopeProblem(hopSite, hop)
			if (problem) throw new RefusedError(problem)
			const slot = this.deps.limiter.acquire(hopSite)
			if (!slot.ok) {
				throw new RedirectCapped(
					hopSite,
					`${slot.reason} (try again in ${slot.retryAfterSeconds} seconds)`,
				)
			}
			counted = hopSite
		}
		let res: Awaited<ReturnType<typeof guardedFetch>>
		try {
			res = await guardedFetch(parsed.toString(), this.deps.fetchDeps, beforeHop)
		} catch (err) {
			if (err instanceof RedirectCapped) {
				return this.fromArchive(parsed.toString(), err.site, err.reason)
			}
			throw err
		}
		const finalSite = socialSite(res.finalUrl) ?? undefined
		const contentType = res.headers['content-type'] ?? ''
		const url = res.finalUrl.toString()
		const fetchedOn = this.iso()

		if (finalSite) {
			const wall = socialWallReason(res.status, res.finalUrl)
			const html = decodeBody(res.body, contentType)
			const fields = wall ? null : parseSocial(finalSite, html)
			if (wall || !fields) {
				this.deps.limiter.markBlocked(finalSite)
				return this.fromArchive(
					parsed.toString(),
					finalSite,
					wall ?? 'The page showed no public profile data (sign-in wall or removed page)',
				)
			}
			return {
				kind: 'social',
				url,
				fetchedOn,
				site: finalSite,
				title: '',
				text: '',
				html: null,
				social: fields,
				archive: null,
				blockedReason: null,
				live: true,
				rendered: false,
			}
		}

		if (
			!finalSite &&
			res.finalUrl.origin !== parsed.origin &&
			!(await this.robotsAllow(res.finalUrl))
		) {
			return {
				kind: 'none',
				url: parsed.toString(),
				fetchedOn: this.iso(),
				blockedReason: ROBOTS_REASON,
			}
		}

		if (res.status === 401 || res.status === 403 || res.status === 429) {
			return this.fromArchive(parsed.toString(), undefined, `The site answered ${res.status}`)
		}
		if (res.status >= 400) throw new Error(`The site answered ${res.status}`)

		const loaded = await this.parseBody(res.body, contentType, url, fetchedOn)
		const shortPage = loaded.text.length < 600
		if (loaded.html && shortPage && looksLikeChallenge(loaded.html)) {
			return this.fromArchive(
				parsed.toString(),
				undefined,
				'The site showed a captcha or challenge page',
			)
		}
		if (loaded.kind === 'page' && shortPage && this.deps.config.crawl4aiUrl) {
			const rendered = await this.render(url)
			if (rendered && rendered.markdown.length > loaded.text.length) {
				loaded.text = rendered.markdown
				loaded.html = rendered.html || loaded.html
				loaded.rendered = true
			}
		}
		return loaded
	}

	private async parseBody(
		body: Uint8Array,
		contentType: string,
		url: string,
		fetchedOn: string,
	): Promise<Loaded> {
		const common = {
			url,
			fetchedOn,
			social: null,
			archive: null,
			blockedReason: null,
			live: true,
			rendered: false,
		}
		if (isPdf(body, contentType)) {
			const pdf = await pdfToText(body)
			return { ...common, kind: 'pdf', title: '', text: pdf.markdown, html: null }
		}
		if (/html|xml/i.test(contentType) || contentType === '') {
			const html = decodeBody(body, contentType)
			const page = htmlToText(html)
			return { ...common, kind: 'page', title: page.title, text: page.markdown, html }
		}
		if (/^text\/|json/i.test(contentType)) {
			return { ...common, kind: 'page', title: '', text: decodeBody(body, contentType), html: null }
		}
		throw new Error(`Cannot read this kind of file (${contentType.split(';')[0]})`)
	}

	/** The public archive copy, labelled with its snapshot date. Never a retry on the site. */
	private async fromArchive(
		original: string,
		site: Site | undefined,
		reason: string,
	): Promise<Loaded | Blocked> {
		const fail: Blocked = {
			kind: 'none',
			url: original,
			fetchedOn: this.iso(),
			site,
			blockedReason: reason,
		}
		try {
			const lookup = await guardedFetch(
				`https://archive.org/wayback/available?url=${encodeURIComponent(original)}`,
				this.deps.fetchDeps,
			)
			const found = JSON.parse(decodeBody(lookup.body, 'application/json')) as {
				archived_snapshots?: {
					closest?: { available?: boolean; url?: string; timestamp?: string; status?: string }
				}
			}
			const snap = found.archived_snapshots?.closest
			const snapshotDate = snap?.timestamp ? snapshotIso(snap.timestamp) : null
			if (!snap?.available || !snap.url || !snapshotDate || snap.status !== '200') return fail
			const snapshotUrl = snap.url.replace(/^http:/, 'https:')
			const copy = await guardedFetch(snapshotUrl, this.deps.fetchDeps)
			if (copy.status >= 400) return fail
			const contentType = copy.headers['content-type'] ?? ''
			const archive = { snapshot_date: snapshotDate, snapshot_url: snapshotUrl }
			if (site) {
				const fields = parseSocial(site, decodeBody(copy.body, contentType))
				if (!fields) return fail
				return {
					kind: 'archive',
					url: original,
					fetchedOn: snapshotDate,
					site,
					title: '',
					text: '',
					html: null,
					social: fields,
					archive,
					blockedReason: reason,
					live: false,
					rendered: false,
				}
			}
			const parsed = await this.parseBody(copy.body, contentType, original, snapshotDate)
			return { ...parsed, kind: 'archive', archive, blockedReason: reason, live: false }
		} catch {
			return fail
		}
	}

	/**
	 * Optional browser reader for script-heavy pages. The address was already checked, but the
	 * browser follows redirects on its own, so everything it says it reached is checked again
	 * and the whole answer is dropped if any of it is internal.
	 */
	private async render(url: string): Promise<{ html: string; markdown: string } | null> {
		const { crawl4aiUrl, crawl4aiToken } = this.deps.config
		try {
			const res = await this.deps.http(`${crawl4aiUrl}/crawl`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					...(crawl4aiToken ? { authorization: `Bearer ${crawl4aiToken}` } : {}),
				},
				body: JSON.stringify(buildCrawlRequest(url)),
				signal: AbortSignal.timeout(60_000),
			})
			if (!res.ok) return null
			const page = parseCrawlResponse(await res.json())
			if (!page) return null
			for (const reached of page.seen) await assertPublicUrl(reached, this.deps.fetchDeps)
			return { html: page.html, markdown: page.markdown }
		} catch {
			return null
		}
	}

	/** robots.txt of the site, kept for an hour. A missing file allows, a server error does not. */
	private async robotsAllow(url: URL): Promise<boolean> {
		const rules = await this.robotsFor(url.origin)
		return rules.allows(`${url.pathname}${url.search}`)
	}

	private async robotsFor(origin: string): Promise<Robots> {
		const now = this.deps.now().getTime()
		const cached = this.robots.get(origin)
		if (cached && cached.until > now) return cached.rules
		let rules: Robots
		let ttl = ROBOTS_TTL_MS
		try {
			const res = await guardedFetch(`${origin}/robots.txt`, this.deps.fetchDeps)
			if (res.status >= 500) {
				rules = denyAll
				ttl = ROBOTS_RETRY_MS
			} else if (res.status >= 400) rules = allowAll
			else rules = parseRobots(decodeBody(res.body, res.headers['content-type'] ?? ''))
		} catch (err) {
			// An address that is refused stays refused, with its own reason.
			if (err instanceof RefusedError) throw err
			rules = denyAll
			ttl = ROBOTS_RETRY_MS
		}
		this.robots.set(origin, { rules, until: now + ttl })
		return rules
	}
}

/** Stops a read when a redirect reaches a social site whose cap is used up. */
class RedirectCapped extends Error {
	constructor(
		readonly site: Site,
		readonly reason: string,
	) {
		super(reason)
	}
}

/** Which reader produced the text: the plain fetch, or the browser reader (Crawl4AI). */
function readerOf(rendered: boolean): 'plain' | 'browser' {
	return rendered ? 'browser' : 'plain'
}

function safeUrl(raw: string): URL {
	try {
		return new URL(raw)
	} catch {
		throw new RefusedError('Not a valid web address')
	}
}

function socialFieldResults(loaded: Loaded, wanted: string[]): FieldResult[] {
	const fields = loaded.social as unknown as Record<string, string | number | null>
	const map: Record<string, string[]> = {
		name: ['name'],
		title: ['headline'],
		headline: ['headline'],
		role: ['headline', 'first_job'],
		job: ['first_job'],
		firstjob: ['first_job'],
		location: ['location'],
		likes: ['likes'],
		followers: ['followers'],
	}
	return wanted.map((field) => {
		const keys = map[field.toLowerCase().replace(/[^a-z]/g, '')] ?? []
		const candidates = keys.flatMap((key) => {
			const value = fields[key]
			return value === null || value === undefined
				? []
				: [
						{
							snippet: String(value),
							source_url: loaded.url,
							fetched_on: loaded.fetchedOn,
							where: `public ${loaded.site} page: ${key}`,
						},
					]
		})
		return {
			field,
			status: candidates.length > 0 ? ('found' as const) : ('missing' as const),
			candidates,
		}
	})
}
