/**
 * The tool list: search, read, extract. There is no input for a login, cookie or token on any
 * of them, and the schemas refuse unknown properties.
 */

import { type CallerIds, type EventSink, type Outcome, cleanIds } from './events.js'
import { RefusedError } from './guard.js'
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
		description: 'Optional. Your own session id, so real uses can be counted. Nothing else.',
	},
	actor_id: { type: 'string', description: 'Optional. Your own agent id, for the same count.' },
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
			sink({ call, kind: 'none', ok: false, blocked: false }, caller)
			throw err
		}
	}

	return [
		{
			name: 'web_search',
			description: `Search the web. Returns results with title, link, snippet, engine and fetched_on. ${SHAPE}`,
			inputSchema: {
				type: 'object',
				properties: {
					query: { type: 'string', minLength: 1, maxLength: 400 },
					limit: { type: 'integer', minimum: 1, maximum: 20 },
					...ids,
				},
				required: ['query'],
				additionalProperties: false,
			},
			handler: (args, header) =>
				run('search', args, header, () =>
					web.search({ query: str(args.query, 'query'), limit: optInt(args.limit) }),
				),
		},
		{
			name: 'web_read',
			description: `Read a public page, PDF or public LinkedIn or Facebook profile. Returns clean text with url, fetched_on and kind (page, pdf, social, archive). LinkedIn returns name, headline, location and first job only. Facebook returns Page name, likes and followers only. Public pages only: there is no login, and internal addresses are refused. ${SHAPE}`,
			inputSchema: {
				type: 'object',
				properties: {
					url: { type: 'string', minLength: 1, maxLength: 2000 },
					max_chars: { type: 'integer', minimum: 1, maximum: 100000 },
					...ids,
				},
				required: ['url'],
				additionalProperties: false,
			},
			handler: (args, header) =>
				run('read', args, header, () =>
					web.read({ url: str(args.url, 'url'), max_chars: optInt(args.max_chars) }),
				),
		},
		{
			name: 'web_extract',
			description: `Find candidate values for named fields (for example name, title, phone, email, price) on one public page. No model is used: each field comes back as candidate snippets with source_url, fetched_on and where on the page, plus page data (structured data types, phone and email links, contact links). A field with nothing found is returned as missing. You pick the value. ${SHAPE}`,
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
					...ids,
				},
				required: ['url', 'fields'],
				additionalProperties: false,
			},
			handler: (args, header) =>
				run('extract', args, header, () =>
					web.extract({ url: str(args.url, 'url'), fields: fieldList(args.fields) }),
				),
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
