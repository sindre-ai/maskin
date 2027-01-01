import { capturePosthogEvent } from './posthog'

interface ResendInboundProps {
	workspaceId: string
	integrationId: string
	/**
	 * Whether the fetched email had a text or html body. `unknown` for a re-delivery, which is
	 * recognised before the body is fetched.
	 */
	bodyPresent: 'yes' | 'no' | 'unknown'
	/** True when Resend delivered an email this integration already took in. */
	duplicate: boolean
}

/**
 * Fires `resend_inbound_session_started` once per inbound Resend email the webhook handled: the
 * success event of the "Resend integration per workspace" bet. A session starts only when
 * body_present is yes and duplicate is no; the other two outcomes are sent so the share of mail
 * that never started one can be read. Ids and yes or no only, never an address, subject or body.
 * Best-effort, never throws.
 */
export async function trackResendInboundSessionStarted(p: ResendInboundProps): Promise<void> {
	await capturePosthogEvent('resend_inbound_session_started', p.workspaceId, {
		workspace_id: p.workspaceId,
		integration_id: p.integrationId,
		body_present: p.bodyPresent,
		duplicate: p.duplicate ? 'yes' : 'no',
	})
}
