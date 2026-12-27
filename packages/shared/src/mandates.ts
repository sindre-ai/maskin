/**
 * Vocabulary of the mandate rules (the rules table and the one gate decision).
 *
 * One ladder per tool group: Read, Ask, Check then do, Do and tell. The group level (Read, Draft,
 * Full) comes from the access levels; a row in the mandates table only ever tightens it, except
 * that a Check then do row on a Draft group replaces the person's tap with a check. The decision
 * itself lives in apps/dev/src/lib/mandates/decide.ts.
 */

/** What a row says. Read is not a row: it is the group level, and nothing lifts it. */
export const MANDATE_TIERS = ['ask', 'check_then_do', 'do_and_tell'] as const
export type MandateTier = (typeof MANDATE_TIERS)[number]

export const MANDATE_TIER_LABELS: Record<MandateTier, string> = {
	ask: 'Ask',
	check_then_do: 'Check then do',
	do_and_tell: 'Do and tell',
}

/** Where a row came from. The system may lower a row, never raise one. */
export const MANDATE_SOURCES = ['starting', 'person', 'earned', 'system'] as const
export type MandateSource = (typeof MANDATE_SOURCES)[number]

/**
 * Who a send reaches, computed from records and never from the agent. Anything the gate cannot
 * establish is first_contact. existing_thread means the recipient wrote inbound in the same thread.
 */
export const MANDATE_AUDIENCES = [
	'internal',
	'existing_thread',
	'warm_contact',
	'first_contact',
	'public',
] as const
export type MandateAudience = (typeof MANDATE_AUDIENCES)[number]

/**
 * What started the run, read from the record of the trigger or the spawned edge, never from the
 * agent. unknown is its own value and is never read as a person.
 */
export const MANDATE_INITIATORS = ['person', 'routine', 'agent', 'unknown'] as const
export type MandateInitiator = (typeof MANDATE_INITIATORS)[number]

/**
 * The action types a rule can be limited to, read from the first word of a tool name (create,
 * update, send, post) and from the kind of a send. A rule that lists none covers every type.
 */
export const MANDATE_ACTION_TYPES = [
	'create',
	'update',
	'send',
	'post',
	'delete',
	'remove',
] as const
export type MandateActionType = (typeof MANDATE_ACTION_TYPES)[number]

/**
 * The hard floors: fixed in code. No row, group level (Full included), standing approval, earned
 * rule, chat Allow, flow status, rehearsal verdict, checker pass or window release lifts one. Only
 * a person's tap on the exact text, or a yes on it in the chat, releases a floor action.
 */
export const FLOOR_IDS = [
	'booking',
	'paying',
	'invoice_send',
	'first_contact',
	'price',
	'permanent_delete',
	'access_change',
	'finance_write',
] as const
export type FloorId = (typeof FLOOR_IDS)[number]

export const FLOOR_LABELS: Record<FloorId, string> = {
	booking: 'Booking an accounting entry',
	paying: 'Paying',
	invoice_send: 'Sending an invoice',
	first_contact: 'First contact',
	price: 'Price',
	permanent_delete: 'Permanent delete',
	access_change: 'Changes to access or credentials',
	finance_write: 'A finance write not on the draft-only list',
}

/** What the gate answers. check means: act only after the check passes (until it exists, ask). */
export const GATE_OUTCOMES = ['allow', 'check', 'ask', 'refuse'] as const
export type GateOutcome = (typeof GATE_OUTCOMES)[number]

/**
 * The undo window: an allowed send waits for its release time with a cancel button, then goes.
 * 15 minutes is assumed and set per row later; one cancel drops the row one tier.
 */
export const DEFAULT_RELEASE_WINDOW_SECONDS = 15 * 60

/**
 * Where a held send stands. held waits for its release time and can be cancelled. claimed was taken
 * by the sweep and is being re-checked and sent. released went out. cancelled was cancelled before
 * release. asked went back to Ask (the re-check said no, or it could not be sent). failed has an
 * unknown outcome and is never retried by itself.
 */
export const HELD_SEND_STATUSES = [
	'held',
	'claimed',
	'released',
	'cancelled',
	'asked',
	'failed',
] as const
export type HeldSendStatus = (typeof HELD_SEND_STATUSES)[number]

/**
 * A row may hold its sends until the next digest instead of the 15 minute window, for kinds where
 * waiting is fine. 24 hours is the most it may wait. ASSUMED: until the digest bet supplies the
 * digest time, a digest hold waits the full 24 hours.
 */
export const HOLD_UNTIL_DIGEST_SECONDS = 24 * 60 * 60

function clockTime(at: Date, timezone: string | null): string {
	const fmt = (tz: string) =>
		new Intl.DateTimeFormat('en-GB', {
			timeZone: tz,
			hour: '2-digit',
			minute: '2-digit',
			hourCycle: 'h23',
		}).format(at)
	try {
		return fmt(timezone ?? 'UTC')
	} catch {
		return fmt('UTC')
	}
}

/**
 * What a held action says about itself, on the page, the card and the digest. Two honest things
 * while it matters: "Waiting, cancel until 14:20" before the release time, "Sent 14:20" after it.
 * A send that was cancelled, went back to Ask or failed says that instead of claiming it went.
 * The times are the release time and the time it settled, in the reader's time zone (UTC when none).
 */
export function heldSendStatusLine(p: {
	status: HeldSendStatus
	releaseAt: Date
	settledAt: Date | null
	timezone?: string | null
}): string {
	const tz = p.timezone ?? null
	switch (p.status) {
		case 'held':
			return `Waiting, cancel until ${clockTime(p.releaseAt, tz)}`
		case 'claimed':
			// Being sent right now: the cancel button is already gone.
			return 'Sending now'
		case 'released':
			return `Sent ${clockTime(p.settledAt ?? p.releaseAt, tz)}`
		case 'cancelled':
			return p.settledAt ? `Cancelled ${clockTime(p.settledAt, tz)}` : 'Cancelled'
		case 'asked':
			return 'Not sent, back to a person'
		case 'failed':
			return 'Not sent, outcome unknown'
	}
}

/**
 * The taps open for a held action. Cancel exists only while it waits. After release it is Mark
 * wrong, never Cancel. Undo is not here: no sender can take a send back yet, and a sender that can
 * will add it beside this.
 */
export function heldSendActions(status: HeldSendStatus): { cancel: boolean; mark_wrong: boolean } {
	return { cancel: status === 'held', mark_wrong: status === 'released' }
}

/** One tap on cancel: the text was wrong, or the person only changed their mind. */
export const HELD_SEND_CANCEL_REASONS = ['wrong', 'changed_mind'] as const
export type HeldSendCancelReason = (typeof HELD_SEND_CANCEL_REASONS)[number]

/** Why a due send went back to Ask instead of out. */
export const HELD_SEND_ASK_CAUSES = [
	'rule_removed',
	'rule_changed',
	'setting_changed',
	'check_missing',
	'text_changed',
	'draft_gone',
	'already_sent',
	'no_sender',
	'send_refused',
	'release_interrupted',
] as const
export type HeldSendAskCause = (typeof HELD_SEND_ASK_CAUSES)[number]
