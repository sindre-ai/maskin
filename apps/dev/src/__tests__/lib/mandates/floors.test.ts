import { describe, expect, it } from 'vitest'
import { deriveAudience } from '../../../lib/mandates/audience'
import { decideAction } from '../../../lib/mandates/decide'
import { detectFloor, isPermanentDelete } from '../../../lib/mandates/floors'
import { detectPrice } from '../../../lib/mandates/price'
import { evaluateSendRules } from '../../../lib/mandates/send-rules'
import { describeAction } from './helpers'

const send = (overrides: Partial<Parameters<typeof detectFloor>[0]> = {}) =>
	detectFloor({
		write: true,
		isSend: true,
		kind: 'email',
		audience: 'existing_thread',
		text: 'Thanks, see you Tuesday at 10.',
		...overrides,
	})

/** One test per floor: the floor holds at Full with a Do and tell row, and only a person releases it. */
describe('hard floors', () => {
	const rowAllowingEverything = {
		id: 'r',
		agentId: null,
		kind: 'any',
		audience: null,
		initiator: null,
		tier: 'do_and_tell' as const,
		source: 'person' as const,
	}
	const floors = {
		booking: detectFloor({
			write: true,
			isSend: false,
			audience: 'internal',
			provider: 'dinero',
			tool: 'BookVoucher',
		}),
		paying: detectFloor({
			write: true,
			isSend: false,
			audience: 'internal',
			provider: 'dinero',
			tool: 'add_invoice_payment',
		}),
		invoice_send: detectFloor({
			write: true,
			isSend: false,
			audience: 'internal',
			provider: 'dinero',
			tool: 'send_trade_offer',
		}),
		first_contact: send({ audience: 'first_contact' }),
		price: send({ text: 'The price is 5.000 kr per month.' }),
		permanent_delete: detectFloor({
			write: true,
			isSend: false,
			audience: 'internal',
			permanentDelete: true,
		}),
		access_change: detectFloor({
			write: true,
			isSend: false,
			audience: 'internal',
			tool: 'update_integration_access',
		}),
		finance_write: detectFloor({
			write: true,
			isSend: false,
			audience: 'internal',
			provider: 'stripe',
			tool: 'some_new_stripe_tool',
		}),
	} as const

	for (const [id, found] of Object.entries(floors)) {
		it(`detects ${id} and nothing releases it`, () => {
			expect(found).toBe(id)
			const d = describeAction({ floor: found, kind: 'any' })
			for (const level of ['draft', 'full', 'unplaced'] as const) {
				const decision = decideAction(d, [rowAllowingEverything], level)
				expect(decision.outcome).toBe('ask')
				expect(decision.cause).toEqual({ source: 'floor', floorId: id })
			}
			// A shadow pass, a window and a mode are not inputs at all: the same call, the same answer.
			expect(decideAction({ ...d, ownWork: true, initiator: 'routine' }, [], 'full').outcome).toBe(
				'ask',
			)
		})
	}

	it('covers every floor id in the shared list', async () => {
		const { FLOOR_IDS } = await import('@maskin/shared')
		expect(Object.keys(floors).sort()).toEqual([...FLOOR_IDS].sort())
	})
})

describe('detectFloor', () => {
	it('never puts a read on a floor', () => {
		expect(
			detectFloor({
				write: false,
				isSend: false,
				audience: 'internal',
				provider: 'stripe',
				tool: 'stripe_api_write',
			}),
		).toBeNull()
	})

	it('lets an ordinary reply on an existing thread through', () => {
		expect(send()).toBeNull()
	})

	it('puts a post with no price and a public audience through', () => {
		expect(
			send({ audience: 'public', kind: 'linkedin_post', text: 'We shipped a new view today.' }),
		).toBeNull()
	})

	it('counts a text the gate cannot read as price', () => {
		expect(send({ text: null })).toBe('price')
		expect(send({ text: '   ' })).toBe('price')
	})

	it('counts a linked offer or invoice as price', () => {
		expect(send({ offerOrInvoiceLinked: true })).toBe('price')
	})

	it('puts first contact first when a send is both', () => {
		expect(send({ audience: 'first_contact', text: 'Our price is 100 EUR.' })).toBe('first_contact')
	})

	it('applies first contact and price only to sends', () => {
		expect(
			detectFloor({ write: true, isSend: false, audience: 'first_contact', text: null }),
		).toBeNull()
	})
})

describe('first contact floor for a connection request', () => {
	const rules = (
		kind: string,
		mode: 'always_allow' | 'ask_first',
		text = 'Hej Ada, jeg følger dit arbejde.',
	) =>
		evaluateSendRules(
			{
				agentId: 'a',
				kind,
				mode,
				audience: deriveAudience({ isConnectionRequest: kind === 'linkedin_connection_request' }),
				text,
				viaDraft: false,
			},
			[],
			'agent',
		)

	it('lets a connection request at Full through the floor', () => {
		const { description, decision } = rules('linkedin_connection_request', 'always_allow')
		expect(description.floor).toBeNull()
		expect(decision.outcome).toBe('allow')
	})

	it('keeps the floor for a connection request at Draft', () => {
		const { description, decision } = rules('linkedin_connection_request', 'ask_first')
		expect(description.floor).toBe('first_contact')
		expect(decision.outcome).toBe('ask')
	})

	it('keeps the floor for an InMail and a first message at Full', () => {
		for (const kind of ['linkedin_inmail', 'linkedin_message']) {
			const { description, decision } = rules(kind, 'always_allow')
			expect(description.floor).toBe('first_contact')
			expect(decision.outcome).toBe('ask')
		}
	})

	it('keeps the price floor for a connection request at Full', () => {
		const { description } = rules(
			'linkedin_connection_request',
			'always_allow',
			'Vores pris er 1.500 kr.',
		)
		expect(description.floor).toBe('price')
	})
})

describe('isPermanentDelete', () => {
	it('is a delete that cannot be undone and is not own work', () => {
		expect(isPermanentDelete({ firstWord: 'delete', reversible: false, ownWork: false })).toBe(true)
		expect(isPermanentDelete({ firstWord: 'remove', reversible: false, ownWork: false })).toBe(true)
		expect(isPermanentDelete({ firstWord: 'delete', reversible: false, ownWork: true })).toBe(false)
		expect(isPermanentDelete({ firstWord: 'delete', reversible: true, ownWork: false })).toBe(false)
		expect(isPermanentDelete({ firstWord: 'update', reversible: false, ownWork: false })).toBe(
			false,
		)
	})
})

describe('deriveAudience', () => {
	it('falls to first_contact for anything it cannot establish', () => {
		expect(deriveAudience(undefined)).toBe('first_contact')
		expect(deriveAudience({})).toBe('first_contact')
	})

	it('reads the records in order', () => {
		expect(deriveAudience({ internal: true })).toBe('internal')
		expect(deriveAudience({ public: true })).toBe('public')
		expect(deriveAudience({ inboundInThread: true })).toBe('existing_thread')
		expect(deriveAudience({ firstDegreeConnection: true })).toBe('warm_contact')
		expect(deriveAudience({ knownInCrm: true })).toBe('warm_contact')
	})

	it('treats a connection request as first contact whatever else is known', () => {
		expect(deriveAudience({ isConnectionRequest: true, knownInCrm: true })).toBe('first_contact')
	})
})

describe('detectPrice', () => {
	const prices = [
		'Det koster 1.500 kr om måneden.',
		'Prisen er kr. 2500.',
		'We charge DKK 5000 for the pilot.',
		'It is 20 EUR per seat.',
		'Just $99 a month',
		'Pro kommer til 99,-',
		'Her er vores tilbud.',
		'Vi kan give 10% rabat.',
		'Please find the invoice attached.',
		'Our pricing starts low.',
		'Honoraret er aftalt.',
		'A discount of ten percent is on the table.',
		'£5 each',
	]
	for (const text of prices) {
		it(`catches: ${text}`, () => {
			expect(detectPrice(text)).toBe('price')
		})
	}

	const plain = [
		'Tak for mødet i går, vi ses tirsdag kl. 10.',
		'Thanks, I will send the notes tomorrow.',
		'Happy to connect after the conference.',
	]
	for (const text of plain) {
		it(`passes: ${text}`, () => {
			expect(detectPrice(text)).toBe('none')
		})
	}

	it('returns unknown for no text', () => {
		expect(detectPrice(undefined)).toBe('unknown')
		expect(detectPrice('')).toBe('unknown')
	})
})
