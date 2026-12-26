/**
 * The three calls: search, read, extract. Every answer says where it came from and when it was
 * fetched. A block is reported as blocked with its reason, never worked around.
 */

import type { Config } from './config.js'
import { CONTACT_GAP_LINKS, contactGap, contactSection } from './contacts.js'
import { decodeBody, htmlToText, isPdf, looksLikeChallenge, pdfToText } from './content.js'
import { buildCrawlRequest, parseCrawlResponse } from './crawl4ai.js'
import type { Outcome } from './events.js'
import { bestExcerpts } from './excerpts.js'
import { type FieldResult, type PageData, extractFields, pageData } from './extract.js'
import { type FetchDeps, type RetryPlan, guardedFetch } from './fetcher.js'
import { RefusedError, assertPublicUrl } from './guard.js'
import type { Site, SiteLimiter } from './limiter.js'
import {
	CallBudget,
	HostGate,
	READ_BUSY,
	ReadHistory,
	SearchGate,
	SearchMemory,
	type Sleep,
	realSleep,
	retryAfterMs,
} from './pacing.js'
import { ReasonError, blockedReason, engineReason, isRefusal } from './reasons.js'
import { type Robots, allowAll, parseRobots } from './robots.js'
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
	/** The pause before a retry. Tests pass one that does not wait. */
	sleep?: Sleep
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
/** A robots.txt that did not answer is tried again after this long, not at every read. */
const ROBOTS_RETRY_MS = 60_000
const ROBOTS_REASON = 'The site asks in its robots.txt not to be read at this address'

/** One attempt on the search server waits this long, so there is time left for one retry. */
const SEARCH_ATTEMPT_MS = 12_000
/** A retry needs at least this much of the call's time left after its pause. */
const MIN_RETRY_MS = 2_000
const TOO_SLOW = 'The search took too long. Try again in a moment.'

/** A read waits no longer than the rest of its time minus this share, which the read itself needs. */
const PACING_RESERVE_SHARE = 0.3
/** How long an address counts as already read, for the repeat flag on the event. */
const READ_REPEAT_WINDOW_MS = 10 * 60_000
/** Most addresses the repeat count keeps. The one read longest ago goes first. */
const READ_REPEAT_MAX = 1000
/** Most sites with a read gate at once. Idle gates are forgotten beyond this. */
const READ_GATES_MAX = 500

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

/**
 * Bing and Yahoo return nothing at all for a language with a region such as da-DK, while da
 * works. So only the bare language goes to the search server.
 */
function bareLanguage(value: string | undefined): string | undefined {
	return value?.slice(0, 2).toLowerCase()
}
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

/** One key per address, whatever its fragment or letter case. Used only to count repeats. */
function addressKey(raw: string): string {
	try {
		const url = new URL(raw)
		url.hash = ''
		return url.toString()
	} catch {
		return raw.trim()
	}
}

export class WebFrontDoor {
	private readonly robots = new Map<string, { rules: Robots; until: number }>()
	private readonly robotsRunning = new Map<string, Promise<Robots>>()
	private readonly robotsFailed = new Map<string, number>()
	private readonly gate: SearchGate
	private readonly readGate: HostGate
	private readonly repeats: ReadHistory
	private readonly memory: SearchMemory<Done<unknown>>
	private readonly searching = new Map<string, Promise<Done<unknown>>>()
	private readonly sleep: Sleep

	constructor(private readonly deps: WebDeps) {
		const { config } = deps
		this.gate = new SearchGate({
			inFlight: config.searchInFlight,
			gapMs: config.searchGapMs,
			queueMax: config.searchQueueMax,
		})
		// Real time, like the search gate: a gap and a wait are really waited, whatever the clock
		// a test hands in.
		this.readGate = new HostGate(
			{ inFlight: 1, gapMs: config.readGapMs, queueMax: config.readQueueMax },
			READ_GATES_MAX,
			Date.now,
			READ_BUSY,
		)
		this.repeats = new ReadHistory(READ_REPEAT_WINDOW_MS, READ_REPEAT_MAX, () =>
			deps.now().getTime(),
		)
		this.memory = new SearchMemory(config.searchMemoryMs, config.searchMemoryMax)
		this.sleep = deps.sleep ?? realSleep
	}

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
		const language = bareLanguage(args.language ?? (DANISH_QUERY.test(query) ? 'da' : undefined))
		if (!this.deps.config.searxngUrl) throw new Error(SEARCH_NOT_AVAILABLE)
		const budget = new CallBudget(this.deps.config.callBudgetMs)
		const params = new URLSearchParams({ q: siteQuery(query, sites), format: 'json' })
		if (timeRange) params.set('time_range', timeRange)
		if (language) params.set('language', language)
		const request: SearchRequest = {
			url: `${this.deps.config.searxngUrl}/search?${params}`,
			key: JSON.stringify([params.get('q')?.toLowerCase(), timeRange, language, limit]),
			query,
			limit,
			timeRange,
			sites,
			language,
			budget,
		}

		// A repeat of a recent search comes from memory, with the fetched-on date it had.
		const remembered = this.memory.get(request.key, this.deps.now().getTime())
		if (remembered) {
			return {
				result: { ...(structuredClone(remembered.result) as object), from_memory: true },
				outcome: { ...remembered.outcome, cached: true },
			}
		}
		// The same search already on its way is not sent twice: both callers get one answer.
		let running = this.searching.get(request.key)
		if (!running) {
			running = this.runSearch(request)
			const started = running
			const clear = () => {
				if (this.searching.get(request.key) === started) this.searching.delete(request.key)
			}
			started.then(clear, clear)
			this.searching.set(request.key, started)
		}
		const done = await within(running, budget.remaining())
		return { result: structuredClone(done.result), outcome: done.outcome }
	}

	/** Waits for a turn, asks the search server, and keeps a good answer for a while. */
	private async runSearch(request: SearchRequest): Promise<Done<unknown>> {
		const reserve = Math.floor(this.deps.config.callBudgetMs * 0.3)
		const release = await this.gate.acquire(request.budget.remaining() - reserve)
		try {
			const done = await this.askSearchServer(request)
			if (isCacheable(done, request)) {
				this.memory.set(request.key, structuredClone(done), this.deps.now().getTime())
			}
			return done
		} finally {
			release()
		}
	}

	/** One pause and one more attempt, if this call has not used its retry and has the time. */
	private async pauseForRetry(
		budget: CallBudget,
		used: boolean,
		serverWaitMs?: number,
	): Promise<boolean> {
		const { retryWaitMs, retryMaxWaitMs } = this.deps.config
		const wait = serverWaitMs ?? retryWaitMs
		if (used || wait > retryMaxWaitMs || budget.remaining() < wait + MIN_RETRY_MS) return false
		await this.sleep(wait)
		return true
	}

	private async askSearchServer(request: SearchRequest): Promise<Done<unknown>> {
		const { budget } = request
		let retried = false
		for (;;) {
			const left = budget.remaining()
			if (left < 500) throw new ReasonError(TOO_SLOW, 'timeout')
			let response: Response
			try {
				response = await this.deps.http(request.url, {
					headers: { accept: 'application/json' },
					signal: AbortSignal.timeout(Math.min(left, SEARCH_ATTEMPT_MS)),
				})
			} catch (err) {
				const slow =
					err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
				if (slow && (await this.pauseForRetry(budget, retried))) {
					retried = true
					continue
				}
				throw slow
					? new ReasonError('The search backend did not answer', 'timeout')
					: new ReasonError('The search backend could not be reached', 'backend_down')
			}
			if (response.status === 403) {
				throw new Error('The search backend refused JSON output. Switch json on in its settings.')
			}
			if (response.status === 429 || response.status === 503) {
				const wait = retryAfterMs(response.headers.get('retry-after') ?? undefined)
				if (await this.pauseForRetry(budget, retried, wait)) {
					retried = true
					continue
				}
				throw new ReasonError(
					`The search backend answered ${response.status}`,
					response.status === 429 ? 'rate_limit' : 'backend_down',
				)
			}
			if (!response.ok) throw new Error(`The search backend answered ${response.status}`)
			let data: SearchData
			try {
				data = (await response.json()) as SearchData
			} catch {
				throw new ReasonError(
					'The search backend gave an answer that cannot be read',
					'backend_down',
				)
			}
			const answer = this.shapeSearch(request, data)
			// Every engine ran out of time: that is a timeout, worth one more try if there is time.
			if (answer.timedOut && (await this.pauseForRetry(budget, retried))) {
				retried = true
				continue
			}
			return answer.done
		}
	}

	private shapeSearch(
		request: SearchRequest,
		data: SearchData,
	): { done: Done<unknown>; timedOut: boolean } {
		const { sites, timeRange, language, limit, query } = request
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
		const unresponsive = data.unresponsive_engines ?? []
		const engines = unresponsive.map((e) => ({
			engine: e[0],
			reason: engineReason([e]),
			detail: e[1],
		}))
		const why = unresponsive.length > 0 ? engineReason(unresponsive) : undefined
		// Nothing came back and an engine said so: blocked only if one of them refused us.
		const failed = results.length === 0 && why !== undefined
		const blocked = failed && why !== undefined && isRefusal(why)
		const note = !failed
			? undefined
			: blocked
				? undefined
				: why === 'timeout'
					? 'No search engine answered in time. This is a timeout, not a block. Try again in a minute.'
					: 'The search engines failed to answer. This is not a block. Try again in a minute.'
		return {
			timedOut: failed && !blocked && why === 'timeout',
			done: {
				result: {
					query,
					...(timeRange ? { time_range: timeRange } : {}),
					...(sites.length > 0 ? { sites } : {}),
					...(language ? { language } : {}),
					...(dropped > 0 ? { dropped_broken_links: dropped } : {}),
					fetched_on: fetchedOn,
					count: results.length,
					results,
					...(blocked ? { blocked: true } : {}),
					...(failed ? { reason: why, ...(note ? { failed: true, note } : {}) } : {}),
					...(engines.length > 0
						? { unresponsive_engines: engines, ...(failed ? {} : { partial: true }) }
						: {}),
				},
				outcome: {
					call: 'search',
					kind: 'search',
					ok: !failed,
					blocked,
					...(failed ? { reason: why } : {}),
					...(why ? { enginesFailed: unresponsive.length, engineReason: why } : {}),
				},
			},
		}
	}

	async read(args: { url: string; max_chars?: number; query?: string }): Promise<Done<unknown>> {
		const repeat = this.noteRead(args.url)
		const loaded = await this.load(args.url)
		const max = Math.min(Math.max(Math.trunc(args.max_chars ?? DEFAULT_CHARS), 1), MAX_CHARS)
		if (loaded.kind === 'none') return this.blockedDone('read', loaded, repeat)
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
		// Contact links the article reader left out (hidden or script-built blocks) are listed
		// after the text, each with the block around it. They are added after the character cap,
		// so a long page cannot push them out.
		const contacts =
			loaded.kind === 'page' && loaded.html ? contactSection(loaded.text, loaded.html) : ''
		const body = loaded.social
			? { site: loaded.site, fields: loaded.social }
			: query
				? excerptBody(loaded.title, loaded.text + contacts, query)
				: {
						title: loaded.title,
						text: loaded.text.slice(0, max) + contacts,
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
				repeat,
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
		const repeat = this.noteRead(args.url)
		const loaded = await this.load(args.url)
		if (loaded.kind === 'none') return this.blockedDone('extract', loaded, repeat)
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
				repeat,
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

	private blockedDone(call: 'read' | 'extract', b: Blocked, repeat: boolean): Done<unknown> {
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
				repeat,
			},
		}
	}

	/** Records the read and says whether this address was already read in the last 10 minutes. */
	private noteRead(rawUrl: string): boolean {
		return this.repeats.note(addressKey(rawUrl))
	}

	/**
	 * Reads one address. Refusals throw; blocks come back as data. Reads of one site take turns,
	 * so several agents reading one site cannot trip its own cap, and a read that would wait
	 * past its time limit is answered busy at once.
	 */
	private async load(rawUrl: string): Promise<Loaded | Blocked> {
		const budget = new CallBudget(this.deps.config.callBudgetMs)
		let parsed: URL
		try {
			parsed = new URL(rawUrl)
		} catch {
			throw new RefusedError('Not a valid web address')
		}
		const reserve = Math.floor(this.deps.config.callBudgetMs * PACING_RESERVE_SHARE)
		const release = await this.readGate.acquire(parsed.hostname, budget.remaining() - reserve)
		try {
			return await this.loadPage(parsed, budget)
		} finally {
			release()
		}
	}

	/** The read itself, with this site's turn already taken. */
	private async loadPage(parsed: URL, budget: CallBudget): Promise<Loaded | Blocked> {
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

		if (!site && !(await this.robotsAllow(parsed, budget))) {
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
			res = await guardedFetch(
				parsed.toString(),
				this.deps.fetchDeps,
				beforeHop,
				this.retryPlan(budget),
			)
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
			!(await this.robotsAllow(res.finalUrl, budget))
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
		if (loaded.html && looksLikeChallenge(loaded.html, loaded.text)) {
			return this.fromArchive(
				parsed.toString(),
				undefined,
				'The site showed a captcha or challenge page',
			)
		}
		// A thin read, or one that leaves out mailto and tel links the markup holds, is tried again
		// with the browser reader when one is set.
		if (
			loaded.kind === 'page' &&
			this.deps.config.crawl4aiUrl &&
			(loaded.text.length < 600 ||
				(loaded.html !== null && contactGap(loaded.html, loaded.text) >= CONTACT_GAP_LINKS))
		) {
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

	/** The one retry a read may use. Social sites are never retried: their rules are their own. */
	private retryPlan(budget: CallBudget): RetryPlan {
		return {
			budget,
			sleep: this.sleep,
			waitMs: this.deps.config.retryWaitMs,
			maxWaitMs: this.deps.config.retryMaxWaitMs,
			allow: (url) => socialSite(url) === null,
		}
	}

	/** robots.txt of the site, kept for an hour. A missing file allows, a file that cannot be had fails the read. */
	private async robotsAllow(url: URL, budget: CallBudget): Promise<boolean> {
		const rules = await this.robotsFor(url.origin, budget)
		return rules.allows(`${url.pathname}${url.search}`)
	}

	private async robotsFor(origin: string, budget: CallBudget): Promise<Robots> {
		const now = this.deps.now().getTime()
		const cached = this.robots.get(origin)
		if (cached && cached.until > now) return cached.rules
		if ((this.robotsFailed.get(origin) ?? 0) > now) throw robotsUnavailable()
		// Reads of one site that start together share one robots.txt fetch.
		const running = this.robotsRunning.get(origin)
		if (running) return running
		const fetching = this.fetchRobots(origin, budget)
		this.robotsRunning.set(origin, fetching)
		try {
			return await fetching
		} finally {
			this.robotsRunning.delete(origin)
		}
	}

	/**
	 * A robots.txt that cannot be had (the site is slow or erroring) is a timeout for the read,
	 * not a site that asked us to stay away. The page is still not read without its rules.
	 */
	private async fetchRobots(origin: string, budget: CallBudget): Promise<Robots> {
		const now = this.deps.now().getTime()
		let rules: Robots
		try {
			const res = await guardedFetch(
				`${origin}/robots.txt`,
				this.deps.fetchDeps,
				undefined,
				this.retryPlan(budget),
			)
			if (res.status >= 500 || res.status === 429) throw robotsUnavailable()
			rules =
				res.status >= 400
					? allowAll
					: parseRobots(decodeBody(res.body, res.headers['content-type'] ?? ''))
		} catch (err) {
			// An address that is refused stays refused, with its own reason.
			if (err instanceof RefusedError) throw err
			this.robotsFailed.set(origin, now + ROBOTS_RETRY_MS)
			throw robotsUnavailable()
		}
		this.robots.set(origin, { rules, until: now + ROBOTS_TTL_MS })
		return rules
	}
}

interface SearchData {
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

interface SearchRequest {
	url: string
	key: string
	query: string
	limit: number
	timeRange: string | undefined
	sites: string[]
	language: string | undefined
	budget: CallBudget
}

/**
 * Only a good answer is remembered, and never one that holds a LinkedIn or Facebook address:
 * the bet forbids keeping social pages, so a search that lists them is asked again each time.
 */
function isCacheable(done: Done<unknown>, request: SearchRequest): boolean {
	if (!done.outcome.ok) return false
	const out = done.result as { count: number; results: { link: string }[] }
	if (out.count === 0) return false
	const isSocial = (address: string) => {
		try {
			return socialSite(new URL(address)) !== null
		} catch {
			return false
		}
	}
	return (
		!request.sites.some((host) => isSocial(`https://${host}/`)) &&
		!out.results.some((r) => isSocial(r.link))
	)
}

/** The answer, or a timeout when the call's time is up first. The work itself is not stopped. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new ReasonError(TOO_SLOW, 'timeout')), Math.max(ms, 0))
	})
	return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

function robotsUnavailable(): ReasonError {
	return new ReasonError('The site did not answer when its robots.txt was requested', 'timeout')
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
