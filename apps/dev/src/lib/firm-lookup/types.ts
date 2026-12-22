/**
 * The register adapter interface for firm lookups. It is shaped like the real register answer
 * (the Virk CVR feed): every value carries where it came from, when it was fetched and one word,
 * stated, derived or conflicting. A value the register did not give comes back as missing, never
 * as an empty string or a guess.
 *
 * Today only the fixture adapter is wired (see register-adapter.ts). The real adapter replaces it
 * by implementing RegisterAdapter, with no change to the service, the route or the tools.
 */

export type Confidence = 'stated' | 'derived' | 'conflicting'

export interface Prov<T> {
	value: T | null
	/** Present, and true, only when the register did not give the value. */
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

export type LegalFormClass = 'sole_proprietor' | 'aps' | 'as' | 'other'

/** Employee bands the register uses. The ones we sell against are 10-19 up to 200-499. */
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

export interface FirmSearch {
	industry_code?: string
	employee_band?: string[]
	postcodes?: number[]
	postcode_from?: number
	postcode_to?: number
	legal_form?: LegalFormClass[]
	status?: string
	min_age_years?: number
	max_age_years?: number
	name?: string
	/**
	 * Always true from the service: only firms the register states are NOT advertising protected.
	 * The adapter applies it before paging, so total and pages are right. A firm whose flag is true
	 * or missing never comes back.
	 */
	only_not_advertising_protected: true
	page: number
	page_size: number
}

export interface FirmRecord {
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

export type MemberKind = 'person' | 'company'

interface FirmMember {
	name: Prov<string>
	/** Missing, with a note, where the register does not say. Never the word unknown. */
	kind: Prov<MemberKind>
	/** The register's own Danish word, for example DIREKTØR. Missing when the register gave none. */
	role: Prov<string>
	/** The same word in plain English, derived by us. */
	role_plain: Prov<string>
	since: Prov<string>
}

export interface FirmOwner extends FirmMember {
	/**
	 * The real share when the register gives one, a range (value null, low and high) when it gives
	 * an interval, missing when it gives none.
	 */
	ownership_percent: Prov<number>
}

/** Board members, directors, the auditor. The same fields as an owner, without a share. */
export type FirmManager = FirmMember

export interface FirmDetail extends FirmRecord {
	/** The register's own main phone. A main line, never a buyer's direct number. */
	main_phone: Prov<string> & { kind: 'main_line' }
	/** Who owns the firm. Management is a separate list, and an owner may be in both. */
	owners: FirmOwner[]
	management: FirmManager[]
}

export interface FirmPage {
	firms: FirmRecord[]
	/** Matches in the register for the whole search, not just this page. */
	total: number
}

export interface RegisterAdapter {
	/** Source name stamped on every value, for example virk_cvr. */
	readonly source: string
	/** Search the register, leaving out firms that are advertising protected or unknown. */
	findFirms(search: FirmSearch): Promise<FirmPage>
	/** One firm by CVR number, or null when the register has none. */
	getFirm(cvrNumber: string): Promise<FirmDetail | null>
}
