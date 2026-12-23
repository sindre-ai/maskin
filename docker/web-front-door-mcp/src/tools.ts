/**
 * The tool list: search, read, extract. There is no input for a login, cookie or token on any
 * of them, and the schemas refuse unknown properties.
 */

import { type CallerIds, type EventSink, type Outcome, cleanIds } from './events.js'
import { RefusedError } from './guard.js'
import { failureReason } from './reasons.js'
import { parseTemplate } from './template.js'
import type { Done, WebFrontDoor } from './web.js'

export interface ToolDefinition {
	name: string
	description: string
	inputSchema: Record<string, unknown>
	handler: (args: Record<string, unknown>, header?: CallerIds) => Promise<unknown>
}

const ids = {
	session_id: {
		type: 'string',
		description:
			'Your own session id, from your starting prompt. Needed so each use can be counted by session. Nothing else.',
	},
	actor_id: {
		type: 'string',
		description: 'Your own agent id (actor id), for the count by agent.',
	},
	workspace_id: { type: 'string', description: 'Optional. The workspace id, for the same count.' },
}

const SHAPE =
	'Every answer carries fetched_on. A login wall, captcha or block comes back as blocked with the reason, and an archive copy, if one exists, is labelled with its snapshot date.'

export function buildTools(web: WebFrontDoor, sink: EventSink): ToolDefinition[] {
	const run = async (
		call: Outcome['call'],
		args: Record<string, unknown>,
		header: CallerIds | undefined,
		work: () => Promise<Done<unknown>>,
	): Promise<unknown> => {
		const caller = { ...header, ...stripUndefined(cleanIds(args)) }
		try {
			const done = await work()
			sink(done.outcome, caller)
			return done.result
		} catch (err) {
			sink({ call, kind: 'none', ok: false, blocked: false, reason: failureReason(err) }, caller)
			throw err
		}
	}

	return [
		{
			name: 'web_search',
			description: `Search the web. Returns results with title, link, snippet, engine and fetched_on. Optional time_range (day, week, month, year) keeps to recent results, though engines that cannot filter by date ignore it, so check published_on when it is given. Optional sites (up to 10 plain domain names, for example ["gov.uk"]) keeps to results from those sites and their subdomains. Optional language (for example da or da-DK, sent to the engines as the bare language) asks the engines for that language; it is set to da on its own when the query has Danish letters or words like cvr. Results with a broken link are dropped and counted in dropped_broken_links. Searches are spaced out: when many are waiting the answer is a plain busy error, so try again in a few seconds. The same search repeated within about 15 minutes comes from memory (from_memory true, with its original fetched_on). When engines fail, unresponsive_engines says which and why in one word. blocked means an engine refused us; a timeout is failed with reason timeout, never blocked. ${SHAPE}`,
			inputSchema: {
				type: 'object',
				properties: {
					query: { type: 'string', minLength: 1, maxLength: 400 },
					limit: { type: 'integer', minimum: 1, maximum: 20 },
					time_range: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
					sites: {
						type: 'array',
						items: { type: 'string', minLength: 3, maxLength: 253 },
						minItems: 1,
						maxItems: 10,
					},
					language: { type: 'string', pattern: '^[a-z]{2}(-[A-Za-z]{2})?$' },
					...ids,
				},
				required: ['query', 'session_id', 'actor_id'],
				additionalProperties: false,
			},
			handler: (args, header) =>
				run('search', args, header, () =>
					web.search({
						query: str(args.query, 'query'),
						limit: optInt(args.limit),
						time_range: optString(args.time_range, 'time_range'),
						sites: optStringList(args.sites, 'sites'),
						language: optString(args.language, 'language'),
					}),
				),
		},
		{
			name: 'web_read',
			description: `Read a public page, PDF or public LinkedIn or Facebook profile. Returns clean text with url, fetched_on, kind (page, pdf, social, archive) and reader (plain, or browser when the page needed the browser reader). Pass query (a question or a few keywords) on a long page to get back only the best matching passages, each with its start and end position in the page text, instead of the whole text. If nothing matches, excerpts is empty and a note says so. query is ignored for LinkedIn and Facebook. LinkedIn returns name, headline, location and first job only. Facebook returns Page name, likes and followers only. Public pages only: there is no login, and internal addresses are refused. Reads of one site take turns, with a short gap between them; when a site's line is full the answer is a plain busy error, so try again in a few seconds. ${SHAPE}`,
			inputSchema: {
				type: 'object',
				properties: {
					url: { type: 'string', minLength: 1, maxLength: 2000 },
					max_chars: { type: 'integer', minimum: 1, maximum: 100000 },
					query: { type: 'string', minLength: 1, maxLength: 400 },
					...ids,
				},
				required: ['url', 'session_id', 'actor_id'],
				additionalProperties: false,
			},
			handler: (args, header) =>
				run('read', args, header, () =>
					web.read({
						url: str(args.url, 'url'),
						max_chars: optInt(args.max_chars),
						query: typeof args.query === 'string' ? args.query : undefined,
					}),
				),
		},
		{
			name: 'web_extract',
			description: `Two ways to pull values from one public page, no model either way. (1) fields: name the values you want (for example name, title, phone, email, price) and each comes back as candidate snippets with source_url, fetched_on and where on the page, plus page data (structured data types, phone and email links, contact links). A field with nothing found is returned as missing. reader says plain or browser, as for web_read. You pick the value. (2) schema: a page template written once from one sample page, as a CSS schema with baseSelector and fields (each with name, selector and type text, attribute, html, nested, list or nested_list). It is applied to the page and returns one record per match, each with source_url and fetched_on, so you can run the same schema over many pages at no extra cost. Give fields, schema or both. Reads of one site take turns, as for web_read, so a full site line answers busy. ${SHAPE}`,
			inputSchema: {
				type: 'object',
				properties: {
					url: { type: 'string', minLength: 1, maxLength: 2000 },
					fields: {
						type: 'array',
						items: { type: 'string', minLength: 1, maxLength: 40 },
						minItems: 1,
						maxItems: 20,
					},
					schema: {
						type: 'object',
						description:
							'CSS schema: { name?, baseSelector, baseFields?, fields: [{ name, selector, type, attribute?, default?, fields? }] }. Plain CSS selectors only. type attribute needs attribute. nested and nested_list need fields. Not available for LinkedIn or Facebook.',
						properties: {
							name: { type: 'string', maxLength: 80 },
							baseSelector: { type: 'string', minLength: 1, maxLength: 200 },
							baseFields: { type: 'array', items: { type: 'object' }, maxItems: 20 },
							fields: { type: 'array', items: { type: 'object' }, minItems: 1, maxItems: 60 },
						},
						required: ['baseSelector', 'fields'],
						additionalProperties: false,
					},
					...ids,
				},
				required: ['url', 'session_id', 'actor_id'],
				additionalProperties: false,
			},
			handler: (args, header) =>
				run('extract', args, header, () => {
					if (args.fields === undefined && args.schema === undefined) {
						throw new Error('Give fields, a schema, or both')
					}
					return web.extract({
						url: str(args.url, 'url'),
						fields: args.fields === undefined ? undefined : fieldList(args.fields),
						template: args.schema === undefined ? undefined : parseTemplate(args.schema),
					})
				}),
		},
	]
}

function stripUndefined<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

function str(value: unknown, name: string): string {
	if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`)
	return value
}

function optString(value: unknown, name: string): string | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== 'string') throw new Error(`${name} must be text`)
	return value
}

function optStringList(value: unknown, name: string): string[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
		throw new Error(`${name} must be a list of text values`)
	}
	return value as string[]
}

function optInt(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function fieldList(value: unknown): string[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
		throw new Error('fields must be a list of 1 to 20 field names')
	}
	return value.map((f) => {
		if (typeof f !== 'string' || !f.trim() || f.length > 40) {
			throw new Error('each field name must be 1 to 40 characters')
		}
		return f.trim()
	})
}

/** Says what to fix, in plain words. */
export function explainFailure(err: unknown): string {
	if (err instanceof RefusedError) return `Refused: ${err.message.replace(/^Refused:\s*/, '')}`
	return err instanceof Error ? err.message : 'Something went wrong'
}
