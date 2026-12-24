import { describe, expect, it } from 'vitest'
import {
	BUDGET_HARD_TOKENS,
	BUDGET_SOFT_TOKENS,
	budgetClaimKey,
	budgetSeverity,
} from '../../services/work-budget'

describe('budgetSeverity', () => {
	it('is none under the soft line', () => {
		expect(budgetSeverity({ attempts: 1, tokens: BUDGET_SOFT_TOKENS - 1 })).toBe('none')
	})

	it('is soft from the soft token line', () => {
		expect(budgetSeverity({ attempts: 1, tokens: BUDGET_SOFT_TOKENS })).toBe('soft')
	})

	it('is hard from the hard token line', () => {
		expect(budgetSeverity({ attempts: 1, tokens: BUDGET_HARD_TOKENS })).toBe('hard')
	})

	it('never trips on the number of attempts alone', () => {
		expect(budgetSeverity({ attempts: 100_000, tokens: 0 })).toBe('none')
	})
})

describe('budgetClaimKey', () => {
	it('matches the claim key of the record and has none without an object', () => {
		expect(budgetClaimKey('agent', 'obj')).toBe('agent:obj')
		expect(budgetClaimKey('agent', null)).toBeNull()
	})
})
