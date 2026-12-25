import type { Database } from '@maskin/db'
import { actors, triggers, workspaceSkills } from '@maskin/db/schema'
import { eq } from 'drizzle-orm'
import { trackLockWriteAllowed } from './analytics/edit-lock-events'
import { type ApiErrorResponse, createApiError } from './errors'

/**
 * The lock: a person switches it on for an item and from then on an agent cannot change it
 * (bet "Lock items against agent changes", spec section 0). One guard decides every case, and one
 * small adapter per kind of item tells it how to read the item. Agents, triggers and skills have an
 * adapter; items and flows register their own later and reuse the guard.
 *
 * The flag lives at metadata.edit_locked. It is not called locked or is_locked: installed_loops
 * already has an is_locked column that means "managed by the marketplace".
 *
 * Who counts as an agent: anything that is not a person. Only actorType 'human' (a person, or a
 * person's own API key) passes a lock.
 */

export const EDIT_LOCK_KEY = 'edit_locked'

export type LockKind = 'agent' | 'trigger' | 'skill'

/** What a caller is trying to do to the item. */
export type EditOperation =
	| 'update'
	| 'delete'
	| 'pause'
	| 'enable'
	| 'reset'
	| 'skill_file_write'
	| 'skill_file_delete'
	| 'skill_attach'
	| 'skill_detach'
	| 'skill_upload'

/** The row the guard reads, whatever table it came from. */
export interface LockedEntity {
	/** The item's workspace, when the row carries one (a trigger does, an agent does not). */
	workspaceId: string | null
	metadata: unknown
}

/**
 * How the guard reads one kind of item. Task 2 adds the other two parts of the shape: authorise a
 * caller for the touched fields, and apply a stored change once. They are left out here because
 * nothing in this task stores a change.
 */
export interface EditLockAdapter {
	kind: LockKind
	/** The stored row, or null when it does not exist (the route then answers 404 itself). */
	load(db: Database, id: string): Promise<LockedEntity | null>
	/** The fields the operation would change. A delete or a state change names the operation. */
	touchedFields(operation: EditOperation, payload: Record<string, unknown>): string[]
}

function definedKeys(operation: EditOperation, payload: Record<string, unknown>): string[] {
	if (operation !== 'update') return [operation]
	return Object.keys(payload).filter((key) => payload[key] !== undefined)
}

export const agentLockAdapter: EditLockAdapter = {
	kind: 'agent',
	async load(db, id) {
		const [row] = await db
			.select({ metadata: actors.metadata })
			.from(actors)
			.where(eq(actors.id, id))
			.limit(1)
		return row ? { workspaceId: null, metadata: row.metadata } : null
	},
	touchedFields: definedKeys,
}

export const triggerLockAdapter: EditLockAdapter = {
	kind: 'trigger',
	async load(db, id) {
		const [row] = await db
			.select({ workspaceId: triggers.workspaceId, metadata: triggers.metadata })
			.from(triggers)
			.where(eq(triggers.id, id))
			.limit(1)
		return row ? { workspaceId: row.workspaceId, metadata: row.metadata } : null
	},
	touchedFields: definedKeys,
}

export const skillLockAdapter: EditLockAdapter = {
	kind: 'skill',
	async load(db, id) {
		const [row] = await db
			.select({ workspaceId: workspaceSkills.workspaceId, metadata: workspaceSkills.metadata })
			.from(workspaceSkills)
			.where(eq(workspaceSkills.id, id))
			.limit(1)
		return row ? { workspaceId: row.workspaceId, metadata: row.metadata } : null
	},
	touchedFields: definedKeys,
}

const ADAPTERS: Record<LockKind, EditLockAdapter> = {
	agent: agentLockAdapter,
	trigger: triggerLockAdapter,
	skill: skillLockAdapter,
}

/** True when a person has switched the lock on. Anything but a literal true reads as unlocked. */
export function isEditLocked(metadata: unknown): boolean {
	if (typeof metadata !== 'object' || metadata === null) return false
	return (metadata as Record<string, unknown>)[EDIT_LOCK_KEY] === true
}

/**
 * Operations an agent may still do to a locked item. Empty on purpose: nothing needs it, because
 * comments, links and next steps never reach this guard (spec 0.2). The pass-through below exists
 * so a future entry here is recorded as agent_lock_write_allowed, and that event must stay at zero.
 */
export const ALLOWED_WHILE_LOCKED: ReadonlySet<EditOperation> = new Set<EditOperation>()

export interface EditCaller {
	actorId: string
	/** From the auth middleware. Only 'human' is a person. */
	actorType: string | undefined
	/** The workspace the call came in on, for items whose row has none (an agent). */
	workspaceId?: string | undefined
}

export type GuardOutcome =
	| { refusal: { status: 403 | 423; body: ApiErrorResponse } }
	| {
			refusal: null
			/** Set when this write turns the lock on or off. The route reports it once the write lands. */
			lockChangedTo: boolean | null
			/**
			 * True when an agent's change to a locked item was let through on purpose so the route can
			 * finish its own validation first: the route must then store it with proposeChange and answer
			 * with that refusal, and must not write. Only set when the caller asked for it (see
			 * `deferProposal`) and the operation can be a proposal.
			 */
			propose?: boolean
	  }

const KIND_LABEL: Record<LockKind, string> = { agent: 'agent', trigger: 'trigger', skill: 'skill' }

function lockedRefusal(kind: LockKind) {
	return {
		status: 423 as const,
		body: createApiError(
			'LOCKED',
			`This ${KIND_LABEL[kind]} is locked. A person must make this change or approve it. Do not retry this call.`,
			undefined,
			`Tell the person the ${KIND_LABEL[kind]} is locked and what you wanted to change.`,
		),
	}
}

function lockChangeRefusal(kind: LockKind) {
	return {
		status: 403 as const,
		body: createApiError(
			'FORBIDDEN',
			`Only a person can turn Lock on or off for this ${KIND_LABEL[kind]}. Do not retry this call.`,
		),
	}
}

/**
 * Call at the top of a write route, after the caller is known to be allowed to write at all (so a
 * locked item does not leak its existence to someone who may not see it).
 *
 * - An agent that would change the lock is refused with 403, on a locked or an unlocked item.
 * - An unlocked item, or a person: the route runs as before.
 * - A locked item and an agent: refused with 423. A single-item edit or reset is kept as a pending
 *   change a person can approve (proposeChange, called by the route once it has validated the
 *   request: pass deferProposal and act on `propose`). Every other operation is a plain refusal.
 *
 * `payload` is the validated request body for an update, so the guard can see whether it carries
 * edit_locked and whether that changes the stored value.
 */
export async function guardEdit(
	db: Database,
	args: {
		kind: LockKind
		id: string
		caller: EditCaller
		operation: EditOperation
		payload?: Record<string, unknown>
		/** The row, when the route has already read it: saves a second read of the same row. */
		entity?: LockedEntity
		/** Test seam: the operations an agent may do while locked. Defaults to ALLOWED_WHILE_LOCKED. */
		allowedWhileLocked?: ReadonlySet<EditOperation>
		/**
		 * An update or reset by an agent on a locked item is not refused here: the outcome says
		 * `propose` and the route stores it after its own validation, so an invalid request is a 400
		 * and never becomes a card a person cannot approve.
		 */
		deferProposal?: boolean
	},
): Promise<GuardOutcome> {
	const adapter = ADAPTERS[args.kind]
	const entity = args.entity ?? (await adapter.load(db, args.id))
	if (!entity) return { refusal: null, lockChangedTo: null }

	const payload = args.payload ?? {}
	const locked = isEditLocked(entity.metadata)
	const isPerson = args.caller.actorType === 'human'

	const touched = adapter.touchedFields(args.operation, payload)
	const requested = payload[EDIT_LOCK_KEY]
	const lockChangedTo =
		args.operation === 'update' &&
		touched.includes(EDIT_LOCK_KEY) &&
		typeof requested === 'boolean' &&
		requested !== locked
			? requested
			: null

	if (lockChangedTo !== null && !isPerson) return { refusal: lockChangeRefusal(args.kind) }
	if (!locked || isPerson) return { refusal: null, lockChangedTo }

	if (!(args.allowedWhileLocked ?? ALLOWED_WHILE_LOCKED).has(args.operation)) {
		if (args.deferProposal && (args.operation === 'update' || args.operation === 'reset')) {
			return { refusal: null, lockChangedTo, propose: true }
		}
		return { refusal: lockedRefusal(args.kind) }
	}

	// A locked item let an agent's write through. Never expected: any row of this event means the
	// lock failed, which is the Lost line of the bet.
	void trackLockWriteAllowed({
		workspaceId: entity.workspaceId ?? args.caller.workspaceId ?? null,
		actorId: args.caller.actorId,
		kind: args.kind,
		entityId: args.id,
	})
	return { refusal: null, lockChangedTo }
}
