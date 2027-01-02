import { FEATURE_AREAS, isFlowStep } from '@maskin/shared'

/**
 * What the iPhone app may send through `POST /api/telemetry/client`: the event names and, per
 * event, the property keys and the shape of each value. Anything else is refused, so a name, a
 * message or a search query cannot ride along. Names and keys match the web events and the
 * "Product tracking plan"; the base fields (workspace_id, actor_id, actor_type, surface,
 * feature_area) are set by the server and are not allowed from the client.
 */

// An id or slug: no spaces, so a sentence does not fit.
const ID = /^[A-Za-z0-9_-]{1,64}$/
// A short label such as a screen name ("For you"). Words only, no sentences.
const LABEL = /^[A-Za-z0-9 _.:-]{1,40}$/
// Several ids or slugs joined by commas ("agent,from"): a fixed list of categories, no sentences.
const ID_LIST = /^[A-Za-z0-9_-]{1,32}(,[A-Za-z0-9_-]{1,32}){0,7}$/

type ValueRule = 'id' | 'idlist' | 'label' | 'int' | 'bool' | readonly string[]

const CARD_KIND = ['decision', 'thread'] as const

// Caller ID from contacts: whether the phone has Maskin switched on, and how many numbers it holds
// as a bucket. Never a number or a name.
const CALLER_ID_STATUS = ['enabled', 'disabled', 'unknown'] as const
const CALLER_ID_NUMBERS_BUCKET = ['0', '1_100', '101_500', '501_1000', '1000_plus'] as const

export const EVENT_PROPERTIES: Record<string, Record<string, ValueRule>> = {
	app_installed: {},
	first_sign_in: {},
	app_opened: {},
	app_active: { utc_day: 'id' },
	screen_viewed: { screen: 'label', feature_area: FEATURE_AREAS },
	push_permission_granted: {},
	push_permission_denied: {},
	push_notification_opened: { notification_id: 'id', type: 'id' },
	foryou_card_shown: { card_kind: CARD_KIND, card_id: 'id' },
	foryou_card_action: { card_kind: CARD_KIND, card_id: 'id', action_id: 'id' },
	chat_session_started: {
		entity_id: 'id',
		entity_type: ['session'],
		source: ['iphone'],
		entry_point: 'id',
		participant_count: 'int',
		entry_agent_role: 'id',
	},
	// The success event of the Chat redesign bet: a person picked an answer on a question card.
	// Whole seconds from the card coming on screen to the tap. Never the question or the answer.
	question_answered: { seconds_since_shown: 'int' },
	object_created: {
		entity_id: 'id',
		entity_type: ['object'],
		source: ['iphone'],
		object_subtype: 'id',
	},
	object_updated: {
		object_id: 'id',
		mutation_type: 'id',
		via: ['single', 'bulk'],
		bulk_batch_size: 'int',
	},
	object_viewed: { entity_id: 'id', entity_type: ['object'], object_type: 'id' },
	// The Chats list events: buckets and categories only, never a chat title, id or search text.
	chat_opened_from_list: {
		source: 'id',
		section: 'id',
		position_bucket: 'id',
		marker: 'id',
		filter: 'id',
		group_by: 'id',
	},
	chat_row_action: { action: 'id', via: 'id' },
	chat_list_search_used: { result_count_bucket: 'id', operators: 'idlist' },
	// Stop pressed on a reply that was still being written, as on the web.
	chat_stop_clicked: {
		entity_id: 'id',
		entity_type: ['session'],
		session_id: 'id',
		chat_activity_card: 'bool',
		seconds_running: 'int',
	},
	// The full-screen message view: opened, and a message sent from it. Platform and length only,
	// never the text. Same names as the web events (platform web, char_count).
	composer_expanded: { platform: ['web', 'iphone'], char_count: 'int' },
	composer_expanded_send: { platform: ['web', 'iphone'], char_count: 'int' },
	// A result opened from the Search tab. Counts, kinds and ids only, never the words typed. The
	// surface (iphone) is set by this route, so the phone does not send it.
	search_result_opened: {
		entity_id: 'id',
		entity_type: 'id',
		result_group: 'id',
		position: 'int',
		result_count: 'int',
		has_query: 'bool',
	},
	caller_id_status: { status: CALLER_ID_STATUS, numbers_bucket: CALLER_ID_NUMBERS_BUCKET },
	// The two generic step events from the plan, for flows with no screen of their own. The phone's
	// first-launch steps (push permission shown, chat sent, reply received, first screen with
	// content, computer view) are flow_step with flow iphone_first_launch. The flow and step must
	// be a pair from FLOW_STEPS in @maskin/shared, checked in checkClientEvent.
	flow_step: { flow: 'id', step: 'id', flow_id: 'id', duration_ms: 'int' },
	flow_error: { flow: 'id', step: 'id', error_category: 'id' },
}

// What the Apple Watch may send through `POST /api/telemetry/watch`: the five moments of the
// Talk with any agent from the wrist bet. Counts, ids and categories only. No question text,
// answer text, chat title or agent name. The server stamps these events `surface: watch`.
const SPOKEN_ANSWERS = ['when_i_spoke', 'always', 'off'] as const
// Where the answer was spoken: on the answer screen, or in Live mode.
const ANSWER_SOURCE = ['answer', 'live'] as const

export const WATCH_EVENT_PROPERTIES: Record<string, Record<string, ValueRule>> = {
	// An answer started being read aloud. Words read and words in the whole answer.
	watch_answer_spoken: {
		setting: SPOKEN_ANSWERS,
		spoken_words: 'int',
		answer_words: 'int',
		source: ANSWER_SOURCE,
	},
	// Stop pressed while an answer was being read. Milliseconds since the speech began, so the
	// share stopped within 2 seconds can be read.
	watch_answer_stopped: { source: ANSWER_SOURCE, ms_since_speech_start: 'int' },
	// An earlier chat opened from the Chats list. The chat's id only.
	watch_chat_opened: { entity_id: 'id' },
	// A new chat started with an agent. The chat's id only.
	watch_chat_started: { entity_id: 'id' },
	// A Live turn finished: the answer came in. Which turn of the conversation, and whether it was
	// read aloud (false when the watch was muted).
	watch_live_turn_completed: { turn: 'int', spoken: 'bool' },
}

// Keys that usually hold a person's words or identity. Told apart from "unknown key" so the
// 400 says why the key can never be added to the list by accident.
const FREE_TEXT_KEY =
	/(^|_)(name|email|title|text|content|message|body|summary|description|subject|query|label|note|phone|comment|prompt|address|error|reason)(_|$)/i

export interface ClientEventProblem {
	/** Where in the request, for example `events[2].properties.query`. */
	path: string
	message: string
}

function valueProblem(rule: ValueRule, value: string | number | boolean): string | null {
	if (rule === 'int') {
		return typeof value === 'number' && Number.isInteger(value) && value >= 0
			? null
			: 'must be a whole number, zero or more'
	}
	if (rule === 'bool') return typeof value === 'boolean' ? null : 'must be true or false'
	if (typeof value !== 'string') return 'must be a string'
	if (rule === 'idlist')
		return ID_LIST.test(value) ? null : 'must be a short list of ids joined by commas'
	if (rule === 'id')
		return ID.test(value) ? null : 'must be an id or slug (letters, digits, _ or -)'
	if (rule === 'label') return LABEL.test(value) ? null : 'must be a short label'
	return rule.includes(value) ? null : `must be one of ${rule.join(', ')}`
}

/** The first thing wrong with one event, or null. `index` is its place in the batch. */
export function checkClientEvent(
	index: number,
	name: string,
	properties: Record<string, string | number | boolean>,
	table: Record<string, Record<string, ValueRule>> = EVENT_PROPERTIES,
): ClientEventProblem | null {
	const allowed = table[name]
	if (!allowed) {
		return { path: `events[${index}].name`, message: `Event name "${name}" is not allowed` }
	}
	for (const [key, value] of Object.entries(properties)) {
		const path = `events[${index}].properties.${key}`
		const rule = allowed[key]
		if (rule === undefined) {
			return {
				path,
				message: FREE_TEXT_KEY.test(key)
					? `Property "${key}" looks like free text and is never accepted`
					: `Property "${key}" is not allowed on "${name}"`,
			}
		}
		const problem = valueProblem(rule, value)
		if (problem) return { path, message: `Property "${key}" ${problem}` }
	}
	if (name === 'flow_step' || name === 'flow_error') {
		const { flow, step } = properties
		if (typeof flow !== 'string' || typeof step !== 'string' || !isFlowStep(flow, step)) {
			return {
				path: `events[${index}].properties.step`,
				message: `"${name}" needs a flow and a step that are in the shared step list`,
			}
		}
	}
	return null
}

/** The same check for a batch from the watch, against its own list. */
export function checkWatchEvent(
	index: number,
	name: string,
	properties: Record<string, string | number | boolean>,
): ClientEventProblem | null {
	return checkClientEvent(index, name, properties, WATCH_EVENT_PROPERTIES)
}
