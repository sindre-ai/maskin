import { describe, expect, it } from 'vitest'
import {
	BUILT_IN_TYPE_DESCRIPTIONS,
	DEFAULT_FIELD_CAP,
	checkFieldCaps,
	checkLinkPair,
	describeType,
	fieldCapFor,
	workspaceSettingsSchema,
} from '../index'

const fields = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `f${i}` }))

describe('checkFieldCaps', () => {
	it('allows a type up to the default limit', () => {
		expect(checkFieldCaps({ task: fields(14) }, { task: fields(DEFAULT_FIELD_CAP) }, {})).toEqual(
			[],
		)
	})

	it('refuses a field past the default limit and names the type and the limit', () => {
		const refusals = checkFieldCaps({ task: fields(15) }, { task: fields(16) }, {})
		expect(refusals).toHaveLength(1)
		expect(refusals[0]).toMatchObject({ rule: 'field_cap', type: 'task' })
		expect(refusals[0]?.message).toContain('task can have at most 15 fields')
	})

	it('uses the type own limit over the default', () => {
		const rules = { task: { field_cap: 3 } }
		expect(checkFieldCaps({ task: fields(3) }, { task: fields(4) }, rules)).toHaveLength(1)
		expect(checkFieldCaps({ bet: fields(15) }, { bet: fields(15) }, rules)).toEqual([])
		expect(fieldCapFor('task', rules)).toBe(3)
		expect(fieldCapFor('bet', rules)).toBe(DEFAULT_FIELD_CAP)
	})

	it('lets a type that is already over its limit keep every field but not add one', () => {
		expect(checkFieldCaps({ contact: fields(20) }, { contact: fields(20) }, {})).toEqual([])
		expect(checkFieldCaps({ contact: fields(20) }, { contact: fields(19) }, {})).toEqual([])
		expect(checkFieldCaps({ contact: fields(20) }, { contact: fields(21) }, {})).toHaveLength(1)
	})

	it('counts the limits after the change, so a limit can be raised and a field added together', () => {
		expect(
			checkFieldCaps({ task: fields(15) }, { task: fields(16) }, { task: { field_cap: 20 } }),
		).toEqual([])
	})

	it('treats a type with no stored fields as having none', () => {
		expect(checkFieldCaps(undefined, { custom: fields(16) }, {})).toHaveLength(1)
		expect(checkFieldCaps(undefined, { custom: fields(2) }, {})).toEqual([])
	})
})

describe('checkLinkPair', () => {
	const rules = { task: { allowed_link_types: ['bet', 'insight'] } }

	it('allows any link when the source type has no list', () => {
		expect(checkLinkPair('bet', 'company', 'relates_to', rules)).toBeNull()
		expect(checkLinkPair('task', 'company', 'relates_to', {})).toBeNull()
		expect(
			checkLinkPair('task', 'company', 'relates_to', { task: { allowed_link_types: [] } }),
		).toBeNull()
	})

	it('allows a link to a type on the list', () => {
		expect(checkLinkPair('task', 'bet', 'relates_to', rules)).toBeNull()
	})

	it('refuses a link to a type off the list and lists the allowed types', () => {
		const refusal = checkLinkPair('task', 'company', 'relates_to', rules)
		expect(refusal).toEqual({
			rule: 'link_pair',
			type: 'task',
			message: 'link from task to company not allowed, allowed: bet, insight',
		})
	})

	it('lets the source type decide, not the target', () => {
		expect(checkLinkPair('bet', 'task', 'breaks_into', rules)).toBeNull()
	})

	it.each(['in_loop', 'attached', 'produced_by'])('never checks the system link %s', (type) => {
		expect(checkLinkPair('task', 'company', type, rules)).toBeNull()
	})
})

describe('describeType', () => {
	it('gives each built-in type a plain description of one or two lines', () => {
		for (const [type, text] of Object.entries(BUILT_IN_TYPE_DESCRIPTIONS)) {
			expect(describeType(type, {})).toBe(text)
			expect(text.length).toBeGreaterThan(20)
			expect(text.length).toBeLessThanOrEqual(400)
			expect(text).not.toContain('—')
		}
	})

	it('prefers the workspace own description', () => {
		expect(describeType('task', { task: { description: 'Our own words.' } })).toBe('Our own words.')
	})

	it('has nothing for a custom type with no description', () => {
		expect(describeType('supplier_part', {})).toBeUndefined()
	})
})

describe('workspaceSettingsSchema type_rules', () => {
	it('defaults to no rules', () => {
		expect(workspaceSettingsSchema.parse({}).type_rules).toEqual({})
	})

	it('keeps a stored rule through a parse', () => {
		const rule = {
			description: 'A part we buy.',
			agent_rule: 'Log the supplier first.',
			field_cap: 8,
			allowed_link_types: ['company'],
		}
		expect(
			workspaceSettingsSchema.parse({ type_rules: { supplier_part: rule } }).type_rules,
		).toEqual({ supplier_part: rule })
	})

	it('rejects a field limit that is not a whole number from 1 to 200', () => {
		for (const field_cap of [0, 1.5, 201]) {
			expect(
				workspaceSettingsSchema.safeParse({ type_rules: { task: { field_cap } } }).success,
			).toBe(false)
		}
	})
})
