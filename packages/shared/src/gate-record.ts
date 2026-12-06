/**
 * Vocabulary of the gate record: one append-only event per gate decision, and the follow-ups that
 * point back at it. Written by apps/dev/src/lib/mandates/record.ts, read by the Why view and the
 * Replay. The records live in the events table, so there is no new store.
 */

/** The event action of a decision record. */
export const GATE_DECISION_ACTION = 'gate_decision'

/** The event action of everything appended later that points at a decision. */
export const GATE_FOLLOW_UP_ACTION = 'gate_follow_up'

/**
 * What a follow-up says. A follow-up never edits the decision it points at:
 *   outcome       what happened after release (reply, bounce, cancel, edit after release, meeting
 *                 booked), with the level of done as far as the channel reports it
 *   shadow        the checker's verdict on an Ask a person answered, stored next to the answer
 *   row_dropped   a row went one tier down, with its cause
 *   row_restored  the row was put back
 * A correction is not a follow-up: it is a new decision record whose corrects field names the old
 * one.
 */
export const GATE_FOLLOW_UP_KINDS = ['outcome', 'shadow', 'row_dropped', 'row_restored'] as const
export type GateFollowUpKind = (typeof GATE_FOLLOW_UP_KINDS)[number]

/**
 * How far an outcome is known. reported: the agent says so. confirmed: the tool says so (the send
 * id, the calendar read-back). verified: an independent check agrees. unverified is shown as
 * unverified and never as done.
 */
export const DONE_LEVELS = ['unverified', 'reported', 'confirmed', 'verified'] as const
export type DoneLevel = (typeof DONE_LEVELS)[number]

/** The checker's shadow verdict on a proposed text. unknown when the daily cap was reached. */
export const SHADOW_VERDICTS = ['pass', 'block', 'unknown'] as const
export type ShadowVerdict = (typeof SHADOW_VERDICTS)[number]

/** The result of the check a decision ran, when it ran one. */
export const CHECK_RESULTS = ['passed', 'failed', 'not_run'] as const
export type CheckResult = (typeof CHECK_RESULTS)[number]

/** The controls the Replay compares, in the order the page shows them. */
export const REPLAY_CONTROLS = [
	'level',
	'row',
	'floor',
	'own_work',
	'initiator',
	'checker',
	'window',
] as const
export type ReplayControl = (typeof REPLAY_CONTROLS)[number]

/** Initiators of the Nobody watching filter: every run no person started or watched. */
export const NOBODY_WATCHING_INITIATORS = ['routine', 'agent', 'unknown'] as const
