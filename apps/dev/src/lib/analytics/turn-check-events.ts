import { logger } from '../logger'
import type { WorkLeftKind } from '../work-left'
import { capturePosthogEvent } from './posthog'

export interface TurnCheckProps {
	workspaceId: string
	/** The agent whose turn was checked; the distinct id. */
	agentId: string
	/** Only chat turns are checked today; unattended runs are handled by the task restart. */
	surface: 'chat' | 'unattended'
	/** `phrase_check` reads the closing words, `state_check` a registered end state, `backstop_check` a long turn with nothing registered. */
	stage: 'phrase_check' | 'state_check' | 'backstop_check'
	/** 1 or 2 for a send-back; the number of send-backs already spent for a cap hit. */
	sendBackNumber: number
	/** Which ending was found. A category, never the text. */
	reason: WorkLeftKind
	/**
	 * The kinds of check behind a state_check event (gmail_inbox_count, objects_count, work_list),
	 * unique and sorted, joined with a plus. Left out for the phrase and backstop stages.
	 */
	checkKind?: string
}

async function emit(event: string, p: TurnCheckProps): Promise<void> {
	try {
		await capturePosthogEvent(event, p.agentId, {
			workspace_id: p.workspaceId,
			agent_id: p.agentId,
			surface: p.surface,
			stage: p.stage,
			send_back_number: p.sendBackNumber,
			reason: p.reason,
			...(p.checkKind ? { check_kind: p.checkKind } : {}),
		})
	} catch (err) {
		logger.warn(`Failed to emit ${event}`, { agentId: p.agentId, error: String(err) })
	}
}

/**
 * One event per turn the end-of-turn check sends back. Counts, categories and ids only: never the
 * final message, the correction text or any title. Not sampled, since the counts are the measure.
 * Best-effort: never throws, so callers fire it without awaiting.
 */
export const trackTurnSentBack = (p: TurnCheckProps): Promise<void> => emit('turn_sent_back', p)

/** One event per turn that reached the send-back cap and was let through. Same properties. */
export const trackTurnCheckCapHit = (p: TurnCheckProps): Promise<void> =>
	emit('turn_check_cap_hit', p)

/**
 * One event per turn whose registered end state could not be read (Gmail refused or failed), so
 * the turn ended unchecked. Same properties; the send-back number is 0.
 */
export const trackTurnCheckReadFailed = (p: TurnCheckProps): Promise<void> =>
	emit('turn_check_read_failed', p)

/** The kinds an agent can register. A category, never anything it wrote. */
export type EndStateKind = 'gmail_inbox_count' | 'objects_count' | 'work_list'

/**
 * One event each time an agent registers an end state, with its kind. Read next to the send-back
 * events, it shows how often the agent registers on its own and how often the platform had to
 * send a turn back. Best-effort: never throws, so callers fire it without awaiting.
 */
export async function trackTurnCheckRegistered(p: {
	workspaceId: string
	agentId: string
	kind: EndStateKind
}): Promise<void> {
	try {
		await capturePosthogEvent('turn_check_registered', p.agentId, {
			workspace_id: p.workspaceId,
			agent_id: p.agentId,
			surface: 'chat',
			check_kind: p.kind,
		})
	} catch (err) {
		logger.warn('Failed to emit turn_check_registered', { agentId: p.agentId, error: String(err) })
	}
}
