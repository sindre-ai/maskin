import { describe, expect, it } from 'vitest'
import {
	BUDGET_ALLOW_LABEL,
	BUDGET_CARD_TITLE,
	BUDGET_HARD_TOKENS,
	BUDGET_KEEP_LABEL,
	BUDGET_SOFT_TOKENS,
	budgetClaimKey,
	budgetSeverity,
	readBudgetAnswer,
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

describe('readBudgetAnswer', () => {
	const card = { decision: { title: BUDGET_CARD_TITLE } }

	it('reads the two options by their exact label', () => {
		expect(readBudgetAnswer(BUDGET_KEEP_LABEL, card)).toBe('keep')
		expect(readBudgetAnswer(`  ${BUDGET_ALLOW_LABEL} `, card)).toBe('allow')
	})

	it('reads nothing from other text or from a comment that is not the budget card', () => {
		expect(readBudgetAnswer('Leave it', card)).toBeNull()
		expect(
			readBudgetAnswer(BUDGET_KEEP_LABEL, { decision: { title: 'Something else?' } }),
		).toBeNull()
		expect(readBudgetAnswer(BUDGET_KEEP_LABEL, { content: 'plain comment' })).toBeNull()
		expect(readBudgetAnswer(BUDGET_KEEP_LABEL, null)).toBeNull()
		expect(readBudgetAnswer(undefined, card)).toBeNull()
	})
})
