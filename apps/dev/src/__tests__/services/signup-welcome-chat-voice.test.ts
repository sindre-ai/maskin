import { describe, expect, it } from 'vitest'
import { CHORE_PICKS, buildChoreQuestion } from '../../lib/onboarding/chore-picks'
import {
	buildSignupOnboardingContext,
	buildSignupWelcomeMessage,
} from '../../services/signup-welcome-chat'

const BANNED = /\b(agents?|models?|prompts?|loops?|kpis?|mcp|integrations?|workflows?|llm)\b/i

describe('sign-up chat texts keep the voice rule', () => {
	it('welcome has no tech words, with and without an organization', () => {
		expect(buildSignupWelcomeMessage('Anna', 'Nordic Bakery')).not.toMatch(BANNED)
		expect(buildSignupWelcomeMessage('there')).not.toMatch(BANNED)
	})

	it('welcome names the person and no longer asks the old typed question', () => {
		const text = buildSignupWelcomeMessage('Anna', 'Nordic Bakery')
		expect(text).toContain('Hi Anna')
		expect(text).toContain('Nordic Bakery')
		expect(text).not.toContain('which 1 to 3 jobs')
		expect(text).not.toContain('?')
	})

	it('the question card asks Which job should your first digital employee take with the five plain picks, no tech words', () => {
		const card = buildChoreQuestion()
		expect(card.questions).toHaveLength(1)
		const [q] = card.questions
		expect(q?.question).toBe('Which job should your first digital employee take?')
		expect(q?.header.length).toBeLessThanOrEqual(24)
		expect(q?.multi_select).toBe(false)
		expect(q?.options.map((o) => o.label)).toEqual([
			'Quotes and invoices',
			'Late payments to chase',
			'Customer emails',
			'Hiring',
			'Something else',
		])
		expect(CHORE_PICKS.map((p) => p.id)).toEqual([
			'quotes_invoices',
			'late_payments',
			'customer_emails',
			'hiring',
			'something_else',
		])
		expect(JSON.stringify(card)).not.toMatch(BANNED)
	})

	it('briefing says the welcome ends on the card and what to do with the tap', () => {
		const text = buildSignupOnboardingContext({ name: 'Anna', knowledgeObjectId: 'k-1' })
		expect(text).toContain('Which job should your first digital employee take?')
		expect(text).toContain('Something else')
	})

	it('briefing no longer tells the Chief of Staff to suggest an agent, a loop or an integration', () => {
		const text = buildSignupOnboardingContext({ name: 'Anna', knowledgeObjectId: 'k-1' })
		expect(text).toContain('first-chat script')
		expect(text).not.toMatch(/suggest concrete first steps/i)
		expect(text).not.toMatch(/\b(loop|integration)\b/i)
	})
})
