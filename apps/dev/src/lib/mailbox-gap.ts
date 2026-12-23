import type { Database } from '@maskin/db'
import {
	type ActorIntegrationAccess,
	effectiveLevel,
	listAgentAccess,
} from './integrations/agent-access'
import { readAgentMailbox } from './integrations/providers/resend/mailbox'
import { buildObjectPreview } from './object-preview'

/**
 * An agent that may send email from its own address (its level for Resend's own address email is
 * Draft or Full) but has no mailbox recorded cannot send: the send route refuses it with
 * "No mailbox is recorded for you". Saying so only then is too late (a person has already
 * approved the text), so the agent page and the agent's own draft save say it up front.
 *
 * Read only. Setting a mailbox stays with a human workspace admin (actors route).
 */

export const NO_MAILBOX_DRAFT_WARNING =
	"You have no mailbox, so Maskin's send tool (resend_send_email) cannot send this draft. Resend's own send-email from a verified address needs no mailbox, but only works with Full access to Resend. If you rely on resend_send_email, ask a workspace admin to set a mailbox before you ask for approval."

/** The tool that sends an email from the agent's own address, judged at the level for that group. */
const OWN_ADDRESS_EMAIL_TOOL = 'resend_send_email'

/**
 * Whether the agent's level for Resend's own address email is Draft or Full: below that it cannot
 * send from its own address at all, so a missing mailbox is no gap.
 */
export function canEmailFromOwnAddress(
	rows: ReadonlyArray<Pick<ActorIntegrationAccess, 'provider' | 'access' | 'groups'>>,
): boolean {
	return rows
		.filter((r) => r.provider === 'resend')
		.some((r) => {
			const level = effectiveLevel(
				{
					provider: r.provider,
					keychain: false,
					saved: r.access,
					groups: r.groups,
					chatAllowed: false,
					inPilot: false,
				},
				OWN_ADDRESS_EMAIL_TOOL,
			)
			return level === 'draft' || level === 'read_write'
		})
}

/** True when this agent could send from its own address but has no valid mailbox. */
export async function agentLacksMailbox(
	db: Database,
	params: { workspaceId: string; actorId: string },
): Promise<boolean> {
	if (await readAgentMailbox(db, params.actorId)) return false
	const rows = await listAgentAccess(db, params.workspaceId, params.actorId)
	return canEmailFromOwnAddress(rows)
}

/**
 * The warning to show an agent that saves or reads an email draft it could not send. Null for
 * a person, for any object that is not an email draft, and for an agent that has a mailbox or
 * cannot send from its own address anyway. It is a warning, never a missing field, so it does
 * not stop the draft from saving.
 */
export async function draftMailboxWarning(
	db: Database,
	params: {
		workspaceId: string
		actorId: string
		actorType: string
		object: { content: string | null; metadata: unknown }
	},
): Promise<string | null> {
	if (params.actorType !== 'agent') return null
	if (buildObjectPreview(params.object)?.kind !== 'email') return null
	return (await agentLacksMailbox(db, params)) ? NO_MAILBOX_DRAFT_WARNING : null
}
