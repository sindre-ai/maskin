import { accessChanges, currentAccess, wideningChanges } from '@/lib/integration-owner-access'
import { describe, expect, it } from 'vitest'

describe('currentAccess', () => {
	it('uses the own entry, else the default', () => {
		const grants = [{ actorId: 'a', access: 'none' as const }]
		expect(currentAccess(grants, 'read', 'a')).toBe('none')
		expect(currentAccess(grants, 'read', 'b')).toBe('read')
		expect(currentAccess([], 'none', 'b')).toBe('none')
		expect(currentAccess([], 'read_write', 'b')).toBe('read_write')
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
	it('no change, no widening', () => {
		const same = { a: 'read' } as const
		expect(accessChanges(same, same)).toEqual([])
	})
})
