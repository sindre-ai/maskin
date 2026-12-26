/**
 * The one adapter: the Virk CVR system-to-system feed (Elasticsearch over HTTP, user id and
 * password). It holds the two calls and the one source. There is no source registry.
 *
 * The field paths below come from Erhvervsstyrelsen's CVR-Indeks data catalogue, which is dated
 * 2016. They have NOT been checked against live data, because the login does not exist yet.
 * Every path is a constant here, so the first live call can correct them in one place.
 */

export const SOURCE = 'virk_cvr'
const INDEX_PATH = '/cvr-permanent/virksomhed/_search'
const V = 'Vrvirksomhed'
const META = `${V}.virksomhedMetadata`

/** Field paths used in queries. */
export const FIELDS = {
	cvr: `${V}.cvrNummer`,
	name: `${META}.nyesteNavn.navn`,
	industryCode: `${META}.nyesteHovedbranche.branchekode`,
	postcode: `${META}.nyesteBeliggenhedsadresse.postnummer`,
	legalFormCode: `${META}.nyesteVirksomhedsform.virksomhedsformkode`,
	status: `${META}.sammensatStatus`,
	founded: `${META}.stiftelsesDato`,
	employeesMonthly: `${META}.nyesteErstMaanedsbeskaeftigelse.intervalKodeAntalAnsatte`,
	employeesYearly: `${META}.nyesteAarsbeskaeftigelse.intervalKodeAntalAnsatte`,
	advertisingProtected: `${V}.reklamebeskyttet`,
	website: `${V}.hjemmeside.kontaktoplysning`,
} as const

/** Employee bands the register uses, in the form callers send them. */
export const EMPLOYEE_BANDS = [
	'0',
	'1',
	'2-4',
	'5-9',
	'10-19',
	'20-49',
	'50-99',
	'100-199',
	'200-499',
	'500-999',
	'1000+',
] as const
export type EmployeeBand = (typeof EMPLOYEE_BANDS)[number]

/** The register's interval code for a band, for example 10-19 becomes ANTAL_10_19. */
export function bandCode(band: string): string {
	if (!(EMPLOYEE_BANDS as readonly string[]).includes(band)) {
		throw new Error(`employee_band must be one of ${EMPLOYEE_BANDS.join(', ')}`)
	}
	return `ANTAL_${band.replace('-', '_').replace('+', '_PLUS')}`
}

/** Back from the register's code to the band. Unknown codes come back as they are. */
export function bandFromCode(code: string): string {
	const found = EMPLOYEE_BANDS.find((b) => bandCode(b) === code)
	return found ?? code
}

/** Legal forms we name. Anything else is passed as the register's own numeric code. */
const LEGAL_FORM_ALIASES: Record<string, number> = {
	sole_proprietor: 10,
	enkeltmandsvirksomhed: 10,
	as: 60,
	aktieselskab: 60,
	aps: 80,
	anpartsselskab: 80,
}

export type LegalFormClass = 'sole_proprietor' | 'aps' | 'as' | 'other'

export function legalFormClass(code: number | undefined): LegalFormClass | undefined {
	if (code === undefined) return undefined
	if (code === 10) return 'sole_proprietor'
	if (code === 80) return 'aps'
	if (code === 60) return 'as'
	return 'other'
}

export interface FindParams {
	industry_code?: string
	employee_band?: string[]
	postcodes?: number[]
	postcode_from?: number
	postcode_to?: number
	legal_form?: string[]
	status?: string
	min_age_years?: number
	max_age_years?: number
	name?: string
	exclude_advertising_protected?: boolean
	page?: number
	page_size?: number
}

export const MAX_PAGE_SIZE = 50
/** Elasticsearch refuses to page past this many hits, and Virk blocks heavy queries. */
const MAX_WINDOW = 10_000

type Json = Record<string, unknown>

function isoDateYearsAgo(years: number, now: Date): string {
	const d = new Date(now)
	d.setUTCFullYear(d.getUTCFullYear() - years)
	return d.toISOString().slice(0, 10)
}

export function legalFormCode(value: string): number {
	const key = value
		.trim()
		.toLowerCase()
		.replace(/[\s./-]+/g, '')
	const alias = LEGAL_FORM_ALIASES[key]
	if (alias !== undefined) return alias
	if (/^\d{1,3}$/.test(key)) return Number.parseInt(key, 10)
	throw new Error(
		`legal_form "${value}" is not known. Use aps, as, sole_proprietor or the register's numeric code`,
	)
}

/**
 * The register stores status as analysed text, so an exact term match is unreliable: term NORMAL
 * finds nothing, term normal finds every active firm, and term opløstefterfusion finds nothing
 * although the firm is there. A phrase match runs the word through the same analyser and works for
 * every word. Active firms carry NORMAL (companies) or Aktiv (sole traders). Fremtid, a firm that
 * has not started yet, and every dissolved word are left out unless asked for by name.
 */
export const ACTIVE_STATUS_WORDS = ['normal', 'aktiv'] as const

/** The status clause. No status, or "active", means active firms only. */
export function statusClause(status?: string): Json {
	// The register writes status words without spaces (OPLØSTEFTERFUSION, UNDERKONKURS), so
	// "opløst efter fusion" and "OPLØST_EFTER_FUSION" are read as the same word.
	const word = status?.replace(/[\s_-]+/g, '')
	if (word === undefined || word.toLowerCase() === 'active') {
		return { terms: { [FIELDS.status]: [...ACTIVE_STATUS_WORDS] } }
	}
	return { match_phrase: { [FIELDS.status]: word } }
}

/** Builds the search body for find_companies. Pure, so it can be tested without the feed. */
export function buildFindQuery(params: FindParams, now: Date = new Date()): Json {
	const filter: Json[] = []
	const mustNot: Json[] = []

	if (params.industry_code !== undefined) {
		const code = params.industry_code.trim()
		if (!/^\d{2,6}$/.test(code)) throw new Error('industry_code must be 2 to 6 digits')
		filter.push(
			code.length === 6
				? { term: { [FIELDS.industryCode]: code } }
				: { prefix: { [FIELDS.industryCode]: code } },
		)
	}
	if (params.employee_band?.length) {
		const codes = params.employee_band.map(bandCode)
		filter.push({
			bool: {
				should: [
					{ terms: { [FIELDS.employeesMonthly]: codes } },
					{ terms: { [FIELDS.employeesYearly]: codes } },
				],
				minimum_should_match: 1,
			},
		})
	}
	if (params.postcodes?.length) {
		filter.push({ terms: { [FIELDS.postcode]: params.postcodes } })
	}
	if (params.postcode_from !== undefined || params.postcode_to !== undefined) {
		const range: Json = {}
		if (params.postcode_from !== undefined) range.gte = params.postcode_from
		if (params.postcode_to !== undefined) range.lte = params.postcode_to
		filter.push({ range: { [FIELDS.postcode]: range } })
	}
	if (params.legal_form?.length) {
		filter.push({ terms: { [FIELDS.legalFormCode]: params.legal_form.map(legalFormCode) } })
	}
	if (params.min_age_years !== undefined || params.max_age_years !== undefined) {
		const range: Json = {}
		// Older firms have an earlier founded date, so a minimum age is an upper date bound.
		if (params.min_age_years !== undefined) range.lte = isoDateYearsAgo(params.min_age_years, now)
		if (params.max_age_years !== undefined) range.gte = isoDateYearsAgo(params.max_age_years, now)
		filter.push({ range: { [FIELDS.founded]: range } })
	}
	if (params.name !== undefined) {
		filter.push({ match: { [FIELDS.name]: { query: params.name, operator: 'and' } } })
	}
	filter.push(statusClause(params.status))
	if (params.exclude_advertising_protected !== false) {
		mustNot.push({ term: { [FIELDS.advertisingProtected]: true } })
	}

	const pageSize = Math.min(Math.max(params.page_size ?? 20, 1), MAX_PAGE_SIZE)
	const page = Math.max(params.page ?? 1, 1)
	const from = (page - 1) * pageSize
	if (from + pageSize > MAX_WINDOW) {
		throw new Error(
			`Paging stops at ${MAX_WINDOW} firms. Narrow the filters instead of paging deeper`,
		)
	}
	return {
		from,
		size: pageSize,
		track_total_hits: true,
		_source: [
			`${V}.cvrNummer`,
			`${V}.reklamebeskyttet`,
			`${META}.nyesteNavn`,
			`${META}.nyesteBeliggenhedsadresse`,
			`${META}.nyesteVirksomhedsform`,
			`${META}.nyesteHovedbranche`,
			`${META}.sammensatStatus`,
			`${META}.stiftelsesDato`,
			`${META}.nyesteErstMaanedsbeskaeftigelse`,
			`${META}.nyesteAarsbeskaeftigelse`,
			`${V}.hjemmeside`,
		],
		query: { bool: { filter, must_not: mustNot } },
	}
}

/** Strips scheme, www, path and case, so a domain compares the same however it was written. */
export function normaliseDomain(raw: string): string {
	let text = raw.trim().toLowerCase()
	text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
	text = text.split(/[/?#]/)[0] ?? ''
	text = text.replace(/^www\./, '').replace(/:\d+$/, '')
	return text
}

export function buildGetQuery(args: { cvr?: string; domain?: string }): Json {
	if (args.cvr !== undefined) {
		const cvr = args.cvr.replace(/\s+/g, '')
		if (!/^\d{8}$/.test(cvr)) throw new Error('cvr must be the 8 digits of a CVR number')
		return { size: 1, query: { term: { [FIELDS.cvr]: Number.parseInt(cvr, 10) } } }
	}
	const domain = normaliseDomain(args.domain ?? '')
	if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain))
		throw new Error('domain must look like example.dk')
	// Several firms can list the same site, and the stored value can have www or a path.
	// Ask for a few and compare the host ourselves.
	return {
		size: 10,
		query: { wildcard: { [FIELDS.website]: { value: `*${domain}*`, case_insensitive: true } } },
	}
}

// ---- Values with provenance ----

export type Confidence = 'stated' | 'derived' | 'conflicting'

export interface Prov<T> {
	value: T | null
	/** Present only when the register did not say. */
	missing?: true
	source: string
	fetched_on: string
	confidence?: Confidence
	/** For conflicting values: every candidate the register held. */
	candidates?: T[]
	/** Plain words on why a value is missing or only a range. */
	note?: string
	/** A share the register gives as an interval: value is null and the range holds both ends. */
	range?: { low: number; high: number }
}

function stamp(fetchedOn: string) {
	const stated = <T>(value: T | null | undefined, confidence: Confidence = 'stated'): Prov<T> =>
		value === null || value === undefined || value === ''
			? { value: null, missing: true, source: SOURCE, fetched_on: fetchedOn }
			: { value, source: SOURCE, fetched_on: fetchedOn, confidence }
	const conflicting = <T>(candidates: T[]): Prov<T> => ({
		value: null,
		source: SOURCE,
		fetched_on: fetchedOn,
		confidence: 'conflicting',
		candidates,
	})
	return { stated, conflicting }
}

// ---- Reading one register document ----

const asObj = (v: unknown): Json | undefined =>
	v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const asStr = (v: unknown): string | undefined =>
	typeof v === 'string' && v.trim() ? v.trim() : undefined
const asNum = (v: unknown): number | undefined =>
	typeof v === 'number' && Number.isFinite(v) ? v : undefined

/** A period is current when it has no end date, or the end is today or later. */
function isCurrent(period: unknown, today: string): boolean {
	const to = asStr(asObj(period)?.gyldigTil)
	return !to || to >= today
}

/** Of a list of {periode, ...} entries, those that are current. */
function current<T>(items: unknown[], today: string, pick: (o: Json) => T | undefined): T[] {
	const out: T[] = []
	for (const item of items) {
		const o = asObj(item)
		if (!o || !isCurrent(o.periode, today)) continue
		const v = pick(o)
		if (v !== undefined) out.push(v)
	}
	return out
}

function formatAddress(a: Json | undefined): string | undefined {
	if (!a) return undefined
	const street = [asStr(a.vejnavn), asStr(a.husnummerFra), asStr(a.bogstavFra)]
		.filter(Boolean)
		.join(' ')
	const town = [asNum(a.postnummer), asStr(a.postdistrikt)].filter(Boolean).join(' ')
	const text = [street, town].filter(Boolean).join(', ')
	return text || undefined
}

/**
 * The register reports ownership in intervals, not exact shares. Owners must update the register
 * when they cross one of these limits (5, 10, 15, 20, 25, 50, 90 and 100 percent, one third and
 * two thirds). A single share number from the feed is therefore the bottom of an interval, never
 * the real share, unless it is not one of these limits (then it cannot be a bottom).
 * Source: Erhvervsstyrelsen, Det Offentlige Ejerregister. The CVR-Indeks catalogue does not
 * describe these attributes, so this is read from the register's own reporting rule, not from
 * the field description, and the first live answers confirm it: Novo Holdings (28 percent of
 * Novo Nordisk's capital) came back as 25.
 */
export const OWNERSHIP_LIMITS = [5, 10, 15, 20, 25, 100 / 3, 50, 200 / 3, 90, 100] as const

const round2 = (n: number) => Math.round(n * 100) / 100

function limitAtOrBelow(percent: number): number | undefined {
	return OWNERSHIP_LIMITS.find((l) => Math.abs(l - percent) < 0.02)
}

function limitAbove(limit: number): number {
	return OWNERSHIP_LIMITS.find((l) => l > limit + 0.02) ?? 100
}

/** Plain English for the register's Danish role words. A word we have no plain form for stays raw. */
const ROLE_PLAIN: Record<string, string> = {
	DIREKTØR: 'Managing director',
	DIREKTOER: 'Managing director',
	'ADM. DIREKTØR': 'Chief executive',
	'ADM. DIR.': 'Chief executive',
	BESTYRELSESMEDLEM: 'Board member',
	BESTYRELSESFORMAND: 'Chair of the board',
	FORMAND: 'Chair of the board',
	NÆSTFORMAND: 'Deputy chair of the board',
	NAESTFORMAND: 'Deputy chair of the board',
	SUPPLEANT: 'Alternate board member',
	REVISION: 'Auditor',
	STIFTER: 'Founder',
	STIFTERE: 'Founder',
	EJER: 'Owner',
	'LEGAL EJER': 'Owner',
	'REEL EJER': 'Beneficial owner',
	'FULDT ANSVARLIG DELTAGER': 'Partner with full liability',
}

/** Role words that mean the person or firm owns part of the company. */
const OWNER_WORDS = new Set(['EJER', 'LEGAL EJER', 'REEL EJER', 'FULDT ANSVARLIG DELTAGER'])

const roleKey = (word: string) => word.trim().toUpperCase().replace(/_/g, ' ').replace(/\s+/g, ' ')

export type Kind = 'person' | 'company'

interface Member {
	name: Prov<string>
	kind: Prov<Kind>
	/** The register's own word, for example REVISION. Missing when the register gave none. */
	role: Prov<string>
	/** The same word in plain English, derived by us. */
	role_plain: Prov<string>
	since: Prov<string>
}

export interface Owner extends Member {
	/** The real share when the register gives one, a range when it gives an interval, else missing. */
	ownership_percent: Prov<number>
}

export type Manager = Member

function readKind(enhedstype: string | undefined, fetchedOn: string): Prov<Kind> {
	const { stated } = stamp(fetchedOn)
	if (enhedstype === 'PERSON') return stated<Kind>('person')
	if (enhedstype === 'VIRKSOMHED') return stated<Kind>('company')
	return {
		...stated<Kind>(undefined),
		note: enhedstype
			? `The register calls this participant "${enhedstype}", neither a person nor a company.`
			: 'The register does not say whether this is a person or a company.',
	}
}

function readRolePlain(raw: string | undefined, isOwner: boolean, fetchedOn: string): Prov<string> {
	const { stated } = stamp(fetchedOn)
	const plain = raw ? ROLE_PLAIN[roleKey(raw)] : isOwner ? 'Owner' : undefined
	if (plain) return stated(plain, 'derived')
	return {
		...stated<string>(undefined),
		note: raw ? 'No plain wording for this register word. Read the raw word.' : undefined,
	}
}

/** Turns what the register holds on one share into a value, a range or missing. */
function readShare(
	exact: number | undefined,
	min: number | undefined,
	max: number | undefined,
	fetchedOn: string,
): Prov<number> {
	const { stated } = stamp(fetchedOn)
	const base = { source: SOURCE, fetched_on: fetchedOn }
	if (min !== undefined && max !== undefined) {
		return min === max
			? stated(min)
			: { ...base, value: null, confidence: 'stated', range: { low: min, high: max } }
	}
	// A low end with no high end is read like a single number: the bottom of an interval.
	const single = exact ?? min
	if (single === undefined) {
		return {
			...stated<number>(undefined),
			note: 'The register does not give this holder a share.',
		}
	}
	const floor = limitAtOrBelow(single)
	if (floor === undefined) return stated(single)
	if (floor === 100) return stated(100)
	return {
		...base,
		value: null,
		confidence: 'derived',
		range: { low: round2(floor), high: round2(limitAbove(floor)) },
		note: 'The register reports ownership in intervals. The single number it holds is the bottom of the interval.',
	}
}

const percentOf = (v: unknown): number | undefined => {
	const n = Number.parseFloat(String(v))
	// The register stores the share as a fraction of one (0.25).
	return Number.isFinite(n) ? round2(n * 100) : undefined
}

function readPeople(
	vr: Json,
	today: string,
	fetchedOn: string,
): { owners: Owner[]; management: Manager[] } {
	const { stated } = stamp(fetchedOn)
	const owners: Owner[] = []
	const management: Manager[] = []
	for (const rel of asArr(vr.deltagerRelation)) {
		const r = asObj(rel)
		const deltager = asObj(r?.deltager)
		if (!r || !deltager) continue
		const names = current(asArr(deltager.navne), today, (o) => asStr(o.navn))
		const name = names[0] ?? asStr(asObj(asArr(deltager.navne).at(-1))?.navn)
		const kind = readKind(asStr(deltager.enhedstype)?.toUpperCase(), fetchedOn)
		for (const org of asArr(r.organisationer)) {
			const o = asObj(org)
			if (!o) continue
			const inOwnerRegister = current(asArr(o.organisationsNavn), today, (n) =>
				asStr(n.navn)?.toUpperCase(),
			).includes('EJERREGISTER')
			for (const member of asArr(o.medlemsData)) {
				const attrs = asArr(asObj(member)?.attributter).map(asObj)
				let role: string | undefined
				let since: string | undefined
				let exact: number | undefined
				let min: number | undefined
				let max: number | undefined
				let hasCurrentData = false
				for (const attr of attrs) {
					if (!attr) continue
					const type = asStr(attr.type)
					const values = current(asArr(attr.vaerdier), today, (v) => v)
					const first = values[0]
					if (!first) continue
					hasCurrentData = true
					if (type === 'FUNKTION') {
						role = asStr(first.vaerdi)
						since = asStr(asObj(first.periode)?.gyldigFra)
					} else if (type?.startsWith('EJERANDEL_PROCENT')) {
						const n = percentOf(first.vaerdi)
						if (type === 'EJERANDEL_PROCENT') exact = n
						else if (/(MIN|NED|FRA)/.test(type)) min = n
						else if (/(MAX|MAKS|OP|TIL)/.test(type)) max = n
						since ??= asStr(asObj(first.periode)?.gyldigFra)
					}
				}
				const isOwner =
					exact !== undefined ||
					min !== undefined ||
					max !== undefined ||
					(inOwnerRegister && hasCurrentData) ||
					(role !== undefined && OWNER_WORDS.has(roleKey(role)))
				// No current function and no current share: this member has left, or the register
				// did not say what they are. Do not guess a role from the organisation name.
				if (!name || (!role && !isOwner)) continue
				const row: Member = {
					name: stated(name),
					kind,
					role: stated(role),
					role_plain: readRolePlain(role, isOwner, fetchedOn),
					since: stated(since),
				}
				if (isOwner) {
					owners.push({ ...row, ownership_percent: readShare(exact, min, max, fetchedOn) })
				} else {
					management.push(row)
				}
			}
		}
	}
	return { owners, management }
}

export interface CompanyRecord {
	cvr_number: Prov<string>
	name: Prov<string>
	address: Prov<string>
	postcode: Prov<number>
	legal_form: Prov<string>
	legal_form_class: Prov<LegalFormClass>
	status: Prov<string>
	industry_code: Prov<string>
	industry_text: Prov<string>
	founded: Prov<string>
	employee_band: Prov<string>
	website: Prov<string>
	advertising_protected: Prov<boolean>
}

export function readCompany(hit: unknown, fetchedOn: string): CompanyRecord | null {
	const vr = asObj(asObj(asObj(hit)?._source)?.[V])
	if (!vr) return null
	const meta = asObj(vr.virksomhedMetadata) ?? {}
	const today = fetchedOn.slice(0, 10)
	const { stated, conflicting } = stamp(fetchedOn)

	const cvr = asNum(vr.cvrNummer)
	const address = asObj(meta.nyesteBeliggenhedsadresse)
	const form = asObj(meta.nyesteVirksomhedsform)
	const formCode = asNum(form?.virksomhedsformkode)
	const industry = asObj(meta.nyesteHovedbranche)

	// Two reported intervals that disagree are shown as conflicting, never merged.
	const monthly = asStr(asObj(meta.nyesteErstMaanedsbeskaeftigelse)?.intervalKodeAntalAnsatte)
	const yearly = asStr(asObj(meta.nyesteAarsbeskaeftigelse)?.intervalKodeAntalAnsatte)
	const employee: Prov<string> =
		monthly && yearly && monthly !== yearly
			? conflicting([bandFromCode(monthly), bandFromCode(yearly)])
			: stated(bandFromCode(monthly ?? yearly ?? '') || undefined)

	const sites = current(asArr(vr.hjemmeside), today, (o) => asStr(o.kontaktoplysning))
	const website: Prov<string> =
		new Set(sites.map(normaliseDomain)).size > 1 ? conflicting(sites) : stated(sites[0])

	const protectedFlag = vr.reklamebeskyttet
	const klass = legalFormClass(formCode)
	return {
		cvr_number: stated(cvr === undefined ? undefined : String(cvr).padStart(8, '0')),
		name: stated(asStr(asObj(meta.nyesteNavn)?.navn)),
		address: stated(formatAddress(address)),
		postcode: stated(asNum(address?.postnummer)),
		legal_form: stated(asStr(form?.langBeskrivelse) ?? asStr(form?.kortBeskrivelse)),
		legal_form_class: stated(klass, 'derived'),
		status: stated(asStr(meta.sammensatStatus)),
		industry_code: stated(asStr(industry?.branchekode)),
		industry_text: stated(asStr(industry?.branchetekst)),
		founded: stated(asStr(meta.stiftelsesDato)),
		employee_band: employee,
		website,
		advertising_protected: stated(typeof protectedFlag === 'boolean' ? protectedFlag : undefined),
	}
}

export interface CompanyDetail extends CompanyRecord {
	/** The register's own main phone. A main line, never a buyer's direct number. */
	main_phone: Prov<string> & { kind: 'main_line' }
	/** Who owns the firm. Management is a separate list, an owner may be in both. */
	owners: Owner[]
	management: Manager[]
}

export function readCompanyDetail(hit: unknown, fetchedOn: string): CompanyDetail | null {
	const base = readCompany(hit, fetchedOn)
	const vr = asObj(asObj(asObj(hit)?._source)?.[V])
	if (!base || !vr) return null
	const today = fetchedOn.slice(0, 10)
	const { stated, conflicting } = stamp(fetchedOn)
	const phones = current(asArr(vr.telefonNummer), today, (o) => asStr(o.kontaktoplysning))
	const unique = [...new Set(phones)]
	const phone: Prov<string> = unique.length > 1 ? conflicting(unique) : stated(unique[0])
	return {
		...base,
		main_phone: { ...phone, kind: 'main_line' },
		...readPeople(vr, today, fetchedOn),
	}
}

// ---- The feed client ----

export class FeedError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message)
	}
}

export interface FeedConfig {
	baseUrl: string
	username: string
	password: string
}

export interface FeedDeps {
	send?: typeof fetch
	now?: () => Date
	timeoutMs?: number
}

const MAX_IN_FLIGHT = 3
let inFlight = 0

export class CvrFeed {
	private readonly send: typeof fetch
	private readonly now: () => Date
	private readonly timeoutMs: number

	constructor(
		private readonly config: FeedConfig,
		deps: FeedDeps = {},
	) {
		this.send = deps.send ?? fetch
		this.now = deps.now ?? (() => new Date())
		this.timeoutMs = deps.timeoutMs ?? 20_000
	}

	private async search(body: Json): Promise<{ hits: unknown[]; total: number }> {
		if (!this.config.username || !this.config.password) {
			throw new FeedError(
				'The register login is not set on this tool server (CVR_USERNAME and CVR_PASSWORD).',
			)
		}
		// Virk may block badly built queries, so never run more than a few at once.
		if (inFlight >= MAX_IN_FLIGHT)
			throw new FeedError('Too many register calls at once. Try again in a moment.', 429)
		inFlight++
		try {
			const auth = Buffer.from(`${this.config.username}:${this.config.password}`).toString('base64')
			const res = await this.send(`${this.config.baseUrl}${INDEX_PATH}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(this.timeoutMs),
			})
			if (!res.ok) throw new FeedError(`The register answered ${res.status}`, res.status)
			const data = asObj(await res.json()) ?? {}
			const hits = asObj(data.hits) ?? {}
			const total = hits.total
			return {
				hits: asArr(hits.hits),
				total: asNum(total) ?? asNum(asObj(total)?.value) ?? 0,
			}
		} catch (err) {
			if (err instanceof FeedError) throw err
			if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
				throw new FeedError('The register did not answer in time')
			}
			throw new FeedError('The register could not be reached')
		} finally {
			inFlight--
		}
	}

	async findCompanies(params: FindParams) {
		const fetchedOn = this.now().toISOString()
		const { hits, total } = await this.search(buildFindQuery(params, this.now()))
		const companies = hits.map((h) => readCompany(h, fetchedOn)).filter((c) => c !== null)
		const pageSize = Math.min(Math.max(params.page_size ?? 20, 1), MAX_PAGE_SIZE)
		return {
			source: SOURCE,
			fetched_on: fetchedOn,
			total,
			page: Math.max(params.page ?? 1, 1),
			page_size: pageSize,
			has_more: (Math.max(params.page ?? 1, 1) - 1) * pageSize + companies.length < total,
			companies,
		}
	}

	async getCompany(args: { cvr?: string; domain?: string }) {
		if ((args.cvr === undefined) === (args.domain === undefined)) {
			throw new Error('Give exactly one of cvr or domain')
		}
		const fetchedOn = this.now().toISOString()
		const { hits } = await this.search(buildGetQuery(args))
		let matches = hits
		if (args.domain !== undefined) {
			const wanted = normaliseDomain(args.domain)
			matches = hits.filter((h) => {
				const sites = asArr(asObj(asObj(asObj(h)?._source)?.[V])?.hjemmeside)
				return sites.some((s) => {
					const host = normaliseDomain(asStr(asObj(s)?.kontaktoplysning) ?? '')
					return host === wanted
				})
			})
		}
		const found = matches.map((h) => readCompanyDetail(h, fetchedOn)).filter((c) => c !== null)
		if (found.length === 0) return { source: SOURCE, fetched_on: fetchedOn, found: false as const }
		if (found.length > 1) {
			return {
				source: SOURCE,
				fetched_on: fetchedOn,
				found: false as const,
				ambiguous: true as const,
				note: 'More than one firm lists this site. Call get_company with one of these CVR numbers.',
				candidates: found.map((c) => ({ cvr_number: c.cvr_number, name: c.name })),
			}
		}
		return { source: SOURCE, fetched_on: fetchedOn, found: true as const, company: found[0] }
	}
}
