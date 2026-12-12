import { describe, expect, it } from 'vitest'
import { secretOf } from '../../../lib/integrations/header-mint'

describe('secretOf', () => {
	it('unwraps the accessToken a connected provider stores', () => {
		expect(secretOf(JSON.stringify({ accessToken: 'phx_abc' }))).toBe('phx_abc')
	})

	it('returns a bare secret as it is', () => {
		expect(secretOf('phx_abc')).toBe('phx_abc')
	})

	it('returns JSON without an accessToken as it is', () => {
		const raw = JSON.stringify({ other: 'x' })
		expect(secretOf(raw)).toBe(raw)
	})
})
