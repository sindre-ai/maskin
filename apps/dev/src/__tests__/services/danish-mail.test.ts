import { describe, expect, it } from 'vitest'
import { buildSummaryEmail, digestSubject, pickNextStep } from '../../services/briefing-email-text'
import type { DigestData } from '../../services/digest-email-data'
import { buildFlowActivityEmail } from '../../services/flow-activity-text'
import { buildPlanLimitEmail } from '../../services/plan-limit-email'
import { formatDeadline, withDeadline } from '../../services/push-policy'
import { buildSupportChatEmail } from '../../services/support-chat-email-scheduler'

const NOW = new Date('2026-03-10T08:00:00Z')

const digest: DigestData = {
	waitingCount: 2,
	waiting: [
		{
			workspaceId: 'w1',
			title: 'Approve the launch plan',
			line: null,
			typeLabel: 'Bet',
			typeKind: 'bet',
			at: new Date('2026-03-10T07:12:00Z'),
			dueAt: null,
			path: '/w1/objects/o1',
			buttonLabel: 'Gennemse',
		},
	],
	groups: [
		{
			kind: 'flows',
			count: 1,
			rows: [
				{
					workspaceId: 'w1',
					title: 'Weekly digest',
					line: 'Er færdig med en kørsel',
					at: new Date('2026-03-10T06:05:00Z'),
					path: '/w1/loops/f1',
				},
			],
		},
	],
	updatesCount: 1,
	anchorWorkspaceId: 'w1',
}

describe('summary email in Danish', () => {
	it('writes subject, headings, buttons, footer and clock in Danish and marks the page as Danish', () => {
		const mail = buildSummaryEmail({
			digest,
			step: 1,
			appUrl: 'https://maskin.test',
			timezone: 'Europe/Copenhagen',
			now: NOW,
			sendTime: '07.30',
			rhythm: null,
			buttonUrl: 'https://maskin.test/w1',
			stopUrl: 'https://maskin.test/stop',
			nextStep: pickNextStep(
				{ role: 'member', waiting: 2, hasFlow: true, onlyMember: false },
				'da',
			),
			language: 'da',
		})
		expect(mail.subject).toBe('2 venter på dig, 1 anden opdatering')
		expect(mail.text).toContain('Venter på dig (2)')
		expect(mail.text).toContain('Opdateringer (1)')
		expect(mail.text).toContain('Åbn kortet øverst først.')
		expect(mail.text).toContain('Åbn Maskin:')
		expect(mail.text).toContain('Stop disse e-mails:')
		expect(mail.text).toContain('Spurgt 08.12')
		expect(mail.text).not.toContain('Needs you')
		expect(mail.html).toContain('<html lang="da">')
	})

	it('keeps English when no language is given', () => {
		expect(digestSubject(2, 5)).toBe('2 need you, 5 other updates')
		expect(digestSubject(2, 5, 'da')).toBe('2 venter på dig, 5 andre opdateringer')
	})
})

describe('flow activity email in Danish', () => {
	it('writes the subject, run lines and button in Danish', () => {
		const mail = buildFlowActivityEmail({
			flowName: 'Ugentlig research',
			runs: [
				{ agentName: 'Researcher', objectTitle: 'Konkurrentoverblik' },
				{ agentName: 'Writer', objectTitle: null },
			],
			runCount: 2,
			buttonUrl: 'https://maskin.test/w/loops/f',
			stopUrl: 'https://maskin.test/stop',
			language: 'da',
		})
		expect(mail.subject).toBe('Ugentlig research: 2 kørsler er færdige')
		expect(mail.text).toContain("Researcher er færdig med 'Konkurrentoverblik'")
		expect(mail.text).toContain('Writer er færdig med en opgave')
		expect(mail.text).toContain('Åbn flowet:')
		expect(mail.text).toContain('Stop disse e-mails:')
	})
})

describe('plan limit email in Danish', () => {
	const input = {
		firstName: 'Mette',
		workspaceName: 'Bogholderiet',
		plan: 'pro',
		periodEnd: Date.parse('2026-10-26T12:00:00Z'),
		planUrl: 'https://maskin.test/w/settings/billing',
		language: 'da' as const,
	}

	it('writes the greeting, body, date and button in Danish', () => {
		const mail = buildPlanLimitEmail(input)
		expect(mail.subject).toBe('Du har brugt hele din Maskin-plan for denne måned')
		expect(mail.text).toContain('Hej Mette,')
		expect(mail.text).toContain('26. oktober 2026')
		expect(mail.text).toContain('100 % af Pro-planen')
		expect(mail.text).toContain('Skift plan:')
	})

	it('drops the name for someone without one instead of saying "Hej there"', () => {
		expect(buildPlanLimitEmail({ ...input, firstName: 'there' }).text.startsWith('Hej,\n')).toBe(
			true,
		)
	})

	it('still writes English when no language is given', () => {
		const { language: _language, ...english } = input
		expect(buildPlanLimitEmail(english).text).toContain('on 26 October 2026')
	})
})

describe('support chat email in Danish', () => {
	it('writes the lead, subject and button in Danish and leaves the message as written', () => {
		const mail = buildSupportChatEmail({
			firstName: 'Mette',
			senderName: 'Sofie',
			preview: 'Is the export still failing?',
			chatUrl: 'https://maskin.test/w/chats/c',
			language: 'da',
		})
		expect(mail.subject).toBe('Sofie fra Maskin har skrevet til dig')
		expect(mail.text).toContain('Hej Mette,')
		expect(mail.text).toContain('"Is the export still failing?"')
		expect(mail.text).toContain('Åbn chatten for at svare:')
	})
})

describe('push deadline in Danish', () => {
	const due = new Date('2026-10-26T08:00:00Z')

	it('leads with Inden or Forsinket siden and writes the date in Danish', () => {
		const before = withDeadline('Godkend planen', due, new Date('2026-10-25T08:00:00Z'), null, 'da')
		expect(before.startsWith('Inden ')).toBe(true)
		expect(before.endsWith(' · Godkend planen')).toBe(true)
		const overdue = withDeadline(null, due, new Date('2026-10-27T08:00:00Z'), null, 'da')
		expect(overdue.startsWith('Forsinket siden ')).toBe(true)
	})

	it('keeps the English deadline when no language is given', () => {
		expect(formatDeadline(due, null)).toBe('Mon 26 Oct 08:00 UTC')
	})
})
