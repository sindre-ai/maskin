import { describe, expect, it } from 'vitest'
import {
	BUILT_IN_TYPE_DESCRIPTIONS,
	DEFAULT_FIELD_CAP,
	checkFieldCaps,
	checkLinkPair,
	checkParentTypes,
	describeType,
	fieldCapFor,
	resolveFields,
	workspaceSettingsSchema,
} from '../index'

const named = (prefix: string, n: number) =>
	Array.from({ length: n }, (_, i) => ({ name: `${prefix}${i}` }))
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

describe('parent types', () => {
	const contentFields = [
		{ name: 'channel', type: 'enum', values: ['linkedin', 'blog'], required: true },
		{ name: 'cta', type: 'text' },
	]
	const defs = {
		content: contentFields,
		linkedin_post: [{ name: 'hashtags', type: 'text' }],
	}
	const rules = { linkedin_post: { parent_type: 'content' } }
	const own = (d: Record<string, typeof contentFields>) => (t: string) => d[t] ?? []

	it('keeps a parent type through a parse', () => {
		expect(workspaceSettingsSchema.parse({ type_rules: rules }).type_rules).toEqual(rules)
	})

	describe('resolveFields', () => {
		it('lists the parent fields as inherited, then the type own fields', () => {
			const r = resolveFields('linkedin_post', own(defs), rules)
			expect(r.inherited.map((f) => f.name)).toEqual(['channel', 'cta'])
			expect(r.own.map((f) => f.name)).toEqual(['hashtags'])
			expect(r.all.map((f) => f.name)).toEqual(['channel', 'cta', 'hashtags'])
		})

		it('adds the child required flag to the parent and never lifts a parent required flag', () => {
			const child = { ...defs, linkedin_post: [{ name: 'cta', type: 'text', required: true }] }
			expect(
				resolveFields('linkedin_post', own(child), rules).all.find((f) => f.name === 'cta')
					?.required,
			).toBe(true)
			const unrequire = {
				...defs,
				linkedin_post: [{ name: 'channel', type: 'enum', required: false }],
			}
			expect(
				resolveFields('linkedin_post', own(unrequire), rules).all.find((f) => f.name === 'channel')
					?.required,
			).toBe(true)
		})

		it('keeps the parent type and values for a field the child names again', () => {
			const child = { ...defs, linkedin_post: [{ name: 'channel', type: 'text' }] }
			const field = resolveFields('linkedin_post', own(child), rules).all.find(
				(f) => f.name === 'channel',
			)
			expect(field).toMatchObject({ type: 'enum', values: ['linkedin', 'blog'] })
		})

		it('walks a chain of parents and survives a loop in stored data', () => {
			const chain = { a: { parent_type: 'b' }, b: { parent_type: 'c' } }
			const d = { a: [{ name: 'x' }], b: [{ name: 'y' }], c: [{ name: 'z' }] }
			expect(resolveFields('a', own(d as never), chain).all.map((f) => f.name)).toEqual([
				'z',
				'y',
				'x',
			])
			const loop = { a: { parent_type: 'b' }, b: { parent_type: 'a' } }
			expect(resolveFields('a', own(d as never), loop).all.length).toBeGreaterThan(0)
		})
	})

	describe('checkFieldCaps with a parent', () => {
		it('counts inherited plus own fields', () => {
			const parentFields = named('p', 14)
			const cap = { linkedin_post: { parent_type: 'content' } }
			expect(
				checkFieldCaps(
					{ content: parentFields, linkedin_post: [] },
					{ content: parentFields, linkedin_post: named('c', 1) },
					cap,
				),
			).toEqual([])
			const refusals = checkFieldCaps(
				{ content: parentFields, linkedin_post: named('c', 1) },
				{ content: parentFields, linkedin_post: named('c', 2) },
				cap,
			)
			expect(refusals).toHaveLength(1)
			expect(refusals[0]).toMatchObject({ rule: 'field_cap', type: 'linkedin_post' })
			expect(refusals[0]?.message).toContain('would have 16')
		})

		it('holds a child to its limit when the parent gains a field', () => {
			const cap = { linkedin_post: { parent_type: 'content', field_cap: 3 } }
			const refusals = checkFieldCaps(
				{ content: named('p', 2), linkedin_post: named('c', 1) },
				{ content: named('p', 3), linkedin_post: named('c', 1) },
				cap,
			)
			expect(refusals.map((r) => r.type)).toEqual(['linkedin_post'])
		})
	})

	describe('checkParentTypes', () => {
		const before = { field_definitions: defs, type_rules: rules }

		it('allows a save that changes nothing', () => {
			expect(checkParentTypes(before, before)).toEqual([])
		})

		it('allows a parent to gain a field after children exist', () => {
			const after = {
				...before,
				field_definitions: {
					...defs,
					content: [...contentFields, { name: 'audience', type: 'text' }],
				},
			}
			expect(checkParentTypes(before, after)).toEqual([])
		})

		it('refuses removing a parent field while children exist and names the field and the child', () => {
			const after = { ...before, field_definitions: { ...defs, content: [contentFields[1]] } }
			const refusals = checkParentTypes(before, after as never)
			// One refusal for the parent, and one for the child that would lose the inherited field.
			expect(refusals.map((r) => r.type).sort()).toEqual(['content', 'linkedin_post'])
			const onParent = refusals.find((r) => r.type === 'content')
			expect(onParent).toMatchObject({ rule: 'parent_type', type: 'content' })
			expect(onParent?.message).toContain('channel')
			expect(onParent?.message).toContain('linkedin_post')
		})

		it('refuses a parent field changing type or losing an enum value', () => {
			const retyped = {
				...before,
				field_definitions: {
					...defs,
					content: [{ name: 'channel', type: 'text' }, contentFields[1]],
				},
			}
			expect(checkParentTypes(before, retyped as never)[0]?.message).toContain('from enum to text')
			const fewer = {
				...before,
				field_definitions: {
					...defs,
					content: [
						{ name: 'channel', type: 'enum', values: ['linkedin'], required: true },
						contentFields[1],
					],
				},
			}
			expect(checkParentTypes(before, fewer as never)[0]?.message).toContain('blog')
		})

		it('allows removing a parent field when no type names it as parent', () => {
			const solo = { field_definitions: defs, type_rules: {} }
			const after = { ...solo, field_definitions: { ...defs, content: [contentFields[1]] } }
			expect(checkParentTypes(solo, after as never)).toEqual([])
		})

		it('refuses a child losing an inherited field by changing its parent to a type without it', () => {
			const d = { ...defs, task: [{ name: 'other', type: 'text' }] }
			const b = { field_definitions: d, type_rules: rules }
			const after = { field_definitions: d, type_rules: { linkedin_post: { parent_type: 'task' } } }
			const refusals = checkParentTypes(b, after)
			expect(refusals).toHaveLength(2)
			expect(refusals[0]).toMatchObject({ type: 'linkedin_post' })
			expect(refusals[0]?.message).toContain('inherits it from content')
		})

		it('allows changing a parent when the new set only adds fields', () => {
			const d = { ...defs, task: [...contentFields, { name: 'extra', type: 'text' }] }
			const b = { field_definitions: d, type_rules: rules }
			const after = { field_definitions: d, type_rules: { linkedin_post: { parent_type: 'task' } } }
			expect(checkParentTypes(b, after)).toEqual([])
		})

		it('allows giving a type its first parent', () => {
			const none = { field_definitions: defs, type_rules: {} }
			expect(checkParentTypes(none, before)).toEqual([])
		})

		it('refuses a type as its own parent and a loop of parents', () => {
			const self = { field_definitions: defs, type_rules: { content: { parent_type: 'content' } } }
			expect(checkParentTypes(before, self)[0]?.message).toContain('own parent')
			const loop = {
				field_definitions: defs,
				type_rules: {
					content: { parent_type: 'linkedin_post' },
					linkedin_post: { parent_type: 'content' },
				},
			}
			expect(checkParentTypes(before, loop)[0]?.message).toContain('already a kind of')
		})
	})
})
