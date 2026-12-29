/**
 * Roles an agent holds, read from its `metadata.roles` list. Code that must reach "whoever does
 * this job" asks for the role, never a display name, so renaming an agent or installing a flow
 * that uses other names does not break it. The checker role has its own file and route
 * (lib/check/checker-role.ts); the roles here are set the same way, by a human workspace admin, through
 * PUT /api/actors/:id/work-role (routes/actor-work-role.ts).
 */

/** The agent that reviews a task's pull request when the task enters in_review. */
export const REVIEWER_ROLE = 'reviewer'
/** The agent that holds the merge seat: it merges a validated task, and hears about stuck work. */
export const MERGER_ROLE = 'merger'

export function hasRole(metadata: unknown, role: string): boolean {
	if (typeof metadata !== 'object' || metadata === null) return false
	const roles = (metadata as Record<string, unknown>).roles
	return Array.isArray(roles) && roles.includes(role)
}
