import { z } from 'zod'
import { SAFE_METADATA_FIELD_NAME_RE } from './metadata-field-name'
import {
	filterQueryParam,
	parseCompareParam,
	parseFieldListParam,
	parseOlderThanDaysParam,
} from './object-filters'
import { safeMetadataSchema } from './primitives'

export const objectTypeSchema = z
	.string()
	.min(1)
	.max(50)
	.regex(/^[a-z][a-z0-9_]*$/)
export type ObjectType = z.infer<typeof objectTypeSchema>

/**
 * Bet statuses that end the bet's normal lifecycle and warrant a one-time
 * watcher signal (unread-feed entry + notification row) rather than routine
 * status-change noise. Matches the default `bet` status list in
 * workspaces.ts's `statuses` schema and the "terminal status" definition
 * used by the Retro & Knowledge Author trigger (packages/db/src/seed.ts).
 * Single source of truth for both apps/dev/src/routes/objects.ts (fan-out
 * gate) and apps/dev/src/routes/subscriptions.ts (unread-feed join) so the
 * two can't independently drift out of sync.
 *
 * `archived` is deliberately NOT in this list — archiving a bet is a silent
 * move that must not surface as an unread-feed row or fan out a retro. If
 * you add a new terminal status, add it here; do NOT add `archived` on the
 * assumption that "terminal" and "in the bet enum" are synonymous.
 */
export const TERMINAL_BET_STATUSES = ['succeeded', 'failed', 'paused'] as const
export type TerminalBetStatus = (typeof TERMINAL_BET_STATUSES)[number]

/**
 * Terminal statuses per object type: an object in one of these values has
 * stopped moving, so a loop counts it as closed and an agent's list of open
 * driven work leaves it out. `bet` is `TERMINAL_BET_STATUSES` *plus*
 * `archived`, a deliberate superset: archiving a bet must not fan out a retro
 * or unread-feed row (so it is not in the list above), but an archived bet is
 * no longer active work. `task` mirrors the done-set the validation flow treats
 * as complete. `insight`'s only closed state is `discarded`.
 *
 * A fallback only: a loop can override a type with its own
 * `metadata.closed_statuses`.
 *
 * `event`, `contact`, `company` and `meeting` are workspace-defined types that older workspaces
 * created with the default status lists below. Without an entry here nothing that ends "when the
 * object closes" ever ended for them. Their lists are the default statuses that end the object's
 * story: an event after it wrapped up, a contact once converted or turned down, a company once
 * lost, a meeting once processed or cancelled. `follow_up_later` stays open: it is where a dated
 * next touch is wanted.
 */
export const TERMINAL_STATUSES_BY_TYPE: Record<string, string[]> = {
	bet: [...TERMINAL_BET_STATUSES, 'archived'],
	task: ['done', 'validated', 'discarded'],
	insight: ['discarded'],
	event: ['wrapped_up', 'archived'],
	contact: ['converted', 'rejected', 'not_interested'],
	company: ['churned', 'not_a_fit'],
	meeting: ['processed', 'cancelled', 'archived'],
}

/**
 * Status names that end an object's story in a workspace-defined type nobody listed above. Used
 * only to derive a default `closed_statuses` entry for a loop: a name counts when the type
 * actually has it.
 */
const GENERIC_CLOSED_STATUS_NAMES = [
	'done',
	'completed',
	'resolved',
	'closed',
	'cancelled',
	'discarded',
	'rejected',
	'won',
	'lost',
	'deprecated',
	'archived',
]

/**
 * The default `closed_statuses` entry for one object type: the built-in terminal list when the
 * type has one, otherwise the generic closing names. With `workspaceStatuses` (the type's status
 * list in the workspace settings) only statuses the type really has are kept. An empty result
 * means no default can be derived and the caller has to ask for an explicit list.
 */
export function defaultClosedStatuses(
	type: string,
	workspaceStatuses?: readonly string[],
): string[] {
	const base = TERMINAL_STATUSES_BY_TYPE[type] ?? GENERIC_CLOSED_STATUS_NAMES
	return workspaceStatuses ? base.filter((s) => workspaceStatuses.includes(s)) : [...base]
}

/**
 * Loop statuses: one ladder of trust that every surface (API, MCP tools, web,
 * iPhone, chat routing, next steps) shares. A loop starts as a `draft` (set
 * up, nothing fires), earns autonomy as it proves itself (`pilot` →
 * `supervised` → `live`), can be `paused` from any point, and is `archived`
 * once retired.
 *
 * Status decides whether the loop runs: `draft`, `paused` and `archived` turn every
 * trigger referenced in the loop's `metadata.trigger_ids` off, and moving to
 * any other status turns them back on (see the loop-status hook in
 * `apps/dev/src/lib/object-update.ts`). Kept here alongside the extension
 * registration so backend code paths that need the enum (read API,
 * migrations, guards) stay pinned to one source of truth.
 */
export const LOOP_STATUSES = ['draft', 'pilot', 'supervised', 'live', 'paused', 'archived'] as const
export type LoopStatus = (typeof LOOP_STATUSES)[number]

/**
 * Every status a running flow can be in. A flow's status ladder is written two ways: `pilot`,
 * `supervised`, `live` in the MCP tools and the default workspace types, `learning`,
 * `supervised`, `fully_autonomous` in LOOP_STATUSES above. Code that asks "is this flow running"
 * reads this list so both spellings count, and a flow in `learning` is not skipped.
 */
export const LIVE_FLOW_STATUSES = [
	'pilot',
	'learning',
	'supervised',
	'live',
	'fully_autonomous',
] as const

/** The rungs where a loop is running work through its triggers. */
export const LOOP_RUNNING_STATUSES = ['pilot', 'supervised', 'live'] as const

/** Statuses that keep every trigger of the loop switched off. */
export const LOOP_TRIGGERS_OFF_STATUSES = ['draft', 'paused', 'archived'] as const

/** True when a loop in this status must have its triggers switched off. */
export function loopStatusTurnsTriggersOff(status: string | null | undefined): boolean {
	return (LOOP_TRIGGERS_OFF_STATUSES as readonly string[]).includes(status ?? '')
}

export {
	DEFAULT_LOOP_TARGET_PERIOD_UNIT,
	LOOP_TARGET_PERIOD_UNITS,
	loopTargetPeriodUnitSchema,
	loopTargetReadingSchema,
	loopTargetSchema,
	loopTargetSourceSchema,
	loopTargetViewSchema,
	targetPeriodUnit,
	type LoopTarget,
	type LoopTargetPeriodUnit,
	type LoopTargetReading,
	type LoopTargetSource,
	type LoopTargetView,
} from './loop-targets'

/**
 * Id of an existing item of the same type that this new item may repeat. The create answer lists
 * the closest such items (`similar_items`); naming one here links the new item to it with a
 * `duplicates` link marked pending, for a person to confirm or remove. Nothing is merged.
 */
export const possibleDuplicateOfSchema = z.string().uuid()

export const createObjectSchema = z.object({
	id: z.string().uuid().optional(),
	type: objectTypeSchema,
	title: z.string().optional(),
	content: z.string().optional(),
	status: z.string(),
	metadata: safeMetadataSchema.optional(),
	driver: z.string().uuid().optional(),
	possible_duplicate_of: possibleDuplicateOfSchema.optional(),
})

export const updateObjectSchema = z.object({
	title: z.string().optional(),
	content: z.string().optional(),
	/** Text added to the end of the stored body. Not sent together with content or replace. */
	append: z.string().min(1).optional(),
	/** Swap one exact piece of the stored body. Not sent together with content or append. */
	replace: z
		.object({
			find: z.string().min(1),
			with: z.string(),
			all: z.boolean().optional(),
		})
		.optional(),
	status: z.string().optional(),
	metadata: safeMetadataSchema.optional(),
	driver: z.string().uuid().nullable().optional(),
	/**
	 * The updatedAt the caller read. Checked under the row lock: if the object changed since,
	 * nothing is written and the answer is 409. Send it with a whole-body content write.
	 */
	expected_updated_at: z.string().datetime({ offset: true }).optional(),
})

/** Names of the markers a bulk write leaves alone by default (see `skip.include_protected`). */
export const BULK_PROTECTED_MARKERS = [
	'held_reason',
	'parked_reason',
	'dnc',
	'do_not_contact',
	'needs_review',
] as const

/** Status a record is erased under. Never rewritten by a bulk call unless protection is lifted. */
export const BULK_PROTECTED_STATUSES = ['deleted_by_request'] as const

const bulkEdgeSchema = z.object({
	type: z.string().min(1).max(64),
	/** The object every listed id is linked to. */
	target_id: z.string().uuid(),
	/** `out`: id to target (the default). `in`: target to id. */
	direction: z.enum(['out', 'in']).default('out'),
})

/** Bulk-update many objects in one call. Status/owner/metadata are validated
 * per-id against the existing object so a single bad row never poisons the batch
 * — the response shape is `{ results: { id, ok, error? }[] }`. A call may also add
 * edges and flow membership for the same ids, with or without a patch. */
export const bulkUpdateObjectsSchema = z
	.object({
		ids: z.array(z.string().uuid()).min(1).max(200),
		patch: z
			.object({
				title: z.string().min(1).optional(),
				content: z.string().optional(),
				status: z.string().optional(),
				driver: z.string().uuid().nullable().optional(),
				metadata: safeMetadataSchema.optional(),
			})
			.optional(),
		/** Edges to add from or to every written id. Idempotent: an existing edge is left as it is. */
		add_edges: z.array(bulkEdgeSchema).min(1).max(10).optional(),
		/** Add every written id to this flow (an `in_loop` edge from the flow). */
		flow_id: z.string().uuid().optional(),
		/** Report what would change (matched count and 10 sample ids) and write nothing. */
		dry_run: z.boolean().optional(),
		/**
		 * Records to leave untouched, returned as `skipped`. A record is skipped when it matches any
		 * rule. Records marked held, parked, do-not-contact or needs-review (BULK_PROTECTED_MARKERS), and
		 * records erased on request, are skipped by default when the caller is an agent. Send
		 * `include_protected: true` to write them anyway, or `false` to skip them for a person too.
		 */
		skip: z
			.object({
				statuses: z.array(z.string().min(1)).max(50).optional(),
				metadata_eq: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/), z.string()).optional(),
				include_protected: z.boolean().optional(),
			})
			.optional(),
	})
	.refine(
		(b) => {
			const p = b.patch
			const patches =
				p !== undefined &&
				(p.title !== undefined ||
					p.content !== undefined ||
					p.status !== undefined ||
					p.driver !== undefined ||
					p.metadata !== undefined)
			return patches || b.add_edges !== undefined || b.flow_id !== undefined
		},
		{
			message:
				'Send a patch (title, content, status, driver or metadata), add_edges or flow_id: at least one',
		},
	)

export const bulkUpdateObjectsResultSchema = z.object({
	id: z.string().uuid(),
	ok: z.boolean(),
	error: z.string().optional(),
})

export const bulkUpdateObjectsResponseSchema = z.object({
	results: z.array(bulkUpdateObjectsResultSchema),
	/** Ids left untouched because they matched a `skip` rule. */
	skipped: z.array(z.string().uuid()).optional(),
	/** Edges and flow memberships newly created (existing ones are not counted). */
	edges_added: z.number().int().optional(),
	/** Present on a dry run: how many records would be written, and 10 sample ids. */
	dry_run: z
		.object({ matched: z.number().int(), sample_ids: z.array(z.string().uuid()) })
		.optional(),
})

/** Bulk-migrate or delete every object of a given type within a workspace.
 * Used when an extension is removed/disabled, to avoid orphaning rows whose
 * `type` no longer maps to anything in workspace.settings. */
export const migrateObjectTypeSchema = z
	.object({
		fromType: objectTypeSchema,
		mode: z.enum(['migrate', 'delete']),
		toType: objectTypeSchema.optional(),
		statusMap: z.record(z.string(), z.string()).optional(),
	})
	.refine((v) => (v.mode === 'migrate' ? !!v.toType && v.toType !== v.fromType : true), {
		message: 'toType is required for migrate mode and must differ from fromType',
		path: ['toType'],
	})

export const migrateObjectTypeResponseSchema = z.object({
	mode: z.enum(['migrate', 'delete']),
	fromType: z.string(),
	toType: z.string().optional(),
	count: z.number().int().nonnegative(),
})

export { SAFE_METADATA_FIELD_NAME_RE }

/** Known built-in sort columns — keep in sync with sortColumns in apps/dev/src/routes/objects.ts */
export const KNOWN_SORT_COLUMNS = [
	'createdAt',
	'updatedAt',
	'title',
	'status',
	'type',
	'driver',
	'createdBy',
] as const

/** Sort field: a built-in column or metadata.<field_name>.
 * Security is enforced server-side in resolveSortColumn — unknown or unsafe fields
 * fall back to the default sort rather than returning 400, so objects never disappear.
 * Avoid .refine() here — ZodEffects breaks @hono/zod-openapi query param extraction. */
const sortFieldSchema = z.string().max(200).default('createdAt')

/** Snapshot-consistent cursor pagination fields, used by the MCP server's
 *  list/search tools. All three are optional and additive — leaving them
 *  unset preserves the legacy offset/limit shape byte-for-byte. When
 *  `snapshot_at` is set, the
 *  server applies `created_at <= snapshot_at` as an upper bound so inserts
 *  after the walk began cannot leak into the paginated stream. When the
 *  keyset pair (`cursor_created_at`, `cursor_id`) is set, the server seeks
 *  strictly past that (created_at, id) tuple in `createdAt` order and
 *  ignores `offset`. */
const snapshotAtSchema = z
	.string()
	.datetime()
	.optional()
	.describe(
		'ISO timestamp captured at first-call time. When set, the server applies `created_at <= snapshot_at` so a row inserted mid-pagination cannot leak into the current walk.',
	)
const cursorIdSchema = z.string().uuid().optional()
const cursorCreatedAtSchema = z
	.string()
	.datetime()
	.optional()
	.describe(
		'Keyset seek: the `created_at` of the last row returned. The server pages strictly past `(cursor_created_at, cursor_id)` in `createdAt` order. Requires `cursor_id`.',
	)

/** Type-agnostic archive visibility flag. Default `false` — reads exclude rows
 *  with `status = 'archived'` regardless of type so archived work stays hidden
 *  from list/search/board unless a caller explicitly opts in. Applies to any
 *  type whose enum carries `archived` (bet today; insight/task later).
 *  Accepts native booleans (MCP JSON body) and query-string tokens `"true"` /
 *  `"1"` (HTTP querystring). Anything else — including `"false"` and `"0"` —
 *  resolves to `false` so archived rows stay hidden by default. */
const includeArchivedSchema = z
	.preprocess((v) => {
		if (typeof v === 'boolean') return v
		if (typeof v === 'string') return v === 'true' || v === '1'
		return false
	}, z.boolean())
	.default(false)
	.describe(
		'When false (the default), rows with `status = "archived"` are excluded regardless of type. Set to `true` to include archived rows — used by surfaces that let a viewer opt in (e.g. the "Include archived" DisplayPanel toggle).',
	)

/** Query-string boolean for the list's quick filters — `"true"` / `"1"` turn it on,
 *  anything else (including absence) leaves it off. */
const queryFlagSchema = z
	.preprocess((v) => {
		if (typeof v === 'boolean') return v
		if (typeof v === 'string') return v === 'true' || v === '1'
		return false
	}, z.boolean())
	.default(false)

export const objectQuerySchema = z.object({
	type: objectTypeSchema.optional(),
	status: z.string().optional(),
	driver: z.string().optional(),
	ids: z.string().optional(),
	/** Half-open: rows satisfy `updated_at < updated_before`. Bound excluded. */
	updated_before: z.string().datetime({ offset: true }).optional(),
	/** Half-open: rows satisfy `updated_at > updated_after`. Bound excluded. */
	updated_after: z.string().datetime({ offset: true }).optional(),
	sort: sortFieldSchema,
	order: z.enum(['asc', 'desc']).default('desc'),
	limit: z.coerce.number().int().min(1).max(100).default(50),
	offset: z.coerce.number().int().min(0).default(0),
	snapshot_at: snapshotAtSchema,
	cursor_created_at: cursorCreatedAtSchema,
	cursor_id: cursorIdSchema,
	include_archived: includeArchivedSchema,
	/** Only rows the calling actor has starred. */
	starred: queryFlagSchema,
	/** Only rows with a live agent session. */
	working: queryFlagSchema,
	/** Comma-separated object ids to restrict the result to. Present-but-empty
	 *  matches nothing, so "waiting on you" with no pending asks is an empty list
	 *  rather than an unfiltered one. */
	attention_ids: z.string().optional(),
	/** Group axis (`status`, `type`, `driver`, `createdBy`, `createdAt`,
	 *  `updatedAt`, `metadata.<field>`) paired with `group_value` to fetch one
	 *  group's rows. `group_value=""` is the group of rows with no value. */
	group_by: z.string().max(200).optional(),
	group_value: z.string().max(200).optional(),
	/** IANA timezone the date group axes bucket days in. Defaults to UTC. */
	tz: z.string().max(64).optional(),
	/** Comma-separated metadata fields that are missing, null or empty. */
	metadata_empty: filterQueryParam(parseFieldListParam),
	/** Comma-separated metadata fields that hold a value. */
	metadata_not_empty: filterQueryParam(parseFieldListParam),
	/** `field:days` pairs: the date in the field is more than that many days old. */
	metadata_older_than_days: filterQueryParam(parseOlderThanDaysParam),
	/** `field:op:number` entries (op: gt gte lt lte eq ne) on a numeric metadata field. */
	metadata_compare: filterQueryParam(parseCompareParam),
})

/** The list route's query: the shared object filters plus free-text `q`. */
export const objectListQuerySchema = objectQuerySchema.extend({
	q: z.string().optional(),
})

/** Counts the Objects page shows — always the server's totals, never a count of
 *  whatever rows have loaded. */
export const objectFacetsQuerySchema = objectListQuerySchema.extend({
	/** Start of the viewer's local "today" (ISO). Anchors the Updated buckets. */
	day_start: z.string().datetime({ offset: true }).optional(),
	/** The ids "waiting on you" would narrow to. Only feeds the `waiting` count —
	 *  unlike `attention_ids`, it never filters the other counts. */
	waiting_ids: z.string().optional(),
})

const facetCountsSchema = z.record(z.string(), z.number().int().nonnegative())

export const objectFacetsResponseSchema = z.object({
	total: z.number().int().nonnegative(),
	by_type: facetCountsSchema,
	by_status: facetCountsSchema,
	by_driver: facetCountsSchema,
	updated: facetCountsSchema,
	fresh: z.number().int().nonnegative(),
	starred: z.number().int().nonnegative(),
	working: z.number().int().nonnegative(),
	waiting: z.number().int().nonnegative(),
	groups: z.array(z.object({ value: z.string(), total: z.number().int().nonnegative() })),
})

export type ObjectFacetsResponse = z.infer<typeof objectFacetsResponseSchema>

export const boardObjectQuerySchema = objectQuerySchema.extend({
	type: objectTypeSchema,
	q: z.string().optional(),
	groupBy: z.string().max(200).optional(),
	column: z.string().max(200).optional(),
	limit: z.coerce.number().int().min(1).max(100).default(20),
})

export const boardObjectColumnSchema = z.object({
	id: z.string(),
	label: z.string(),
	value: z.string(),
	total: z.number().int().nonnegative(),
	objects: z.array(z.unknown()),
})

export const boardObjectResponseSchema = z.object({
	columns: z.array(boardObjectColumnSchema),
})

export const searchObjectsSchema = z.object({
	q: z.string().min(1),
	type: objectTypeSchema.optional(),
	status: z.string().optional(),
	driver: z.string().optional(),
	/** Half-open: rows satisfy `updated_at < updated_before`. Bound excluded. */
	updated_before: z.string().datetime({ offset: true }).optional(),
	/** Half-open: rows satisfy `updated_at > updated_after`. Bound excluded. */
	updated_after: z.string().datetime({ offset: true }).optional(),
	sort: sortFieldSchema,
	order: z.enum(['asc', 'desc']).default('desc'),
	limit: z.coerce.number().int().min(1).max(100).default(20),
	offset: z.coerce.number().int().min(0).default(0),
	snapshot_at: snapshotAtSchema,
	cursor_created_at: cursorCreatedAtSchema,
	cursor_id: cursorIdSchema,
	include_archived: includeArchivedSchema,
	// Same field filters as the list (see object-filters.ts).
	metadata_empty: filterQueryParam(parseFieldListParam),
	metadata_not_empty: filterQueryParam(parseFieldListParam),
	metadata_older_than_days: filterQueryParam(parseOlderThanDaysParam),
	metadata_compare: filterQueryParam(parseCompareParam),
})

export const objectParamsSchema = z.object({
	id: z.string().uuid(),
})
