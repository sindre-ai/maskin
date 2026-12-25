/**
 * How a decision record is stored, as the review job reads it. The record is an object of type
 * decision (seeded by the task "Record each decision when a card is answered"); the keys and
 * statuses below follow the Decision ledger spec, section "Solution sketch". If that task names
 * them differently, change them here and nowhere else.
 */
export const DECISION_TYPE = 'decision'

export const DECISION_STATUS = {
	decided: 'decided',
	reviewDue: 'review_due',
	checked: 'checked',
} as const

export const DECISION_FIELD = {
	/** YYYY-MM-DD. The day the decider is asked if it worked. */
	reviewDate: 'review_date',
	/** card_answer, agent_reported or protokol. */
	source: 'source',
	/** The actor id of who decided: a person or an agent. */
	decider: 'decider',
	/** good, bad or mixed, written when the check is answered. */
	outcome: 'outcome',
} as const

export const DECISION_SOURCE = {
	cardAnswer: 'card_answer',
	agentReported: 'agent_reported',
	protokol: 'protokol',
} as const

/** Sources the ledger asks and counts. A protokol record is asked in Protokol, and counted there. */
export const LEDGER_ASKED_SOURCES: readonly string[] = [
	DECISION_SOURCE.cardAnswer,
	DECISION_SOURCE.agentReported,
]

export const OUTCOMES = ['good', 'bad', 'mixed'] as const
export type DecisionOutcome = (typeof OUTCOMES)[number]

/** The buttons on the review card, by the label a person taps. A tap posts the label as a reply. */
export const OUTCOME_LABELS: Record<DecisionOutcome, string> = {
	good: 'It worked',
	bad: 'It did not work',
	mixed: 'Mixed',
}

export function outcomeOfLabel(content: string): DecisionOutcome | null {
	const text = content.trim().toLowerCase()
	for (const outcome of OUTCOMES) {
		if (OUTCOME_LABELS[outcome].toLowerCase() === text) return outcome
	}
	return null
}

/** Marks a card as the review ask of one record. Set by the server only. */
export const REVIEW_CARD_METADATA_KEY = 'decision_review'
