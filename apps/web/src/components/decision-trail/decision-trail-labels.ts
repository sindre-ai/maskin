import type { DecisionTrailRow, DecisionTrailSource } from '@/lib/api'

/** What the page says when the records do not hold a value: never an empty field. */
export const NOT_RECORDED = 'Not recorded'

export const SELF_REPORTED_NOTE =
	'Records marked self-reported are written by the agent or tool that made the call. This is a record of decisions, not an audit trail.'

export const SOURCE_LABEL: Record<DecisionTrailSource, string> = {
	card_answer: 'Card answer',
	agent_reported: 'Agent reported',
	protokol: 'Protokol',
}

export const OUTCOME_LABEL: Record<string, string> = {
	good: 'Worked',
	bad: 'Did not work',
	mixed: 'Mixed',
}

export const STATUS_LABEL: Record<string, string> = {
	decided: 'Decided',
	'review due': 'Review due',
	checked: 'Checked',
	reversed: 'Reversed',
}

/** The outcome of one row. A Protokol record still waiting for its answer says where it was asked. */
export function outcomeText(row: DecisionTrailRow): string {
	if (row.outcome) return OUTCOME_LABEL[row.outcome] ?? row.outcome
	if (row.askedInProtokol) return 'Asked in Protokol'
	return 'Not checked yet'
}

/** A linked item is its type and its id, never its title. */
export function linkText(link: { type: string; id: string }): string {
	return `${link.type} ${link.id.slice(0, 8)}`
}
