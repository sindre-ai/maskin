import { providerOffersDraft } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { accessCovers, levelForClient } from '../../../lib/integrations/access-level'
import { providerHasDraft } from '../../../lib/integrations/tool-kinds'

describe('accessCovers', () => {
	it('ranks none, read, draft, then full access', () => {
		expect(accessCovers('read_write', 'draft' as never)).toBe(true)
		expect(accessCovers('draft' as never, 'read')).toBe(true)
		expect(accessCovers('read', 'draft' as never)).toBe(false)
		expect(accessCovers('draft' as never, 'read_write')).toBe(false)
	})
})

describe('levelForClient', () => {
	it('shows an Apple build that does not say it knows Draft the level as Read', () => {
		expect(levelForClient('draft', { source: 'ios' })).toBe('read')
		expect(levelForClient('draft', { source: 'macos', levels: null })).toBe('read')
		expect(levelForClient('draft', { source: 'ios', levels: '' })).toBe('read')
	})

	it('sends Draft as it is to an Apple build that says it knows it', () => {
		expect(levelForClient('draft', { source: 'ios', levels: 'draft' })).toBe('draft')
	})

	it('sends Draft as it is to the web, to agents and to callers with no source', () => {
		expect(levelForClient('draft', { source: 'ui' })).toBe('draft')
		expect(levelForClient('draft', { source: 'mcp' })).toBe('draft')
		expect(levelForClient('draft', {})).toBe('draft')
	})

	it('never changes any other level', () => {
		for (const level of ['none', 'read', 'read_write']) {
			expect(levelForClient(level, { source: 'ios' })).toBe(level)
		}
	})
})

describe('the Draft level shown on screens', () => {
	it('is offered on every provider that has a draft tool, so no picker hides a level the gate has', () => {
		for (const provider of ['gmail', 'resend', 'numina', 'dinero', 'slack', 'linkedin-unipile']) {
			if (providerHasDraft(provider)) expect(providerOffersDraft(provider), provider).toBe(true)
		}
	})
})
