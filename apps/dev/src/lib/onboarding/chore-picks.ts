import type { MessageQuestion } from '@maskin/shared'

/** The delivery kind stamped on the welcome message that carries the "Which job should your first digital employee take?" card. */
export const SIGNUP_CHORE_QUESTION_DELIVERY_KIND = 'signup_chore_question'

/**
 * The picks on the first question, in the order the person sees them. The label is what is drawn
 * and what the answer carries; the id is what analytics records (never the label or any typed text).
 * Plain words only: the bakery-owner test, no product terms.
 */
export const CHORE_PICKS = [
	{ id: 'quotes_invoices', label: 'Quotes and invoices' },
	{ id: 'late_payments', label: 'Late payments to chase' },
	{ id: 'customer_emails', label: 'Customer emails' },
	{ id: 'hiring', label: 'Hiring' },
	{ id: 'something_else', label: 'Something else' },
] as const

export type ChorePickId = (typeof CHORE_PICKS)[number]['id']

/** The pick id for a label on the card, or null when the label is not one of the five. */
export function chorePickIdForLabel(label: string): ChorePickId | null {
	return CHORE_PICKS.find((p) => p.label === label)?.id ?? null
}

/** Header of the card (24 characters at most, the card schema's cap). */
export const CHORE_QUESTION_HEADER = 'Your week'

/**
 * The card the Chief of Staff's welcome carries. One question, one answer. It is posted by the
 * server, not by an agent turn, so it has no asking session: the nil id stands in, and
 * reply_to_session stays off, so the answer goes to the Chief of Staff in this chat.
 */
export function buildChoreQuestion(): MessageQuestion {
	return {
		session_id: '00000000-0000-0000-0000-000000000000',
		questions: [
			{
				header: CHORE_QUESTION_HEADER,
				question: 'Which job should your first digital employee take?',
				multi_select: false,
				options: CHORE_PICKS.map((p) => ({ label: p.label })),
			},
		],
	}
}
