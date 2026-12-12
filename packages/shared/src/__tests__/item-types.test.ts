import { describe, expect, it } from 'vitest'
import { applyItemType, itemTypeIdFromName, planItemType } from '../schemas/item-types'

const settings = {
	statuses: { task: ['todo', 'done'], bet: ['active'] },
	display_names: { task: 'Task', bet: 'Bet' },
	field_definitions: { bet: [{ name: 'archive_reason', type: 'text', required: false }] },
	custom_extensions: {
		leads: { name: 'Leads', types: ['lead'], enabled: true },
	},
}

describe('itemTypeIdFromName', () => {
	it('makes a safe lowercase id', () => {
		expect(itemTypeIdFromName('Products')).toBe('products')
		expect(itemTypeIdFromName('  Product lines! ')).toBe('product_lines')
		expect(itemTypeIdFromName('Øl & Æbler')).toBe('l_bler')
		expect(itemTypeIdFromName('Café')).toBe('cafe')
	})

	it('stops at 50 characters without a trailing underscore', () => {
		const id = itemTypeIdFromName(`${'a'.repeat(49)} b`)
		expect(id.length).toBeLessThanOrEqual(50)
		expect(id.endsWith('_')).toBe(false)
	})

	it('returns an empty id when nothing usable is left', () => {
		expect(itemTypeIdFromName('!!!')).toBe('')
	})
})

describe('planItemType', () => {
	it('defaults the statuses to new, active, done', () => {
		const result = planItemType({ name: 'Products' }, settings)
		expect(result).toMatchObject({
			ok: true,
			plan: { id: 'products', displayName: 'Products', statuses: ['new', 'active', 'done'] },
		})
	})

	it('keeps the statuses the person gave, dropping repeats', () => {
		const result = planItemType(
			{ name: 'Products', statuses: ['draft', 'Draft', 'live'] },
			settings,
		)
		expect(result.ok && result.plan.statuses).toEqual(['draft', 'live'])
	})

	it('refuses a name that needs an id with no letters', () => {
		expect(planItemType({ name: '123' }, settings)).toMatchObject({
			ok: false,
			error: { code: 'invalid_name' },
		})
		expect(planItemType({ name: '!!!' }, settings)).toMatchObject({
			ok: false,
			error: { code: 'invalid_name' },
		})
	})

	it.each([['Task'], ['bet'], ['Insight'], ['Contact']])(
		'refuses %s, a type that already exists',
		(name) => {
			expect(planItemType({ name }, settings, ['company'])).toMatchObject({
				ok: false,
				error: { code: 'clash' },
			})
		},
	)

	it('refuses a type a custom extension already added, and one a module provides', () => {
		expect(planItemType({ name: 'Lead' }, settings)).toMatchObject({ ok: false })
		expect(planItemType({ name: 'Company' }, settings, ['company'])).toMatchObject({
			ok: false,
			error: { code: 'clash' },
		})
	})

	it('names the extension a clashing type came from, and what to do next', () => {
		// What an installed flow leaves behind: the Products extension, with its own singular type.
		const installed = {
			statuses: { product: ['active', 'archived'] },
			display_names: { product: 'Product' },
			custom_extensions: { products: { name: 'Products', types: ['product'], enabled: true } },
		}
		const result = planItemType({ name: 'Products' }, installed)
		expect(result).toMatchObject({ ok: false, error: { code: 'clash' } })
		if (result.ok) throw new Error('expected a clash')
		expect(result.error.message).toBe(
			'An item type called Products already exists. It comes from the Products extension, added by an installed flow or extension. Find it under Item types, or choose another name.',
		)

		const off = planItemType(
			{ name: 'Products' },
			{
				...installed,
				custom_extensions: { products: { name: 'Products', types: ['product'], enabled: false } },
			},
		)
		expect(off.ok ? '' : off.error.message).toContain('switched off')
		expect(planItemType({ name: 'Task' }, settings)).toMatchObject({
			error: { message: expect.stringContaining('built-in type') },
		})
	})

	it('refuses a display name that is already in use', () => {
		const result = planItemType(
			{ name: 'Gadgets' },
			{ ...settings, display_names: { widget: 'gadgets' } },
		)
		expect(result).toMatchObject({ ok: false, error: { code: 'clash' } })
	})

	it('refuses an enum property with no values, and two properties with one name', () => {
		expect(
			planItemType({ name: 'Products', properties: [{ name: 'Tier', type: 'enum' }] }, settings),
		).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
		expect(
			planItemType(
				{
					name: 'Products',
					properties: [
						{ name: 'Price', type: 'number' },
						{ name: 'price', type: 'text' },
					],
				},
				settings,
			),
		).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
	})
})

describe('applyItemType', () => {
	it('adds the type to all four keys and keeps every existing entry', () => {
		const planned = planItemType(
			{
				name: 'Products',
				properties: [
					{ name: 'Price', type: 'number' },
					{ name: 'Tier', type: 'enum', values: ['basic', 'pro'], required: true },
				],
			},
			settings,
		)
		if (!planned.ok) throw new Error('expected a plan')
		const patch = applyItemType(settings, planned.plan)

		expect(patch.statuses).toEqual({
			task: ['todo', 'done'],
			bet: ['active'],
			products: ['new', 'active', 'done'],
		})
		expect(patch.display_names).toEqual({ task: 'Task', bet: 'Bet', products: 'Products' })
		expect(patch.field_definitions.bet).toEqual(settings.field_definitions.bet)
		expect(patch.field_definitions.products).toEqual([
			{ name: 'Price', type: 'number', required: false },
			{ name: 'Tier', type: 'enum', required: true, values: ['basic', 'pro'] },
		])
		expect(patch.custom_extensions).toEqual({
			leads: { name: 'Leads', types: ['lead'], enabled: true },
			products: { name: 'Products', types: ['products'], enabled: true },
		})
	})

	it('writes no field list for a type with no properties', () => {
		const planned = planItemType({ name: 'Products' }, settings)
		if (!planned.ok) throw new Error('expected a plan')
		expect(applyItemType(settings, planned.plan).field_definitions).not.toHaveProperty('products')
	})
})
