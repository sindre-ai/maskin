import type { CapabilityGrantRung } from '@maskin/db/schema'
import { GRANT_RUNGS, GRANT_RUNG_LABELS, type Grant } from './grants'

/**
 * The grants block at the start of an agent's session: what this agent may do, by rung and
 * capability name, and what happens when it tries to go above its rung. Pure: it reads no database
 * and no clock, and it names only rungs, capability names and the audience and initiator enums, so
 * no customer text can reach it. A capability name that does not look like a row kind is left out
 * rather than passed on.
 *
 * Nothing is said when the agent has no grant, so a workspace that has not moved to grants gets
 * today's prompt unchanged.
 */

/** What happens above each rung, in the words the grants page uses for it. */
export const RUNG_ABOVE_TEXT: Record<CapabilityGrantRung, string> = {
	off: 'refused. You have no access to these.',
	read: 'refused. You can look but not change, send or delete.',
	ask: 'held for a person, who approves the exact text before anything happens.',
	check_then_do:
		'held and checked first, then done if the check passes. If it does not, it waits for a person.',
	do_and_tell: 'done at once, and a person is told afterwards.',
	do: 'done at once. A hard limit (a finance write, for example) still waits for a person.',
}

// A row kind: email, slack_message, tool:gmail, status_change. Anything else is not passed on.
const CAPABILITY_NAME = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The block for one agent, or an empty string when it has no grant. */
export function buildGrantsLine(agentId: string, grants: readonly Grant[]): string {
	const mine = grants.filter(
		(g) => CAPABILITY_NAME.test(g.capability) && (g.agentId === agentId || g.agentId === null),
	)
	const own = mine.filter((g) => !g.narrows && g.agentId === agentId)
	const exceptions = mine.filter((g) => g.narrows)
	if (own.length === 0 && exceptions.length === 0) return ''

	const lines: string[] = ['## What you may do', '']
	const rungsUsed = new Set<CapabilityGrantRung>()
	// Highest rung first, so the widest permission is read first.
	for (const rung of [...GRANT_RUNGS].reverse()) {
		const names = own
			.filter((g) => g.rung === rung)
			.map((g) => g.capability)
			.sort(byName)
		if (names.length === 0) continue
		rungsUsed.add(rung)
		lines.push(`- ${GRANT_RUNG_LABELS[rung]}: ${[...new Set(names)].join(', ')}`)
	}
	if (exceptions.length > 0) {
		for (const g of exceptions) rungsUsed.add(g.rung)
		const parts = exceptions
			.slice()
			.sort((a, b) => byName(a.capability, b.capability))
			.map((g) => {
				const when = [g.audience, g.initiator].filter(Boolean).join(', ')
				const caps = [
					g.maxAmount != null ? `up to ${g.maxAmount}` : '',
					g.maxPerDay != null ? `${g.maxPerDay} a day` : '',
				].filter(Boolean)
				const detail = [when, ...caps].filter(Boolean).join(', ')
				return `${g.capability} at ${GRANT_RUNG_LABELS[g.rung]}${detail ? ` (${detail})` : ''}`
			})
		lines.push(`- Narrower rules: ${[...new Set(parts)].join('; ')}`)
	}
	lines.push('', 'What happens to an action at each rung:')
	for (const rung of GRANT_RUNGS) {
		if (!rungsUsed.has(rung)) continue
		lines.push(`- ${GRANT_RUNG_LABELS[rung]}: ${RUNG_ABOVE_TEXT[rung]}`)
	}
	lines.push(
		'',
		'Anything not listed keeps its usual access level. These rungs are read fresh at the start of every session.',
		'',
		'',
	)
	return lines.join('\n')
}
