import { describe, expect, it } from 'vitest'
import {
	type BudgetCardInput,
	buildBudgetCard,
	formatPercent,
	readBudgetSettings,
} from '../../lib/daily-budget-card'
import { formatNumber } from '../../lib/i18n/format'
import { withLocalizedText } from '../../lib/i18n/localized-text'
import { t } from '../../lib/i18n/translate'
import { agentBudgetCardText } from '../../services/self-start-limits'

const input: BudgetCardInput = {
	target: { amount: 4 },
	yesterday: { runs: 12, knownRuns: 10, spent: 3.34 },
	today: { runs: 3, knownRuns: 3, spent: 1.2 },
	forecast: {
		monthly: 90.5,
		monthTarget: 120,
		share: 0.75,
		warn: false,
		heaviest: [
			{ name: 'Morning briefing', monthly: 12.3 },
			{ name: 'Inbox sweep', monthly: null },
		],
		unknownTriggers: 1,
	},
	approximate: false,
}

describe('formatPercent in Danish', () => {
	it('uses the decimal comma and a space before the sign', () => {
		expect(formatPercent(3.34, 'da')).toBe('3,3 %')
		expect(formatPercent(12, 'da')).toBe('12 %')
		expect(formatPercent(0.04, 'da')).toBe('<0,1 %')
		expect(formatPercent(0, 'da')).toBe('0 %')
	})

	it('keeps the English style when no language is given', () => {
		expect(formatPercent(3.34)).toBe('3.3%')
		expect(formatPercent(0.04)).toBe('<0.1%')
	})
})

describe('the morning budget card in Danish', () => {
	it('writes headline and rationale in Danish with Danish numbers', () => {
		const card = buildBudgetCard(input, 'da')
		expect(card.headline).toBe('I går: 12 kørsler, 3,3 % af planen (pris ukendt for 2).')
		expect(card.rationale).toContain('I dag:')
		expect(card.rationale).toContain('1,2 % af 4 % indtil nu.')
		expect(card.rationale).toContain('Prognose for måneden: 90,5 % af planen.')
		expect(card.rationale).toContain('Tungeste triggere:')
		expect(card.rationale).toContain('- Inbox sweep: Skøn ukendt')
		expect(card.rationale).toContain('1 trigger har ingen registreret pris')
	})

	it('is unchanged in English', () => {
		const card = buildBudgetCard(input)
		expect(card.headline).toBe('Yesterday: 12 runs, 3.3% of plan (cost unknown for 2).')
		expect(card.rationale).toContain('Month forecast: 90.5% of plan.')
		expect(card).toEqual(buildBudgetCard(input, 'en'))
	})

	it('words the held work plan in Danish', () => {
		const card = buildBudgetCard(
			{
				...input,
				plan: {
					running: [],
					waiting: [{ title: 'Ugentlig rapport', estimate: 2.5 }],
					wontFit: [{ title: 'Stor analyse', estimate: null }],
					stoppedToday: false,
					stoppedYesterday: true,
				},
			},
			'da',
		)
		expect(card.rationale).toContain(
			'Venter på plads:\n- Ugentlig rapport: omkring 2,5 % af planen',
		)
		expect(card.rationale).toContain('Når ikke i dag:\n- Stor analyse: Skøn ukendt')
		expect(card.rationale).toContain('Tæt på stoppunktet. 1 punkt når ikke i dag.')
		expect(card.rationale).toContain('I går kørte op til stoppunktet')
	})

	it('words the note about an older target in the reader language', () => {
		const cfg = readBudgetSettings(
			{ daily_budget: { unit: 'tokens', amount: 2_000_000, timezone: 'UTC' } },
			2000,
		)
		expect(cfg?.noteFor('en')).toContain('this card uses')
		expect(cfg?.noteFor('da')).toContain('Dit tidligere daglige mål')
		expect(cfg?.note).toBe(cfg?.noteFor('en'))
	})
})

describe('agent budget cards', () => {
	const facts = { agentName: 'Researcher', spent: 1_234_567, limit: 2_000_000 }

	it('writes the stop card in Danish with a Danish thousands separator', () => {
		const card = agentBudgetCardText('stop', facts, 'da')
		expect(card.headline).toBe(
			'Researcher ramte sin daglige grænse. Hæv den, eller lad den stå stoppet?',
		)
		expect(card.rationale).toContain('1.234.567 af 2.000.000 tokens')
	})

	it('keeps the English wording and separator', () => {
		const card = agentBudgetCardText('warn', facts, 'en')
		expect(card.headline).toBe('Researcher is near its daily limit for self-started runs')
		expect(card.rationale).toContain('1,234,567 of 2,000,000 tokens used today')
	})

	it('falls back to a word for an unnamed agent', () => {
		expect(agentBudgetCardText('overWarn', { ...facts, agentName: null }, 'da').headline).toBe(
			'En agent er over sin daglige grænse for selvstartede kørsler',
		)
	})
})

describe('blocked login card text', () => {
	it('picks the plural form and fills the link in both languages', () => {
		const link = 'https://claude.ai/settings/billing'
		const slots = (count: number) => ({
			count,
			what: t('da', 'card.blocked.what.billing'),
			fix: t('da', 'card.blocked.fix.billing', { link }),
		})
		expect(t('da', 'card.blocked.rationale', slots(1))).toContain('1 chat venter på svar.')
		expect(t('da', 'card.blocked.rationale', slots(2))).toContain('2 chats venter på svar.')
		expect(t('da', 'card.blocked.rationale', slots(2))).toContain(`Ret betalingen her: ${link}.`)
		expect(t('en', 'card.blocked.rationale', { ...slots(2), what: 'X', fix: 'Y' })).toBe(
			'X 2 chats are waiting for an answer. Y Once Claude works again the waiting messages are picked up by themselves, so nobody has to send them again.',
		)
	})
})

describe('withLocalizedText', () => {
	it('keeps the English words on the alert and hands the builder on', () => {
		const alert = withLocalizedText({ causeKey: 'x' }, (language) => ({
			headline: t(language, 'card.run.unclassified.headline'),
			rationale: t(language, 'card.run.unclassified.rationale', { line: 'boom' }),
		}))
		expect(alert.headline).toBe('A run ended with an error nobody recognised')
		expect(alert.localized('da').headline).toBe('En kørsel endte med en fejl, som ingen genkendte')
		expect(alert.localized('da').rationale).toContain('Sidste linje, den skrev: boom.')
	})
})

describe('notices', () => {
	it('words the trigger and Flow notices in Danish', () => {
		expect(t('da', 'notice.triggerPaused.title')).toBe('Trigger sat på pause automatisk')
		expect(t('da', 'notice.triggerPaused.body', { name: 'Ugerapport' })).toContain('"Ugerapport"')
		expect(t('da', 'notice.flowUpdate.body', { version: '1.1.0' })).toContain('Version 1.1.0')
		expect(t('en', 'notice.flowUpdate.title')).toBe('Flow update available')
	})

	it('words the sign-up welcome with and without an organisation', () => {
		expect(t('en', 'signup.welcome', { name: 'Ida' })).toContain('Hi Ida 👋 Welcome to Maskin')
		expect(
			t('da', 'signup.welcomeWithOrg', { name: 'Ida', organization: 'Bogholderiet' }),
		).toContain('over Ida og Bogholderiet')
		expect(t('da', 'signup.welcome', { name: 'Ida' })).toContain('@Researcher')
	})
})

describe('formatNumber', () => {
	it('uses the thousands separator of the language', () => {
		expect(formatNumber('en', 1234567)).toBe('1,234,567')
		expect(formatNumber('da', 1234567)).toBe('1.234.567')
	})
})
