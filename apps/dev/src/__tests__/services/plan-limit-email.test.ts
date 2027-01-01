import { describe, expect, it } from 'vitest'
import {
	buildPlanLimitEmail,
	firstNameOf,
	isTriggerStartReason,
} from '../../services/plan-limit-email'

const PERIOD_END = Date.UTC(2026, 11, 3)
const base = {
	firstName: 'Anna',
	workspaceName: 'Acme',
	periodEnd: PERIOD_END,
	planUrl: 'https://app.test/ws-1/settings/billing?surface=email&block=plan_limit',
}

describe('buildPlanLimitEmail', () => {
	it('words a paid plan with the plan name and the renewal date', () => {
		const mail = buildPlanLimitEmail({ ...base, plan: 'pro' })

		expect(mail.subject).toBe('Your Maskin plan is used up for this month')
		expect(mail.text).toContain('Hey Anna,')
		expect(mail.text).toContain('Your Acme workspace has used 100% of its Pro plan.')
		expect(mail.text).toContain('New work waits until your plan renews on 3 December 2026.')
		expect(mail.text).toContain('Change plan:')
		expect(mail.text).toContain(base.planUrl)
		expect(mail.html).toContain('Change plan')
		expect(mail.html).toContain('Acme')
	})

	it('words the trial without a plan name or a date', () => {
		const mail = buildPlanLimitEmail({ ...base, plan: 'trial' })

		expect(mail.subject).toBe('Your Maskin trial usage is used up')
		expect(mail.text).toContain(
			'Your Acme workspace has used all of the usage that comes with the free trial, so new work is paused. Everything you have built is still there.',
		)
		expect(mail.text).toContain('To keep going, pick a plan. Work starts again as soon as you do.')
		expect(mail.text).toContain('Choose a plan:')
		expect(mail.text).not.toContain('renews')
		expect(mail.text).not.toContain('100%')
	})

	it('says the automations are paused when a scheduled run was refused, on a paid plan', () => {
		const mail = buildPlanLimitEmail({ ...base, plan: 'pro', kind: 'background' })

		expect(mail.subject).toBe('Your Maskin automations are paused until your plan renews')
		expect(mail.text).toContain('Hey Anna,')
		expect(mail.text).toContain(
			'Your Acme workspace has used 100% of its Pro plan, so your scheduled automations are paused until your plan renews on 3 December 2026. Nothing is lost',
		)
		expect(mail.text).toContain('Change plan:')
		expect(mail.text).toContain(base.planUrl)
	})

	it('says the automations are paused when a scheduled run was refused, on the trial', () => {
		const mail = buildPlanLimitEmail({ ...base, plan: 'trial', kind: 'background' })

		expect(mail.subject).toBe('Your Maskin automations are paused')
		expect(mail.text).toContain('so your scheduled automations are paused. Nothing is lost')
		expect(mail.text).toContain('Choose a plan:')
		expect(mail.text).not.toContain('renews')
		expect(mail.text).not.toContain('100%')
	})

	it('signs off both versions with Best, then Maskin', () => {
		for (const [plan, kind] of [
			['trial', 'person'],
			['pro', 'person'],
			['trial', 'background'],
			['pro', 'background'],
		] as const) {
			const { text, html } = buildPlanLimitEmail({ ...base, plan, kind })

			expect(text.endsWith('\n\nBest,\nMaskin')).toBe(true)
			expect(text).not.toContain('Cheers')
			expect(html).toContain('Best,')
			expect(html).not.toContain('Cheers')
		}
	})

	it('keeps to the pricing rules: no token count, no top-up offer, no price', () => {
		for (const plan of ['trial', 'starter', 'standard', 'pro', 'team', 'ultra']) {
			for (const kind of ['person', 'background'] as const) {
				const { subject, text, html } = buildPlanLimitEmail({ ...base, plan, kind })
				const all = `${subject}\n${text}\n${html}`.toLowerCase()
				expect(all).not.toMatch(/token|top-up|top up|kr\b|dkk|\$/)
			}
		}
	})

	it('offers usage credits as a second button when a top-up link is given, still with no price', () => {
		const topUpUrl = 'https://app.test/ws-1/settings/billing?surface=email&block=plan_limit_topup'
		for (const plan of ['trial', 'pro']) {
			const { text, html } = buildPlanLimitEmail({ ...base, plan, topUpUrl })
			expect(text).toContain('Buy usage credits:')
			expect(text).toContain(topUpUrl)
			expect(text).toContain(base.planUrl)
			expect(html).toContain('Buy usage credits')
			expect(`${text}\n${html}`.toLowerCase()).not.toMatch(/token|kr\b|dkk|\$/)
		}
	})

	it('has no stop link, because it is a mail about the account itself', () => {
		const { html } = buildPlanLimitEmail({ ...base, plan: 'pro' })

		expect(html).not.toContain('Stop these emails')
	})

	it('escapes the workspace name in the HTML', () => {
		const { html } = buildPlanLimitEmail({ ...base, plan: 'pro', workspaceName: '<b>Acme</b>' })

		expect(html).not.toContain('<b>Acme</b>')
		expect(html).toContain('&lt;b&gt;Acme&lt;/b&gt;')
	})
})

describe('firstNameOf', () => {
	it('takes the first word and falls back to there', () => {
		expect(firstNameOf('Anna Berg')).toBe('Anna')
		expect(firstNameOf('  ')).toBe('there')
		expect(firstNameOf(null)).toBe('there')
	})
})

describe('isTriggerStartReason', () => {
	it('is true for cron and event trigger starts only', () => {
		expect(isTriggerStartReason('trigger_cron')).toBe(true)
		expect(isTriggerStartReason('trigger_event')).toBe(true)
		for (const other of [
			'person',
			'agent_request',
			'self_wakeup',
			'sweep',
			'retry',
			undefined,
			null,
		]) {
			expect(isTriggerStartReason(other)).toBe(false)
		}
	})
})
