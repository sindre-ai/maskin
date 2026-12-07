/**
 * Page templates: a CSS schema the agent writes once from one sample page and the tool applies
 * to every page of that kind, with no model call. The shape follows Crawl4AI's CSS schema
 * (baseSelector, fields with name, selector and type) so a schema written for one works in the
 * other. It is applied here, on a page already fetched through the address guard.
 *
 * The schema comes from an agent, so it is checked before any page is fetched: sizes are
 * capped, unknown keys are refused, and a selector that is not valid CSS is reported by name.
 */

import { parseHTML } from 'linkedom'
import type { Doc } from './dom.js'

const TYPES = ['text', 'attribute', 'html', 'nested', 'list', 'nested_list'] as const
type FieldType = (typeof TYPES)[number]

export interface TemplateField {
	name: string
	selector?: string
	type: FieldType
	attribute?: string
	default?: string
	fields?: TemplateField[]
}

export interface Template {
	name?: string
	baseSelector: string
	baseFields: TemplateField[]
	fields: TemplateField[]
}

const MAX_FIELDS = 60
const MAX_DEPTH = 3
const MAX_RECORDS = 200
const MAX_TEXT = 2_000
const MAX_HTML = 4_000

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v)

function onlyKeys(obj: Record<string, unknown>, allowed: string[], where: string) {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) throw new Error(`${where}: "${key}" is not a setting of a schema`)
	}
}

function text(value: unknown, where: string, max: number, required = true): string | undefined {
	if (value === undefined && !required) return undefined
	if (typeof value !== 'string' || !value.trim() || value.length > max) {
		throw new Error(`${where} must be 1 to ${max} characters`)
	}
	return value.trim()
}

function parseField(raw: unknown, depth: number, count: { n: number }): TemplateField {
	if (!isObject(raw)) throw new Error('Each schema field must be an object')
	onlyKeys(raw, ['name', 'selector', 'type', 'attribute', 'default', 'fields'], 'Schema field')
	if (++count.n > MAX_FIELDS) throw new Error(`A schema has at most ${MAX_FIELDS} fields`)
	const name = text(raw.name, 'A schema field name', 60) as string
	const type = raw.type as FieldType
	if (!TYPES.includes(type)) {
		throw new Error(`Field "${name}": type must be one of ${TYPES.join(', ')}`)
	}
	const field: TemplateField = { name, type }
	field.selector = text(raw.selector, `Field "${name}" selector`, 200, false)
	if (type === 'attribute') {
		field.attribute = text(raw.attribute, `Field "${name}" attribute`, 60) as string
	} else if (raw.attribute !== undefined) {
		throw new Error(`Field "${name}": attribute only goes with type attribute`)
	}
	field.default = text(raw.default, `Field "${name}" default`, 200, false)
	if (type === 'nested' || type === 'nested_list') {
		if (depth >= MAX_DEPTH) throw new Error(`Schema fields nest at most ${MAX_DEPTH} levels`)
		field.fields = parseFields(raw.fields, depth + 1, count, `Field "${name}" fields`)
		if (!field.selector) throw new Error(`Field "${name}": ${type} needs a selector`)
	} else if (raw.fields !== undefined) {
		throw new Error(`Field "${name}": fields only go with nested and nested_list`)
	}
	if (type === 'list' && !field.selector) throw new Error(`Field "${name}": list needs a selector`)
	return field
}

function parseFields(raw: unknown, depth: number, count: { n: number }, where: string) {
	if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${where} must be a list`)
	const fields = raw.map((f) => parseField(f, depth, count))
	if (new Set(fields.map((f) => f.name)).size !== fields.length) {
		throw new Error(`${where}: field names must be different from each other`)
	}
	return fields
}

export function parseTemplate(raw: unknown): Template {
	if (!isObject(raw)) throw new Error('schema must be an object with baseSelector and fields')
	onlyKeys(raw, ['name', 'baseSelector', 'baseFields', 'fields'], 'Schema')
	const count = { n: 0 }
	const template: Template = {
		name: text(raw.name, 'The schema name', 80, false),
		baseSelector: text(raw.baseSelector, 'baseSelector', 200) as string,
		baseFields:
			raw.baseFields === undefined ? [] : parseFields(raw.baseFields, 1, count, 'baseFields'),
		fields: parseFields(raw.fields, 1, count, 'fields'),
	}
	for (const f of template.baseFields) {
		if (f.type !== 'attribute' && f.type !== 'text') {
			throw new Error('baseFields can only be text or attribute')
		}
	}
	return template
}

type El = ReturnType<typeof parseHTML>['document']['documentElement']

const clean = (value: string, max: number) => value.replace(/\s+/g, ' ').trim().slice(0, max)

function select(root: El | Doc, selector: string): El[] {
	try {
		return [...root.querySelectorAll(selector)] as El[]
	} catch {
		throw new Error(`The selector "${selector}" is not valid CSS`)
	}
}

function readField(el: El, f: TemplateField): unknown {
	const fallback = f.default ?? null
	if (f.type === 'list') {
		return select(el, f.selector as string)
			.map((n) => clean(n.textContent ?? '', MAX_TEXT))
			.filter(Boolean)
	}
	if (f.type === 'nested_list') {
		return select(el, f.selector as string).map((n) => readFields(n, f.fields ?? []))
	}
	const target = f.selector ? (select(el, f.selector)[0] ?? null) : el
	if (!target) return fallback
	if (f.type === 'nested') return readFields(target, f.fields ?? [])
	if (f.type === 'attribute') return target.getAttribute(f.attribute as string) ?? fallback
	if (f.type === 'html') return (target.innerHTML ?? '').trim().slice(0, MAX_HTML) || fallback
	return clean(target.textContent ?? '', MAX_TEXT) || fallback
}

function readFields(el: El, fields: TemplateField[]): Record<string, unknown> {
	return Object.fromEntries(fields.map((f) => [f.name, readField(el, f)]))
}

const isEmpty = (v: unknown) => v === null || v === '' || (Array.isArray(v) && v.length === 0)

export interface TemplateRecord {
	source_url: string
	fetched_on: string
	values: Record<string, unknown>
}

export interface TemplateResult {
	status: 'found' | 'missing'
	name?: string
	record_count: number
	truncated: boolean
	/** Fields that came back empty in every record, so a wrong selector shows up at once. */
	empty_fields: string[]
	note?: string
	records: TemplateRecord[]
}

export function applyTemplate(
	html: string | null,
	template: Template,
	source: { sourceUrl: string; fetchedOn: string },
): TemplateResult {
	const base = { ...(template.name ? { name: template.name } : {}) }
	if (!html) {
		return {
			status: 'missing',
			...base,
			record_count: 0,
			truncated: false,
			empty_fields: [],
			note: 'This is not an HTML page, so the schema could not be applied',
			records: [],
		}
	}
	const { document } = parseHTML(html)
	const matches = select(document, template.baseSelector)
	const records = matches.slice(0, MAX_RECORDS).map((el) => ({
		source_url: source.sourceUrl,
		fetched_on: source.fetchedOn,
		values: { ...readFields(el, template.baseFields), ...readFields(el, template.fields) },
	}))
	const names = [...template.baseFields, ...template.fields].map((f) => f.name)
	return {
		status: records.length > 0 ? 'found' : 'missing',
		...base,
		record_count: records.length,
		truncated: matches.length > MAX_RECORDS,
		empty_fields: records.length
			? names.filter((n) => records.every((r) => isEmpty(r.values[n])))
			: [],
		...(records.length === 0 ? { note: 'baseSelector matched nothing on this page' } : {}),
		records,
	}
}
