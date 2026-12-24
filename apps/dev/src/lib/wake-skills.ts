/**
 * Which of an agent's attached skills a session stages.
 *
 * A housekeeping wake (a sweep, a one-off next-step check, or a driver wake that only checks an overdue
 * step, a missing next step or an expired decision) does a small job, but staging every attached skill
 * costs the same set-up tokens as a long run: about 2.26 dollars for a two-minute wake with 24 skills.
 * Such a wake stages only the skills its prompt names, plus the two it always needs. Every other session
 * type, including wakes for task_ready, status_changed, child_tasks_closed and blocker_cleared, stages
 * all of them, as before.
 */

/** `config.start_reason` values of sessions an agent starts for itself to check or continue one object. */
export const WAKE_START_REASONS: readonly string[] = ['driver_wake', 'sweep', 'self_wakeup']

/**
 * Wake reasons that only ask the driver to look at an object and move it on. A wake carrying any other
 * reason (task_ready, status_changed, child_tasks_closed, blocker_cleared) is real work: a coding
 * session, the merge ladder or a review. It needs every skill, so it stages them all.
 */
export const HOUSEKEEPING_WAKE_REASONS: readonly string[] = [
	'step_overdue',
	'no_next_step',
	'behind_pace',
	'new_evidence',
	'floor_reached',
	'nothing_due',
	'decision_expired',
]

/** Staged in every housekeeping wake, named in the prompt or not. */
export const WAKE_ALWAYS_ON_SKILLS: readonly string[] = [
	'finish-every-session',
	'maskin-way-of-working',
]

/**
 * True for a session that does a small housekeeping job: a sweep, a self wake-up, or a driver wake whose
 * reasons are all housekeeping reasons. A driver wake with a reason that is not on the list, or with
 * reasons we cannot read, is not housekeeping, so it keeps every skill.
 */
export function isWakeSession(config: unknown): boolean {
	const c = config as
		| {
				start_reason?: unknown
				driver_wake?: { reasons?: unknown } | null
				decision_default?: unknown
		  }
		| null
		| undefined
	const reason = c?.start_reason
	if (typeof reason !== 'string' || !WAKE_START_REASONS.includes(reason)) return false

	const reasons = c?.driver_wake?.reasons
	if (Array.isArray(reasons) && reasons.length > 0) {
		return reasons.every((r) => typeof r === 'string' && HOUSEKEEPING_WAKE_REASONS.includes(r))
	}
	// No reasons recorded: a sweep or self wake-up is housekeeping by itself, and so is a wake that took a
	// decision card's default (decision_expired). Any other driver wake without reasons keeps every skill.
	if (reason === 'driver_wake') return c?.decision_default != null
	return true
}

/** Whether `prompt` names the skill, as a whole word (skill names are lowercase, digits and hyphens). */
export function promptNamesSkill(prompt: string, skillName: string): boolean {
	const escaped = skillName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	return new RegExp(`(?<![a-z0-9-])${escaped}(?![a-z0-9-])`, 'i').test(prompt)
}

/**
 * The test an attached skill must pass to be staged for this session, or null when every attached
 * skill is staged (any session that is not a wake).
 */
export function attachedSkillFilter(session: {
	config: unknown
	actionPrompt: string | null
}): ((skillName: string) => boolean) | null {
	if (!isWakeSession(session.config)) return null
	const prompt = session.actionPrompt ?? ''
	return (skillName) =>
		WAKE_ALWAYS_ON_SKILLS.includes(skillName) || promptNamesSkill(prompt, skillName)
}
