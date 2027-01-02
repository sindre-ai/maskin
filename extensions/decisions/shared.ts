import type { FieldDefinition, ModuleDefaultSettings } from '@maskin/module-sdk'

/** Module ID, shared between server and web definitions to ensure consistency */
export const MODULE_ID = 'decisions' as const
export const MODULE_NAME = 'Decisions'

export const DECISION_TYPE = 'decision' as const
export const DECISION_DISPLAY_NAME = 'Decision'

/**
 * proposed: written from what was seen, waiting for a person to confirm it (becomes decided) or
 * drop it (becomes discarded, what was shown is kept).
 */
export const DECISION_STATUSES = [
	'proposed',
	'decided',
	'review due',
	'checked',
	'reversed',
	'discarded',
]

/**
 * Where a record came from. card_answer is written by the server when a person answers a
 * decision card (tap, typed reply) or when a card's default is taken on silence. action is written
 * by the server from what was done (a status move, a merge, a trigger switched), with the message
 * of the person who asked linked in allowed_by_kind and allowed_by_id. agent_reported
 * and protokol are written by the one who made the call, so they are self-reported.
 */
export const DECISION_SOURCES = ['card_answer', 'action', 'agent_reported', 'protokol'] as const
export type DecisionSource = (typeof DECISION_SOURCES)[number]

export const DECISION_OUTCOMES = ['good', 'bad', 'mixed']
export const DECISION_COLOURS = ['green', 'amber', 'red']

/** What a person did that counts as evidence of a decision. See DECISION_FIELDS. */
export const DECISION_EVIDENCE_MARKS = ['edited', 'ignored', 'reverted'] as const
export type DecisionEvidenceMark = (typeof DECISION_EVIDENCE_MARKS)[number]

/**
 * Fields live in metadata. decider is an actor id. answered_via and card_id say which card answer
 * made a card_answer record, and how. A card that ended with no offered option picked has a reason
 * (dismissed, withdrawn or lapsed) instead of answered_via, and asked_at, the date it was asked. For a card_answer record, asked_by is the asking agent,
 * card_object_id the object the card sat on, options_offered a JSON list of the option labels,
 * recommended_option and chosen_option one label each (chosen is empty for a typed reply), and
 * followed_recommendation says whether the chosen option was the recommended one. Labels and ids
 * only, never card or thread text. colour and factors are only set on records
 * from Protokol: factors holds five low, medium or high ratings, comma separated, no free text.
 *
 * evidence lists what a person did that counts as evidence without words: edited, ignored,
 * reverted, comma separated, never any text. reverted_by is an actor id and reverted_at a date.
 */
export const DECISION_FIELDS: FieldDefinition[] = [
	{ name: 'what', type: 'text' },
	{ name: 'decider', type: 'text' },
	{ name: 'assumptions', type: 'text' },
	{ name: 'reversal_criteria', type: 'text' },
	{ name: 'review_date', type: 'date' },
	{ name: 'outcome', type: 'enum', values: DECISION_OUTCOMES },
	{ name: 'allowed_by', type: 'text' },
	{ name: 'source', type: 'enum', values: [...DECISION_SOURCES] },
	{ name: 'answered_via', type: 'enum', values: ['tap', 'typed', 'default'] },
	{ name: 'card_id', type: 'text' },
	{ name: 'reason', type: 'enum', values: ['dismissed', 'withdrawn', 'lapsed'] },
	{ name: 'asked_at', type: 'text' },
	{ name: 'asked_by', type: 'text' },
	{ name: 'card_object_id', type: 'text' },
	{ name: 'options_offered', type: 'text' },
	{ name: 'recommended_option', type: 'text' },
	{ name: 'chosen_option', type: 'text' },
	{ name: 'followed_recommendation', type: 'enum', values: ['yes', 'no', 'typed'] },
	{ name: 'action_kind', type: 'enum', values: ['status_move', 'merge', 'trigger_toggle'] },
	{ name: 'action_key', type: 'text' },
	{ name: 'target_type', type: 'text' },
	{ name: 'target_id', type: 'text' },
	{ name: 'from_status', type: 'text' },
	{ name: 'to_status', type: 'text' },
	{ name: 'allowed_by_kind', type: 'enum', values: ['chat_message', 'comment'] },
	{ name: 'allowed_by_id', type: 'text' },
	{ name: 'acted_by', type: 'text' },
	{ name: 'colour', type: 'enum', values: DECISION_COLOURS },
	{ name: 'factors', type: 'text' },
	{ name: 'evidence', type: 'text' },
	{ name: 'reverted_by', type: 'text' },
	{ name: 'reverted_at', type: 'date' },
]

export const DECISIONS_DEFAULT_SETTINGS: ModuleDefaultSettings = {
	display_names: { [DECISION_TYPE]: DECISION_DISPLAY_NAME },
	statuses: { [DECISION_TYPE]: DECISION_STATUSES },
	field_definitions: { [DECISION_TYPE]: DECISION_FIELDS },
}
