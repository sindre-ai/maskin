import {
	type FlowErrorCategory,
	type FlowName,
	type FlowStepName,
	buildFlowErrorProps,
	buildFlowStepProps,
	createFlowClock,
	featureAreaForEvent,
} from '@maskin/shared'
import type { CaptureOptions } from 'posthog-js'
import { getStoredActor } from './auth'
import type { CardKind } from './foryou-card-kind'
import { capture, isPosthogReady } from './posthog'

export type AnalyticsProps = Record<string, string | number | boolean | null | undefined>

export function trackEvent(
	name: string,
	props: AnalyticsProps = {},
	options?: CaptureOptions,
): void {
	try {
		capture(name, props, options)
	} catch {
		// Analytics must never break the UI.
	}
	if (isPosthogReady()) return
	try {
		const actor = getStoredActor()
		const payload = {
			ts: new Date().toISOString(),
			name,
			actorId: actor?.id ?? null,
			...props,
		}
		console.info('[analytics]', payload)
	} catch {
		// Analytics must never break the UI.
	}
}

// Typed helpers for the v1 PostHog event taxonomy (bet + agent loop). Super
// properties `workspace_id` / `actor_id` / `actor_type` are registered once
// per workspace mount and travel on every capture, so call sites only supply
// the per-event contract: entity_id, entity_type, source, flow_id, plus any
// event-specific fields.

export type TaxonomyEntityType =
	| 'object'
	| 'actor'
	| 'agent'
	| 'bet'
	| 'task'
	| 'insight'
	| 'knowledge'
	| 'meeting'
	| 'session'
	| 'trigger'
	| 'relationship'
	| 'file'
	| 'loop'
	| 'conversation'
	| 'direct_message'

// `file_viewer` was added so `comment_posted.source` can attribute review
// comments back to the viewer surface — required for the "≥40% comment-after-
// view within 24h" success criterion on the file-review viewer bet.
type EventSource = 'web' | 'mcp' | 'trigger' | 'file_viewer'

interface BaseProps {
	entity_id: string
	entity_type: TaxonomyEntityType
	source?: EventSource
	flow_id?: string | null
}

function fillBase(p: BaseProps): AnalyticsProps {
	return {
		entity_id: p.entity_id,
		entity_type: p.entity_type,
		source: p.source ?? 'web',
		flow_id: p.flow_id ?? null,
	}
}

export function trackBetCreated(p: BaseProps & { entity_type: 'bet' }): void {
	trackEvent('bet_created', fillBase(p))
}

// Fires on server-confirmed create for the three CreatePicker paths. Payload
// shape mirrors `bet_created` so `object_create_completion_rate_60s` can pair
// the create event with the first title/field edit against the same entity_id.
// `object_subtype` carries the object's `type` column (bet/insight/…), since
// entity_type is fixed to 'object' for the taxonomy row.

export function trackObjectCreated(
	p: BaseProps & { entity_type: 'object'; object_subtype: string },
): void {
	trackEvent('object_created', { ...fillBase(p), object_subtype: p.object_subtype })
}

export function trackAgentCreated(p: BaseProps & { entity_type: 'agent' }): void {
	trackEvent('agent_created', fillBase(p))
}

// Success metric for the standalone-trigger detail bet: counts completed
// standalone-trigger saves through the trigger detail screen per week.
export function trackTriggerUpdated(p: BaseProps & { entity_type: 'trigger' }): void {
	trackEvent('trigger_updated', fillBase(p))
}

export function trackBetStatusChanged(
	p: BaseProps & { entity_type: 'bet' | 'task' | 'insight'; from: string; to: string },
): void {
	trackEvent('bet_status_changed', { ...fillBase(p), from: p.from, to: p.to })
}

export function trackBetArchived(p: BaseProps & { entity_type: 'bet' }): void {
	trackEvent('bet_archived', fillBase(p))
}

// `plan` and `trial_state` are categories read from the cached billing state at the
// moment the session starts (never an amount); they are left out when that state has
// not loaded yet.
// The Agents page has its roster on screen with every agent's status settled. `duration_ms` runs
// from entering the route to that moment.
// PostHog adds `$pathname` itself.
export function trackAgentsRosterRendered(p: {
	duration_ms: number
	workspace_id: string
	agent_count: number
	active_count: number
}): void {
	trackEvent('agents_roster_rendered', p)
}

// The work-state popover on an Objects list row (bet work state roll-up). `state` is the work
// state shown on the row, `object_type` the row's object type. Success measure: popover opens from
// at least 2 people, and how many go on to open a session from it.
export function trackWorkStatePopoverOpened(p: { state: string; object_type: string }): void {
	trackEvent('object_work_state_popover_opened', p)
}

// Open session clicked inside the work-state popover. `from_popover` is always true; it is there so
// the same event name can later come from the page banner without a rename.
export function trackWorkStateOpenSessionClicked(p: { state: string; object_type: string }): void {
	trackEvent('object_work_state_open_session_clicked', { ...p, from_popover: true })
}

// Ask for an update clicked on a stalled bet or task banner and the comment was posted. One event per
// post, with the type of the object. Never the text or the driver's name.
export function trackAskForUpdateSent(p: { object_type: string }): void {
	trackEvent('ask_for_update_sent', p)
}

// A person added a tag to an agent on its page. Counts only: `tag_count_after` is how many tags
// the agent has now. Never the tag text, because tags are free text and can name customers.
export function trackAgentTeamTagAdded(p: { tag_count_after: number; source: 'agent_page' }): void {
	trackEvent('agent_team_tag_added', p)
}

export function trackAgentSessionStarted(
	p: BaseProps & { entity_type: 'session'; plan?: string; trial_state?: string },
): void {
	const { plan, trial_state, ...base } = p
	trackEvent('agent_session_started', {
		...fillBase(base),
		...(plan ? { plan } : {}),
		...(trial_state ? { trial_state } : {}),
	})
}

// A person who arrived through the button in a summary email (the link carries
// `?surface=email`; the `surface` property itself stays `web` on every web event).
// `email_return` is the success event of the summary email bet: it fires once per
// browser session, on the first app_active or For You event of that arrival. The tag
// is noted at module load because the router may rewrite the URL before the first
// event. Never carries the address, the text or a title.
const EMAIL_ARRIVAL_KEY = 'maskin-email-arrival'
// Which part of the mail the button sat in (`&block=` on the link): the summary, a flow, or the
// Marketplace pick. Anything else is dropped.
const EMAIL_BLOCK_KEY = 'maskin-email-arrival-block'
// The daily mail names the part of the mail a link sits in: its security card, the new and waiting
// cards, the "more waiting" link, the Open button (summary) and the footer.
const EMAIL_BLOCKS = [
	'summary',
	'flow',
	'pick',
	'security',
	'new',
	'waiting',
	'more',
	'footer',
] as const
// The card a mail link opened (`/objects/<id>`), so only that card's answer counts as answered
// from the mail. A link to the workspace home names none: any card answered after it counts.
const EMAIL_OBJECT_KEY = 'maskin-email-arrival-object'
const OBJECT_PATH =
	/\/objects\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i
export type EmailReturnVia =
	| 'app_active'
	| 'foryou_card_shown'
	| 'foryou_card_action'
	| 'foryou_card_marked_read'

function noteEmailArrival(search: string, pathname = ''): void {
	try {
		const params = new URLSearchParams(search)
		if (params.get('surface') !== 'email') return
		if (sessionStorage.getItem(EMAIL_ARRIVAL_KEY) === null) {
			sessionStorage.setItem(EMAIL_ARRIVAL_KEY, 'pending')
			const objectId = OBJECT_PATH.exec(pathname)?.[1]
			if (objectId) sessionStorage.setItem(EMAIL_OBJECT_KEY, objectId.toLowerCase())
			const block = params.get('block')
			if (EMAIL_BLOCKS.some((b) => b === block))
				sessionStorage.setItem(EMAIL_BLOCK_KEY, block as string)
		}
	} catch {
		// No storage: no arrival is recorded, which only means no email_return.
	}
}

if (typeof window !== 'undefined')
	noteEmailArrival(window.location.search, window.location.pathname)

// Returns true when it sent the event.
export function trackEmailReturn(via: EmailReturnVia, search?: string): boolean {
	let block: string | null = null
	try {
		if (search !== undefined) noteEmailArrival(search)
		if (sessionStorage.getItem(EMAIL_ARRIVAL_KEY) !== 'pending') return false
		sessionStorage.setItem(EMAIL_ARRIVAL_KEY, 'sent')
		block = sessionStorage.getItem(EMAIL_BLOCK_KEY)
	} catch {
		return false
	}
	trackEvent('email_return', block ? { via, block } : { via })
	return true
}

/**
 * True when this card was reached through a link in the daily mail: the session arrived with
 * `?surface=email`, and either the link opened this very card or it opened no particular card.
 * Read by the card-answer event, so its `surface` property says `email` for an answer that came
 * from the mail.
 */
export function cameFromEmail(cardId: string): boolean {
	try {
		if (sessionStorage.getItem(EMAIL_ARRIVAL_KEY) === null) return false
		const opened = sessionStorage.getItem(EMAIL_OBJECT_KEY)
		return opened === null || opened === cardId.toLowerCase()
	} catch {
		return false
	}
}

/**
 * The answer a mail button chose, from `?surface=email&answer=<option id>` on the page address, or
 * null. The card only marks that option; the person still taps it to confirm, nothing is posted.
 */
export function emailAnswerHint(search?: string): string | null {
	try {
		const params = new URLSearchParams(
			search ?? (typeof window === 'undefined' ? '' : window.location.search),
		)
		if (params.get('surface') !== 'email') return null
		const answer = params.get('answer')
		return answer && /^[a-z0-9_]{1,80}$/.test(answer) ? answer : null
	} catch {
		return null
	}
}

// A person who opened the app by clicking a browser (Web Push) notification. The server
// tags the link with `?notification=<id>&notification_type=<type>`. `notification_opened`
// fires once per notification, after sign-in is known so it lands on the person. Only an id
// and a type from a fixed shape are accepted; anything else is dropped, so no text rides in.
// The iPhone app sends its own push_notification_opened with the same two properties.
const NOTIFICATION_ARRIVAL_KEY = 'maskin-notification-arrival'
const NOTIFICATION_OPENED_KEY = 'maskin-notification-opened'
const NOTIFICATION_ID = /^[A-Za-z0-9_-]{1,64}$/
const NOTIFICATION_TYPE = /^[a-z0-9_]{1,40}$/

function noteNotificationArrival(search: string): void {
	try {
		const params = new URLSearchParams(search)
		const id = params.get('notification')
		if (!id || !NOTIFICATION_ID.test(id)) return
		const type = params.get('notification_type')
		sessionStorage.setItem(
			NOTIFICATION_ARRIVAL_KEY,
			JSON.stringify({ id, type: type && NOTIFICATION_TYPE.test(type) ? type : null }),
		)
	} catch {
		// No storage: no arrival is recorded, which only means no notification_opened.
	}
}

if (typeof window !== 'undefined') noteNotificationArrival(window.location.search)

// Returns true when it sent the event. A reload of the same link sends nothing the second time.
export function trackNotificationOpened(search?: string): boolean {
	let arrival: { id: string; type: string | null }
	try {
		if (search !== undefined) noteNotificationArrival(search)
		const raw = sessionStorage.getItem(NOTIFICATION_ARRIVAL_KEY)
		if (!raw) return false
		arrival = JSON.parse(raw)
		if (sessionStorage.getItem(NOTIFICATION_OPENED_KEY) === arrival.id) return false
		sessionStorage.setItem(NOTIFICATION_OPENED_KEY, arrival.id)
	} catch {
		return false
	}
	trackEvent('notification_opened', {
		notification_id: arrival.id,
		...(arrival.type ? { type: arrival.type } : {}),
		source: 'web_push',
	})
	return true
}

// The browser does not send agent_session_completed or trigger_fired: the
// backend already reports completions (with trigger provenance), and the
// browser copies were about half of all PostHog events, outside the backend
// daily caps. This one event a day per browser says someone opened the app,
// which is all the browser has to add. It is the daily and weekly active users
// event.
const APP_ACTIVE_DAY_KEY = 'maskin-app-active-day'

// Kept in memory too, so a browser with no usable storage sends once per page
// load instead of on every mount.
let appActiveDaySent = ''

// Returns true when it sent the event, false when today's was already sent from
// this browser. `utc_day` is the same day format as the backend's
// loop_active_day. Call it after identify so the event lands on the person.
export function trackAppActive(now: Date = new Date()): boolean {
	trackEmailReturn('app_active')
	trackNotificationOpened()
	const utcDay = now.toISOString().slice(0, 10)
	if (appActiveDaySent === utcDay) return false
	appActiveDaySent = utcDay
	try {
		if (localStorage.getItem(APP_ACTIVE_DAY_KEY) === utcDay) return false
		localStorage.setItem(APP_ACTIVE_DAY_KEY, utcDay)
	} catch {
		// No storage: the in-memory record above still stops repeats this page load.
	}
	trackEvent('app_active', { utc_day: utcDay })
	return true
}

// Tells PostHog this browser's person may be asked the 0 to 10 recommend question.
// The survey in PostHog starts on this event and decides the rest (signed up 14+ days
// ago, not our team, shown once). One a day per browser, the same way as app_active,
// so a person who already answered does not add an event to every page load. Carries
// no properties: the answer is the rating alone. Call it after identify.
const NPS_SURVEY_DUE_DAY_KEY = 'maskin-nps-survey-due-day'

let npsSurveyDueDaySent = ''

export function trackNpsSurveyDue(now: Date = new Date()): boolean {
	const utcDay = now.toISOString().slice(0, 10)
	if (npsSurveyDueDaySent === utcDay) return false
	npsSurveyDueDaySent = utcDay
	try {
		if (localStorage.getItem(NPS_SURVEY_DUE_DAY_KEY) === utcDay) return false
		localStorage.setItem(NPS_SURVEY_DUE_DAY_KEY, utcDay)
	} catch {
		// No storage: the in-memory record above still stops repeats this page load.
	}
	trackEvent('nps_survey_due')
	return true
}

// Operator opened a chat with Maskin (Sindre, or a one-shot agent via the `/`
// picker). Powers the founder-substitution measurement on the
// `Chat — Maskin becomes the operator's default AI client` bet: counted against
// surveyed Claude / ChatGPT session starts to track displacement over time.
// `entity_id` is the container session id so PostHog can join back to the
// sessions table. `workspace_id` + `actor_id` ride as super-properties.
export type ChatSessionEntryPoint =
	| 'sindre_session'
	| 'agent_one_shot'
	| 'person_message_row'
	| 'person_message_page'

// Kebab-cased role for the actor that opened the session. Fixed by the
// Chief of Staff prototype bet's `posthog_query`: `chief-of-staff` when the
// workspace's default agent routed the chat, otherwise the picked agent's
// role. Callers derive it via `deriveEntryAgentRole()` below.
export function trackChatSessionStarted(
	p: BaseProps & {
		entity_type: 'session'
		entry_point: ChatSessionEntryPoint
		entry_agent_role: string | null
		participant_count: number
	},
): void {
	trackEvent('chat_session_started', {
		...fillBase(p),
		entry_point: p.entry_point,
		entry_agent_role: p.entry_agent_role,
		participant_count: p.participant_count,
	})
}

// Sindre message telemetry. `sindre_message_sent` fires per user turn posted
// to the interactive session; `sindre_message_received` fires per unique
// assistant `message.id` observed on the SSE stream. Together they let PostHog
// tally adoption (workspaces with a completed exchange) and detect the
// "chat not working" failure mode (sent-without-received per session), which
// was the parent bet's kill criterion. `workspace_id` + `actor_id` ride via
// the PostHog super-properties registered on workspace mount; only the
// per-event contract goes here.
export function trackSindreMessageSent(p: { session_id: string }): void {
	trackEvent('sindre_message_sent', { session_id: p.session_id })
}

export function trackSindreMessageReceived(p: {
	session_id: string
	model: string | null
	tokens: number | null
}): void {
	trackEvent('sindre_message_received', {
		session_id: p.session_id,
		model: p.model,
		tokens: p.tokens,
	})
}

// Fires when the owner picks a non-default agent from the slash-picker instead
// of letting the default (Chief of Staff, once T3 wires it) route the chat.
// One of the three thinness events for the Chief of Staff stub bet — a hit
// means the boundary agent was bypassed. `entity_id` is the picked agent's
// actor id so the query can group by which specialist was pulled in.
export function trackSpecialistSummonedManually(
	p: BaseProps & { entity_type: 'agent'; agent_role: string | null },
): void {
	trackEvent('specialist_summoned_manually', {
		...fillBase(p),
		agent_role: p.agent_role,
	})
}

// Kebab-cases an agent's display name into the role slug the PostHog query
// keys off. Returns `null` for a nameless or whitespace-only input so the
// property is explicitly missing rather than an empty string — the query
// `properties.entry_agent_role = 'chief-of-staff'` reads a null as "not the
// default", which is the correct semantic when the actor's identity is
// undetermined.
export function deriveEntryAgentRole(name: string | null | undefined): string | null {
	if (!name) return null
	const trimmed = name.trim()
	if (trimmed.length === 0) return null
	return trimmed
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
}

export type CommentLengthBucket = '1-50' | '51-200' | '201-1000' | '1000+'

export interface CommentShape {
	is_multiline: boolean
	length_bucket: CommentLengthBucket
}

// What a comment looks like without what it says: PostHog never gets the text.
export function commentShape(text: string): CommentShape {
	const length = text.trim().length
	return {
		is_multiline: text.trim().includes('\n'),
		length_bucket:
			length <= 50 ? '1-50' : length <= 200 ? '51-200' : length <= 1000 ? '201-1000' : '1000+',
	}
}

export function trackCommentPosted(
	p: BaseProps & CommentShape & { is_reply: boolean; attachment_count: number },
): void {
	trackEvent('comment_posted', {
		...fillBase(p),
		is_reply: p.is_reply,
		attachment_count: p.attachment_count,
		is_multiline: p.is_multiline,
		length_bucket: p.length_bucket,
	})
}

// `source` on `relationship_created` is the UI attribution point Analytics
// asked for on the parent bet (comment 522050): the D11 dashed CTAs on the
// Relationships tab need to be filterable in PostHog against the generic
// AddLinkForm / drag-drop / batch-attach paths that also emit this event.
// Widening beyond the base `EventSource` here (not in `BaseProps`) keeps the
// SDK-source semantic ('web' | 'mcp' | 'trigger') clean everywhere else while
// still emitting a single `source` property on the event.
export type RelationshipCreatedSource =
	| EventSource
	| 'relationships_tab_link_cta'
	| 'relationships_tab_upload_cta'

export function trackRelationshipCreated(
	p: Omit<BaseProps, 'source'> & {
		entity_type: 'relationship'
		relationship_type: string
		source?: RelationshipCreatedSource
	},
): void {
	trackEvent('relationship_created', {
		entity_id: p.entity_id,
		entity_type: p.entity_type,
		source: p.source ?? 'web',
		flow_id: p.flow_id ?? null,
		relationship_type: p.relationship_type,
	})
}

export function trackObjectAttachedFile(
	p: BaseProps & { file_id: string; parent_entity_type: TaxonomyEntityType },
): void {
	trackEvent('object_attached_file', {
		...fillBase(p),
		file_id: p.file_id,
		parent_entity_type: p.parent_entity_type,
	})
}

// Ship-metric event for the Mini-apps bet. Fires when a hosted .html mini-app
// file opens in the workspace Files viewer; the call site gates on
// `isHtml(mimeType)` so non-mini-app file opens never emit (no regression to
// existing viewer analytics). The day-7 metric keys off `entity_id` (the file
// id) to count workspaces where the same mini-app was opened on 7 consecutive
// days, so exactly-once-per-open emission is enforced at the call site.

export function trackMiniAppFileViewed(p: BaseProps & { entity_type: 'file' }): void {
	trackEvent('mini_app_file_viewed', fillBase(p))
}

// A person clicked Refresh on a view in the file viewer (bet Customizable app). It
// counts clicks and scores nothing. `entity_id` is the file id; `list_names` are the
// app's own list names (a fixed allow-list, never text from the file) joined with a
// comma; ids, counts and booleans only.
export function trackViewRefreshed(
	p: BaseProps & { entity_type: 'file'; list_names: string; row_count: number; ok: boolean },
): void {
	trackEvent('view_refreshed', {
		...fillBase(p),
		list_names: p.list_names,
		row_count: p.row_count,
		ok: p.ok,
	})
}

// Usage questions the weekly data pack could not answer. Each fires once per
// open, with `workspace_id` / `actor_id` riding as super-properties, and carries
// ids only: no titles, names or text.
//
// A person opened a knowledge page. `entity_id` is the knowledge object id.
export function trackKnowledgePageViewed(p: BaseProps & { entity_type: 'knowledge' }): void {
	trackEvent('knowledge_page_viewed', fillBase(p))
}

// A person opened a briefing: a For You story card, or a deck in the file
// viewer. `entity_id` is the file id.
export type BriefingKind = 'story' | 'deck'

export function trackBriefingViewed(
	p: BaseProps & { entity_type: 'file'; kind: BriefingKind },
): void {
	trackEvent('briefing_viewed', { ...fillBase(p), kind: p.kind })
}

// Feature usage events. Each carries `feature_area` so a dashboard can read use
// per area, and ids only: no titles, names or text. `workspace_id`, `actor_id` and
// `actor_type` ride as super-properties.
export type FeatureArea = 'objects' | 'loops_triggers' | 'agents' | 'chats' | 'billing'

// A person opened an object page. `object_type` is the object's `type` column
// (bet, task, insight, knowledge and so on), so knowledge pages are covered.
export function trackObjectViewed(p: { entity_id: string; object_type: string }): void {
	trackEvent('object_viewed', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'object' }),
		object_type: p.object_type,
		feature_area: 'objects',
	})
}

// A person opened an item page, with where it came from. `source_session_id` is the run that
// made it (its produced_by edge), null when nobody's run did. `created_by_actor_type` is the
// maker's actor type (human, agent) or `unknown` when the actor list has not loaded or no longer
// holds the maker. Ids and categories only. Sits beside `object_viewed`, which keeps its name.
export function trackObjectOpened(p: {
	entity_id: string
	object_subtype: string
	source_session_id: string | null
	created_by_actor_type: string
}): void {
	trackEvent('object_opened', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'object' }),
		object_subtype: p.object_subtype,
		source_session_id: p.source_session_id,
		created_by_actor_type: p.created_by_actor_type,
		feature_area: 'objects',
	})
}

// A person opened an item that a flow's run made. Same payload as `object_opened` plus the flow,
// so the open can be joined to the run's `agent_session_completed` on `source_session_id`. Named
// `flow_item_opened`, not `loop_result_opened`: main already sends that name when a flow's
// briefing or view is opened on the flow page, and the two must not share one name.
export function trackFlowItemOpened(p: {
	entity_id: string
	loop_id: string
	object_subtype: string
	source_session_id: string | null
	created_by_actor_type: string
}): void {
	trackEvent('flow_item_opened', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'object' }),
		loop_id: p.loop_id,
		object_subtype: p.object_subtype,
		source_session_id: p.source_session_id,
		created_by_actor_type: p.created_by_actor_type,
		feature_area: 'loops',
	})
}

export function trackLoopViewed(p: { entity_id: string }): void {
	trackEvent('loop_viewed', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'loop' }),
		feature_area: featureAreaForEvent('loop_viewed'),
	})
}

// A person opened something a flow produced: a briefing or a pinned view tab on the flow page.
// Sent once per visit to the flow, on the first such tab opened. Ids and a category only, never
// titles or text. `result_kind` tells the two apart.
export type LoopResultKind = 'briefing' | 'view'

export function trackLoopResultOpened(p: { entity_id: string; result_kind: LoopResultKind }): void {
	trackEvent('loop_result_opened', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'loop' }),
		result_kind: p.result_kind,
		feature_area: featureAreaForEvent('loop_result_opened'),
	})
}

// A person picked a different period on a flow page (the Targets heading or a results tab). Sent on
// a real change only: not on page load, not for a link that opens with a period in it, and not when
// the same choice is picked again. A custom range is sent once on Apply. Names only, no dates.
// `workspace_id` and the actor fields ride as super-properties.
export type PeriodPickerLocation = 'targets' | 'results_tab'

export function trackPeriodPickerChanged(p: {
	flow_id: string
	period: string
	location: PeriodPickerLocation
}): void {
	trackEvent('period_picker_changed', {
		flow_id: p.flow_id,
		period: p.period,
		location: p.location,
		feature_area: featureAreaForEvent('period_picker_changed'),
	})
}

// A person (or an agent acting through the page) opened an item from a loop view, or changed
// or approved one from its card beside the view (bet Act on items inside loop views). Sent on
// the click, before the change is saved, so every saved change has a click to match. `surface`
// is loop_view here, not the app-wide web; ids and action categories only, never titles or text.
export type LoopViewCardAction = 'open' | 'status_change' | 'approve' | 'date_change'

export function trackLoopViewCardAction(p: {
	entity_id: string
	object_type: string
	/** Absent when the view is a tab on a list or an item page, not on a flow. */
	loop_id?: string
	action: LoopViewCardAction
}): void {
	trackEvent('loop_view_card_action', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'object' }),
		surface: 'loop_view',
		actor_type: getStoredActor()?.type ?? 'human',
		action: p.action,
		object_type: p.object_type,
		loop_id: p.loop_id ?? null,
	})
}

export function trackAgentOpened(p: { entity_id: string }): void {
	trackEvent('agent_opened', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'agent' }),
		feature_area: 'agents',
	})
}

// The first agent reply landed in a chat the person had open. `latency_ms` runs
// from the person's last message before it.
export function trackChatFirstReplyReceived(p: {
	entity_id: string
	latency_ms: number | null
	session_id?: string | null
}): void {
	trackEvent('chat_first_reply_received', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'conversation' }),
		latency_ms: p.latency_ms,
		session_id: p.session_id ?? null,
		feature_area: 'chats',
	})
}

// The person pressed Stop on a reply that was still being written. `session_id` is the run
// they stopped and `seconds_running` how long it had been going (null when its start is unknown).
export function trackChatStopClicked(p: {
	session_id: string
	seconds_running: number | null
}): void {
	trackEvent('chat_stop_clicked', {
		...fillBase({ entity_id: p.session_id, entity_type: 'session' }),
		session_id: p.session_id,
		seconds_running: p.seconds_running,
		feature_area: 'chats',
	})
}

// The person wrote again in a chat within 60 seconds of their last message, before any agent
// answered. Derived on the page from the messages it already holds, not sent by the server.
export function trackChatMessageResent(p: {
	entity_id: string
	seconds_since_previous: number
}): void {
	trackEvent('chat_message_resent', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'conversation' }),
		seconds_since_previous: p.seconds_since_previous,
		feature_area: 'chats',
	})
}

// The person left a chat they wrote in. `replied` means an agent had answered by
// then, `abandoned` means they left with no answer. A chat they only read sends
// nothing.
export type ChatLeftOutcome = 'replied' | 'abandoned'

export function trackChatLeft(p: { entity_id: string; outcome: ChatLeftOutcome }): void {
	trackEvent('chat_left', {
		...fillBase({ entity_id: p.entity_id, entity_type: 'conversation' }),
		outcome: p.outcome,
		feature_area: 'chats',
	})
}

// How the chat list is used, for the Chat list rework bet. Two events, categories only: never a chat
// title, the search text or a chat id. `source` is `list` for a row opened from the list as it stands
// and `search` for a row opened from the list search's results (then `section` is `search` too).
// `section` is the list section the row sat in. The values agent and room are set by the rows that
// add them; until then direct messages and every dated group read as `recent`.
export type ChatListSection =
	| 'pinned'
	| 'unread'
	| 'agent'
	| 'recent'
	| 'room'
	| 'search'
	| 'today'
	| 'yesterday'
	| 'earlier'
	| 'working'
	| 'tag'
	| 'type_direct'
	| 'type_topic'
	| 'type_group'
export type ChatListOpenSource = 'list' | 'search'
// What the row's preview-line marker said when it was opened. At most one, error first.
export type ChatListMarker = 'none' | 'unread' | 'working' | 'later' | 'error'
export type ChatListFilter = 'all' | 'direct' | 'unread' | 'working' | 'later'
export type ChatListGroupBy = 'date' | 'status' | 'agent' | 'tag' | 'type' | 'none'
export type ChatRowAction = 'done' | 'later' | 'undo' | 'retry'
export type ChatRowActionVia = 'swipe' | 'hover' | 'menu'
// The search operators a query used, as a fixed list. Never the words typed after them.
export type ChatListSearchOperator =
	| 'agent'
	| 'from'
	| 'with'
	| 'team'
	| 'is'
	| 'phrase'
	| 'exclude'
	| 'none'

/** 1-based place of a row among the rows on screen, as a bucket so no chat can be told apart. */
export function chatListPositionBucket(position: number): string {
	if (position <= 1) return '1'
	if (position <= 3) return '2_3'
	if (position <= 10) return '4_10'
	if (position <= 25) return '11_25'
	return '26_plus'
}

export function chatListResultCountBucket(count: number): string {
	if (count <= 0) return '0'
	if (count === 1) return '1'
	if (count <= 5) return '2_5'
	if (count <= 20) return '6_20'
	return '21_plus'
}

export function trackChatOpenedFromList(p: {
	source: ChatListOpenSource
	section: ChatListSection
	position: number
	/** Set by the v2 list only; the old list sends the three properties above. */
	marker?: ChatListMarker
	filter?: ChatListFilter
	group_by?: ChatListGroupBy
}): void {
	trackEvent('chat_opened_from_list', {
		source: p.source,
		section: p.section,
		position_bucket: chatListPositionBucket(p.position),
		...(p.marker ? { marker: p.marker } : {}),
		...(p.filter ? { filter: p.filter } : {}),
		...(p.group_by ? { group_by: p.group_by } : {}),
		// Same word as the iPhone sends, so the two apps split on one property. `surface` also says web.
		platform: 'web',
		feature_area: 'chats',
	})
}

// A person picked an answer on a question card and it was sent. The success event of the Chat
// redesign bet. `seconds_since_shown` is whole seconds from the card coming on screen to the send.
// Numbers only: never the question, the options or the answer. The iPhone sends the same event.
export function trackQuestionAnswered(p: { seconds_since_shown: number }): void {
	trackEvent('question_answered', {
		seconds_since_shown: Math.max(0, Math.round(p.seconds_since_shown)),
		feature_area: 'chats',
	})
}

// A row action on the chat list: Done, Later, Undo or Retry. `via` is how it was reached.
export function trackChatRowAction(p: { action: ChatRowAction; via: ChatRowActionVia }): void {
	trackEvent('chat_row_action', {
		action: p.action,
		via: p.via,
		feature_area: 'chats',
	})
}

// A search typed into the chat list's own box and left alone long enough to settle. Not the global
// search, which has its own events.
export function trackChatListSearchUsed(p: {
	result_count: number
	/** Set by the v2 list only. */
	operators?: ChatListSearchOperator[]
}): void {
	trackEvent('chat_list_search_used', {
		result_count_bucket: chatListResultCountBucket(p.result_count),
		// One string so web and iPhone send the same value: the operators in order, joined by a comma.
		...(p.operators ? { operators: p.operators.join(',') } : {}),
		feature_area: 'chats',
	})
}

/** A team filter was set on the Chats list. Only how many teams, never their names. */
export function trackChatsTeamFilterUsed(p: { selected_count: number }): void {
	trackEvent('chats_team_filter_used', { selected_count: p.selected_count })
}

/** A type filter was set on the Chats list. Only how many types. */
export function trackChatsTypeFilterUsed(p: { selected_count: number }): void {
	trackEvent('chats_type_filter_used', { selected_count: p.selected_count })
}

const creditLowShown = new Set<string>()

// The no-credits notice was put in front of the person. `placement` says which
// one (`surface` is taken: it names web, iPhone or server).
export function trackCreditLowShown(p: {
	placement: 'banner' | 'object_chip'
	plan: string
}): void {
	// Once per notice per page load: the chip remounts on every object page.
	const key = `${p.placement}:${p.plan}`
	if (creditLowShown.has(key)) return
	creditLowShown.add(key)
	trackEvent('credit_low_shown', {
		placement: p.placement,
		plan: p.plan,
		feature_area: 'billing',
	})
}

// The person clicked an upgrade or renew button. `source` is where the button is, or
// `cap_notice` when they came to the billing page from the plan-used-up mail.
export function trackUpgradeClicked(p: {
	source: 'billing_settings' | 'expired_dialog' | 'cap_notice'
	target_plan: 'starter' | 'standard' | 'pro' | 'team' | 'ultra'
	current_plan: string
}): void {
	trackEvent('upgrade_clicked', {
		source: p.source,
		target_plan: p.target_plan,
		current_plan: p.current_plan,
		feature_area: 'billing',
	})
}

// Agent change review: fires when the human opens the review view from the
// proposal banner. The other two review events (change_proposal_submitted,
// change_reviewed) are sent from the server.
export function trackChangeReviewOpened(p: {
	workspace_id: string
	actor_id: string | null
	file_name: string
	proposal_id: string
}): void {
	trackEvent('change_review_opened', {
		workspace_id: p.workspace_id,
		actor_id: p.actor_id,
		file_name: p.file_name,
		proposal_id: p.proposal_id,
	})
}

// iPadOS 13+ reports `MacIntel` from `navigator.userAgent` / `navigator.platform`
// and only the `maxTouchPoints > 1` signal distinguishes it from a real Mac, so
// the touch-point check is load-bearing — not paranoia. Returning 'web' for
// everything else (including Android) is deliberate: the bet's success metric
// filters on `platform=ios`, and conflating Android into iOS would skew it.
function detectPlatform(): 'ios' | 'web' {
	if (typeof navigator === 'undefined') return 'web'
	const ua = navigator.userAgent ?? ''
	if (/iphone|ipad|ipod/i.test(ua)) return 'ios'
	if (ua.includes('Macintosh') && (navigator.maxTouchPoints ?? 0) > 1) return 'ios'
	return 'web'
}

export function trackChatImageUpload(p: { outcome: 'success' | 'failure' }): void {
	trackEvent('chat_image_upload', { platform: detectPlatform(), outcome: p.outcome })
}

// Fires every time the composer's `add_agent` reducer action lands — the `@`
// picker, or the `+ · Mention an agent` shortcut. `entity_id` is the picked
// actor id; `kind` splits agent vs. human so the mention-adoption metric can
// see if humans are actually being mentioned in practice.
export function trackChatMentionInserted(
	p: BaseProps & { entity_type: 'actor'; kind: 'agent' | 'human' },
): void {
	trackEvent('chat_mention_inserted', { ...fillBase(p), kind: p.kind })
}

// Full-screen message view (web). Numbers and flags only, never the message text: `char_count` is
// the length of the draft. `composer_expanded` fires when the view opens, `composer_expanded_send`
// when a message goes out from inside it.
export function trackComposerExpanded(p: { char_count: number }): void {
	trackEvent('composer_expanded', { platform: 'web', char_count: p.char_count })
}

export function trackComposerExpandedSend(p: { char_count: number }): void {
	trackEvent('composer_expanded_send', { platform: 'web', char_count: p.char_count })
}

// The Related tab's Map toggle. Counts and flags only, never a title: `shown` is the state after the
// click, `linked_count` how many distinct items and files are linked, `group_by` the lens in use.
export function trackRelatedMapToggled(p: {
	shown: boolean
	linked_count: number
	group_by: 'relationship' | 'type' | 'status'
}): void {
	trackEvent('related_map_toggled', {
		shown: p.shown,
		linked_count: p.linked_count,
		group_by: p.group_by,
	})
}

// Sidebar legibility bet — click-through proxy for the qualitative ship metric.
// `workspace_id` already rides via the PostHog super-property registered on
// workspace mount; the explicit `workspaceId` here is a duplicate the Analyst
// asked for so the events can be sliced without joining super-properties.

// `pointerType` is the one from the tap that opened the menu ('touch' | 'mouse' | 'pen'), or
// 'unknown' when no pointer came first (keyboard), so opens can be compared with
// `open_attempted` per pointer type.
export function trackSidebarWorkspaceSwitcherOpened(p: {
	workspaceId: string
	pointerType: string
}): void {
	trackEvent('sidebar.workspace_switcher.opened', {
		workspaceId: p.workspaceId,
		pointerType: p.pointerType,
	})
}

// Mobile switcher bug (taps register, menu doesn't open): the two events below
// split "the tap never reached the trigger" (no `open_attempted`) from "the
// menu opened and closed again before the user could see it" (`open_attempted`
// then `dismissed_immediately`), which have different fixes. `pointerType`
// ('touch' | 'mouse' | 'pen') lets mobile and desktop be compared directly.
export function trackSidebarWorkspaceSwitcherOpenAttempted(p: {
	workspaceId: string
	pointerType: string
}): void {
	trackEvent('sidebar.workspace_switcher.open_attempted', {
		workspaceId: p.workspaceId,
		pointerType: p.pointerType,
	})
}

export function trackSidebarWorkspaceSwitcherDismissedImmediately(p: {
	workspaceId: string
	openMs: number
}): void {
	trackEvent('sidebar.workspace_switcher.dismissed_immediately', {
		workspaceId: p.workspaceId,
		openMs: p.openMs,
	})
}

// Nav-cleanup bet — Marketplace footer position must reach ≥80% of its prior
// top-nav CTR within 14 days of ship, which requires per-entry click emission.
// `item_key` is the stable route-agnostic identifier (`for-you`, `objects`,
// `marketplace`, …) — never the display label, which is i18n-flexible. `source`
// distinguishes the top-nav slot from the footer slot so the ratio can be
// sliced before/after T4 moves Marketplace between them. `favorites` covers the
// Mini-apps bet's pinned sidebar group.
export type NavItemSource = 'top-nav' | 'footer' | 'favorites' | 'bottom-nav'

export function trackNavItemClicked(p: { item_key: string; source: NavItemSource }): void {
	trackEvent('nav_item_clicked', { item_key: p.item_key, source: p.source })
}

// Ship-metric event for the iOS bulk-select ergonomics bet. Fires once per
// bulk action bar commit so we can read `avg(selected_count)` filtered by
// `platform_device='ios'` in PostHog. Intentionally lighter than the v1
// taxonomy helpers above — there's no `entity_id` because the commit spans
// many objects; `selected_count` carries the n instead.
export type BulkEditCommitAction = 'status_change' | 'owner_change' | 'copy' | 'archive' | 'delete'
export type PlatformDevice = 'ios' | 'android' | 'desktop'

export function trackBulkEditCommit(p: {
	selected_count: number
	action: BulkEditCommitAction
	platform_device: PlatformDevice
}): void {
	trackEvent('bulk_edit_commit', {
		selected_count: p.selected_count,
		action: p.action,
		platform_device: p.platform_device,
		source: 'web',
	})
}

// Ship-metric events for the view-state retention bet on the Objects list.
// The PostHog query pairs `objects_list_arrived(nav_type='back')` (denominator
// — a back-nav landing on the list) with `objects_list_group_toggled(source=
// 'user')` (numerator — a user-initiated group toggle) within a 30s window,
// enforced on the query side. `nav_type` fires on every mount so the arrival
// stream can be sliced later; `direct` is a URL-bar or hard-refresh landing,
// `link` is an in-app SPA navigation. `source` distinguishes user toggles
// from the eventual system-driven restore (used to wire-verify the restore).
// `objectType` is the current tab (`bet`, `insight`, …) or `null` on the All
// tab so the metric can be sliced per type without joining super properties.
export type ObjectsListNavType = 'back' | 'direct' | 'link'

//
// `duration_ms` is the list load time: from the list's first render to the
// list showing its first rows (or its empty state), for every nav_type. It is
// left out when the load failed or the Files tab is open, so a fast error or a
// list that loads nothing never reads as a fast list. The same measure applies
// before and after any list change, so the 75th percentile stays comparable.
export function trackObjectsListArrived(p: {
	nav_type: ObjectsListNavType
	objectType: string | null
	duration_ms?: number
}): void {
	trackEvent('objects_list_arrived', {
		nav_type: p.nav_type,
		objectType: p.objectType,
		...(p.duration_ms !== undefined ? { duration_ms: p.duration_ms } : {}),
	})
}

export type ObjectsListGroupToggleSource = 'user' | 'system'

export function trackObjectsListGroupToggled(p: {
	source: ObjectsListGroupToggleSource
	expanded: boolean
	objectType: string | null
}): void {
	trackEvent('objects_list_group_toggled', {
		source: p.source,
		expanded: p.expanded,
		objectType: p.objectType,
	})
}

// A work-state chip pressed on the Objects list (work-state-roll-up flag). `state` is the chip's
// stored value ("progressing" reads Working), or "any" when the filter was cleared.
export function trackObjectsWorkStateFilterApplied(p: {
	state: string
	objectType: string | null
}): void {
	trackEvent('objects_work_state_filter_applied', { state: p.state, objectType: p.objectType })
}

// Board-view arrival, mirroring the List's on-mount event so both surfaces
// carry the same sliceable telemetry. Diagnostic only — the Objects list-and-
// board bet treats drag-persist-on-reload (not a behavioral metric) as its
// observable success, so this fires per board mount just for observability.
export function trackObjectsBoardArrived(p: { objectType: string | null }): void {
	trackEvent('objects_board_arrived', { objectType: p.objectType })
}

// Ship-metric event for the sticky-nav-hero bet. Fires once per completed
// scroll-to-top gesture on an object-detail page — the user must scroll ≥ 1
// viewport down inside the app scroll container and return near the top before
// the event emits. The parent bet's `metadata.posthog_query` pairs this event
// with `objects_control_changed` fired against the same entity within 10s to
// measure the scroll-to-top → property-edit bounce. Follows the
// `trackObjectCreated` taxonomy — `entity_id` + `entity_type='object'` +
// `object_subtype` — so the correlation join runs cleanly without aliasing and
// the schema stays forward-compatible for `insight`/`task` subtypes (Product
// Analyst signoff, 2026-07-20).
export function trackScrollToTop(
	p: BaseProps & {
		entity_type: 'object'
		object_subtype: string
		scroll_depth_at_start_px: number
		viewports_scrolled: number
	},
): void {
	trackEvent('scroll_to_top', {
		...fillBase(p),
		object_subtype: p.object_subtype,
		scroll_depth_at_start_px: p.scroll_depth_at_start_px,
		viewports_scrolled: p.viewports_scrolled,
	})
}

// Ship-metric event for the object-detail sidebar bet. Fires on every open and
// every close of the right sidebar in `ObjectDocument`. `state` is the state
// being transitioned TO; `viewport` matches the workspace's 375 / 768 / 1024
// breakpoints (<768 mobile, 768–1023 tablet, ≥1024 desktop) so the metric can
// be sliced per form factor without joining super properties. The bet's exit
// gate revokes the feature if this event stays at 0/day across all dogfooders
// for 7 consecutive days — so it must fire from every open/close path.
export type SidebarToggleState = 'open' | 'closed'
export type SidebarViewport = 'mobile' | 'tablet' | 'desktop'

export function trackSidebarToggle(p: {
	state: SidebarToggleState
	viewport: SidebarViewport
	object_id: string
}): void {
	trackEvent('sidebar_toggle', {
		state: p.state,
		viewport: p.viewport,
		object_id: p.object_id,
	})
}

// Maps a CSS-pixel width to the ship-metric viewport bucket. Boundaries are
// <768 / 768–1023 / ≥1024, matching the bet's chosen breakpoints and the
// `md`/`lg` Tailwind tokens. Callers pass `window.innerWidth`; the SSR fallback
// (no `window`) resolves to `desktop` so the event still ships with a value
// rather than dropping the property.
export function deriveSidebarViewport(width: number): SidebarViewport {
	if (width < 768) return 'mobile'
	if (width < 1024) return 'tablet'
	return 'desktop'
}

// For You redesign (Direction A) surface-adoption events. The success metric —
// in-card action rate — pairs `foryou_card_action` (numerator) with
// `foryou_card_shown` (denominator) on `card_id`, so both events MUST carry the
// same shape and identity. `card_kind` comes from `classifyCardKind()` in
// `@/lib/foryou-card-kind`, which also feeds the DOM `data-card-kind` attribute
// on the card root — one source of truth so the reading and the rendered
// weight never drift.

export function trackForyouCardShown(p: { card_kind: CardKind; card_id: string }): void {
	trackEmailReturn('foryou_card_shown')
	trackEvent('foryou_card_shown', {
		card_kind: p.card_kind,
		card_id: p.card_id,
	})
}

// Whole seconds from when a card was raised (the ask's `created_at`) to now. `null` when
// the card has no usable time, so the property is missing rather than a made-up number.
export function secondsSince(
	iso: string | null | undefined,
	now: number = Date.now(),
): number | null {
	if (!iso) return null
	const at = Date.parse(iso)
	if (Number.isNaN(at)) return null
	return Math.max(0, Math.round((now - at) / 1000))
}

// `seconds_to_action` runs from the card's creation to the tap, and `session_id` is the
// run that wrote the ask (null for a card a person raised). Both are read off the card, so
// neither needs a lookup.
export function trackForyouCardAction(p: {
	card_kind: CardKind
	card_id: string
	action_id: string
	seconds_to_action?: number | null
	session_id?: string | null
}): void {
	trackEmailReturn('foryou_card_action')
	trackEvent('foryou_card_action', {
		card_kind: p.card_kind,
		card_id: p.card_id,
		action_id: p.action_id,
		seconds_to_action: p.seconds_to_action ?? null,
		session_id: p.session_id ?? null,
		// An answer that came from a link in the daily mail says so. Every other web answer keeps
		// the `web` surface the client adds to every event.
		...(cameFromEmail(p.card_id) ? { surface: 'email' } : {}),
		// A person tapped. The card whose default was carried out at its deadline is counted
		// server-side, as foryou_card_default_applied with this set to true.
		answered_by_default: false,
	})
}

// Restores the mark-read side of the For You engagement contract, deleted in
// PR #1459 when the new-design flag was retired. Client-side and next to the
// gesture: fired BEFORE the mark-read mutation so an API failure doesn't lose
// the intent signal, and once per invocation (the server drops the card once
// read, so there is no natural dedup boundary here — the surface itself is).
export function trackForyouCardMarkedRead(p: { card_kind: CardKind; card_id: string }): void {
	trackEmailReturn('foryou_card_marked_read')
	trackEvent('foryou_card_marked_read', {
		card_kind: p.card_kind,
		card_id: p.card_id,
	})
}

// Per-mutation event for the Bulk select bet's ship metric (avg ≥5 objects
// changed per cleanup session, baseline 1). Fires once per successful object
// mutation from the three object hooks — single update, single delete, and one
// per ok result in a bulk update. `workspace_id`, `actor_id` ride via the
// PostHog super-properties registered on workspace mount, and `$session_id` is
// stamped natively by posthog-js — so the caller only supplies the four
// bespoke props. `mutation_type` is 'status' when the patch carries a status
// field, 'delete' for a delete, and 'field' for any other write (title,
// content, metadata, driver). `bulk_batch_size` is 1 for single ops and the
// selected count for a bulk op, matching the HogQL query's expected shape.
export type ObjectMutationType = 'status' | 'field' | 'delete'
export type ObjectMutationVia = 'single' | 'bulk'

export function trackObjectUpdated(p: {
	object_id: string
	mutation_type: ObjectMutationType
	via: ObjectMutationVia
	bulk_batch_size: number
}): void {
	trackEvent('object_updated', {
		object_id: p.object_id,
		mutation_type: p.mutation_type,
		via: p.via,
		bulk_batch_size: p.bulk_batch_size,
	})
}

// Ship-metric events for the Search view + command palette bet. The success
// metric funnels `command_palette_opened` (denominator — a session that opened
// the palette or the /search view) into `search_result_opened` (numerator —
// it opened a result from either surface). The event names are the
// measurement contract: `command_palette_opened` exactly,
// `search_result_opened` shared by both surfaces. `surface` distinguishes the
// entry point so the ratio can be sliced without joining super properties.
export type SearchSurface = 'command_palette' | 'search_view'

export function trackCommandPaletteOpened(p: { surface: SearchSurface }): void {
	trackEvent('command_palette_opened', { surface: p.surface, source: 'web' })
}

export type SearchResultGroup =
	| 'chats'
	| 'loops'
	| 'agents'
	| 'people'
	| 'objects'
	| 'automations'
	| 'files'

// Which search UI produced the event. Events from the old page and launcher carry
// 'legacy' (or nothing, when they predate the field), so the two stay comparable.
export type SearchUiVersion = 'legacy' | 'v2'

// How a v2 search began: typed in the field, restored from the URL, handed over
// from the launcher, or picked from the recent searches.
export type SearchEntry = 'typed' | 'url' | 'palette_handover' | 'recent'

export type SearchSortKey = 'rel' | 'recent' | 'az'

// Fires once per settled query on either surface. Never carries the query text
// (queries can name customers and PostHog is a third party): only its length
// and word count. `result_count` is the hook's full total across all five
// groups, not the rows a surface shows; zero-result means result_count 0 with
// is_partial false.
export function trackSearchPerformed(p: {
	surface: SearchSurface
	search_id: string
	result_count: number
	is_partial: boolean
	query_length: number
	words_count: number
	type_filter: string | null
	status_filter: string | null
	// Added by the v2 page. The names above are frozen; these are new and optional.
	ui_version?: SearchUiVersion
	entry?: SearchEntry
	pill_count?: number
	filter_count?: number
	sort?: SearchSortKey
}): void {
	trackEvent('search_performed', { ...p, ui_version: p.ui_version ?? 'legacy', source: 'web' })
}

// Fires for every result row on both surfaces. `search_id` joins the open to
// its `search_performed` (null when there is no query: recents, the palette's
// empty-query list). `position` is 1-based in rendered order. Only has_query
// true opens count toward the search-to-open metric.
export function trackSearchResultOpened(
	p: BaseProps & {
		entity_type: TaxonomyEntityType
		surface: SearchSurface
		search_id: string | null
		has_query: boolean
		result_count: number
		position: number
		result_group: SearchResultGroup
		ui_version?: SearchUiVersion
	},
): void {
	trackEvent('search_result_opened', {
		...fillBase(p),
		ui_version: p.ui_version ?? 'legacy',
		surface: p.surface,
		search_id: p.search_id,
		has_query: p.has_query,
		result_count: p.result_count,
		position: p.position,
		result_group: p.result_group,
	})
}

export type SearchFilterDimension = 'type' | 'status' | 'participant' | 'updated' | 'sort' | 'clear'
export type SearchFilterAction = 'add' | 'remove' | 'set' | 'reset'
export type SearchFilterKind = 'chip' | 'pill' | 'display_menu' | 'clear_button'
export type SearchFilterVia = 'click' | 'tab' | 'backspace' | 'typed' | 'keyboard'

// Fires when a person changes a search filter on the v2 page: a chip, a pill, the
// Display menu or Clear filters. Never fires for a change that comes from the URL
// (a reload, back, a hand-over). `value` is a type key, a status group key, an actor id
// (participant, never sent) or a sort / updated key, empty for a clear. Never carries the query text.
// For the participant dimension the value is an actor id, so it is dropped here.
export function trackSearchFilterChanged(p: {
	surface: SearchSurface
	dimension: SearchFilterDimension
	action: SearchFilterAction
	value: string
	kind: SearchFilterKind
	via: SearchFilterVia
}): void {
	const value = p.dimension === 'participant' ? undefined : p.value
	trackEvent('search_filter_changed', { ...p, value, ui_version: 'v2', source: 'web' })
}

// Ship-metric event for the language-only loop builder bet — fires once when
// Create lands a loop from a described plan. The success metric counts
// distinct accepting workspaces, so `workspace_id` is passed on the event (not
// only via super-properties) and `loop_id` is the loop's `objects` row id —
// both in the snake_case names the backend's `loop_active_day` event already
// established, so the two loop streams slice identically in PostHog.
// `entity_id`/`entity_type` mirror those fields for taxonomy joins. Fires with
// `send_instantly: true` so the emission is not lost to posthog-js's batching
// queue — the bet's exit gate keys off this event staying non-zero. Exactly-once
// per accepted loop is enforced at the call site (the create completion path).
// File-review viewer events (5). Property schemas are the measurement
// contract — do not add/rename/reorder fields without updating the shape
// spec and the PostHog catalog. `file_id` is the file's uuid; `workspace_id`
// and `actor_id` ride on the PostHog super-properties registered at
// workspace mount, so they aren't repeated here.

export type FileViewerZoomMode = 'fit' | 'plus' | 'minus' | 'pinch' | 'wheel'

export function trackFileViewerZoomUsed(p: {
	file_id: string
	mode: FileViewerZoomMode
	zoom_level: number
}): void {
	trackEvent('file_viewer_zoom_used', {
		file_id: p.file_id,
		mode: p.mode,
		zoom_level: p.zoom_level,
	})
}

export function trackFileViewerPageNavigated(p: {
	file_id: string
	from_page: number
	to_page: number
	total_pages: number
}): void {
	trackEvent('file_viewer_page_navigated', {
		file_id: p.file_id,
		from_page: p.from_page,
		to_page: p.to_page,
		total_pages: p.total_pages,
	})
}

export type FileViewerPinVariant = 'deck' | 'mockup' | 'single'

export function trackFileViewerPinPlaced(p: {
	file_id: string
	page: number | null
	variant: FileViewerPinVariant
}): void {
	trackEvent('file_viewer_pin_placed', {
		file_id: p.file_id,
		page: p.page,
		variant: p.variant,
	})
}

export function trackFileViewerRoundSent(p: {
	file_id: string
	comment_count: number
	attaching_object_id: string
	driver_id: string
	round_id: string
}): void {
	trackEvent('file_viewer_round_sent', {
		file_id: p.file_id,
		comment_count: p.comment_count,
		attaching_object_id: p.attaching_object_id,
		driver_id: p.driver_id,
		round_id: p.round_id,
	})
}

export function trackFileViewerCommentResolved(p: {
	file_id: string
	comment_id: string
	resolved_by: string
}): void {
	trackEvent('file_viewer_comment_resolved', {
		file_id: p.file_id,
		comment_id: p.comment_id,
		resolved_by: p.resolved_by,
	})
}

export function trackLoopCreatedViaLanguage(p: {
	workspace_id: string
	loop_id: string
	flow_id?: string | null
}): void {
	trackEvent(
		'loop_created_via_language',
		{
			workspace_id: p.workspace_id,
			loop_id: p.loop_id,
			entity_id: p.loop_id,
			entity_type: 'loop',
			source: 'web',
			flow_id: p.flow_id ?? null,
		},
		{ send_instantly: true },
	)
}

// PR D — fires when the trigger owner clicks Resume on an auto-paused Slack
// trigger (either from the dropdown at $triggerId.tsx or the red banner in
// `SlackTriggerSetupStatus`). Complementary to PR C's backend
// `slack.trigger.auto_paused` event, so a PostHog funnel can measure
// pause→resume latency and rate. `time_since_pause_ms` is `now -
// metadata.auto_paused.paused_at` — computed at the call site so the query
// doesn't have to join across two events. Fires only on a user-initiated
// resume of an auto-paused trigger; a plain manual-pause → resume is
// deliberately NOT tracked here (that's the existing `trigger_updated`).
export function trackSlackTriggerResumedFromAutoPause(p: {
	workspace_id: string
	trigger_id: string
	channel_id: string
	time_since_pause_ms: number
}): void {
	trackEvent('slack.trigger.resumed_from_auto_pause', {
		workspace_id: p.workspace_id,
		trigger_id: p.trigger_id,
		channel_id: p.channel_id,
		time_since_pause_ms: p.time_since_pause_ms,
	})
}

// LOAD-BEARING for the Loops v4 polish bet's Won / Lost falsification metric
// (Decide ↓ click-through ≥ 30% on sessions where the AskBanner renders). Fires
// on the D3 AskBanner's Decide click. `loopId` and `pendingCount` are the two
// fields the bet's PostHog query pairs the event with; camelCase kept
// intentionally minimal here — this event has no taxonomy join outside its own
// numerator, and the bet SHAPE names the payload as `{loopId, pendingCount}`.
export function trackAskBannerDecideClicked(p: {
	loopId: string
	pendingCount: number
}): void {
	trackEvent('ask_banner_decide_clicked', {
		loopId: p.loopId,
		pendingCount: p.pendingCount,
	})
}

// Ship-metric events for the chat thread `HANDED OFF` sub-agent delegation
// strip bet (bet/444b-handed-off-strip). `handed_off_strip_shown` counts
// impressions — one per assistant-message bubble that renders the strip in a
// given browser session, not per render — so the denominator answers "how
// often did a reader actually see it". `handed_off_strip_row_clicked` is the
// numerator: a click through to a sub-agent's own thread, which is the value
// the strip exists to deliver. `messageId` scopes each pair to one bubble so
// the two events can join without double-counting. `subAgentCount` is on the
// shown event so we can slice CTR by strip size; `sessionId` is on the click
// event so we can attribute the drilldown to the specific sub-agent row.
export function trackHandedOffStripShown(p: {
	messageId: number
	subAgentCount: number
}): void {
	trackEvent('handed_off_strip_shown', {
		message_id: p.messageId,
		sub_agent_count: p.subAgentCount,
		source: 'web',
	})
}

// The handoff card replaced the strip on web once the Threads pane shipped, so
// the strip never renders on the chat page and `handed_off_strip_shown` cannot
// fire there. `handoff_card_shown` is the card's impression: one per card in a
// browser session, not per render. `firstSessionId` identifies the card (the
// first handoff in its group) and `subAgentCount` is how many handoffs it shows.
export function trackHandoffCardShown(p: {
	firstSessionId: string
	subAgentCount: number
}): void {
	trackEvent('handoff_card_shown', {
		first_session_id: p.firstSessionId,
		sub_agent_count: p.subAgentCount,
		source: 'web',
	})
}

export function trackHandedOffStripRowClicked(p: {
	messageId: number
	sessionId: string
	subAgentActorId: string
	subAgentStatus: string
}): void {
	trackEvent('handed_off_strip_row_clicked', {
		message_id: p.messageId,
		session_id: p.sessionId,
		sub_agent_actor_id: p.subAgentActorId,
		sub_agent_status: p.subAgentStatus,
		source: 'web',
	})
}

// Ship-metric event for D8 of the Loops v4 UX/UI polish bet
// (bet/d166-loops-v4-polish). Fires once per click on the "Mark read" CTA
// inside the loop-detail TimelineTab's `NEW · {n} unread` divider.
export function trackMarkReadClicked(p: { loop_id: string; unread_count: number }): void {
	trackEvent('mark_read_clicked', {
		loop_id: p.loop_id,
		unread_count: p.unread_count,
		entity_id: p.loop_id,
		entity_type: 'loop',
		source: 'web',
	})
}

// The two generic events for journeys with no screen of their own (see
// `@maskin/shared` analytics-flows for the flow and step names). An unknown flow or
// step fails the type check; `flow_error` takes a category from a fixed list, never
// message text. `duration_ms` is the time since the previous step with the same
// flow_id in this page load.
const flowClock = createFlowClock()

/** A fresh id for one run of a flow; the steps and errors of that run share it. */
export function newFlowId(): string {
	return typeof crypto !== 'undefined' && 'randomUUID' in crypto
		? crypto.randomUUID()
		: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

// `durationMs` replaces the clock when the caller timed the step itself (time to first
// frame); the clock still moves, so the next step counts from this one. `from` names where
// the flow was started, from a fixed list at the call site.
export function trackFlowStep<F extends FlowName>(p: {
	flow: F
	step: FlowStepName<F>
	flowId: string
	durationMs?: number
	from?: string
}): void {
	const sinceLast = flowClock.tick(p.flowId)
	const props = buildFlowStepProps({
		flow: p.flow,
		step: p.step,
		flowId: p.flowId,
		surface: 'web',
		durationMs: p.durationMs !== undefined ? Math.round(p.durationMs) : sinceLast,
		from: p.from,
	})
	if (props) trackEvent('flow_step', props)
}

export function trackFlowError<F extends FlowName>(p: {
	flow: F
	step: FlowStepName<F>
	flowId: string
	errorCategory: FlowErrorCategory
}): void {
	const props = buildFlowErrorProps({
		flow: p.flow,
		step: p.step,
		flowId: p.flowId,
		surface: 'web',
		errorCategory: p.errorCategory,
	})
	if (props) trackEvent('flow_error', props)
}

// The last step of the sign-up to first result flow: a person opened something a run made. Sent
// once per person per browser, on the person's own id as the flow_id, which is also the id the
// server uses for the earlier steps. With no usable storage it is sent once per page load.
const FIRST_RESULT_OPENED_KEY = 'maskin-first-result-opened'
const firstResultOpenedFor = new Set<string>()

export function trackFirstResultOpened(): boolean {
	const actorId = getStoredActor()?.id
	if (!actorId || firstResultOpenedFor.has(actorId)) return false
	firstResultOpenedFor.add(actorId)
	try {
		if (localStorage.getItem(`${FIRST_RESULT_OPENED_KEY}:${actorId}`)) return false
		localStorage.setItem(`${FIRST_RESULT_OPENED_KEY}:${actorId}`, '1')
	} catch {
		// No storage: the in-memory record above still stops repeats this page load.
	}
	trackFlowStep({ flow: 'signup_to_first_result', step: 'result_opened', flowId: actorId })
	return true
}
