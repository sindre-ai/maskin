import type { Database } from '@maskin/db'
import { logger } from '../logger'
import { flowsOfSession } from '../session-flow'

/**
 * The flow's rehearsal switch, read for one call and never cached, so turning it off applies to the
 * very next write.
 *
 * Rehearsal is a per-flow setting a person turns on (the flow's metadata `rehearsal` is true). A
 * session under that flow runs the real job with nothing going out: every write that reaches the
 * gate is captured and judged by the owner instead of being executed.
 *
 * Fail closed: not being able to read the flow counts as rehearsing, the same choice the pilot hold
 * makes. The capture then decides; if it cannot be written either, the caller refuses the call
 * (lib/rehearsal/capture.ts). A call with no session (a person chatting) is never rehearsed.
 */
export interface RehearsalMode {
	/** true = capture this write instead of executing it. */
	on: boolean
	/** The flow whose switch is on, when one could be read. Null when the read failed. */
	flowId: string | null
}

export async function rehearsalModeOf(
	db: Database,
	params: { workspaceId: string; agentId: string; sessionId?: string | null },
): Promise<RehearsalMode> {
	if (!params.sessionId) return { on: false, flowId: null }
	try {
		const flows = await flowsOfSession(db, {
			workspaceId: params.workspaceId,
			agentId: params.agentId,
			sessionId: params.sessionId,
		})
		// Lowest id wins, like every other place that resolves several flows for one session.
		const on = flows.filter((flow) => flow.rehearsal).sort((a, b) => a.id.localeCompare(b.id))
		const first = on[0]
		return first ? { on: true, flowId: first.id } : { on: false, flowId: null }
	} catch (err) {
		logger.error('Could not read the flow of a session, treating the call as rehearsing', {
			workspaceId: params.workspaceId,
			error: err instanceof Error ? err.message : String(err),
		})
		return { on: true, flowId: null }
	}
}
