import { describe, expect, it } from 'vitest'
import { decideAction } from '../../../lib/mandates/decide'
import {
	type SendRuleInput,
	evaluateSendRules,
	levelForMode,
	sendWordFor,
	strictestSendDecision,
} from '../../../lib/mandates/send-rules'
import { AGENT, row } from './helpers'

const send = (overrides: Partial<SendRuleInput> = {}): SendRuleInput => ({
	agentId: AGENT,
	kind: 'email',
	mode: 'always_allow',
	audience: 'warm_contact',
	text: 'Hi Mette, here is the agenda for Tuesday.',
	viaDraft: false,
	...overrides,
})

const word = (input: SendRuleInput, rows = [] as ReturnType<typeof row>[]) =>
	sendWordFor(evaluateSendRules(input, rows, 'person').decision.outcome)

describe('evaluateSendRules: a workspace with no rows keeps the send setting', () => {
	it('sends a plain text to a warm contact on Always allow', () => {
		expect(word(send())).toBe('send_now')
	})

	it('asks on Ask first, as the setting already does', () => {
		expect(word(send({ mode: 'ask_first' }))).toBe('needs_approval')
	})

	it('maps the setting to a level', () => {
		expect(levelForMode('always_allow')).toBe('full')
		expect(levelForMode('ask_first')).toBe('draft')
	})
})

describe('evaluateSendRules: the hard floors tighten Always allow', () => {
	it('asks for a first contact', () => {
		expect(word(send({ audience: 'first_contact' }))).toBe('needs_approval')
	})

	it('asks when the text carries a price', () => {
		expect(word(send({ text: 'The price is 1.500 kr per month.' }))).toBe('needs_approval')
	})

	it('asks when the text is empty, because unknown counts as price', () => {
		expect(word(send({ text: null }))).toBe('needs_approval')
	})

	it('asks when an offer is linked, whatever the text says', () => {
		expect(word(send({ offerOrInvoiceLinked: true }))).toBe('needs_approval')
	})

	it('is not lifted by a Do and tell row', () => {
		const rows = [row({ tier: 'do_and_tell' })]
		expect(word(send({ audience: 'first_contact', viaDraft: true }), rows)).toBe('needs_approval')
		expect(word(send({ text: 'Our fee is 500 EUR.', viaDraft: true }), rows)).toBe('needs_approval')
	})
})

describe('evaluateSendRules: a row only tightens', () => {
	it('asks when the row for the kind is Ask', () => {
		expect(word(send(), [row({ tier: 'ask' })])).toBe('needs_approval')
	})

	it('does not apply a row for another kind', () => {
		expect(word(send(), [row({ kind: 'slack_message', tier: 'ask' })])).toBe('send_now')
	})

	it('refuses a direct call with text for a Do and tell or Check then do row', () => {
		expect(word(send({ viaDraft: false }), [row({ tier: 'do_and_tell' })])).toBe('denied')
		expect(word(send({ viaDraft: false }), [row({ tier: 'check_then_do' })])).toBe('denied')
	})

	it('lets a saved draft through a Do and tell row', () => {
		expect(word(send({ viaDraft: true }), [row({ tier: 'do_and_tell' })])).toBe('send_now')
	})

	it('asks over the amount limit of a row', () => {
		const rows = [row({ tier: 'do_and_tell', maxPerDay: 0 })]
		expect(word(send({ viaDraft: true }), rows)).toBe('needs_approval')
	})
})

describe('evaluateSendRules: the count and action type limits', () => {
	it('asks from the count that is the limit, and names the volume limit', () => {
		const rows = [row({ tier: 'do_and_tell', maxPerDay: 2 })]
		expect(word(send({ viaDraft: true, volumeToday: 1 }), rows)).toBe('send_now')
		const over = evaluateSendRules(send({ viaDraft: true, volumeToday: 2 }), rows, 'person')
		expect(over.decision).toMatchObject({ outcome: 'ask', cause: { limit: 'volume' } })
	})

	it('reads a send as the send action type, and asks when the row lists other types', () => {
		const rows = [row({ tier: 'do_and_tell', actionTypes: ['post'] })]
		const r = evaluateSendRules(send({ viaDraft: true }), rows, 'person')
		expect(r.description.actionType).toBe('send')
		expect(r.decision).toMatchObject({ outcome: 'ask', cause: { limit: 'action_type' } })
		const ok = [row({ tier: 'do_and_tell', actionTypes: ['send'] })]
		expect(word(send({ viaDraft: true }), ok)).toBe('send_now')
	})
})

describe('evaluateSendRules and the replay share one function', () => {
	it('returns exactly what decideAction returns for the description it computed', () => {
		const rows = [row({ tier: 'check_then_do' })]
		const input = send({ viaDraft: true })
		const { description, decision } = evaluateSendRules(input, rows, 'routine')
		expect(decision).toEqual(decideAction(description, rows, levelForMode(input.mode)))
		expect(description.initiator).toBe('routine')
	})
})

describe('strictestSendDecision', () => {
	it('never loosens', () => {
		expect(strictestSendDecision('send_now', 'needs_approval')).toBe('needs_approval')
		expect(strictestSendDecision('denied', 'send_now')).toBe('denied')
		expect(strictestSendDecision('needs_approval', 'denied')).toBe('denied')
		expect(strictestSendDecision('send_now', 'send_now')).toBe('send_now')
	})
})
