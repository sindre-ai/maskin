import { afterEach, describe, expect, it } from 'vitest'
import {
	hasHeldSendSender,
	hasHeldSendTarget,
	unregisterHeldSendSender,
} from '../../lib/held-sends/release'
import { registerHeldSendSenders } from '../../lib/held-sends/senders'

/**
 * Every kind the send gate can hold has a sender and a target registered at startup. A kind with
 * no sender goes back to Ask when its window ends (release.ts), so a missing registration would be
 * a silent downgrade of a Do and tell row to Ask.
 */
const KINDS = [
	'email',
	'agent_email',
	'slack_message',
	'slack_edit',
	'linkedin_message',
	'linkedin_inmail',
	'linkedin_connection_request',
	'linkedin_post',
	'linkedin_comment',
	'linkedin_comment_reply',
	'linkedin_post_edit',
]

afterEach(() => {
	for (const kind of KINDS) unregisterHeldSendSender(kind)
})

describe('registerHeldSendSenders', () => {
	it('registers a sender and a target for every kind the gate covers', () => {
		registerHeldSendSenders()
		for (const kind of KINDS) {
			expect(hasHeldSendSender(kind), `${kind} sender`).toBe(true)
			expect(hasHeldSendTarget(kind), `${kind} target`).toBe(true)
		}
	})
})
