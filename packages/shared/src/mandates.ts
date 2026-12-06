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
