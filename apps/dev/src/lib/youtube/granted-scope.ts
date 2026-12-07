import type { Database } from '@maskin/db'
import { getCredential } from '../integrations/lookup'
import { readContextFor } from '../integrations/read-context'

/**
 * The scope string stored when the account was connected, or undefined when the stored credential
 * carries none (unknown, not "nothing granted"; same rule as the scope-drift check).
 */
export async function readYoutubeGrantedScope(
	db: Database,
	workspaceId: string,
	integrationId: string,
	actorId: string,
): Promise<string | undefined> {
	const credential = await getCredential(
		db,
		workspaceId,
		integrationId,
		readContextFor(actorId, 'www.googleapis.com'),
	)
	const stored = JSON.parse(credential.value) as { scope?: unknown }
	return typeof stored.scope === 'string' ? stored.scope : undefined
}
