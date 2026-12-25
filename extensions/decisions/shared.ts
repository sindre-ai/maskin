import type { FieldDefinition, ModuleDefaultSettings } from '@maskin/module-sdk'

/** Module ID, shared between server and web definitions to ensure consistency */
export const MODULE_ID = 'decisions' as const
export const MODULE_NAME = 'Decisions'

export const DECISION_TYPE = 'decision' as const
export const DECISION_DISPLAY_NAME = 'Decision'

export const DECISION_STATUSES = ['decided', 'review due', 'checked', 'reversed']

/**
 * Where a record came from. card_answer is written by the server when a person answers a
 * decision card (tap, typed reply) or when a card's default is taken on silence. agent_reported
 * and protokol are written by the one who made the call, so they are self-reported.
 */
export const DECISION_SOURCES = ['card_answer', 'agent_reported', 'protokol'] as const
export type DecisionSource = (typeof DECISION_SOURCES)[number]

export const DECISION_OUTCOMES = ['good', 'bad', 'mixed']
export const DECISION_COLOURS = ['green', 'amber', 'red']

/**
 * Fields live in metadata. decider is an actor id. answered_via and card_id say which card answer
 * made a card_answer record, and how. A card that ended with no offered option picked has a reason
 * (dismissed, withdrawn or lapsed) instead of answered_via, and asked_at, the date it was asked. For a card_answer record, asked_by is the asking agent,
 * card_object_id the object the card sat on, options_offered a JSON list of the option labels,
 * recommended_option and chosen_option one label each (chosen is empty for a typed reply), and
 * followed_recommendation says whether the chosen option was the recommended one. Labels and ids
 * only, never card or thread text. colour and factors are only set on records
 * from Protokol: factors holds five low, medium or high ratings, comma separated, no free text.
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
	{ name: 'colour', type: 'enum', values: DECISION_COLOURS },
	{ name: 'factors', type: 'text' },
]

export const DECISIONS_DEFAULT_SETTINGS: ModuleDefaultSettings = {
	display_names: { [DECISION_TYPE]: DECISION_DISPLAY_NAME },
	statuses: { [DECISION_TYPE]: DECISION_STATUSES },
	field_definitions: { [DECISION_TYPE]: DECISION_FIELDS },
}
