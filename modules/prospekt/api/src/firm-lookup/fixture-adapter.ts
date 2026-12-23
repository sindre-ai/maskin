import sample from './fixtures/register-sample.json'
import type {
	Confidence,
	FirmDetail,
	FirmManager,
	FirmOwner,
	FirmPage,
	FirmRecord,
	FirmSearch,
	LegalFormClass,
	MemberKind,
	Prov,
	RegisterAdapter,
} from './types'

export const FIXTURE_SOURCE = 'register_sample'

type RawMember = {
	name: string
	/** Null where the register does not say, which comes back as missing with a note. */
	kind: MemberKind | null
	role: string
	role_plain: string
	since: string
}
type RawOwner = RawMember & {
	/** A number is a real share, low and high is an interval, absent is no share given. */
	ownership_percent?: number | { low: number; high: number }
}
type RawFirm = {
	cvr: string
	name: string
	address: string
	postcode: number
	legal_form: string
	legal_form_class: LegalFormClass
	status: string
	industry_code: string
	industry_text: string
	founded: string
	employee_band: string | string[]
	website: string | string[] | null
	advertising_protected: boolean | null
	main_phone: string | string[] | null
	owners: RawOwner[]
	management: RawMember[]
}

/**
 * Stamps a raw value the way the real adapter will: stated when the register said it, missing when
 * it did not, conflicting (with every candidate) when the register held more than one answer.
 */
function stamp(fetchedOn: string) {
	const prov = <T>(raw: T | T[] | null | undefined, confidence: Confidence = 'stated'): Prov<T> => {
		if (Array.isArray(raw)) {
			if (raw.length === 0)
				return { value: null, missing: true, source: FIXTURE_SOURCE, fetched_on: fetchedOn }
			if (raw.length > 1) {
				return {
					value: null,
					source: FIXTURE_SOURCE,
					fetched_on: fetchedOn,
					confidence: 'conflicting',
					candidates: raw,
				}
			}
			return { value: raw[0] as T, source: FIXTURE_SOURCE, fetched_on: fetchedOn, confidence }
		}
		if (raw === null || raw === undefined || raw === ('' as unknown)) {
			return { value: null, missing: true, source: FIXTURE_SOURCE, fetched_on: fetchedOn }
		}
		return { value: raw, source: FIXTURE_SOURCE, fetched_on: fetchedOn, confidence }
	}
	return prov
}

function toRecord(f: RawFirm, fetchedOn: string): FirmRecord {
	const prov = stamp(fetchedOn)
	return {
		cvr_number: prov(f.cvr),
		name: prov(f.name),
		address: prov(f.address),
		postcode: prov(f.postcode),
		legal_form: prov(f.legal_form),
		legal_form_class: prov(f.legal_form_class, 'derived'),
		status: prov(f.status),
		industry_code: prov(f.industry_code),
		industry_text: prov(f.industry_text),
		founded: prov(f.founded),
		employee_band: prov(f.employee_band),
		website: prov(f.website),
		advertising_protected: prov(f.advertising_protected),
	}
}

function toMember(m: RawMember, fetchedOn: string): FirmManager {
	const prov = stamp(fetchedOn)
	const kind = prov<MemberKind>(m.kind)
	if (m.kind === null)
		kind.note = 'The register does not say whether this is a person or a company.'
	return {
		name: prov(m.name),
		kind,
		role: prov(m.role),
		role_plain: prov(m.role_plain, 'derived'),
		since: prov(m.since),
	}
}

function toOwner(o: RawOwner, fetchedOn: string): FirmOwner {
	const prov = stamp(fetchedOn)
	const share = o.ownership_percent
	let ownership_percent: Prov<number>
	if (share === undefined) {
		ownership_percent = {
			...prov<number>(null),
			note: 'The register does not give this holder a share.',
		}
	} else if (typeof share === 'number') {
		ownership_percent = prov(share)
	} else {
		ownership_percent = {
			value: null,
			source: FIXTURE_SOURCE,
			fetched_on: fetchedOn,
			confidence: 'derived',
			range: share,
			note: 'The register reports ownership in intervals. The single number it holds is the bottom of the interval.',
		}
	}
	return { ...toMember(o, fetchedOn), ownership_percent }
}

function ageYears(founded: string, now: Date): number {
	const d = new Date(founded)
	return (now.getTime() - d.getTime()) / (365.25 * 24 * 3600 * 1000)
}

function matches(f: RawFirm, s: FirmSearch, now: Date): boolean {
	if (s.only_not_advertising_protected && f.advertising_protected !== false) return false
	if (s.industry_code !== undefined && !f.industry_code.startsWith(s.industry_code)) return false
	if (s.employee_band?.length) {
		const bands = Array.isArray(f.employee_band) ? f.employee_band : [f.employee_band]
		if (!bands.some((b) => s.employee_band?.includes(b))) return false
	}
	if (s.postcodes?.length && !s.postcodes.includes(f.postcode)) return false
	if (s.postcode_from !== undefined && f.postcode < s.postcode_from) return false
	if (s.postcode_to !== undefined && f.postcode > s.postcode_to) return false
	if (s.legal_form?.length && !s.legal_form.includes(f.legal_form_class)) return false
	if (s.status !== undefined && f.status.toLowerCase() !== s.status.toLowerCase()) return false
	const age = ageYears(f.founded, now)
	if (s.min_age_years !== undefined && age < s.min_age_years) return false
	if (s.max_age_years !== undefined && age > s.max_age_years) return false
	if (s.name !== undefined) {
		const words = s.name.toLowerCase().split(/\s+/).filter(Boolean)
		const name = f.name.toLowerCase()
		if (!words.every((w) => name.includes(w))) return false
	}
	return true
}

/**
 * The only adapter wired today: a sample file shaped like the real register answer. It filters
 * the way the register does, including leaving out protected and unknown firms before paging.
 */
export function createFixtureAdapter(
	data: { fetched_on: string; firms: RawFirm[] } = sample as never,
	now: () => Date = () => new Date(),
): RegisterAdapter {
	return {
		source: FIXTURE_SOURCE,
		async findFirms(search: FirmSearch): Promise<FirmPage> {
			const hits = data.firms.filter((f) => matches(f, search, now()))
			const from = (search.page - 1) * search.page_size
			return {
				firms: hits.slice(from, from + search.page_size).map((f) => toRecord(f, data.fetched_on)),
				total: hits.length,
			}
		},
		async getFirm(cvrNumber: string): Promise<FirmDetail | null> {
			const f = data.firms.find((x) => x.cvr === cvrNumber)
			if (!f) return null
			const prov = stamp(data.fetched_on)
			return {
				...toRecord(f, data.fetched_on),
				main_phone: { ...prov(f.main_phone), kind: 'main_line' },
				owners: f.owners.map((o) => toOwner(o, data.fetched_on)),
				management: f.management.map((m) => toMember(m, data.fetched_on)),
			}
		},
	}
}
