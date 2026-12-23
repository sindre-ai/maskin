import { describe, expect, it } from 'vitest'
import {
	checkTypeRules,
	effectiveFieldDefinitions,
	typeKeyForEvent,
	typeRuleRefusal,
} from '../../lib/type-rules'

const withKnowledge = { enabled_modules: ['work', 'knowledge'], field_definitions: {} }

const contentSettings = {
	enabled_modules: ['work'],
	field_definitions: {
		content: [
			{ name: 'content_type', type: 'enum', values: ['article', 'guide'], required: false },
			{ name: 'cta', type: 'text', required: true },
		],
	},
}

describe('effectiveFieldDefinitions', () => {
	it('gives knowledge its extension defaults when the workspace stored none', () => {
		const defs = effectiveFieldDefinitions(withKnowledge, 'knowledge')
		expect(defs.find((d) => d.name === 'summary')).toMatchObject({ type: 'text', required: true })
		const category = defs.find((d) => d.name === 'category')
		expect(category).toMatchObject({ type: 'enum' })
		expect(category?.required).toBeFalsy()
		expect(category?.values?.length).toBeGreaterThan(12)
	})

	it('lets what the workspace stored win over the defaults', () => {
		const stored = [{ name: 'summary', type: 'text', required: false }]
		const defs = effectiveFieldDefinitions(
			{ ...withKnowledge, field_definitions: { knowledge: stored } },
			'knowledge',
		)
		expect(defs).toEqual(stored)
	})

	it('gives no defaults when the extension is not enabled', () => {
		expect(effectiveFieldDefinitions({ enabled_modules: ['work'] }, 'knowledge')).toEqual([])
	})
})

describe('checkTypeRules: required fields', () => {
	it('refuses a knowledge page created with no summary', () => {
		const v = checkTypeRules({
			type: 'knowledge',
			settings: withKnowledge,
			metadata: {},
			mode: 'create',
		})
		expect(v).toEqual([
			{ rule: 'required_field', field: 'summary', message: 'summary is required for knowledge' },
		])
	})

	it.each([[undefined], [null], [''], ['   '], [[]]])('treats %j as empty on create', (summary) => {
		const v = checkTypeRules({
			type: 'knowledge',
			settings: withKnowledge,
			metadata: { summary },
			mode: 'create',
		})
		expect(v.map((x) => x.rule)).toEqual(['required_field'])
	})

	it('accepts a knowledge page created with a summary', () => {
		expect(
			checkTypeRules({
				type: 'knowledge',
				settings: withKnowledge,
				metadata: { summary: 'Two sentences. The answer first.' },
				mode: 'create',
			}),
		).toEqual([])
	})

	it('refuses an update that sets a required field empty', () => {
		const v = checkTypeRules({
			type: 'knowledge',
			settings: withKnowledge,
			metadata: { summary: '' },
			mode: 'update',
		})
		expect(v.map((x) => x.field)).toEqual(['summary'])
	})

	it('never checks a field the update does not touch', () => {
		expect(
			checkTypeRules({
				type: 'knowledge',
				settings: withKnowledge,
				metadata: { confidence: 'high' },
				mode: 'update',
			}),
		).toEqual([])
	})

	it('never checks a write that sets no metadata (a status-only change)', () => {
		expect(
			checkTypeRules({
				type: 'knowledge',
				settings: withKnowledge,
				metadata: undefined,
				mode: 'update',
			}),
		).toEqual([])
	})
})

describe('checkTypeRules: enum values', () => {
	it('refuses a content type outside the list and names the allowed values', () => {
		const v = checkTypeRules({
			type: 'content',
			settings: contentSettings,
			metadata: { content_type: 'podcast', cta: 'Book a call' },
			mode: 'create',
		})
		expect(v).toEqual([
			{
				rule: 'enum_value',
				field: 'content_type',
				message: 'content_type must be one of: article, guide',
				allowed: ['article', 'guide'],
			},
		])
	})

	it('accepts a value on the list and an enum field left empty', () => {
		const base = { type: 'content', settings: contentSettings, mode: 'create' as const }
		expect(checkTypeRules({ ...base, metadata: { content_type: 'guide', cta: 'x' } })).toEqual([])
		expect(checkTypeRules({ ...base, metadata: { cta: 'x' } })).toEqual([])
	})

	it('checks an enum value on update only when the update sets it', () => {
		const base = { type: 'content', settings: contentSettings, mode: 'update' as const }
		expect(checkTypeRules({ ...base, metadata: { content_type: 'podcast' } })).toHaveLength(1)
		expect(checkTypeRules({ ...base, metadata: { impressions: 4 } })).toEqual([])
	})

	it('refuses a knowledge category outside the list', () => {
		const v = checkTypeRules({
			type: 'knowledge',
			settings: withKnowledge,
			metadata: { summary: 'ok', category: 'not a category' },
			mode: 'create',
		})
		expect(v.map((x) => x.rule)).toEqual(['enum_value'])
	})
})

describe('checkTypeRules: several broken rules', () => {
	it('returns one entry per broken rule, all at once', () => {
		const v = checkTypeRules({
			type: 'content',
			settings: contentSettings,
			metadata: { content_type: 'podcast' },
			mode: 'create',
		})
		expect(v.map((x) => `${x.rule}:${x.field}`)).toEqual([
			'enum_value:content_type',
			'required_field:cta',
		])
		const body = typeRuleRefusal(v)
		expect(body.error.code).toBe('BAD_REQUEST')
		expect(body.error.details).toHaveLength(2)
		expect(body.error.details?.[0]).toMatchObject({
			field: 'metadata.content_type',
			expected: "'article' | 'guide'",
		})
	})
})

describe('typeKeyForEvent', () => {
	it('keeps the key of a built-in type and calls any other type custom', () => {
		expect(typeKeyForEvent('knowledge')).toBe('knowledge')
		expect(typeKeyForEvent('bet')).toBe('bet')
		expect(typeKeyForEvent('supplier_part')).toBe('custom')
	})
})
