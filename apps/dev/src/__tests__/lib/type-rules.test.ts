import { describe, expect, it } from 'vitest'
import {
	checkTypeRules,
	effectiveFieldDefinitions,
	normalizeLooseEnums,
	typeKeyForEvent,
	typeRuleRefusal,
	typeRuleWarnings,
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
	it('refuses a required field left empty on create', () => {
		const v = checkTypeRules({
			type: 'content',
			settings: contentSettings,
			metadata: {},
			mode: 'create',
		})
		expect(v).toEqual([
			{ rule: 'required_field', field: 'cta', message: 'cta is required for content' },
		])
	})

	it.each([[undefined], [null], [''], ['   '], [[]]])('treats %j as empty on create', (cta) => {
		const v = checkTypeRules({
			type: 'content',
			settings: contentSettings,
			metadata: { cta },
			mode: 'create',
		})
		expect(v.map((x) => x.rule)).toEqual(['required_field'])
	})

	it('refuses an update that sets a required field empty', () => {
		const v = checkTypeRules({
			type: 'content',
			settings: contentSettings,
			metadata: { cta: '' },
			mode: 'update',
		})
		expect(v.map((x) => x.field)).toEqual(['cta'])
	})

	it('never checks a field the update does not touch', () => {
		expect(
			checkTypeRules({
				type: 'content',
				settings: contentSettings,
				metadata: { impressions: 4 },
				mode: 'update',
			}),
		).toEqual([])
	})

	it('never checks a write that sets no metadata and no status', () => {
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

describe('checkTypeRules: summary on a knowledge page', () => {
	const base = { type: 'knowledge', settings: withKnowledge }

	it('does not refuse a create without a summary (the warning comes from typeRuleWarnings)', () => {
		expect(checkTypeRules({ ...base, metadata: {}, mode: 'create', status: 'draft' })).toEqual([])
	})

	it('never checks summary on a write that does not touch status', () => {
		expect(checkTypeRules({ ...base, metadata: { summary: '' }, mode: 'update' })).toEqual([])
		expect(checkTypeRules({ ...base, metadata: { confidence: 'high' }, mode: 'update' })).toEqual(
			[],
		)
	})

	it('never checks summary on a move to another status', () => {
		expect(
			checkTypeRules({
				...base,
				metadata: undefined,
				mode: 'update',
				status: 'deprecated',
				currentStatus: 'draft',
				currentMetadata: {},
			}),
		).toEqual([])
	})

	it('refuses the move to validated when the page has no summary', () => {
		const v = checkTypeRules({
			...base,
			metadata: undefined,
			mode: 'update',
			status: 'validated',
			currentStatus: 'draft',
			currentMetadata: {},
		})
		expect(v).toEqual([
			{
				rule: 'required_to_validate',
				field: 'summary',
				message: 'summary is required to validate',
			},
		])
	})

	it.each([[''], ['   '], [null]])(
		'refuses the move to validated when the write sets summary to %j',
		(summary) => {
			const v = checkTypeRules({
				...base,
				metadata: { summary },
				mode: 'update',
				status: 'validated',
				currentStatus: 'draft',
				currentMetadata: { summary: 'An old summary.' },
			})
			expect(v.map((x) => x.rule)).toEqual(['required_to_validate'])
		},
	)

	it('accepts the move to validated when the write sets a summary', () => {
		expect(
			checkTypeRules({
				...base,
				metadata: { summary: 'Two sentences. The answer first.' },
				mode: 'update',
				status: 'validated',
				currentStatus: 'draft',
				currentMetadata: {},
			}),
		).toEqual([])
	})

	it('accepts the move to validated when the row already has a summary', () => {
		expect(
			checkTypeRules({
				...base,
				metadata: undefined,
				mode: 'update',
				status: 'validated',
				currentStatus: 'draft',
				currentMetadata: { summary: 'Already there.' },
			}),
		).toEqual([])
	})

	it('does not refuse a status write that leaves an already validated page validated', () => {
		expect(
			checkTypeRules({
				...base,
				metadata: undefined,
				mode: 'update',
				status: 'validated',
				currentStatus: 'validated',
				currentMetadata: {},
			}),
		).toEqual([])
	})

	it('refuses a page created already validated without a summary', () => {
		const v = checkTypeRules({ ...base, metadata: {}, mode: 'create', status: 'validated' })
		expect(v.map((x) => x.message)).toEqual(['summary is required to validate'])
	})

	it('accepts a page created validated with a summary', () => {
		expect(
			checkTypeRules({
				...base,
				metadata: { summary: 'Two sentences.' },
				mode: 'create',
				status: 'validated',
			}),
		).toEqual([])
	})

	it('applies nothing when the knowledge extension is not enabled', () => {
		expect(
			checkTypeRules({
				type: 'knowledge',
				settings: { enabled_modules: ['work'] },
				metadata: {},
				mode: 'update',
				status: 'validated',
				currentStatus: 'draft',
				currentMetadata: {},
			}),
		).toEqual([])
	})
})

describe('typeRuleWarnings', () => {
	const base = { type: 'knowledge', settings: withKnowledge }

	it('warns that the summary is missing on a knowledge page', () => {
		const w = typeRuleWarnings({ ...base, metadata: {} })
		expect(w).toHaveLength(1)
		expect(w[0]).toContain('summary is missing for knowledge')
	})

	it.each([[''], ['   ']])('warns when the summary is %j', (summary) => {
		expect(typeRuleWarnings({ ...base, metadata: { summary } })).toHaveLength(1)
	})

	it('says nothing when the summary is there', () => {
		expect(typeRuleWarnings({ ...base, metadata: { summary: 'Two sentences.' } })).toEqual([])
	})

	it('says nothing for a type with no such field', () => {
		expect(typeRuleWarnings({ type: 'content', settings: contentSettings, metadata: {} })).toEqual(
			[],
		)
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

describe('checkTypeRules: knowledge confidence and category', () => {
	const base = { type: 'knowledge', settings: withKnowledge, mode: 'create' as const }

	it('saves a confidence with a reason after the level', () => {
		expect(
			checkTypeRules({
				...base,
				metadata: { summary: 'ok', confidence: 'medium: bank and Stripe read live' },
			}),
		).toEqual([])
		expect(
			checkTypeRules({ ...base, metadata: { summary: 'ok', confidence: 'whatever' } }),
		).toEqual([])
	})

	it('accepts the decision_record doc type', () => {
		expect(
			checkTypeRules({ ...base, metadata: { summary: 'ok', doc_type: 'decision_record' } }),
		).toEqual([])
	})

	it('still refuses a doc type outside the list', () => {
		const v = checkTypeRules({ ...base, metadata: { summary: 'ok', doc_type: 'essay' } })
		expect(v.map((x) => `${x.rule}:${x.field}`)).toEqual(['enum_value:doc_type'])
	})

	it('refuses a category that matches nothing and names the allowed values', () => {
		const metadata = normalizeLooseEnums({
			type: 'knowledge',
			settings: withKnowledge,
			metadata: { summary: 'ok', category: 'Workspace' },
		})
		expect(metadata?.category).toBe('Workspace')
		const v = checkTypeRules({ ...base, metadata })
		expect(v.map((x) => `${x.rule}:${x.field}`)).toEqual(['enum_value:category'])
		expect(v[0].allowed).toContain('Product')
		expect(v[0].allowed).toContain('How we sell')
	})
})

describe('normalizeLooseEnums', () => {
	const run = (category: unknown, type = 'knowledge') =>
		normalizeLooseEnums({ type, settings: withKnowledge, metadata: { category } })?.category

	it.each([
		['product', 'Product'],
		['PRODUCT', 'Product'],
		['how-we-activate', 'How we activate'],
		['how_we_market', 'How we market'],
		['How We Sell', 'How we sell'],
		['current-work', 'Current work'],
		['ways_of_working', 'Ways of working'],
	])('saves %s as %s', (sent, listed) => {
		expect(run(sent)).toBe(listed)
	})

	it('leaves a value that matches nothing, a non-string and an exact value as sent', () => {
		expect(run('Workspace')).toBe('Workspace')
		expect(run(4)).toBe(4)
		expect(run('Product')).toBe('Product')
	})

	it('returns the same object when nothing changes and keeps the other fields', () => {
		const metadata = { summary: 'ok', category: 'Product' }
		expect(normalizeLooseEnums({ type: 'knowledge', settings: withKnowledge, metadata })).toBe(
			metadata,
		)
		const changed = normalizeLooseEnums({
			type: 'knowledge',
			settings: withKnowledge,
			metadata: { summary: 'ok', category: 'product' },
		})
		expect(changed).toEqual({ summary: 'ok', category: 'Product' })
	})

	it('does not touch other types or other enum fields', () => {
		expect(run('product', 'content')).toBe('product')
		const content = normalizeLooseEnums({
			type: 'content',
			settings: contentSettings,
			metadata: { content_type: 'ARTICLE' },
		})
		expect(content?.content_type).toBe('ARTICLE')
	})

	it('passes undefined metadata through', () => {
		expect(
			normalizeLooseEnums({ type: 'knowledge', settings: withKnowledge, metadata: undefined }),
		).toBeUndefined()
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

describe('parent types in the write check', () => {
	const settings = {
		enabled_modules: ['work'],
		field_definitions: {
			content: [
				{ name: 'channel', type: 'enum', values: ['linkedin', 'blog'], required: true },
				{ name: 'cta', type: 'text', required: false },
			],
			linkedin_post: [{ name: 'hashtags', type: 'text', required: true }],
		},
		type_rules: { linkedin_post: { parent_type: 'content' } },
	}

	it('gives a child its parent fields, then its own', () => {
		expect(effectiveFieldDefinitions(settings, 'linkedin_post').map((d) => d.name)).toEqual([
			'channel',
			'cta',
			'hashtags',
		])
	})

	it('refuses a child write that leaves a parent required field empty and names the field', () => {
		const v = checkTypeRules({
			type: 'linkedin_post',
			settings,
			metadata: { hashtags: '#ai' },
			mode: 'create',
		})
		expect(v).toHaveLength(1)
		expect(v[0]).toMatchObject({ rule: 'required_field', field: 'channel' })
		expect(v[0]?.message).toContain('channel is required for linkedin_post')
	})

	it('refuses the parent and the child field together, one entry each', () => {
		const v = checkTypeRules({ type: 'linkedin_post', settings, metadata: {}, mode: 'create' })
		expect(v.map((x) => x.field)).toEqual(['channel', 'hashtags'])
	})

	it('checks the parent enum on a child write', () => {
		const v = checkTypeRules({
			type: 'linkedin_post',
			settings,
			metadata: { channel: 'podcast', hashtags: '#ai' },
			mode: 'create',
		})
		expect(v[0]).toMatchObject({
			rule: 'enum_value',
			field: 'channel',
			allowed: ['linkedin', 'blog'],
		})
	})

	it('lets a child write with every required field through', () => {
		expect(
			checkTypeRules({
				type: 'linkedin_post',
				settings,
				metadata: { channel: 'linkedin', hashtags: '#ai' },
				mode: 'create',
			}),
		).toEqual([])
	})

	it('never checks a field an update does not set, and never a status-only change', () => {
		expect(
			checkTypeRules({
				type: 'linkedin_post',
				settings,
				metadata: { cta: 'Read on' },
				mode: 'update',
			}),
		).toEqual([])
		expect(
			checkTypeRules({ type: 'linkedin_post', settings, metadata: undefined, mode: 'update' }),
		).toEqual([])
	})

	it('does not change a type that has no parent', () => {
		const v = checkTypeRules({ type: 'content', settings, metadata: {}, mode: 'create' })
		expect(v.map((x) => x.field)).toEqual(['channel'])
	})
})

describe('checkTypeRules: a bet goal fields', () => {
	const settings = { enabled_modules: ['work'], field_definitions: {} }
	const check = (metadata: Record<string, unknown>, mode: 'create' | 'update' = 'update') =>
		checkTypeRules({ type: 'bet', settings, metadata, mode })

	it('accepts a real date and a plan, and an empty value to clear either', () => {
		expect(check({ deadline: '2027-01-31', plan: '1. Build\n2. Ship' })).toEqual([])
		expect(check({ deadline: null, plan: '' })).toEqual([])
		expect(check({ deadline: '2028-02-29' })).toEqual([])
	})

	it('refuses a deadline that is not a real YYYY-MM-DD date', () => {
		for (const deadline of ['soon', '2027-13-01', '2027-02-30', '31-01-2027', 20270131]) {
			const v = check({ deadline })
			expect(v).toHaveLength(1)
			expect(v[0]).toMatchObject({ rule: 'bet_goal', field: 'deadline' })
		}
	})

	it('refuses a plan that is not text or is over 4000 characters', () => {
		expect(check({ plan: 'x'.repeat(4000) })).toEqual([])
		expect(check({ plan: 'x'.repeat(4001) })[0]).toMatchObject({ rule: 'bet_goal', field: 'plan' })
		expect(check({ plan: ['step'] })[0]).toMatchObject({ rule: 'bet_goal', field: 'plan' })
	})

	it('checks only the fields the write sets, and only on a bet', () => {
		expect(check({ priority: 'P1' })).toEqual([])
		expect(
			checkTypeRules({
				type: 'task',
				settings,
				metadata: { deadline: 'soon', plan: 7 },
				mode: 'update',
			}),
		).toEqual([])
	})

	it('names the broken field in the refusal', () => {
		const refusal = typeRuleRefusal(check({ deadline: 'soon' }))
		expect(JSON.stringify(refusal)).toContain('metadata.deadline')
	})
})
