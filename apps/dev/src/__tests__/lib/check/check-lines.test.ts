import { describe, expect, it } from 'vitest'
import {
	CHECK_REGISTRY,
	CHECK_SOURCES,
	explainInvalidLines,
	verdictOf,
} from '../../../lib/check/check-lines'

const line = (id: string, source: string, result = 'pass') =>
	({ id, source, result, evidence: 'ok' }) as never

describe('check lines', () => {
	it('every registered check has exactly one known source', () => {
		for (const [id, c] of Object.entries(CHECK_REGISTRY)) {
			expect(CHECK_SOURCES, id).toContain(c.source)
		}
	})

	it('tags the checks the agents already ran: do-not-contact, wording, consent, hold gates', () => {
		expect(CHECK_REGISTRY.do_not_contact.source).toBe('standard')
		expect(CHECK_REGISTRY.wording_rules.source).toBe('standard')
		expect(CHECK_REGISTRY.consent_opt_out.source).toBe('law')
		expect(CHECK_REGISTRY.hold_gates.source).toBe('process')
	})

	it('refuses no lines, unknown ids, a wrong source, a repeat and the server own checks', () => {
		expect(explainInvalidLines([])).toMatch(/at least one/)
		expect(explainInvalidLines([line('nope', 'law')])).toMatch(/Unknown check/)
		expect(explainInvalidLines([line('do_not_contact', 'law')])).toMatch(
			/belongs to the source "standard"/,
		)
		expect(
			explainInvalidLines([line('do_not_contact', 'standard'), line('do_not_contact', 'standard')]),
		).toMatch(/twice/)
		expect(explainInvalidLines([line('draft_hash_matches', 'process')])).toMatch(
			/run by the server/,
		)
		expect(explainInvalidLines([line('do_not_contact', 'standard')])).toBeNull()
	})

	it('a fail beats an unknown beats a pass, and no lines is never a pass', () => {
		expect(verdictOf([{ result: 'pass' }, { result: 'fail' }, { result: 'unknown' }])).toBe('fail')
		expect(verdictOf([{ result: 'pass' }, { result: 'unknown' }])).toBe('unknown')
		expect(verdictOf([{ result: 'pass' }])).toBe('pass')
		expect(verdictOf([])).toBe('unknown')
	})
})
