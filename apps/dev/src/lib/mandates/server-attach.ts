import type { MandateRowInput } from './types'

/**
 * Whether a tool server that Maskin cannot sit in front of is attached when a session starts.
 *
 * A server that runs a command in the agent's container, or sits at a private or placeholder
 * address, goes into the container as the person saved it and never reaches Maskin, so its tools
 * cannot be told apart or held one by one (gate-coverage.ts, launch code in session-manager.ts).
 * The only control is the whole server, at launch: a row of kind UNGATED_SERVER_KIND says allow or
 * refuse it. Ask is read as refuse, because there is nothing to hold a single call with. No row
 * keeps today's answer, which is attach.
 */
export const UNGATED_SERVER_KIND = 'tool_server_ungated'

export interface ServerAttachDecision {
	attach: boolean
	/** The row that decided, when one did. */
	rowId: string | null
}

export function decideServerAttach(
	rows: readonly MandateRowInput[],
	agentId: string,
): ServerAttachDecision {
	const matching = rows.filter(
		(r) => r.kind === UNGATED_SERVER_KIND && (r.agentId === null || r.agentId === agentId),
	)
	// A row for this agent beats a row for every agent; among equals the stricter one wins.
	const named = matching.filter((r) => r.agentId === agentId)
	const pool = named.length > 0 ? named : matching
	const refusing = pool.find((r) => r.tier === 'ask')
	if (refusing) return { attach: false, rowId: refusing.id }
	const allowing = pool[0]
	return { attach: true, rowId: allowing?.id ?? null }
}

/** What the agent is told when such a server is left out. */
export function serverRefusedNote(displayName: string | null): string {
	return `- ${displayName ?? 'A tool server'}: not attached. It runs inside this container, where Maskin cannot see or hold its calls, and an owner or admin of the workspace has refused it in the mandate rules.`
}
