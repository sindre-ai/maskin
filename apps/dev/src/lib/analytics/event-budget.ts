import { logger } from '../logger'

/**
 * Keeps backend PostHog volume inside the free tier (target 15k events a day).
 * 29 and 30 Oct 2026 ran at 35k and 79k, so every event name now has a daily
 * ceiling and the plumbing diagnostics are sampled.
 *
 * Counts live in memory per process: a restart resets them, and with several
 * replicas each one has its own ceiling.
 */

const DEFAULT_DAILY_CAP = 2_500

// Events the product questions depend on. Never sampled, never capped.
const TIER1_EXACT = new Set([
	'agent_session_started',
	'plan_limit_reached',
	// Success event of the cap notice bet: one per capped workspace and period, read as a share of plan_limit_reached.
	'cap_notice_sent',
	'workspace_usage_snapshot',
	'chat_session_started',
	'question_answered',
	// Success measure of the bet Fewer asks that learn from answers: one refusal a day is the signal.
	'ask_reposted',
	'chat_session_seeded',
	'chat_session_rotated',
	'integration_connect_started',
	'integration_disconnected',
	'integration_owner_set',
	'connect_checklist_started',
	'integration_tool_called',
	'trigger_skipped',
	'meeting_transcript_landed',
	'notification_sent',
	// Bet "Fewer asks that learn from answers": the push count, the success event and the undo count.
	'push_sent',
	'sheet_line_answered',
	'autonomous_action_undone',
	'receipt_draft_booked',
	'send_executed',
	'auto_action_released',
	'auto_action_cancelled',
	'support_relay_message',
	'support_chat_notified',
	'renewal_paid',
	'refund_issued',
	// Success event of the design mode bet: a handful a week, must never be sampled or capped.
	'design_round_sent',
	// EU-only refusals: a handful a day at most, and the count is the success measure of the EU-only bet.
	'eu_only_call_refused',
	// Success event of the duplicate-warning bet: it fires on every create and is read as a share
	// of object_created, so it must not be sampled or capped.
	'duplicate_candidates_returned',
	// Type rules bet: a new custom type and a refused write are rare and are the success and stall measures.
	'custom_type_created',
	'type_rule_refused',
	// Binary upload bet: the one event per file write is the denominator of the Won line, so it
	// must not be sampled or capped. A few hundred a day at most.
	'file_write_integrity',
	// Success event of the screen signature bet: a handful a month, read as a count and never sampled or capped.
	'document_signed',
	// Daily mail bet: one per open or click on a mail we sent, a few dozen a day, and the read of
	// whether the mail was used beyond card answers. Never sampled or capped.
	'email_opened',
	'email_clicked',
	// Yes or No under "Was this useful?" in the daily mail: the usefulness measure of the daily mail bet, a few a day at most, never sampled or capped.
	'digest_feedback',
])
const TIER1_PREFIXES = [
	'foryou_card_',
	'signup_',
	'onboarding_',
	'workspace_',
	'checkout_',
	'trial_',
	'subscription_',
	'support_item_',
]

// Fraction of events sent. 0 drops the event. Sampled events carry
// `sample_rate`, so a count is read as `count / sample_rate`.
//
// Dropped: provenance_edge_written, always sent next to relationship_created
// with type produced_by, which holds the same information.
// Sampled: the rest are diagnostics where the shape of the trend matters more
// than every row. keychain_credential_accessed also has the credential access
// log table.
// agent_session_completed is sampled, not tier 1: the sessions table holds every
// completion, and a count is read as `count / sample_rate`. The other 0.1 rows
// are high-volume diagnostics (1 Nov 2026: each sent 300 to 1,500 a day).
// mcp_tool_call is sampled because the ceiling alone did not hold it: production
// runs one replica but redeploys about 25 times a day, and every restart resets
// the in-memory count (1 Nov 2026: 9.3k sent against a ceiling of 2.5k). It was
// still 4.3k a day at 0.25 on 2 Nov, so it is now 0.1.
// 3 Nov 2026: the day was still 20.5k without stale browser tabs, so
// runtime_session_ended, agent_session_started_with_prompt and
// mcp_misfire_schema_validation_error (each 1k to 2k a day) are sampled at 0.25.
// 11 Nov 2026: the day was 26.2k on 10 Nov. The ceiling did not hold the plumbing
// events because it stops a name only after it has sent DEFAULT_DAILY_CAP, none
// of them reached it once sampled (keychain_credential_accessed 2.1k, response
// size 1.7k), the caps of ~80 names add up to far more than the day's target,
// and every restart resets the in-memory count. So the five tier 3 events are cut
// at the rate: mcp_rate_limit_summary is dropped (the same payload is logged at
// info next to the capture), the other four are sampled at 0.02, a trace of the
// trend. Their full counts are in the daily "events by name" log line (seen), and
// keychain_credential_accessed, runtime_session_ended and trigger_match_failed
// also live in the credential access log, the sessions table and the trigger logs.
// 7 Dec 2026: session_waiting_stuck left this list. The reaper now sends it once per stuck
// state (not on every pass, which was about 300 a day per session), so the volume is tiny and
// every event is kept; a count is now a count of stuck states.
// 3 Dec 2026: knowledge_object_read ran at 500 to 900 a day, then 1.9k to 2.1k in
// late Nov and December. That is under the 2.5k ceiling, so the ceiling never cut
// it. It is sampled at 0.1. The daily "events by name" log line keeps the full
// count (seen).
// 3 Dec 2026: driver_woken (about 9k a day) is sampled at 0.1, agreed by the CPO
// the same day. It left tier 1 for this. The owner-heartbeat and "Agents take the
// lead" bets read it for their Won, Lost or Inconclusive call, so they must read
// a day as count / 0.1 and not call a result off a day with fewer than about 30
// sampled events.
// 8 Dec 2026: 7 Dec was 26.3k, over the 25k target. mcp_tool_call (2.5k sent at 0.1) goes to
// 0.03 and trigger_fired (1.5k, unsampled) to 0.25, about 2.8k a day less. Both have a fuller
// source elsewhere: integration_tool_called (tier 1) counts every vendor call, and every
// trigger firing is a row in the events table. Read a count as count / sample_rate.
const SAMPLE_RATES: Record<string, number> = {
	provenance_edge_written: 0,
	mcp_rate_limit_summary: 0,
	mcp_tool_call: 0.03,
	mcp_tool_call_response_size: 0.02,
	mcp_handshake: 0.1,
	trigger_match_failed: 0.02,
	keychain_credential_accessed: 0.02,
	runtime_concurrent_sessions_gauge: 0.1,
	agent_session_completed: 0.25,
	mcp_alias_use: 0.1,
	comment_responder_resolved: 0.1,
	agent_comment_posted: 0.1,
	relationship_created: 0.1,
	mention_guard_decision: 0.1,
	helper_return_skipped: 0.1,
	orphan_thread_detected: 0.1,
	runtime_session_ended: 0.02,
	agent_session_started_with_prompt: 0.25,
	mcp_misfire_schema_validation_error: 0.25,
	knowledge_object_read: 0.1,
	driver_woken: 0.1,
	trigger_fired: 0.25,
}

interface Counts {
	seen: number
	sent: number
	sampledOut: number
	capped: number
}

export interface EventAdmission {
	send: boolean
	/** Set when the event was sampled, so the sender can stamp it on the event. */
	sampleRate?: number
}

let day = ''
let counts = new Map<string, Counts>()

function isTier1(event: string): boolean {
	return TIER1_EXACT.has(event) || TIER1_PREFIXES.some((prefix) => event.startsWith(prefix))
}

// 0 turns the ceiling off. A missing or malformed value falls back to the default.
function dailyCap(): number {
	const raw = process.env.POSTHOG_EVENT_DAILY_CAP?.trim()
	if (!raw) return DEFAULT_DAILY_CAP
	const parsed = Number(raw)
	return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_DAILY_CAP
}

function rollDay(today: string): void {
	if (today === day) return
	if (day && counts.size > 0) {
		const byName = [...counts.entries()].sort((a, b) => b[1].seen - a[1].seen)
		logger.info('PostHog events by name for the previous UTC day', {
			day,
			sentTotal: byName.reduce((sum, [, c]) => sum + c.sent, 0),
			events: Object.fromEntries(byName.map(([name, c]) => [name, c])),
		})
	}
	day = today
	counts = new Map()
}

/**
 * Decides whether a backend event is sent, and counts it for the daily log line.
 * Tier 1 events always pass. Sampling is applied before the ceiling, so a
 * sampled-out event never uses up the ceiling.
 */
export function admitPosthogEvent(event: string): EventAdmission {
	const today = new Date().toISOString().slice(0, 10)
	rollDay(today)

	let c = counts.get(event)
	if (!c) {
		c = { seen: 0, sent: 0, sampledOut: 0, capped: 0 }
		counts.set(event, c)
	}
	c.seen++

	if (isTier1(event)) {
		c.sent++
		return { send: true }
	}

	const rate = SAMPLE_RATES[event]
	if (rate !== undefined && Math.random() >= rate) {
		c.sampledOut++
		return { send: false }
	}

	const cap = dailyCap()
	if (cap > 0 && c.sent >= cap) {
		c.capped++
		if (c.capped === 1) {
			logger.warn('PostHog event over its daily cap, dropping the rest of the UTC day', {
				event,
				dailyCap: cap,
				day,
			})
		}
		return { send: false }
	}

	c.sent++
	return rate === undefined ? { send: true } : { send: true, sampleRate: rate }
}

/** Test-only: forgets today's counts. */
export function __resetPosthogEventBudgetForTesting(): void {
	day = ''
	counts = new Map()
}
