import type { Database } from '@maskin/db'
import { listAgentAccess } from './integrations/agent-access'
import { readAgentMailbox } from './integrations/providers/resend/mailbox'
import { buildObjectPreview } from './object-preview'
import { resolveSendMode } from './send-permissions'

/**
 * An agent that may send email from its own address (Resend write access, and a send setting
 * that is not deny) but has no mailbox recorded cannot send: the send route refuses it with
 * "No mailbox is recorded for you". Saying so only then is too late (a person has already
 * approved the text), so the agent page and the agent's own draft save say it up front.
 *
 * Read only. Setting a mailbox stays with a human workspace admin (actors route).
 */

export const NO_MAILBOX_DRAFT_WARNING =
	'You have no mailbox, so this email cannot be sent from your address. Ask a workspace admin to set one before you ask for approval.'

/** Resend access as the agent-access rows report it. */
export function hasResendWriteAccess(
	rows: ReadonlyArray<{ provider: string; access: string }>,
): boolean {
	return rows.some((r) => r.provider === 'resend' && r.access === 'read_write')
}

/**
 * True when this agent could send from its own address but has no valid mailbox. Pass `rows`
 * when the caller already has the agent's access rows, to skip reading them again.
 */
export async function agentLacksMailbox(
	db: Database,
	params: {
		workspaceId: string
		actorId: string
		rows?: ReadonlyArray<{ provider: string; access: string }>
	},
): Promise<boolean> {
	if (await readAgentMailbox(db, params.actorId)) return false
	const rows = params.rows ?? (await listAgentAccess(db, params.workspaceId, params.actorId))
	if (!hasResendWriteAccess(rows)) return false
	const { mode } = await resolveSendMode(db, {
		workspaceId: params.workspaceId,
		agentId: params.actorId,
		kind: 'agent_email',
	})
	return mode !== 'deny'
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
