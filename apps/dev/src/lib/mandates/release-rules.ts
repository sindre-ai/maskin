import type { Database } from '@maskin/db'
import type { AudienceFacts } from './audience'
import { type SendRuleCall, decideSendByRules } from './send-rules'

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

export async function refusalFromRules(
	db: Database,
	call: ReleaseRuleCall,
): Promise<ReleaseRefusal | null> {
	const ruled = await decideSendByRules(db, {
		...call,
		mode: 'always_allow',
		facts: call.facts ?? {},
	})
	if (ruled.decision === 'send_now') return null
	return {
		decision: ruled.decision,
		text:
			ruled.decision === 'needs_approval'
				? `Not sent. ${ruled.message}${NEXT_STEP}`
				: `Not sent. ${ruled.message}`,
	}
}
