/**
 * Which of an agent's attached skills a session stages.
 *
 * A wake session (a driver wake, a sweep, or a one-off next-step check) does a small job, but staging
 * every attached skill costs the same set-up tokens as a long run: about 2.26 dollars for a two-minute
 * wake with 24 skills. A wake stages only the skills its prompt names, plus the two it always needs.
 * Every other session type stages all of them, as before.
 */

/** `config.start_reason` values of sessions an agent starts for itself to check or continue one object. */
export const WAKE_START_REASONS: readonly string[] = ['driver_wake', 'sweep', 'self_wakeup']

/** Staged in every wake session, named in the prompt or not. */
export const WAKE_ALWAYS_ON_SKILLS: readonly string[] = [
	'finish-every-session',
	'maskin-way-of-working',
]

export function isWakeSession(config: unknown): boolean {
	const reason = (config as { start_reason?: unknown } | null | undefined)?.start_reason
	return typeof reason === 'string' && WAKE_START_REASONS.includes(reason)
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
