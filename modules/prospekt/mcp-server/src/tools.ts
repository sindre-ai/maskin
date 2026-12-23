/**
 * The tool list: find_companies and get_company. Nothing here writes, stores or sends. The
 * schemas refuse unknown properties, and there is no input for any login.
 */

import {
	type CvrFeed,
	EMPLOYEE_BANDS,
	FeedError,
	type FindParams,
	MAX_PAGE_SIZE,
	SOURCE,
} from './cvr.js'
import { type CallerIds, type EventSink, type Outcome, cleanIds } from './events.js'

export interface ToolDefinition {
	name: string
	description: string
	inputSchema: Record<string, unknown>
	handler: (args: Record<string, unknown>, header?: CallerIds) => Promise<unknown>
}

const ids = {
	session_id: {
		type: 'string',
		description: 'Optional. Your own session id, so real uses can be counted. Nothing else.',
	},
	actor_id: { type: 'string', description: 'Optional. Your own agent id, for the same count.' },
}

const SHAPE =
	'Every value comes back as {value, source, fetched_on, confidence}. confidence is stated (the register says so), derived (we worked it out) or conflicting (the register holds two answers, listed in candidates). A value the register does not hold is marked missing, never guessed.'

export function buildTools(feed: CvrFeed, sink: EventSink): ToolDefinition[] {
	const run = async <T>(
		call: Outcome['call'],
		args: Record<string, unknown>,
		header: CallerIds | undefined,
		work: () => Promise<T>,
	): Promise<T> => {
		const caller = { ...header, ...stripUndefined(cleanIds(args)) }
		try {
			const result = await work()
			sink({ call, ok: true, source: SOURCE }, caller)
			return result
		} catch (err) {
			sink({ call, ok: false, source: SOURCE }, caller)
			throw err
		}
	}

	return [
		{
			name: 'find_companies',
			description: `Search the Danish company register (Virk CVR) for firms. Filters: industry_code (2 to 6 digit branch code), employee_band, postcodes or a postcode range, legal_form, status (active firms only unless you ask for another status), age in years, name. Comes back in pages with a total. Firms with the advertising protection flag are left out unless exclude_advertising_protected is false. Employee size is a band, not a headcount. ${SHAPE}`,
			inputSchema: {
				type: 'object',
				properties: {
					industry_code: {
						type: 'string',
						description: '2 to 6 digits, a shorter code matches the whole group',
					},
					employee_band: {
						type: 'array',
						items: { type: 'string', enum: [...EMPLOYEE_BANDS] },
						minItems: 1,
						maxItems: 11,
					},
					postcodes: {
						type: 'array',
						items: { type: 'integer', minimum: 1000, maximum: 9999 },
						minItems: 1,
						maxItems: 200,
					},
					postcode_from: { type: 'integer', minimum: 1000, maximum: 9999 },
					postcode_to: { type: 'integer', minimum: 1000, maximum: 9999 },
					legal_form: {
						type: 'array',
						items: { type: 'string', maxLength: 40 },
						minItems: 1,
						maxItems: 10,
						description: 'aps, as, sole_proprietor, or the register numeric code',
					},
					status: {
						type: 'string',
						maxLength: 40,
						description:
							"The register's own status word, for example NORMAL, Aktiv, Ophørt, OPLØSTEFTERFUSION, UNDERKONKURS. Case and spaces do not matter. Left out, or active, it returns active firms only (NORMAL and Aktiv)",
					},
					min_age_years: { type: 'integer', minimum: 0, maximum: 200 },
					max_age_years: { type: 'integer', minimum: 0, maximum: 200 },
					name: { type: 'string', minLength: 1, maxLength: 200 },
					exclude_advertising_protected: { type: 'boolean', description: 'Default true' },
					page: { type: 'integer', minimum: 1, maximum: 10000 },
					page_size: { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE },
					...ids,
				},
				additionalProperties: false,
			},
			handler: (args, header) =>
				run('find_companies', args, header, () => feed.findCompanies(findParams(args))),
		},
		{
			name: 'get_company',
			description: `Get one firm from the Danish company register by CVR number or by website domain (give exactly one). Returns the find_companies fields plus two lists: owners (name, kind person or company, role, since, ownership_percent) and management (the same without a share: board members, directors, the auditor). Each role comes as the register's Danish word and a plain English word. The register reports ownership in intervals, so ownership_percent is the real share only when the register gives one, a range with low and high when it gives an interval (value null), or missing; a bare number is never a share. The legal form class (sole_proprietor, aps, as or other), the advertising protection flag, and the register's main phone, always marked kind main_line: it is the firm's switchboard, not a buyer's direct number. An owner of kind company needs a further lookup to reach a person. ${SHAPE}`,
			inputSchema: {
				type: 'object',
				properties: {
					cvr: { type: 'string', description: 'The 8 digits of the CVR number' },
					domain: { type: 'string', description: 'For example example.dk' },
					...ids,
				},
				additionalProperties: false,
			},
			handler: (args, header) =>
				run('get_company', args, header, () =>
					feed.getCompany({ cvr: optStr(args.cvr), domain: optStr(args.domain) }),
				),
		},
	]
}

function stripUndefined<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

function optStr(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined
}

function optInt(value: unknown, name: string): number | undefined {
	if (value === undefined) return undefined
	if (typeof value !== 'number' || !Number.isInteger(value))
		throw new Error(`${name} must be a whole number`)
	return value
}

function strList(value: unknown, name: string): string[] | undefined {
	if (value === undefined) return undefined
	if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
		throw new Error(`${name} must be a list of text values`)
	}
	return value as string[]
}

export function findParams(args: Record<string, unknown>): FindParams {
	const postcodes = args.postcodes
	if (
		postcodes !== undefined &&
		(!Array.isArray(postcodes) || postcodes.some((p) => !Number.isInteger(p)))
	) {
		throw new Error('postcodes must be a list of whole numbers')
	}
	return {
		industry_code: optStr(args.industry_code),
		employee_band: strList(args.employee_band, 'employee_band'),
		postcodes: postcodes as number[] | undefined,
		postcode_from: optInt(args.postcode_from, 'postcode_from'),
		postcode_to: optInt(args.postcode_to, 'postcode_to'),
		legal_form: strList(args.legal_form, 'legal_form'),
		status: optStr(args.status),
		min_age_years: optInt(args.min_age_years, 'min_age_years'),
		max_age_years: optInt(args.max_age_years, 'max_age_years'),
		name: optStr(args.name),
		exclude_advertising_protected:
			typeof args.exclude_advertising_protected === 'boolean'
				? args.exclude_advertising_protected
				: undefined,
		page: optInt(args.page, 'page'),
		page_size: optInt(args.page_size, 'page_size'),
	}
}

/** Says what to fix, in plain words. */
export function explainFailure(err: unknown): string {
	if (err instanceof FeedError) {
		if (err.status === 401 || err.status === 403) {
			return 'The register did not accept the login. Check CVR_USERNAME and CVR_PASSWORD on this tool server, and that Erhvervsstyrelsen has not blocked the access.'
		}
		return err.message
	}
	return err instanceof Error ? err.message : 'Something went wrong'
}
