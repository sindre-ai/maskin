import type { Database } from '@maskin/db'
import { type ObjectWriteRung, resolveObjectWriteRung } from './object-write-rung'

/**
 * The check on an agent's risky object writes. Four kinds of change are checked and nothing else:
 *
 * - status_change: a move on the short list below (define to active, active to live, to
 *   succeeded, to failed, knowledge to validated),
 * - archive: a move to the archived status,
 * - delete: removing an object,
 * - edit_others_work: any edit of an object another actor created.
 *
 * Creating, editing your own work and commenting are not checked. A person acting is never
 * checked. A bulk update checks each item the same way (the route calls this once per item).
 *
 * The routes call this before their row-locked transaction, beside the outcome check, and never
 * inside it, so a held write never keeps a row locked. What an agent may do is asked of one
 * function (resolveObjectWriteRung); today it answers Do for every agent.
 *
 * Every place that writes an object row is listed in object-write-paths.ts, with a test that
 * fails when a new one appears.
 */

export type ObjectWriteKind = 'status_change' | 'archive' | 'delete' | 'edit_others_work'

/** Which route the write came through. */
export type ObjectWriteVia = 'update' | 'bulk_update' | 'delete' | 'uninstall_flow'

export interface ObjectWriteTarget {
	id: string
	workspaceId: string
	type: string
	status: string | null
	createdBy: string | null
}

/** The fields of an update that change the object. Edges and flow membership are not in it. */
export interface ObjectWritePatch {
	title?: string
	content?: string
	append?: string
	replace?: unknown
	status?: string
	driver?: string | null
	metadata?: Record<string, unknown>
}

/** What the rung function is asked about. Ids and names only, never text of the object. */
export interface ObjectWriteAction {
	agentId: string
	workspaceId: string
	objectId: string
	objectType: string
	kinds: ObjectWriteKind[]
	fromStatus: string | null
	toStatus: string | null
	via: ObjectWriteVia
	sessionId?: string
}

interface ShortListMove {
	/** Only for this object type. Unset: any type. */
	type?: string
	/** Only from this status. Unset: from any status. */
	from?: string
	to: string
}

/** The status moves that need a person's go in the Maskin way of working. */
const STATUS_SHORT_LIST: readonly ShortListMove[] = [
	{ type: 'bet', from: 'define', to: 'active' },
	{ type: 'bet', from: 'active', to: 'live' },
	{ to: 'succeeded' },
	{ to: 'failed' },
	// A task also has a validated status (approved by the reviewer); that one is not on the list.
	{ type: 'knowledge', to: 'validated' },
]

const ARCHIVED_STATUS = 'archived'

function writesObject(patch: ObjectWritePatch): boolean {
	return (
		patch.title !== undefined ||
		patch.content !== undefined ||
		patch.append !== undefined ||
		patch.replace !== undefined ||
		patch.status !== undefined ||
		patch.driver !== undefined ||
		patch.metadata !== undefined
	)
}

/**
 * Which of the four checked kinds a write is. Empty means the write is not checked. Pure: no
 * database, so every case is a plain test.
 */
export function classifyObjectWrite(input: {
	actorType: string | undefined
	actorId: string
	existing: ObjectWriteTarget
	via: ObjectWriteVia
	patch?: ObjectWritePatch
}): ObjectWriteKind[] {
	// A person acting is not gated, and neither is a caller that is not an agent.
	if (input.actorType !== 'agent') return []

	const { existing, via } = input
	const patch = input.patch ?? {}
	const kinds: ObjectWriteKind[] = []

	if (via === 'delete' || via === 'uninstall_flow') {
		kinds.push('delete')
		return kinds
	}

	const toStatus = patch.status
	if (toStatus !== undefined && toStatus !== existing.status) {
		if (toStatus === ARCHIVED_STATUS) {
			kinds.push('archive')
		} else if (
			STATUS_SHORT_LIST.some(
				(move) =>
					move.to === toStatus &&
					(move.type === undefined || move.type === existing.type) &&
					(move.from === undefined || move.from === existing.status),
			)
		) {
			kinds.push('status_change')
		}
	}

	// Own new work is free to edit. An object no one created (a system row) counts as another's.
	if (writesObject(patch) && existing.createdBy !== input.actorId) {
		kinds.push('edit_others_work')
	}

	return kinds
}

export type ObjectWriteHold =
	| { held: false }
	| {
			held: true
			/** refused: the grant does not allow it at all. held: it waits for a person's go. */
			outcome: 'refused' | 'held'
			message: string
			hint: string
	  }

const NOTHING_WRITTEN = 'Nothing was written.'

function kindsInWords(kinds: ObjectWriteKind[]): string {
	const words: Record<ObjectWriteKind, string> = {
		status_change: 'this status change',
		archive: 'archiving it',
		delete: 'deleting it',
		edit_others_work: 'editing an item another actor created',
	}
	return kinds.map((k) => words[k]).join(' and ')
}

function holdFor(rung: ObjectWriteRung, kinds: ObjectWriteKind[]): ObjectWriteHold {
	switch (rung) {
		case 'do':
		case 'do_and_tell':
			return { held: false }
		case 'ask':
		case 'check_then_do':
			return {
				held: true,
				outcome: 'held',
				message: `Your access needs a person's go before ${kindsInWords(kinds)}. ${NOTHING_WRITTEN}`,
				hint: 'Ask a person on the item, or leave it where it is.',
			}
		default:
			return {
				held: true,
				outcome: 'refused',
				message: `Your access does not allow ${kindsInWords(kinds)}. ${NOTHING_WRITTEN}`,
				hint: 'A person can change what you may do. Leave this item as it is.',
			}
	}
}

/**
 * The hold behind an agent's risky object write. Returns held false when the write is not one of
 * the four checked kinds or the agent's rung allows it. Returns held true with the words for the
 * agent when nothing may be written.
 *
 * Call it before the transaction that writes.
 */
export async function holdAgentObjectWrite(
	db: Database,
	params: {
		actorId: string
		actorType: string | undefined
		sessionId?: string
		existing: ObjectWriteTarget
		via: ObjectWriteVia
		patch?: ObjectWritePatch
	},
): Promise<ObjectWriteHold> {
	const kinds = classifyObjectWrite(params)
	if (kinds.length === 0) return { held: false }

	const rung = await resolveObjectWriteRung(db, {
		agentId: params.actorId,
		workspaceId: params.existing.workspaceId,
		objectId: params.existing.id,
		objectType: params.existing.type,
		kinds,
		fromStatus: params.existing.status,
		toStatus: params.patch?.status ?? null,
		via: params.via,
		sessionId: params.sessionId,
	})
	return holdFor(rung, kinds)
}
