import type { MandateAudience } from '@maskin/shared'

/**
 * What the records say about the recipient of a send. A fact that is missing is undefined, and the
 * audience then falls to first_contact: anything the gate cannot establish is first contact.
 */
export interface AudienceFacts {
	/** The recipient is inside the workspace (a teammate, an internal channel). */
	internal?: boolean
	/** The send is publicly visible (a post, a public comment). */
	public?: boolean
	/** The recipient wrote inbound in the same thread. */
	inboundInThread?: boolean
	/** A first-degree connection on the network the send goes through. */
	firstDegreeConnection?: boolean
	/** Known in the CRM. */
	knownInCrm?: boolean
	/** A connection request or an InMail: a first contact whatever the records say. */
	isConnectionRequest?: boolean
}

export function deriveAudience(facts: AudienceFacts | null | undefined): MandateAudience {
	if (!facts) return 'first_contact'
	if (facts.isConnectionRequest) return 'first_contact'
	if (facts.internal === true) return 'internal'
	if (facts.public === true) return 'public'
	if (facts.inboundInThread === true) return 'existing_thread'
	if (facts.firstDegreeConnection === true || facts.knownInCrm === true) return 'warm_contact'
	return 'first_contact'
}
