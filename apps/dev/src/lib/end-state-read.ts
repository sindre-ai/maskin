import type { Database } from '@maskin/db'
import { gmailTokenFor } from '../routes/integrations-gmail'
import { inboxThreadCount } from './integrations/providers/gmail/mail'

/** The Gmail read tool the check borrows its access level from: a count is a read of the mailbox. */
const READ_TOOL = 'gmail_search_mail'

/**
 * Reads the live inbox count of one Gmail account for the end-of-turn check, as the agent whose
 * turn ended. Goes through the same audited credential path and Read level as the Gmail search
 * tool, so an agent that may not read this mailbox cannot have it read for it. Throws when the
 * read is refused or fails; the caller lets the turn end and counts it.
 */
export async function readGmailInboxCount(
	db: Database,
	args: { workspaceId: string; actorId: string; account: string },
): Promise<number> {
	const auth = await gmailTokenFor(db, { ...args, toolName: READ_TOOL, need: 'read' })
	if ('failure' in auth) throw new Error(auth.failure.body.error.message)
	return inboxThreadCount(auth.accessToken)
}
