import { describe, expect, it } from 'vitest'
import { FIRST_READ_TABLE, firstReadEntryFor } from '../../../../lib/integrations/first-read/table'
import { listProviders } from '../../../../lib/integrations/registry'

describe('first read table', () => {
	it('has an entry for every provider that can be connected', () => {
		const missing = listProviders()
			.map((p) => p.config.name)
			.filter((name) => !(name in FIRST_READ_TABLE))
		expect(missing).toEqual([])
	})

	it('names no provider that does not exist', () => {
		const known = new Set(listProviders().map((p) => p.config.name))
		expect(Object.keys(FIRST_READ_TABLE).filter((name) => !known.has(name))).toEqual([])
	})

	it("reads Peter's three tools", () => {
		expect(firstReadEntryFor('posthog')).toEqual({ via: 'posthog' })
		expect(firstReadEntryFor('deepdots')).toEqual({ via: 'deepdots' })
		expect(firstReadEntryFor('miro')).toEqual({ via: 'mcp_discovered' })
	})

	it('gives every not-checked provider a plain reason', () => {
		for (const [name, entry] of Object.entries(FIRST_READ_TABLE)) {
			if (entry.via !== 'not_checked') continue
			const reason = entry.reason('Tool')
			expect(reason, name).toMatch(/Tool/)
			expect(reason, name).not.toMatch(/[`—]/)
		}
	})
})
