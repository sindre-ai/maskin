import type { Database } from '@maskin/db'
import type { DoneLevel } from '@maskin/shared'
import { logger } from '../logger'
import { recordGateFollowUp } from './record'

/**
 * How a gated tool call ended, written as one outcome follow-up on the decision the resolver made
 * for it. Every door that asks the resolver calls this once, after the tool answered (or after the
 * resolver refused or held the call), so a use-case grant can show that a done-when line held.
 *
 * The follow-up holds the outcome word, the level of done and the tool's own reference. Never the
 * arguments and never the result text. A call that never returns writes nothing, and a decision
 * with no outcome is counted as unverified by the reader.
 */
export type ToolEnding = 'done' | 'failed' | 'refused' | 'held'

const MAX_REFERENCE = 200
/** Keys a tool puts its own id under, in the order they are tried. */
const REFERENCE_KEYS = ['id', 'messageId', 'message_id', 'eventId', 'event_id', 'sendId', 'send_id']

/**
 * The tool's own reference (the send id, the calendar event id), read from the structured result
 * only. Text content is never read, so no message text can end up on the record.
 */
export function referenceOfToolResult(result: unknown): string | undefined {
	if (!result || typeof result !== 'object') return undefined
	const structured = (result as { structuredContent?: unknown }).structuredContent
	if (!structured || typeof structured !== 'object') return undefined
	for (const key of REFERENCE_KEYS) {
		const value = (structured as Record<string, unknown>)[key]
		if ((typeof value === 'string' && value) || typeof value === 'number') {
			const text = String(value)
			if (text.length <= MAX_REFERENCE) return text
		}
	}
	return undefined
}

/**
 * Appends the ending to the decision. Verified only when the tool gave a reference; a call that
 * went through without one, a failed call and a refused or held one are unverified. Never throws:
 * the call's answer matters more than its record. Does nothing without a decision id (a call with
 * no session has no decision record).
 */
export async function recordToolEnding(
	db: Database,
	p: {
		workspaceId: string
		/** The agent the call belongs to: the one writing the follow-up. */
		actorId: string
		decisionEventId: number | null | undefined
		ending: ToolEnding
		reference?: string
	},
): Promise<void> {
	if (!p.decisionEventId) return
	const done: DoneLevel = p.ending === 'done' && p.reference ? 'verified' : 'unverified'
	try {
		await recordGateFollowUp(db, {
			workspaceId: p.workspaceId,
			actorId: p.actorId,
			decisionEventId: p.decisionEventId,
			payload: {
				kind: 'outcome',
				outcome: p.ending,
				done,
				...(p.reference ? { reference: p.reference } : {}),
			},
		})
	} catch (err) {
		logger.warn('Could not record how a tool call ended', {
			workspaceId: p.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
	}
}
