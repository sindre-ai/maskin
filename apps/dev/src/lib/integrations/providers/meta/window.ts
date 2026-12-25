/**
 * Meta's reply windows, as one pure rule (tech spec, Guards). A customer who writes to us opens a
 * window; outside it a free text reply is refused by Meta, and by us first.
 *
 *  Messenger and Instagram: 24 hours from the customer's last message. After that and up to 7 days
 *    a person may still reply with the Human Agent tag. Past 7 days: no reply.
 *  WhatsApp: 24 hours from the customer's last message. After that only an approved template.
 *
 * The three Messenger tags Meta now refuses (CONFIRMED_EVENT_UPDATE, ACCOUNT_UPDATE and
 * POST_PURCHASE_UPDATE, error since 27 Apr 2026) are never produced here: the only tag this module
 * names is HUMAN_AGENT.
 */
export const HOUR_MS = 60 * 60 * 1000
export const WINDOW_MS = 24 * HOUR_MS
export const HUMAN_AGENT_MS = 7 * 24 * HOUR_MS

export type ReplyChannel = 'messenger' | 'instagram' | 'whatsapp'

export type WindowDecision =
	| { kind: 'open' }
	| { kind: 'human_agent'; tag: 'HUMAN_AGENT' }
	| { kind: 'template_only'; message: string }
	| { kind: 'closed'; code: 'WINDOW_CLOSED' | 'NO_CUSTOMER_MESSAGE'; message: string }

const hours = (ms: number) => Math.floor(ms / HOUR_MS)

/** What may be sent now, given when the customer last wrote. null: we have no record of them writing. */
export function decideWindow(
	channel: ReplyChannel,
	lastCustomerMessageAt: Date | null,
	now: Date = new Date(),
): WindowDecision {
	if (!lastCustomerMessageAt) {
		return channel === 'whatsapp'
			? {
					kind: 'template_only',
					message:
						'No message from this customer is on record, so free text is not allowed. Send an approved template instead (the draft needs template_name).',
				}
			: {
					kind: 'closed',
					code: 'NO_CUSTOMER_MESSAGE',
					message:
						'No message from this customer is on record, so the reply window cannot be checked. Nothing was sent. Replies only go to people who wrote to us.',
				}
	}
	const age = now.getTime() - lastCustomerMessageAt.getTime()
	if (age <= WINDOW_MS) return { kind: 'open' }
	if (channel === 'whatsapp') {
		return {
			kind: 'template_only',
			message: `The customer last wrote ${hours(age)} hours ago, outside WhatsApp's 24-hour window. Free text is refused. Send an approved template instead (the draft needs template_name).`,
		}
	}
	if (age <= HUMAN_AGENT_MS) return { kind: 'human_agent', tag: 'HUMAN_AGENT' }
	return {
		kind: 'closed',
		code: 'WINDOW_CLOSED',
		message: `The customer last wrote ${Math.floor(age / (24 * HOUR_MS))} days ago, past the 7 days Meta allows with the Human Agent tag. Nothing was sent.`,
	}
}
