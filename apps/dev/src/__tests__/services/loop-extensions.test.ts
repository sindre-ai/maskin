import { describe, expect, it } from 'vitest'
import { SUPPLIER_WATCH_PRODUCTS_EXTENSION } from '../../lib/marketplace-loops/supplier-watch-loop'
import { planShippedExtensions } from '../../services/loop-extensions'

const products = SUPPLIER_WATCH_PRODUCTS_EXTENSION

describe('planShippedExtensions', () => {
	it('adds the type, its statuses, fields and relationship types to a fresh workspace', () => {
		const plan = planShippedExtensions({}, [products])
		expect(plan?.added).toEqual(['products'])
		const patch = plan?.patch as Record<string, Record<string, unknown> & string[]>
		expect(patch.statuses.product).toEqual(['active', 'changing', 'end_of_life', 'archived'])
		// The built-in types keep their statuses.
		expect(patch.statuses.task).toBeTruthy()
		expect(patch.display_names.product).toBe('Product')
		expect(patch.relationship_types).toEqual(
			expect.arrayContaining(['informs', 'supplied_by', 'made_from', 'described_by']),
		)
		expect(patch.custom_extensions.products).toEqual({
			name: 'Products',
			types: ['product'],
			enabled: true,
			relationship_types: ['supplied_by', 'made_from', 'described_by'],
		})
		const fields = patch.field_definitions.product as unknown as Array<{
			name: string
			type: string
			required: boolean
			values?: string[]
		}>
		expect(fields.map((f) => f.name)).toContain('supplier_item_no')
		expect(fields.find((f) => f.name === 'kind')).toEqual({
			name: 'kind',
			type: 'enum',
			required: false,
			values: ['supplied', 'own', 'both'],
		})
	})

	it('keeps what the workspace already has', () => {
		const stored = {
			statuses: { task: ['todo', 'done'] },
			display_names: { task: 'Task' },
			field_definitions: { bet: [{ name: 'x', type: 'text', required: false }] },
			relationship_types: ['informs', 'made_from'],
			custom_extensions: { crm: { name: 'CRM', types: ['contact'], enabled: true } },
		}
		const patch = planShippedExtensions(stored, [products])?.patch as Record<string, unknown>
		expect((patch.statuses as Record<string, string[]>).task).toEqual(['todo', 'done'])
		expect((patch.field_definitions as Record<string, unknown>).bet).toBeTruthy()
		expect((patch.custom_extensions as Record<string, unknown>).crm).toBeTruthy()
		// A relationship type the workspace has is not listed twice.
		expect((patch.relationship_types as string[]).filter((t) => t === 'made_from')).toHaveLength(1)
	})

	it('skips an extension the workspace already has, by id', () => {
		const stored = {
			custom_extensions: { products: { name: 'My products', types: ['sku'], enabled: false } },
		}
		expect(planShippedExtensions(stored, [products])).toBeNull()
	})

	it('skips an extension whose type name is already taken, in settings or by a module', () => {
		expect(planShippedExtensions({ statuses: { product: ['new'] } }, [products])).toBeNull()
		expect(
			planShippedExtensions(
				{ custom_extensions: { shop: { name: 'Shop', types: ['product'], enabled: true } } },
				[products],
			),
		).toBeNull()
		expect(planShippedExtensions({}, [products], ['product'])).toBeNull()
	})

	it('is a no-op the second time', () => {
		const first = planShippedExtensions({}, [products])
		expect(planShippedExtensions(first?.patch ?? {}, [products])).toBeNull()
	})
})
