import { ruleSentence } from '@mandat/api'
import { commentDecisionSchema, validateDecisionProse } from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { buildAccessCard } from '../../lib/access-cards/access-card'
import { CANCEL_LABEL, SEND_NOW_LABEL, buildCancelCard } from '../../lib/access-cards/cancel-card'
import {
	LEAVE_IT_LABEL,
	PUT_BACK_LABEL,
	buildPutBackCard,
} from '../../lib/access-cards/put-back-card'
import {
	LOOKS_RIGHT_LABEL,
	MARK_WRONG_LABEL,
	buildSentReceiptCard,
} from '../../lib/access-cards/sent-receipt-card'
import { kindLabel } from '../../lib/mandates/overview'
import { AUTOMATE_LABEL, answerOf, buildGateCard } from '../../lib/pilot-hold'

const NOW = new Date('2026-12-24T10:00:00Z')

function expectCleanCard(
	decision: Parameters<typeof validateDecisionProse>[0],
	allowNoRecommended = false,
) {
	expect(commentDecisionSchema.safeParse(decision).success).toBe(true)
	expect(validateDecisionProse(decision, NOW, { allowNoRecommended })).toEqual([])
}

describe('the Ask card (rule step)', () => {
	const access = { integrationId: 'int-1', thing: 'Email', rung: 'ask' as const, floorId: null }

	it('offers Make it automatic with the sentence, and names where the row stands', () => {
		const card = buildGateCard({
			agentName: 'Sam',
			flowTitle: 'Inbox',
			tool: 'gmail_send',
			step: 'rule',
			access,
		})
		const labels = card.decision.options.map((o) => o.label)
		expect(labels).toEqual(['Approve', 'Reject', AUTOMATE_LABEL])
		expect(card.content).toContain('Email is on Ask for Sam.')
		const automate = card.decision.options.find((o) => o.label === AUTOMATE_LABEL)
		expect(automate?.consequences[0]).toBe(
			'Sam will now use Email without asking and without a note.',
		)
		expectCleanCard(card.decision, true)
	})

	it('offers nothing to lift on a floor and says so', () => {
		const card = buildGateCard({
			agentName: 'Sam',
			flowTitle: 'Books',
			tool: 'book_entry',
			step: 'rule',
			access: { ...access, floorId: 'booking' as never },
		})
		expect(card.decision.options.map((o) => o.label)).toEqual(['Approve', 'Reject'])
		expect(card.content).toContain('No setting lifts this.')
	})

	it('offers no automatic option in pilot, where a grant would change nothing', () => {
		const card = buildGateCard({
			agentName: 'Sam',
			flowTitle: 'Inbox',
			tool: 'gmail_send',
			step: 'pilot',
			access,
		})
		expect(card.decision.options.map((o) => o.label)).toEqual(['Approve', 'Reject'])
	})

	it('reads Make it automatic as an approval of the call', () => {
		expect(answerOf(AUTOMATE_LABEL)).toBe('approve')
		expect(answerOf('Reject')).toBe('reject')
		expect(answerOf('Maybe')).toBeNull()
	})
})

describe('the Cancel card', () => {
	it('offers Cancel it and Send now and retires itself when the window ends', () => {
		const card = buildCancelCard({
			agentName: 'Sam',
			kind: 'slack_message',
			windowMinutes: 15,
			releaseAt: '2026-12-24T10:15:00.000Z',
			itemLine: 'Reply to Lise',
			tier: 'check_then_do',
			statusLine: 'Waiting, cancel until 10:15',
		})
		expect(card.decision.options.map((o) => o.label)).toEqual([CANCEL_LABEL, SEND_NOW_LABEL])
		expect(card.decision.expires_at).toBe('2026-12-24T10:15:00.000Z')
		expect(card.content).toContain('Sam sends this slack message in 15 minutes')
		// The held-sends API sentence is shown unchanged, on the card and in its summary.
		expect(card.content).toContain('Waiting, cancel until 10:15')
		expect(card.decision.summary).toContain('Waiting, cancel until 10:15')
		expectCleanCard(card.decision)
	})

	it('says the sheet sentence of the hold tier, Check then do or Do and tell', () => {
		for (const tier of ['check_then_do', 'do_and_tell'] as const) {
			const card = buildCancelCard({
				agentName: 'Sam',
				kind: 'email',
				windowMinutes: 15,
				releaseAt: '2026-12-24T10:15:00.000Z',
				itemLine: 'Reply to Lise',
				tier,
				statusLine: 'Waiting, cancel until 10:15',
			})
			const sentence = ruleSentence({
				agentName: 'Sam',
				kindLabel: kindLabel('email'),
				tier,
				audience: null,
				initiator: null,
			})
			expect(card.content).toContain(sentence)
		}
	})
})

describe('the sent receipt', () => {
	it('shows the sent sentence unchanged and offers Mark wrong, never Cancel it', () => {
		const card = buildSentReceiptCard({
			agentName: 'Sam',
			kind: 'email',
			itemLine: 'Reply to Lise',
			tier: 'check_then_do',
			statusLine: 'Sent 10:15',
		})
		const labels = card.decision.options.map((o) => o.label)
		expect(labels).toEqual([LOOKS_RIGHT_LABEL, MARK_WRONG_LABEL])
		expect(labels).not.toContain(CANCEL_LABEL)
		expect(card.content).toContain('Sent 10:15')
		expect(card.decision.summary).toContain('Sent 10:15')
		expect(card.decision.expires_at).toBeUndefined()
		expectCleanCard(card.decision)
	})
})

describe('the Put back card', () => {
	it('offers Put it back and Leave it, with the sentence of the rung it restores', () => {
		const card = buildPutBackCard({ agentName: 'Sam', kind: 'email', fromTier: 'do_and_tell' })
		expect(card.decision.options.map((o) => o.label)).toEqual([LEAVE_IT_LABEL, PUT_BACK_LABEL])
		expect(card.decision.options[1]?.consequences[0]).toBe(
			ruleSentence({
				agentName: 'Sam',
				kindLabel: kindLabel('email'),
				tier: 'do_and_tell',
				audience: null,
				initiator: null,
			}),
		)
		expectCleanCard(card.decision)
	})
})

describe('the Access card', () => {
	it('offers Allow it and Not now with the sentence for the level asked', () => {
		const card = buildAccessCard({
			agentName: 'Sam',
			thing: 'Linear',
			level: 'draft',
			reason: 'To file the bug it found.',
		})
		expect(card.decision.options.map((o) => o.label)).toEqual(['Allow it', 'Not now'])
		expect(card.decision.options[0]?.consequences[0]).toBe('Sam asks a person first on Linear.')
		expect(card.content).toContain('Why: To file the bug it found.')
		expectCleanCard(card.decision)
	})
})
