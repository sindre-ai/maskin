import type { Database } from '@maskin/db'
import { isSessionInPilot } from '../session-flow'
import type { AudienceFacts } from './audience'
import { type AllowedSendHold, type SendRuleCall, decideSendByRules } from './send-rules'

/**
 * The mandate rules for a send that would go out with no person's yes on the exact text, in the
 * shape the Slack and LinkedIn tools need: the text of a refusal, or null when the send may go.
 *
 * It is asked only on the two paths that release without a person: a direct call with text, and a
 * saved draft with no approval on it (the agent is set to Always allow). A person's yes on the exact
 * text satisfies every row and every floor, so a send with an approval never comes here. A
 * workspace with no rows answers null, which keeps today's behaviour (see decideSendByRules).
 */

export interface ReleaseRuleCall extends Omit<SendRuleCall, 'mode' | 'facts'> {
	facts?: AudienceFacts
}

export interface ReleaseRefusal {
	decision: 'needs_approval' | 'denied'
	/** The fixed wording naming the cause and who can change it, then what to do next. */
	text: string
}

const NEXT_STEP =
	' Save the exact text as an object (task) with the right metadata.kind, show it to a person, and once it is approved call this tool again with only object_id.'

export interface ReleaseRuleAnswer {
	/** The fixed wording to give the agent, or null when the send may go. */
	refusal: ReleaseRefusal | null
	/**
	 * Set when the send may go on a row alone: the caller holds it for the undo window instead of
	 * sending at once (lib/held-sends/window.ts). Null when a person approved it or no row allowed
	 * it, which keeps today's behaviour.
	 */
	hold: AllowedSendHold | null
}

export async function refusalFromRules(
	db: Database,
	call: ReleaseRuleCall,
): Promise<ReleaseRuleAnswer> {
	const ruled = await decideSendByRules(db, {
		...call,
		mode: 'always_allow',
		facts: call.facts ?? {},
	})
	if (ruled.decision === 'send_now') return { refusal: null, hold: ruled.hold }
	return {
		refusal: {
			decision: ruled.decision,
			text:
				ruled.decision === 'needs_approval'
					? // A Check then do hold already names the checker's tool and the chat approval in its
						// own wording, so the save-a-draft next step does not apply and would only mislead.
						ruled.gate?.outcome === 'check'
						? `Not sent. ${ruled.message}`
						: `Not sent. ${ruled.message}${NEXT_STEP}`
					: `Not sent. ${ruled.message}`,
		},
		hold: null,
	}
}

/**
 * On a Draft send with a saved draft object, whether a Check then do row released it without a
 * person's tap. The owner's standing approval at Draft is a Check then do row, so its passing
 * result is the one answer that sends with no person's yes. A result that is missing, stale,
 * failed or by the draft's own author holds it, and the caller shows `refusal`. When no Check row
 * matches (or the workspace has no rows) both are empty, so the caller keeps its usual hold.
 *
 * A session under a flow in pilot never releases here: the pilot cap holds a Full agent at Draft,
 * and an agent already at Draft is held the same way, so the check cannot stand in for the person
 * in either case. isSessionInPilot fails closed, so an unreadable flow holds too. With no session
 * there is no flow to read, the same as the level cap.
 */
export async function checkReleaseAtDraft(
	db: Database,
	call: ReleaseRuleCall,
): Promise<{ released: boolean; refusal: string | null; hold: AllowedSendHold | null }> {
	if (
		call.sessionId &&
		(await isSessionInPilot(db, {
			workspaceId: call.workspaceId,
			agentId: call.agentId,
			sessionId: call.sessionId,
		}))
	) {
		return { released: false, refusal: null, hold: null }
	}
	const ruled = await decideSendByRules(db, {
		...call,
		mode: 'ask_first',
		facts: call.facts ?? {},
	})
	if (ruled.gate?.outcome !== 'check') return { released: false, refusal: null, hold: null }
	if (ruled.decision === 'send_now') {
		return { released: true, refusal: null, hold: ruled.hold }
	}
	return { released: false, refusal: `Not sent. ${ruled.message}`, hold: null }
}
