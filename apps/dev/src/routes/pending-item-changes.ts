import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { actors, pendingItemChanges } from '@maskin/db/schema'
import { and, desc, eq } from 'drizzle-orm'
import { trackLockChangeApproved } from '../lib/analytics/edit-lock-events'
import type { LockKind } from '../lib/edit-lock'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { editBody } from '../lib/object-update'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import {
	type ApplyResult,
	type PendingRow,
	type ProposableOperation,
	claimPending,
	currentHashFor,
	eventEntityType,
	listPendingEntityIds,
	maskValues,
	objectTypeOf,
	readCurrentValues,
	releaseClaim,
	touchedPayloadFields,
} from '../lib/pending-item-changes'
import type { AgentStorageManager } from '../services/agent-storage'
import { applyActorReset, applyActorUpdate } from './actors'
import { applyObjectPatch } from './objects'
import { applyTriggerUpdate } from './triggers'
import { applySkillUpdate } from './workspace-skills'

/**
 * The person's side of the lock (bet "Lock items against agent changes", task "Approve one exact
 * change"): see what an agent asked for on a locked item, approve it once, or reject it.
 *
 * Only a person can approve or reject. An agent that calls these is refused, so an approval in the
 * log always means a person saw this change. Approving re-checks that the item still reads as it did
 * when the change was proposed (the stored hash), then applies the stored change through the same
 * update function the item's own PATCH route uses, as the approver, so every per-field check runs
 * for the approver (admin-only tools, secrets, env, mailbox). A second tap, or a tap after a person
 * edited a field the change touches, is refused with 409.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		workspaceRole?: string
		agentStorage: AgentStorageManager
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const entityTypeSchema = z.enum(['agent', 'trigger', 'object', 'skill'])
const statusSchema = z.enum(['pending', 'approved', 'rejected', 'void'])

const fieldChangeSchema = z.object({
	field: z.string(),
	old: z.unknown().describe('The stored value now, tool secrets masked.'),
	new: z.unknown().describe('The proposed value, tool secrets masked. Null for a reset.'),
})

const pendingChangeSchema = z.object({
	id: z.string().uuid(),
	entity_type: entityTypeSchema,
	entity_id: z.string(),
	operation: z.string(),
	status: statusSchema,
	proposed_by: z.string().uuid().nullable(),
	proposed_by_name: z.string().nullable(),
	proposed_at: z.string(),
	resolved_by: z.string().uuid().nullable(),
	resolved_at: z.string().nullable(),
	changes: z.array(fieldChangeSchema),
})

/**
 * The value a stored change would leave in one field, as the card shows it. An object's body edit
 * (content, append or replace) is worked out against the stored body; a metadata field is read out
 * of the stored metadata; every other kind stores its fields by their own names.
 */
function proposedValue(
	kind: LockKind,
	payload: Record<string, unknown>,
	field: string,
	oldValue: unknown,
): unknown {
	if (kind !== 'object') return payload[field] ?? null
	if (field.startsWith('metadata.')) {
		const meta = (payload.metadata ?? {}) as Record<string, unknown>
		return meta[field.slice('metadata.'.length)] ?? null
	}
	if (field === 'content') {
		try {
			const edited = editBody(typeof oldValue === 'string' ? oldValue : null, {
				content: payload.content as string | undefined,
				append: payload.append as string | undefined,
				replace: payload.replace as { find: string; with: string; all?: boolean } | undefined,
			})
			return edited ?? payload.content ?? null
		} catch {
			return payload.content ?? payload.append ?? null
		}
	}
	return payload[field] ?? null
}

async function describeChange(db: Database, row: PendingRow) {
	const kind = row.entityType as LockKind
	const operation = row.operation as ProposableOperation
	const payload = row.payload as Record<string, unknown>
	const fields = touchedPayloadFields(kind, operation, payload)
	const current = (await readCurrentValues(db, kind, row.entityId, fields)) ?? {}
	const shownOld = maskValues(kind, current)
	const [proposer] = row.proposedBy
		? await db
				.select({ name: actors.name })
				.from(actors)
				.where(eq(actors.id, row.proposedBy))
				.limit(1)
		: []
	return {
		id: row.id,
		entity_type: kind,
		entity_id: row.entityId,
		operation: row.operation,
		status: row.status as z.infer<typeof statusSchema>,
		proposed_by: row.proposedBy,
		proposed_by_name: proposer?.name ?? null,
		proposed_at: row.proposedAt.toISOString(),
		resolved_by: row.resolvedBy,
		resolved_at: row.resolvedAt ? row.resolvedAt.toISOString() : null,
		changes: fields.map((field) => ({
			field,
			old: shownOld[field] ?? null,
			new: operation === 'reset' ? null : proposedValue(kind, payload, field, current[field]),
		})),
	}
}

const listRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['Pending item changes'],
	summary: 'List changes waiting for a person',
	description:
		'Changes an agent asked for on a locked item, newest first. Filter by item and status; the default is the ones still waiting.',
	request: {
		headers: workspaceIdHeader,
		query: z.object({
			entity_type: entityTypeSchema.optional(),
			entity_id: z.string().min(1).max(200).optional(),
			status: statusSchema.optional(),
		}),
	},
	responses: {
		200: {
			description: 'The changes',
			content: {
				'application/json': { schema: z.object({ items: z.array(pendingChangeSchema) }) },
			},
		},
	},
})

app.openapi(listRoute, async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const q = c.req.valid('query')
	const rows = await db
		.select()
		.from(pendingItemChanges)
		.where(
			and(
				eq(pendingItemChanges.workspaceId, workspaceId),
				eq(pendingItemChanges.status, q.status ?? 'pending'),
				q.entity_type ? eq(pendingItemChanges.entityType, q.entity_type) : undefined,
				q.entity_id ? eq(pendingItemChanges.entityId, q.entity_id) : undefined,
			),
		)
		.orderBy(desc(pendingItemChanges.proposedAt))
		.limit(100)
	const items = await Promise.all(rows.map((row) => describeChange(db, row)))
	return c.json({ items }, 200)
})

const countRoute = createRoute({
	method: 'get',
	path: '/count',
	tags: ['Pending item changes'],
	summary: 'Count the changes waiting for a person',
	description:
		'How many changes of one kind of item are waiting, and which items they are on, so a list can show a count and a mark per row.',
	request: {
		headers: workspaceIdHeader,
		query: z.object({ entity_type: entityTypeSchema }),
	},
	responses: {
		200: {
			description: 'The count',
			content: {
				'application/json': {
					schema: z.object({ count: z.number().int(), entity_ids: z.array(z.string()) }),
				},
			},
		},
	},
})

app.openapi(countRoute, async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { entity_type: kind } = c.req.valid('query')
	const entityIds = await listPendingEntityIds(db, workspaceId, kind)
	return c.json({ count: entityIds.length, entity_ids: entityIds }, 200)
})

const idParam = z.object({ id: z.string().uuid() })

const resolvedSchema = z.object({
	id: z.string().uuid(),
	status: z.enum(['approved', 'rejected']),
	entity_type: entityTypeSchema,
	entity_id: z.string(),
})

const personOnly = (what: string) =>
	createApiError(
		'FORBIDDEN',
		`Only a person can ${what} a change to a locked item.`,
		undefined,
		'Tell the person the change is waiting on the item page.',
	)

const approveRoute = createRoute({
	method: 'post',
	path: '/{id}/approve',
	'x-viewer-policy': 'writer',
	tags: ['Pending item changes'],
	summary: 'Approve a change to a locked item',
	description:
		'Applies the stored change once, as the person approving. Refused with 409 when the change is no longer waiting or the item changed after it was proposed, and with the same error the item’s own update would give when the approver may not make that change (for example a plain member and a tools change).',
	request: { params: idParam, headers: workspaceIdHeader },
	responses: {
		200: { description: 'Applied', content: { 'application/json': { schema: resolvedSchema } } },
		403: {
			description: 'Not a person, or not allowed',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
		409: {
			description: 'Not waiting, or the item changed',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

async function applyStored(
	caller: {
		actorType: string | undefined
		workspaceRole: string | undefined
		storage: AgentStorageManager
	},
	db: Database,
	row: PendingRow,
	approverId: string,
	workspaceId: string,
): Promise<ApplyResult> {
	const payload = row.payload as Record<string, unknown>
	if (row.entityType === 'agent' && row.operation === 'reset') {
		return applyActorReset(db, {
			actorId: approverId,
			actorType: caller.actorType,
			workspaceRole: caller.workspaceRole,
			id: row.entityId,
			workspaceId,
			approval: true,
		})
	}
	if (row.entityType === 'agent') {
		return applyActorUpdate(db, {
			actorId: approverId,
			actorType: caller.actorType,
			workspaceRole: caller.workspaceRole,
			id: row.entityId,
			workspaceId,
			body: payload as never,
			approval: true,
		})
	}
	if (row.entityType === 'object') {
		return applyObjectPatch(db, {
			id: row.entityId,
			actorId: approverId,
			actorType: caller.actorType,
			body: payload as never,
		})
	}
	if (row.entityType === 'skill') {
		return applySkillUpdate(db, {
			actorId: approverId,
			actorType: caller.actorType,
			storage: caller.storage,
			workspaceId,
			ref: row.entityId,
			body: payload as never,
			approval: true,
		})
	}
	return applyTriggerUpdate(db, {
		actorId: approverId,
		actorType: caller.actorType,
		id: row.entityId,
		body: payload as never,
		raw: { config: payload.config },
		approval: true,
	})
}

app.openapi(approveRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	if (c.get('actorType') !== 'human') return c.json(personOnly('approve'), 403)

	const [row] = await db
		.select()
		.from(pendingItemChanges)
		.where(and(eq(pendingItemChanges.id, id), eq(pendingItemChanges.workspaceId, workspaceId)))
		.limit(1)
	if (!row) return c.json(createApiError('NOT_FOUND', 'Change not found'), 404)
	if (row.status !== 'pending') {
		return c.json(
			createApiError('CONFLICT', 'This change is no longer waiting. It may already be approved.'),
			409,
		)
	}

	// The item must still read as it did when the change was proposed.
	const hash = await currentHashFor(db, row)
	if (hash === null) {
		return c.json(createApiError('NOT_FOUND', 'The item no longer exists'), 404)
	}
	if (hash !== row.contentHash) {
		await db
			.update(pendingItemChanges)
			.set({ status: 'void', resolvedAt: new Date() })
			.where(and(eq(pendingItemChanges.id, id), eq(pendingItemChanges.status, 'pending')))
		return c.json(
			createApiError(
				'CONFLICT',
				'The item changed after this change was proposed. Look at it again, and ask for the change again if you still want it.',
			),
			409,
		)
	}

	// Claim first, so two taps cannot both apply it.
	const claimed = await claimPending(db, id, 'approved', actorId)
	if (!claimed) {
		return c.json(
			createApiError('CONFLICT', 'This change is no longer waiting. It may already be approved.'),
			409,
		)
	}

	let result: ApplyResult
	try {
		result = await applyStored(
			{
				actorType: c.get('actorType'),
				workspaceRole: c.get('workspaceRole'),
				storage: c.get('agentStorage'),
			},
			db,
			claimed,
			actorId,
			workspaceId,
		)
	} catch (err) {
		await releaseClaim(db, id)
		throw err
	}
	if (result.status >= 400) {
		// Not applied (a check refused the approver, or the stored change no longer validates):
		// put it back so the person can fix the cause or reject it.
		await releaseClaim(db, id)
		return c.json(result.body as never, result.status as never)
	}

	const kind = claimed.entityType as LockKind
	const objectType = kind === 'object' ? await objectTypeOf(db, claimed.entityId) : null
	await recordEvent(db, {
		workspaceId,
		actorId,
		action: 'change_approved',
		entityType: eventEntityType(kind, objectType),
		entityId: claimed.entityId,
		data: {
			pending_change_id: claimed.id,
			operation: claimed.operation,
			proposed_by: claimed.proposedBy,
			fields: touchedPayloadFields(
				kind,
				claimed.operation as ProposableOperation,
				claimed.payload as Record<string, unknown>,
			),
		},
	})
	void trackLockChangeApproved({
		workspaceId,
		actorId,
		kind,
		entityId: claimed.entityId,
		operation: claimed.operation,
		objectType,
	})
	return c.json(
		{ id: claimed.id, status: 'approved' as const, entity_type: kind, entity_id: claimed.entityId },
		200,
	)
})

const rejectRoute = createRoute({
	method: 'post',
	path: '/{id}/reject',
	'x-viewer-policy': 'writer',
	tags: ['Pending item changes'],
	summary: 'Reject a change to a locked item',
	description: 'Clears the stored change without applying it. The item is untouched.',
	request: { params: idParam, headers: workspaceIdHeader },
	responses: {
		200: { description: 'Rejected', content: { 'application/json': { schema: resolvedSchema } } },
		403: { description: 'Not a person', content: { 'application/json': { schema: errorSchema } } },
		404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
		409: { description: 'Not waiting', content: { 'application/json': { schema: errorSchema } } },
	},
})

app.openapi(rejectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	if (c.get('actorType') !== 'human') return c.json(personOnly('reject'), 403)

	const [row] = await db
		.select({ id: pendingItemChanges.id })
		.from(pendingItemChanges)
		.where(and(eq(pendingItemChanges.id, id), eq(pendingItemChanges.workspaceId, workspaceId)))
		.limit(1)
	if (!row) return c.json(createApiError('NOT_FOUND', 'Change not found'), 404)

	const claimed = await claimPending(db, id, 'rejected', actorId)
	if (!claimed) {
		return c.json(createApiError('CONFLICT', 'This change is no longer waiting.'), 409)
	}
	const kind = claimed.entityType as LockKind
	const objectType = kind === 'object' ? await objectTypeOf(db, claimed.entityId) : null
	await recordEvent(db, {
		workspaceId,
		actorId,
		action: 'change_rejected',
		entityType: eventEntityType(kind, objectType),
		entityId: claimed.entityId,
		data: {
			pending_change_id: claimed.id,
			operation: claimed.operation,
			proposed_by: claimed.proposedBy,
		},
	})
	return c.json(
		{ id: claimed.id, status: 'rejected' as const, entity_type: kind, entity_id: claimed.entityId },
		200,
	)
})

export default app
