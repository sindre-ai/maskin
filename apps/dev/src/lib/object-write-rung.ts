import type { Database } from '@maskin/db'
import type { ObjectWriteAction } from './object-write-check'

/** The ladder an agent's grant sits on, lowest to highest. */
export type ObjectWriteRung = 'off' | 'read' | 'ask' | 'check_then_do' | 'do_and_tell' | 'do'

/**
 * The one place the object write check asks what an agent may do. Today it answers Do for every
 * agent, so nothing opens or closes: these changes had no gate before and have none now.
 *
 * The grants (a later task) replace this body and nothing else. The check in object-write-check.ts
 * and every route that calls it stay as they are.
 */
export async function resolveObjectWriteRung(
	_db: Database,
	_action: ObjectWriteAction,
): Promise<ObjectWriteRung> {
	return 'do'
}
