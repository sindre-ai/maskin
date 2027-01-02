/**
 * Vocabulary of the gate record: one append-only event per gate decision, and the follow-ups that
 * point back at it. Written by apps/dev/src/lib/mandates/record.ts, read by the Why view and the
 * Replay. The records live in the events table, so there is no new store.
 */

/** The event action of a decision record. */
export const GATE_DECISION_ACTION = 'gate_decision'

/**
 * The event action of a person's Mark wrong tap on a released send, on a workspace that has moved
 * to grants. It is the restart point of that grant's clean count: answers before it no longer
 * count toward a step up. Data: held_send_id, agent_id, capability, from, to.
 */
export const GRANT_MARKED_WRONG_ACTION = 'grant_marked_wrong'

/** The event action of everything appended later that points at a decision. */
export const GATE_FOLLOW_UP_ACTION = 'gate_follow_up'

/**
 * What a follow-up says. A follow-up never edits the decision it points at:
 *   outcome       what happened after release (reply, bounce, cancel, edit after release, meeting
 *                 booked), with the level of done as far as the channel reports it
 *   shadow        the checker's verdict on an Ask a person answered, stored next to the answer
 *   row_dropped   a row went one tier down, with its cause
 *   row_restored  the row was put back
 *   overridden    a person corrected the action: the outcome of the decision becomes overridden, with
 *                 the one reason captured at the tap (see CORRECTION_HOWS, CORRECTION_REASONS)
 * A person's correction of an action is an overridden follow-up on the decision it concerns. A
 * correction that changes what is decided (a new answer) is a new decision record whose corrects
 * field names the old one.
 */
export const GATE_FOLLOW_UP_KINDS = [
	'outcome',
	'shadow',
	'row_dropped',
	'row_restored',
	'overridden',
] as const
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

/**
 * How a person overrode an action (correction memory, spec section 7):
 *   cancelled  stopped it inside the undo window
 *   undone     tapped that a released action should not have gone
 *   edited     edited the text after it went out
 *   put_back   put a dropped row back, which says the system's drop was wrong, not the agent
 */
export const CORRECTION_HOWS = ['cancelled', 'undone', 'edited', 'put_back'] as const
export type CorrectionHow = (typeof CORRECTION_HOWS)[number]

/** The one reason a person gives at the tap. A code, never free text, so no message text is stored. */
export const CORRECTION_REASONS = ['wrong', 'changed_mind'] as const
export type CorrectionReason = (typeof CORRECTION_REASONS)[number]

/** Three corrections on one capability and object type inside 14 days make one proposal (ASSUMED). */
export const CORRECTION_PROPOSAL_THRESHOLD = 3
export const CORRECTION_WINDOW_DAYS = 14

/** The most correction lines handed to an agent at the start of a session. */
export const CORRECTION_SESSION_LINES_MAX = 5

/** Where a lesson can land. One tap picks one; nothing is applied alone. */
export const LESSON_DESTINATIONS = ['grant', 'knowledge', 'skill'] as const
export type LessonDestination = (typeof LESSON_DESTINATIONS)[number]

/** The event action of a lesson proposal: one per agent, capability and object type while open. */
export const LESSON_PROPOSAL_ACTION = 'lesson_proposed'
/** The event action written when a person sends a proposal to one of the destinations. */
export const LESSON_APPLIED_ACTION = 'lesson_applied'
