import {
	accessChanges,
	currentAccess,
	fitsIntegration,
	wideningChanges,
} from '@/lib/integration-owner-access'
import { describe, expect, it } from 'vitest'

describe('currentAccess', () => {
	it('uses the own entry, else the default', () => {
		const grants = [{ actorId: 'a', access: 'none' as const }]
		expect(currentAccess(grants, 'read', 'a')).toBe('none')
		expect(currentAccess(grants, 'read', 'b')).toBe('read')
		expect(currentAccess([], 'none', 'b')).toBe('none')
		expect(currentAccess([], 'read_write', 'b')).toBe('read_write')
		expect(currentAccess([], 'draft', 'b')).toBe('draft')
	})
})

describe('accessChanges and wideningChanges', () => {
	it('lists only changed agents, and only those given more as widening', () => {
		const current = { a: 'read', b: 'read_write', c: 'none' } as const
		const chosen = { a: 'read_write', b: 'read', c: 'none' } as const
		const changes = accessChanges(chosen, current)
		expect(changes.map((c) => c.actorId)).toEqual(['a', 'b'])
		expect(wideningChanges(changes)).toEqual([{ actorId: 'a', from: 'read', to: 'read_write' }])
	})
	it('ranks Draft between Read and Full', () => {
		const widened = accessChanges({ a: 'draft', b: 'draft' }, { a: 'read', b: 'read_write' })
		expect(wideningChanges(widened)).toEqual([{ actorId: 'a', from: 'read', to: 'draft' }])
	})
	it('no change, no widening', () => {
		const same = { a: 'read' } as const
		expect(accessChanges(same, same)).toEqual([])
	})
})

describe('fitsIntegration', () => {
	const agent = (
		over: Partial<{ id: string; name: string; description: string | null; tags: string[] }>,
	) => ({
		id: 'x',
		name: 'Copywriter',
		description: null,
		...over,
	})
	it('fits on its own grant, but not a none grant', () => {
		expect(fitsIntegration(agent({}), [{ actorId: 'x', access: 'read' }], ['dinero'])).toBe(true)
		expect(fitsIntegration(agent({}), [{ actorId: 'x', access: 'none' }], ['dinero'])).toBe(false)
	})
	it('fits when the name, description or tags name the provider as a whole word', () => {
		expect(
			fitsIntegration(agent({ description: 'Books invoices in Dinero.' }), [], ['dinero']),
		).toBe(true)
		expect(fitsIntegration(agent({ tags: ['google-calendar'] }), [], ['google_calendar'])).toBe(
			true,
		)
		expect(fitsIntegration(agent({ description: 'Writes posts' }), [], ['dinero'])).toBe(false)
		expect(fitsIntegration(agent({ description: 'Slacker' }), [], ['slack'])).toBe(false)
	})
})
