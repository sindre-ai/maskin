import { COMPARISON_RE } from './outcome-check'

/** Statuses a bet may only move into when its success event can be counted. */
const COUNTED_BET_STATUSES: readonly string[] = ['active', 'live']

const EVENT_NAME_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
const NONE_LABEL = 'none, internal'

export const SUCCESS_EVENT_FORMAT_HELP = [
	'This bet cannot move to active or live until its success event can be counted. Write metadata.success_event in one of three forms, parts split by " | ":',
	'1. Event: "signup_completed | threshold: >= 10" (optional extra part: "filter: plan = pro"). The name is snake_case.',
	'2. Query: "Weekly trial starts | states: confirmed, reverted | threshold: >= 10". The saved query name, then the outcome states it counts (at least one).',
	'3. None, internal: "none, internal | guard: live bets with an uncountable success event | threshold: <= 0".',
	'The threshold is an operator (>=, <=, >, <, =) and a number.',
].join('\n')

function isThreshold(part: string | undefined): boolean {
	if (!part?.startsWith('threshold:')) return false
	return COMPARISON_RE.test(part.slice('threshold:'.length).trim())
}

function hasText(part: string | undefined, label: string): boolean {
	return !!part?.startsWith(`${label}:`) && part.slice(label.length + 1).trim().length > 0
}

/** True when the text fits one of the three written forms. */
export function isCountableSuccessEvent(value: unknown): boolean {
	if (typeof value !== 'string') return false
	const parts = value
		.trim()
		.split(/\s\|\s/)
		.map((p) => p.trim())
	const [head, second, third, fourth] = parts
	if (!head || parts.length < 2 || parts.length > 4) return false

	if (head === NONE_LABEL) {
		return parts.length === 3 && hasText(second, 'guard') && isThreshold(third)
	}
	if (second?.startsWith('states:')) {
		const states = second
			.slice('states:'.length)
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
		return parts.length === 3 && states.length > 0 && isThreshold(third)
	}
	if (!EVENT_NAME_RE.test(head) || !isThreshold(second)) return false
	if (parts.length === 2) return true
	return parts.length === 3 && hasText(third, 'filter') && fourth === undefined
}

/**
 * The refusal text for a status change that the success event does not allow, or null when the
 * change may go ahead. Only a bet moving INTO active or live is checked: a bet already there is
 * never blocked on an edit. The metadata is the field as it will be after the write.
 */
export function successEventRefusal(input: {
	type: string
	fromStatus: string
	toStatus: string | undefined
	metadata: Record<string, unknown> | null | undefined
}): string | null {
	const { type, fromStatus, toStatus, metadata } = input
	if (type !== 'bet' || !toStatus || toStatus === fromStatus) return null
	if (!COUNTED_BET_STATUSES.includes(toStatus)) return null
	if (isCountableSuccessEvent(metadata?.success_event)) return null
	return SUCCESS_EVENT_FORMAT_HELP
}

/** Thrown by the write behind PATCH /objects/{id} and a card tap. Nothing was written. */
export class SuccessEventRefusedError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'SuccessEventRefusedError'
	}
}
