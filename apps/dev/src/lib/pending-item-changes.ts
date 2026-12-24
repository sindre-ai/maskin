import { createHash } from 'node:crypto'
import type { Database, Transaction } from '@maskin/db'
import {
	actors,
	objects,
	pendingItemChanges,
	triggers,
	workspaceSkills,
} from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { maskLlmConfigSecrets, restoreMaskedLlmConfig } from './actor-llm-config-redaction'
import { maskActorTools, restoreMaskedToolValues } from './actor-tools-redaction'
import { trackLockChangeRefused } from './analytics/edit-lock-events'
import { EDIT_LOCK_KEY, type LockKind } from './edit-lock'
import { type ApiErrorResponse, createApiError } from './errors'
import { recordEvent } from './events/record-event'
import { canonicalJson } from './youtube/hash'

/**
 * Pending changes: what an agent asked for on a locked item, kept until a person approves it
 * (bet "Lock items against agent changes", spec sections 0.3 to 0.5). One table for every kind of
 * item, one hash, one set of rules. Agents, triggers and skills were the first kinds, items and flows
 * (objects of every type) the next. Each kind gives a
 * small reader for the stored values of the fields a change would touch; the routes that own the
 * write give the apply function.
 *
 * What an approval is bound to: the kind and id of the item, the operation, the stored payload,
 * and the CURRENT stored value of every field the operation would change. Edit one of those fields
 * after the proposal and the hash no longer matches, so the approval is refused with a 409. The
 * hash is a sha256 of canonical JSON, the same scheme object-approvals uses for a draft
 * (previewContentHash), but over these parts: that helper is shaped around recipients and a
 * subject, which an edit does not have.
 */

type JsonRecord = Record<string, unknown>

/** What an update answers with, so a route and an approval share one write path. */
export interface ApplyResult {
	status: number
	body: unknown
}

/** The operations an agent's refused call becomes a proposal for. Everything else is refused flat. */
export type ProposableOperation = 'update' | 'reset'

export function isProposableOperation(operation: string): operation is ProposableOperation {
	return operation === 'update' || operation === 'reset'
}

/** The fields an agent reset puts back to factory values (see the reset route in actors.ts). */
export const AGENT_RESET_FIELDS = [
	'name',
	'description',
	'system_prompt',
	'llm_provider',
	'llm_config',
	'tools',
	'memory',
	'starter_prompts',
] as const

/** Fields of an update body that a proposal never carries: the lock is only ever set by a person. */
function proposalKeys(payload: JsonRecord): string[] {
	return Object.keys(payload).filter((k) => payload[k] !== undefined && k !== EDIT_LOCK_KEY)
}

/**
 * The fields of an object update, as the card names them: title, content (whole, appended or
 * replaced), status, driver, and one metadata.<key> per metadata key. The lock switch is never one.
 */
function objectFields(payload: JsonRecord): string[] {
	const fields: string[] = []
	for (const key of ['title', 'status', 'driver']) {
		if (payload[key] !== undefined) fields.push(key)
	}
	if (
		payload.content !== undefined ||
		payload.append !== undefined ||
		payload.replace !== undefined
	) {
		fields.push('content')
	}
	const meta = payload.metadata
	if (typeof meta === 'object' && meta !== null) {
		for (const key of Object.keys(meta)) {
			if (key !== EDIT_LOCK_KEY && (meta as JsonRecord)[key] !== undefined) {
				fields.push(`metadata.${key}`)
			}
		}
	}
	return fields
}

/** The fields an operation would change, by the same names as the update body. */
export function touchedPayloadFields(
	kind: LockKind,
	operation: ProposableOperation,
	payload: JsonRecord,
): string[] {
	if (operation === 'reset') return kind === 'agent' ? [...AGENT_RESET_FIELDS] : []
	if (kind === 'object') return objectFields(payload)
	return proposalKeys(payload)
}

/**
 * What of an update body is stored as a proposal. The lock switch is a person's alone, so it is
 * never stored. For an object, expected_updated_at is dropped too: it names the version the agent
 * read, and the hash over the touched fields is what binds the approval.
 */
function storablePayload(kind: LockKind, payload: JsonRecord): JsonRecord {
	const { [EDIT_LOCK_KEY]: _lock, ...rest } = payload
	if (kind !== 'object') return rest
	const { expected_updated_at: _version, metadata, ...body } = rest
	const { [EDIT_LOCK_KEY]: _metaLock, ...meta } = (
		typeof metadata === 'object' && metadata !== null ? metadata : {}
	) as JsonRecord
	// Through JSON so a key sent as undefined is gone, as it is when the row is stored.
	return JSON.parse(
		JSON.stringify(Object.keys(meta).length > 0 ? { ...body, metadata: meta } : body),
	) as JsonRecord
}

function metadataOf(value: unknown): JsonRecord {
	return typeof value === 'object' && value !== null ? (value as JsonRecord) : {}
}

/**
 * The stored values of `fields` as they are now, under the names the update body uses, secrets
 * left as stored. Null when the item does not exist. Used to bind the approval and to show the
 * old value on the card (masked first, see maskValues).
 */
export async function readCurrentValues(
	db: Database,
	kind: LockKind,
	id: string,
	fields: string[],
): Promise<JsonRecord | null> {
	const out: JsonRecord = {}
	if (kind === 'object') {
		const [row] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)
		if (!row) return null
		const meta = metadataOf(row.metadata)
		const known: Record<string, unknown> = {
			title: row.title,
			content: row.content,
			status: row.status,
			driver: row.driver,
		}
		for (const f of fields) {
			out[f] = f.startsWith('metadata.')
				? (meta[f.slice('metadata.'.length)] ?? null)
				: (known[f] ?? null)
		}
		return out
	}
	if (kind === 'agent') {
		const [row] = await db.select().from(actors).where(eq(actors.id, id)).limit(1)
		if (!row) return null
		const meta = metadataOf(row.metadata)
		const known: Record<string, unknown> = {
			name: row.name,
			email: row.email,
			description: row.description,
			system_prompt: row.systemPrompt,
			tools: row.tools,
			memory: row.memory,
			llm_provider: row.llmProvider,
			llm_config: row.llmConfig,
			default_workspace_id: row.defaultWorkspaceId,
			mailbox: meta.mailbox ?? null,
			tags: meta.tags ?? null,
			starter_prompts: meta.starter_prompts ?? null,
			initials: meta.initials ?? null,
		}
		for (const f of fields) out[f] = known[f] ?? null
		return out
	}
	if (kind === 'skill') {
		const [row] = await db
			.select({ name: workspaceSkills.name, content: workspaceSkills.content })
			.from(workspaceSkills)
			.where(eq(workspaceSkills.id, id))
			.limit(1)
		if (!row) return null
		const known: Record<string, unknown> = { name: row.name, content: row.content }
		for (const f of fields) out[f] = known[f] ?? null
		return out
	}
	const [row] = await db.select().from(triggers).where(eq(triggers.id, id)).limit(1)
	if (!row) return null
	const meta = metadataOf(row.metadata)
	const known: Record<string, unknown> = {
		name: row.name,
		type: row.type,
		config: row.config,
		action_prompt: row.actionPrompt,
		target_actor_id: row.targetActorId,
		enabled: row.enabled,
		clear_auto_paused: meta.auto_paused ?? null,
	}
	for (const f of fields) out[f] = known[f] ?? null
	return out
}

/** Copy of a set of field values with tool env, headers and api keys masked, for storing or showing. */
export function maskValues(kind: LockKind, values: JsonRecord): JsonRecord {
	if (kind !== 'agent') return values
	const out = { ...values }
	if ('tools' in out) out.tools = maskActorTools(out.tools)
	if ('llm_config' in out) out.llm_config = maskLlmConfigSecrets(out.llm_config)
	return out
}

/**
 * Why a payload cannot be stored as a proposal, or null when it can. A masked secret in the
 * payload is restored from the stored value when the change is approved, so a payload that adds a
 * NEW secret has nothing to restore from and could never be approved: refuse it now, with a
 * message that says a person must set it, instead of storing a card that cannot be approved.
 */
export function unstorableReason(
	kind: LockKind,
	payload: JsonRecord,
	current: JsonRecord,
): string | null {
	if (kind !== 'agent') return null
	if (payload.tools && typeof payload.tools === 'object') {
		const masked = maskActorTools(payload.tools) as JsonRecord
		const { unresolved } = restoreMaskedToolValues(masked, current.tools)
		if (unresolved.length > 0) return 'It adds or changes a tool secret.'
	}
	if (payload.llm_config !== undefined) {
		const providerChanged =
			payload.llm_provider !== undefined && payload.llm_provider !== current.llm_provider
		const masked = maskLlmConfigSecrets(payload.llm_config)
		const { unresolved } = restoreMaskedLlmConfig(
			masked,
			providerChanged ? null : current.llm_config,
		)
		if (unresolved.length > 0) return 'It adds or changes an api key.'
	}
	return null
}

export function pendingChangeHash(p: {
	entityType: LockKind
	entityId: string
	operation: string
	payload: JsonRecord
	current: JsonRecord
}): string {
	return createHash('sha256')
		.update(canonicalJson([p.entityType, p.entityId, p.operation, p.payload, p.current]))
		.digest('hex')
}

export function queuedRefusal(kind: LockKind): { status: 423; body: ApiErrorResponse } {
	return {
		status: 423,
		body: createApiError(
			'LOCKED',
			`This ${kind} is locked. Your change is saved and waits for a person to approve it. Do not retry this call.`,
			undefined,
			`Tell the person the ${kind} is locked and that the change is waiting for them on its page.`,
		),
	}
}

function unstorableRefusal(kind: LockKind, reason: string) {
	return {
		status: 423 as const,
		body: createApiError(
			'LOCKED',
			`This ${kind} is locked and this change cannot wait for approval. ${reason} A person must make it. Do not retry this call.`,
			undefined,
			`Tell the person the ${kind} is locked and what you wanted to change.`,
		),
	}
}

export interface ProposeArgs {
	kind: LockKind
	id: string
	/** From the X-Workspace-Id header. Without it nothing can be stored. */
	workspaceId: string | undefined
	proposedBy: string
	operation: ProposableOperation
	/** The validated request body, secrets as sent. Stored masked. */
	payload: JsonRecord
	/** Objects only: the object's type, for the audit row and the event. */
	objectType?: string | undefined
}

/**
 * Keep an agent's refused change as a pending change a person can approve. Returns the refusal the
 * route answers with. A newer proposal for the same item voids the older one in the same write; the
 * same proposal sent again while it still waits stores nothing new and emits no event, so a retrying
 * agent counts once. A payload that could never be approved is refused without storing anything.
 */
export async function proposeChange(
	db: Database,
	args: ProposeArgs,
): Promise<{ status: 423; body: ApiErrorResponse }> {
	const { kind, id, workspaceId, proposedBy, operation } = args
	if (!workspaceId) return unstorableRefusal(kind, 'It was sent without a workspace.')
	const payload = storablePayload(kind, args.payload)

	const fields = touchedPayloadFields(kind, operation, payload)
	if (kind === 'object' && fields.length === 0) {
		return unstorableRefusal(kind, 'It changes nothing.')
	}
	const current = await readCurrentValues(db, kind, id, fields)
	if (!current) return unstorableRefusal(kind, 'The item no longer exists.')

	const reason = unstorableReason(kind, payload, current)
	if (reason) return unstorableRefusal(kind, reason)

	const stored = maskValues(kind, payload)
	const contentHash = pendingChangeHash({
		entityType: kind,
		entityId: id,
		operation,
		payload: stored,
		current,
	})

	// Two attempts: the second covers an insert that lost a race with another proposal for the same
	// item, which the partial unique index turns into a conflict.
	for (let attempt = 0; attempt < 2; attempt++) {
		const [waiting] = await db
			.select({ id: pendingItemChanges.id, contentHash: pendingItemChanges.contentHash })
			.from(pendingItemChanges)
			.where(
				and(
					eq(pendingItemChanges.entityType, kind),
					eq(pendingItemChanges.entityId, id),
					eq(pendingItemChanges.status, 'pending'),
				),
			)
			.limit(1)
		if (waiting?.contentHash === contentHash) return queuedRefusal(kind)

		try {
			await db.transaction(async (tx) => {
				await tx
					.update(pendingItemChanges)
					.set({ status: 'void', resolvedAt: new Date() })
					.where(
						and(
							eq(pendingItemChanges.entityType, kind),
							eq(pendingItemChanges.entityId, id),
							eq(pendingItemChanges.status, 'pending'),
						),
					)
				await tx.insert(pendingItemChanges).values({
					workspaceId,
					entityType: kind,
					entityId: id,
					operation,
					payload: stored,
					proposedBy,
					contentHash,
				})
			})
		} catch (err) {
			if (attempt === 0 && isUniqueViolation(err)) continue
			throw err
		}
		// The audit row also tells an open item page to look again (the card appears live).
		await recordEvent(db, {
			workspaceId,
			actorId: proposedBy,
			action: 'change_proposed',
			entityType: eventEntityType(kind, args.objectType),
			entityId: id,
			data: { operation, fields },
		})
		void trackLockChangeRefused({
			workspaceId,
			actorId: proposedBy,
			kind,
			entityId: id,
			operation,
			objectType: args.objectType,
		})
		return queuedRefusal(kind)
	}
	return queuedRefusal(kind)
}

/** The entity type the events table uses for each kind of item. An object's is its own type. */
export function eventEntityType(kind: LockKind, objectType?: string | null): string {
	if (kind === 'object') return objectType ?? 'object'
	return kind === 'agent' ? 'actor' : kind
}

/** The type (task, bet, loop ...) of an object, or null when it is gone. */
export async function objectTypeOf(db: Database, id: string): Promise<string | null> {
	const [row] = await db
		.select({ type: objects.type })
		.from(objects)
		.where(eq(objects.id, id))
		.limit(1)
	return row?.type ?? null
}

function isUniqueViolation(err: unknown): boolean {
	const code = (err as { code?: string; cause?: { code?: string } } | null)?.code
	const causeCode = (err as { cause?: { code?: string } } | null)?.cause?.code
	return code === '23505' || causeCode === '23505'
}

export type PendingRow = typeof pendingItemChanges.$inferSelect

/** The pending change for one item, or null. */
export async function findPendingFor(
	db: Database | Transaction,
	kind: LockKind,
	id: string,
): Promise<PendingRow | null> {
	const [row] = await db
		.select()
		.from(pendingItemChanges)
		.where(
			and(
				eq(pendingItemChanges.entityType, kind),
				eq(pendingItemChanges.entityId, id),
				eq(pendingItemChanges.status, 'pending'),
			),
		)
		.limit(1)
	return row ?? null
}

/**
 * Void the pending change for an item when a person's own write makes it stale: Lock turned off,
 * or the write touches a field the proposal touches. A write to other fields leaves it waiting
 * (spec section 9). Not called for the write an approval itself makes. Returns whether one was voided.
 */
export async function voidPendingIfStale(
	db: Database | Transaction,
	args: {
		kind: LockKind
		id: string
		/** Objects only: the object's type, for the audit row. */
		objectType?: string | undefined
		/** The person who wrote, for the audit row. */
		actorId: string
		writtenFields: string[]
		lockTurnedOff: boolean
	},
): Promise<boolean> {
	const pending = await findPendingFor(db, args.kind, args.id)
	if (!pending) return false
	const proposed = touchedPayloadFields(
		args.kind,
		pending.operation as ProposableOperation,
		pending.payload as JsonRecord,
	)
	const overlaps = args.writtenFields.some((f) => proposed.includes(f))
	if (!args.lockTurnedOff && !overlaps) return false
	const voided = await db
		.update(pendingItemChanges)
		.set({ status: 'void', resolvedAt: new Date() })
		.where(and(eq(pendingItemChanges.id, pending.id), eq(pendingItemChanges.status, 'pending')))
		.returning({ id: pendingItemChanges.id })
	if (voided.length === 0) return false
	await recordEvent(db, {
		workspaceId: pending.workspaceId,
		actorId: args.actorId,
		action: 'change_voided',
		entityType: eventEntityType(args.kind, args.objectType),
		entityId: args.id,
		data: { pending_change_id: pending.id, reason: args.lockTurnedOff ? 'lock_off' : 'edited' },
	})
	return true
}

/** Pending change counts for a workspace, one id per item (a list shows a badge per row). */
export async function listPendingEntityIds(
	db: Database,
	workspaceId: string,
	kind: LockKind,
): Promise<string[]> {
	const rows = await db
		.select({ entityId: pendingItemChanges.entityId })
		.from(pendingItemChanges)
		.where(
			and(
				eq(pendingItemChanges.workspaceId, workspaceId),
				eq(pendingItemChanges.entityType, kind),
				eq(pendingItemChanges.status, 'pending'),
			),
		)
	return rows.map((r) => r.entityId)
}

/** Whether a stored hash still matches the item as it is now. */
export async function currentHashFor(db: Database, row: PendingRow): Promise<string | null> {
	const kind = row.entityType as LockKind
	const fields = touchedPayloadFields(
		kind,
		row.operation as ProposableOperation,
		row.payload as JsonRecord,
	)
	const current = await readCurrentValues(db, kind, row.entityId, fields)
	if (!current) return null
	return pendingChangeHash({
		entityType: kind,
		entityId: row.entityId,
		operation: row.operation,
		payload: row.payload as JsonRecord,
		current,
	})
}

/**
 * Claim a pending change for approval or rejection: moves it from pending to the new status in one
 * statement, so two taps cannot both win. Null when it is no longer pending.
 */
export async function claimPending(
	db: Database,
	id: string,
	to: 'approved' | 'rejected',
	resolvedBy: string,
): Promise<PendingRow | null> {
	const [row] = await db
		.update(pendingItemChanges)
		.set({ status: to, resolvedBy, resolvedAt: new Date() })
		.where(and(eq(pendingItemChanges.id, id), eq(pendingItemChanges.status, 'pending')))
		.returning()
	return row ?? null
}

/**
 * Put a claimed change back to pending after its apply failed (validation, a missing right), so the
 * person can fix the cause or reject it. If a newer proposal took the slot meanwhile, it goes void.
 */
export async function releaseClaim(db: Database, id: string): Promise<void> {
	try {
		await db
			.update(pendingItemChanges)
			.set({ status: 'pending', resolvedBy: null, resolvedAt: null })
			.where(and(eq(pendingItemChanges.id, id), eq(pendingItemChanges.status, 'approved')))
	} catch (err) {
		if (!isUniqueViolation(err)) throw err
		await db.update(pendingItemChanges).set({ status: 'void' }).where(eq(pendingItemChanges.id, id))
	}
}
