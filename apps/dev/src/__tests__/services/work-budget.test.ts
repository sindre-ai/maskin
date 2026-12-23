import { describe, expect, it } from 'vitest'
import {
	BUDGET_HARD_ATTEMPTS,
	BUDGET_HARD_TOKENS,
	BUDGET_SOFT_ATTEMPTS,
	BUDGET_SOFT_TOKENS,
	budgetClaimKey,
	budgetSeverity,
	readWorkJudgeMode,
} from '../../services/work-budget'

describe('budgetSeverity', () => {
	it('is none under both soft lines', () => {
		expect(
			budgetSeverity({ attempts: BUDGET_SOFT_ATTEMPTS - 1, tokens: BUDGET_SOFT_TOKENS - 1 }),
		).toBe('none')
	})

	it('is soft when either soft line is reached', () => {
		expect(budgetSeverity({ attempts: BUDGET_SOFT_ATTEMPTS, tokens: 0 })).toBe('soft')
		expect(budgetSeverity({ attempts: 1, tokens: BUDGET_SOFT_TOKENS })).toBe('soft')
	})

	it('is hard when either hard line is reached', () => {
		expect(budgetSeverity({ attempts: BUDGET_HARD_ATTEMPTS, tokens: 0 })).toBe('hard')
		expect(budgetSeverity({ attempts: 1, tokens: BUDGET_HARD_TOKENS })).toBe('hard')
	})
})

describe('readWorkJudgeMode', () => {
	it('reads off when the key is absent or unknown', () => {
		expect(readWorkJudgeMode(undefined)).toBe('off')
		expect(readWorkJudgeMode({})).toBe('off')
		expect(readWorkJudgeMode({ work_judge: 'loud' })).toBe('off')
	})

	it('reads shadow and enforce', () => {
		expect(readWorkJudgeMode({ work_judge: 'shadow' })).toBe('shadow')
		expect(readWorkJudgeMode({ work_judge: 'enforce' })).toBe('enforce')
	})
})

describe('budgetClaimKey', () => {
	it('matches the claim key of the record and has none without an object', () => {
		expect(budgetClaimKey('agent', 'obj')).toBe('agent:obj')
		expect(budgetClaimKey('agent', null)).toBeNull()
	})
})
