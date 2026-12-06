import { z } from 'zod'

/**
 * Where a check comes from. Every check carries one, so "why did this go out" also answers
 * "which law, standard or rule did it pass". The gate treats them alike: a fail or an unknown
 * moves the action up a tier, never down.
 */
export const CHECK_SOURCES = [
	'law', // law and regulation: consent, opt-out, marketing rules
	'standard', // standards and our own policy: wording rules, language, do-not-contact, hold flags
	'experience', // past experience: the replay set, cancels and edits after release
	'process', // process gates: hold gates, pilot flows, the hash and author checks
	'source_fact', // source facts: calendar, CRM, the thread
] as const
export type CheckSource = (typeof CHECK_SOURCES)[number]

export const CHECK_RESULTS = ['pass', 'fail', 'unknown'] as const
export type CheckLineResult = (typeof CHECK_RESULTS)[number]

/**
 * The checks the workspace knows by id, each with the one source it belongs to. A line from a
 * checker must name a check from this list, and the source on the line must be the listed one,
 * so a check cannot be filed under a source that makes it look stronger than it is.
 *
 * The first four are the checks the agents already ran from their skills (do-not-contact,
 * wording rules, consent, hold gates). They are tagged here so they come back through the one
 * result the gate reads. The last two are run by the server itself on every result.
 */
export const CHECK_REGISTRY = {
	do_not_contact: { source: 'standard', label: 'Recipient is not on a do-not-contact list' },
	protect_and_investor_flags: {
		source: 'standard',
		label: 'Recipient has no protect flag, investor or board seat',
	},
	wording_rules: { source: 'standard', label: 'Wording rules and house voice' },
	value_wording: { source: 'standard', label: 'Value proposition wording' },
	language_matches: { source: 'standard', label: 'Language matches the thread' },
	no_hidden_terms: { source: 'standard', label: 'No money, price or terms hidden in the text' },
	consent_opt_out: { source: 'law', label: 'Consent and opt-out are respected' },
	ai_disclosure: { source: 'law', label: 'A person is told they talk to an AI where required' },
	hold_gates: { source: 'process', label: 'No hold flag, pilot flow or owner approval pending' },
	thread_has_inbound: { source: 'source_fact', label: 'The recipient wrote in this thread' },
	recipient_matches_thread: { source: 'source_fact', label: 'Recipient is the thread counterpart' },
	calendar_readback: {
		source: 'source_fact',
		label: 'Calendar shows the event at the stated time',
	},
	no_contradiction_with_thread: {
		source: 'source_fact',
		label: 'The text does not contradict the thread',
	},
	past_experience_replay: {
		source: 'experience',
		label: 'Matches what the owner approved in the replay set',
	},
	draft_hash_matches: { source: 'process', label: 'The checked text is the text to be sent' },
	checker_not_author: { source: 'process', label: 'The checker is not the draft author' },
} as const satisfies Record<string, { source: CheckSource; label: string }>

export type CheckId = keyof typeof CHECK_REGISTRY

/** The two checks the server runs itself. A checker cannot report them, it would only be claiming them. */
export const SERVER_CHECK_IDS: readonly CheckId[] = ['draft_hash_matches', 'checker_not_author']

export interface CheckLine {
	id: string
	source: CheckSource
	result: CheckLineResult
	/** Short evidence: what was read and what it showed. Never the message text itself. */
	evidence: string
}

export const checkLineInputSchema = z
	.object({
		id: z.string().min(1).max(60),
		source: z.enum(CHECK_SOURCES),
		result: z.enum(CHECK_RESULTS),
		evidence: z.string().min(1).max(500),
	})
	.strict()

export type CheckLineInput = z.infer<typeof checkLineInputSchema>

/** Why a set of lines cannot be stored, in words for the checker. Null when they are fine. */
export function explainInvalidLines(lines: readonly CheckLineInput[]): string | null {
	if (lines.length === 0) return 'Send at least one check line.'
	const seen = new Set<string>()
	for (const line of lines) {
		const known = (CHECK_REGISTRY as Record<string, { source: CheckSource }>)[line.id]
		if (!known) {
			return `Unknown check "${line.id}". Use one of: ${Object.keys(CHECK_REGISTRY)
				.filter((id) => !SERVER_CHECK_IDS.includes(id as CheckId))
				.join(', ')}.`
		}
		if (SERVER_CHECK_IDS.includes(line.id as CheckId)) {
			return `"${line.id}" is run by the server on every result. Leave it out.`
		}
		if (known.source !== line.source) {
			return `Check "${line.id}" belongs to the source "${known.source}", not "${line.source}".`
		}
		if (seen.has(line.id)) return `Check "${line.id}" appears twice.`
		seen.add(line.id)
	}
	return null
}

/**
 * The verdict of a result, worked out from its lines and never taken from the caller: any fail
 * is a fail, otherwise any unknown is an unknown, otherwise a pass. So a checker cannot report
 * a pass over a line it could not establish.
 */
export function verdictOf(lines: readonly Pick<CheckLine, 'result'>[]): CheckLineResult {
	if (lines.some((l) => l.result === 'fail')) return 'fail'
	if (lines.length === 0 || lines.some((l) => l.result === 'unknown')) return 'unknown'
	return 'pass'
}
