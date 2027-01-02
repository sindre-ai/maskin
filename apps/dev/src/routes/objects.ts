import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	events,
	actors,
	conversations,
	files,
	installedLoops,
	objects,
	readState,
	relationships,
	sessions,
	starState,
	subscriptions,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import { TARGET_TYPE } from '@maskin/ext-targets/shared'
import { getAllValidTypes, getEnabledModuleIds } from '@maskin/module-sdk'
import {
	type ActorRef,
	BULK_PROTECTED_MARKERS,
	BULK_PROTECTED_STATUSES,
	DEV_ACTOR_RETRO_KNOWLEDGE_AUTHOR_NAME,
	KNOWLEDGE_WRITE_UNDO_WINDOW_MS,
	OBJECT_DIFF_FIELDS,
	type ObjectPreview,
	SAFE_METADATA_FIELD_NAME_RE,
	SIGNUP_CAPTURE_SOURCE,
	boardObjectQuerySchema,
	boardObjectResponseSchema,
	bulkUpdateObjectsResponseSchema,
	bulkUpdateObjectsSchema,
	computeChanges,
	createObjectSchema,
	findChange,
	formatEventDescription,
	getChangesFromEventData,
	migrateObjectTypeResponseSchema,
	migrateObjectTypeSchema,
	objectFacetsQuerySchema,
	objectFacetsResponseSchema,
	objectFieldFiltersFromQuery,
	objectListQuerySchema,
	readBetGoal,
	reversePatch,
	searchObjectsSchema,
	updateObjectSchema,
} from '@maskin/shared'
import {
	type Column,
	type SQL,
	and,
	asc,
	count,
	desc,
	eq,
	gt,
	gte,
	ilike,
	inArray,
	lt,
	ne,
	notInArray,
	or,
	sql,
} from 'drizzle-orm'
import { trackAgentOnboardingDone } from '../lib/analytics/agent-onboarding-events'
import { trackLockSet } from '../lib/analytics/edit-lock-events'
import {
	CLIENT_SOURCE_HEADER,
	resolveAccessedVia,
	resolveCreatedVia,
	trackKnowledgeObjectCreated,
	trackKnowledgeObjectRead,
} from '../lib/analytics/knowledge-events'
import {
	trackDuplicateCandidatesReturned,
	trackObjectCreated,
} from '../lib/analytics/object-events'
import { trackObjectSearchRun } from '../lib/analytics/search-events'
import { trackSupportItemOpened, trackSupportItemResolved } from '../lib/analytics/support-events'
import { resolveTypeRuleCreatedVia, trackTypeRuleRefused } from '../lib/analytics/type-rule-events'
import { COMMENT_AMENDMENT_ACTIONS, foldCommentAmendments } from '../lib/comment-amendments'
import { contactDuplicateConflict, findContactDuplicate } from '../lib/contact-dedup'
import { getDoneWhen } from '../lib/done-when'
import { guardEdit, guardEditMany, objectGuardPayload } from '../lib/edit-lock'
import { createApiError, createInvalidTypeError, validationFailureHook } from '../lib/errors'
import { recordEvent, recordEvents } from '../lib/events/record-event'
import { fileViewerUrl, frontendBaseUrl } from '../lib/file-urls'
import { getLiveGoAhead } from '../lib/go-aheads'
import { resolveEndpointTitles, sessionTitleFrom } from '../lib/graph/endpoint-titles'
import { findKnowledgeDuplicate, isKnowledgeTitleUniqueViolation } from '../lib/knowledge-dedup'
import { checkLinksAgainstTypeRules } from '../lib/link-pair-check'
import { logger } from '../lib/logger'
import { draftMailboxWarning } from '../lib/mailbox-gap'
import { getLiveNextStep, serializeNextStep } from '../lib/next-steps'
import { withDeliveryState } from '../lib/object-delivery'
import { scheduleObjectEmbedding } from '../lib/object-embeddings'
import { buildObjectFieldFilterConditions } from '../lib/object-field-filters'
import { buildObjectPreview } from '../lib/object-preview'
import { loadObjectSessionActivity } from '../lib/object-session-activity'
import { BodyEditError, applyObjectUpdate } from '../lib/object-update'
import { holdAgentObjectWrite } from '../lib/object-write-check'
import { postSignupWelcomeComment } from '../lib/onboarding/signup-welcome'
import {
	errorSchema,
	idParamSchema,
	objectGraphResponseSchema,
	objectResponseSchema,
	traverseGraphResponseSchema,
	workspaceIdHeader,
} from '../lib/openapi-schemas'
import { OutcomeCheckError, holdAgentClose, requiresOutcomeCheck } from '../lib/outcome-check'
import { type ApplyResult, proposeChange } from '../lib/pending-item-changes'
import { openLinkConflictTarget, openLinks } from '../lib/relationship-links'
import { type AfterCommit, runAfterCommit, systemDbOf } from '../lib/request-scope'
import { runLimited } from '../lib/run-limited'
import {
	TITLE_COVERAGE_SCALE,
	TITLE_HIT_WEIGHT,
	TITLE_PHRASE_PREFIX_BONUS,
	tokenIlikePattern,
} from '../lib/search-rank'
import { MAX_SEARCH_TOKENS, tokenizeSearchQuery } from '../lib/search-tokens'
import { serialize, serializeArray } from '../lib/serialize'
import {
	checkPossibleDuplicateTarget,
	findSimilarItems,
	insertPendingDuplicateLink,
} from '../lib/similar-items'
import { SuccessEventRefusedError, successEventRefusal } from '../lib/success-event'
import { checkTaskInitialStatus } from '../lib/task-initial-status'
import { moveToTrash } from '../lib/trash'
import { reportTypeRuleRefusals, typeRuleRefusalBody } from '../lib/type-rule-refusal'
import {
	type TypeRuleViolation,
	checkTypeRules,
	normalizeLooseEnums,
	typeKeyForEvent,
	typeRuleRefusal,
	typeRuleRefusalLine,
	typeRuleWarnings,
} from '../lib/type-rules'
import type { WorkspaceSettings } from '../lib/types'
import {
	assertWorkspaceWriterRole,
	isWorkspaceHumanAdminOrOwner,
	isWorkspaceMember,
	isWorkspaceWriter,
} from '../lib/workspace-auth'
import {
	FlowCapExceededError,
	assertFlowCapacity,
	flowCapErrorBody,
} from '../lib/workspace-capacity'
import { assertInWorkspace } from '../lib/workspace-scope'
import { movedInstruction, wakeAgentFromCard } from '../services/chat-card-wake'
import { mergeWithMeaning } from '../services/meaning-search'
import { hydrateLastSessionStates, loadObjectLastSession } from '../services/object-last-session'
import { readContinuationSummary } from '../services/session-continuation'
import type { SessionManager } from '../services/session-manager'
import { startSignupWelcomeChat } from '../services/signup-welcome-chat'
import {
	getStarredObjectIds,
	isObjectStarredByActor,
	starObject,
	unstarObject,
} from '../services/star-state'
import {
	autoSubscribe,
	getSubscriberCount,
	getUnreadCount,
	isSubscribed,
} from '../services/subscriptions'
import { getObjectWork } from '../services/work-read-service'

type Env = {
	Variables: {
		db: Database
		actorId: string
		/** Caller's role in the X-Workspace-Id workspace, set by authMiddleware. */
		workspaceRole?: string
		actorType: string
		sessionManager: SessionManager
		/** Set by app-factory when the request carried a well-formed
		 * `X-Maskin-Session-Id` header — the S2 writer hook reads it to attribute
		 * mutations to their originating session. */
		maskinSessionId?: string
		/** The owner connection when the request runs on the runtime login; see lib/request-scope.ts. */
		systemDb?: Database
		/** Queues work to start after the request transaction commits; see lib/request-scope.ts. */
		afterCommit?: AfterCommit
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Keep in sync with KNOWN_SORT_COLUMNS in packages/shared/src/schemas/objects.ts
const sortColumns: Record<string, Column | SQL> = {
	createdAt: objects.createdAt,
	updatedAt: objects.updatedAt,
	title: objects.title,
	status: objects.status,
	type: objects.type,
	driver: objects.driver,
	createdBy: objects.createdBy,
	boardOrder: sql`coalesce((${objects.metadata}->>'board_order')::numeric, 2147483647)`,
}

/**
 * An agent that reads an email draft it could not send is told so in the preview's warnings (not
 * its missing list, so the draft still saves). Anyone else, and any other object, reads the
 * preview unchanged.
 */
async function withMailboxWarning(
	db: Database,
	actorId: string,
	actorType: string,
	object: { workspaceId: string; content: string | null; metadata: unknown },
	preview: ObjectPreview | null,
): Promise<ObjectPreview | null> {
	if (!preview) return null
	const warning = await draftMailboxWarning(db, {
		workspaceId: object.workspaceId,
		actorId,
		actorType,
		object,
	})
	return warning ? { ...preview, warnings: [...preview.warnings, warning] } : preview
}

/** Resolve sort expression — built-in column or metadata->>'field_name'. Returns null for unknown/unsafe fields. */
function resolveSortColumn(sortField: string): Column | SQL | null {
	if (sortColumns[sortField]) return sortColumns[sortField]
	if (sortField.startsWith('metadata.')) {
		const fieldName = sortField.slice(9)
		if (!SAFE_METADATA_FIELD_NAME_RE.test(fieldName)) return null
		return sql`${objects.metadata}->>'${sql.raw(fieldName)}'`
	}
	return null
}

/**
 * Resolve sort + order into Drizzle orderBy expressions.
 * Falls back to createdAt desc for unknown/unsafe sort fields so objects never disappear.
 *
 * Always appends `objects.id` as a tiebreaker so OFFSET/LIMIT pagination stays
 * stable when the primary sort column has ties — without it, rows sharing a
 * `createdAt` (or any non-unique sort key) can re-appear across pages.
 */
function resolveOrderBy(query: { sort: string; order: string }): SQL[] {
	const resolved = resolveSortColumn(query.sort) ?? objects.createdAt
	const sortExpr =
		resolved === objects.createdAt || resolved === objects.updatedAt
			? truncateToMs(resolved)
			: resolved
	const primary = query.order === 'desc' ? desc(sortExpr) : asc(sortExpr)
	return [primary, asc(objects.id)]
}

/**
 * Postgres stores timestamps to the microsecond, but the cursor round-trips
 * through a JS Date (milliseconds). A bulk insert stamps every row with one
 * microsecond-precision `created_at`, so seeking past the truncated value
 * skips those tied rows under desc and replays them under asc. Ordering and
 * seeking on the millisecond-truncated value keeps the sort key and the cursor
 * on the same grid; `id` breaks the tie inside a millisecond.
 */
function truncateToMs(column: Column): SQL {
	// updatedAt is converted to UTC first so the expression is IMMUTABLE and
	// matches objects_ws_updated_at_ms_idx (migration 0088). The ORDER BY, the
	// snapshot filter and the seek must all go through this one function, and
	// bind their value through `seekBound`, or the planner cannot use the index.
	if (column === objects.updatedAt) {
		return sql`date_trunc('milliseconds', ${column} AT TIME ZONE 'UTC')`
	}
	return sql`date_trunc('milliseconds', ${column})`
}

/** A cursor / snapshot timestamp, typed the same way `truncateToMs` types its column. */
function seekBound(column: Column, iso: string): SQL {
	if (column === objects.updatedAt) return sql`(${iso}::timestamptz AT TIME ZONE 'UTC')`
	return sql`${iso}::timestamptz`
}

/** One custom-field filter: items whose value is any of `values`, or (negate) is none of them. */
type MetadataFilter = { field: string; values: string[]; negate: boolean }

/**
 * Parses `metadata.<fieldName>=<a>,<b>` query keys into filters on
 * `metadata->>'<fieldName>'`. A comma splits several values (any of them
 * matches), like `status`. `not.metadata.<fieldName>=<a>,<b>` negates the
 * filter: items whose value is none of those, including items with no value
 * in that field. Field names are workspace-defined custom properties (see
 * `create_workspace_field`) so they can't be enumerated ahead of time —
 * validated per-key against `SAFE_METADATA_FIELD_NAME_RE` instead, since they're
 * inlined via `sql.raw`.
 *
 * Returns the first invalid field name found (caller should 400), or the
 * parsed list of filters otherwise.
 */
function extractMetadataFilters(
	rawQuery: Record<string, string | string[] | undefined>,
): { ok: true; filters: MetadataFilter[] } | { ok: false; invalidField: string } {
	const filters: MetadataFilter[] = []
	for (const [key, rawValue] of Object.entries(rawQuery)) {
		const negate = key.startsWith('not.metadata.')
		if (!negate && !key.startsWith('metadata.')) continue
		const field = key.slice(negate ? 'not.metadata.'.length : 'metadata.'.length)
		if (!SAFE_METADATA_FIELD_NAME_RE.test(field)) return { ok: false, invalidField: field }
		const values = (Array.isArray(rawValue) ? rawValue : [rawValue])
			.flatMap((value) => (typeof value === 'string' ? value.split(',') : []))
			.filter((value) => value.length > 0)
		if (values.length > 0) filters.push({ field, values: [...new Set(values)], negate })
	}
	return { ok: true, filters }
}

/** The condition for one field filter. Values are parameter-bound; the field name was validated. */
function metadataFilterCondition({ field, values, negate }: MetadataFilter): SQL {
	const expr = sql`${objects.metadata}->>'${sql.raw(field)}'`
	const list = sql.join(
		values.map((value) => sql`${value}`),
		sql`, `,
	)
	// Items with no value in the field are "not a", so a negated filter keeps them.
	return negate ? sql`(${expr} is null or ${expr} not in (${list}))` : sql`${expr} in (${list})`
}

function invalidMetadataFieldError(fieldName: string) {
	return createApiError('BAD_REQUEST', `Invalid metadata filter field name: '${fieldName}'`, [
		{
			field: `metadata.${fieldName}`,
			message:
				'Field names must start with a letter and contain only letters, numbers, and underscores.',
		},
	])
}

/**
 * Timestamp columns a keyset seek can safely be expressed against — both are
 * real `timestamp` columns with a supporting index
 * (`objects_ws_created_at_idx`, `objects_ws_updated_at_idx`), so a `(column,
 * id)` tuple comparison is a valid seek predicate for either. Any other
 * resolved sort column (title, status, a metadata field, ...) has no such
 * guarantee — those stay offset-only.
 */
function resolveCursorSeekColumn(sort?: string): Column | null {
	const resolved = resolveSortColumn(sort ?? 'createdAt') ?? objects.createdAt
	if (resolved === objects.createdAt) return objects.createdAt
	if (resolved === objects.updatedAt) return objects.updatedAt
	return null
}

/**
 * True when a caller-supplied keyset pair will actually be applied as a seek
 * predicate. The seek is expressed in whatever column `resolveCursorSeekColumn`
 * resolves to, so it only produces a result set consistent with
 * `resolveOrderBy`'s ORDER BY when the walk is sorted by `createdAt` or
 * `updatedAt` — pairing the seek with any other sort column would filter on
 * a column unrelated to the ORDER BY, silently skipping or duplicating rows
 * across pages. A lone `cursor_id` is also ignored so a malformed cursor
 * cannot silently degrade to an unbounded seek.
 */
function isCursorSeekActive(query: {
	sort?: string
	cursor_created_at?: string
	cursor_id?: string
}): boolean {
	if (!query.cursor_created_at || !query.cursor_id) return false
	return resolveCursorSeekColumn(query.sort) !== null
}

/**
 * Snapshot-consistent cursor predicates for `objects` list/search endpoints.
 *
 * `snapshot_at` (upper bound on the active seek column) is the "freeze" —
 * every hop of the same walk carries the same value so a row whose seek
 * column moves past the snapshot after the walk began (a fresh insert under
 * `createdAt` order, or an update that bumps `updatedAt` under `updatedAt`
 * order) cannot leak into the paginated stream.
 *
 * `cursor_created_at` + `cursor_id` is the keyset seek — the next page
 * starts strictly past this `(<seek column>, id)` tuple in the active seek
 * column's order. The field is still named `cursor_created_at` even when the
 * active seek column is `updatedAt`, since every MCP-facing caller already
 * passes this parameter name for the createdAt-seek case — reusing it avoids
 * a schema/param rename across every list_objects-adjacent caller. Callers
 * must always pair the two; a lone `cursor_id` is ignored so a malformed
 * cursor cannot silently degrade to unbounded seek.
 *
 * The keyset predicate matches the sort order the list handlers use (seek
 * column desc/asc, `id` asc tiebreaker — see `resolveOrderBy`), so it only
 * fires when the walk is actually sorted by `createdAt` or `updatedAt` — see
 * `isCursorSeekActive`. Callers pass `includeKeyset=false` to force the
 * predicate off when the ORDER BY is overridden downstream (e.g. by
 * `searchRankExpr`) so the seek and the walk order can't drift out of sync.
 */
function buildCursorConditions(
	query: {
		sort?: string
		order?: string
		snapshot_at?: string
		cursor_created_at?: string
		cursor_id?: string
	},
	includeKeyset = true,
): SQL[] {
	const conditions: SQL[] = []
	const rawSeekColumn = resolveCursorSeekColumn(query.sort) ?? objects.createdAt
	const seekColumn = truncateToMs(rawSeekColumn)
	if (query.snapshot_at) {
		const snapshot = seekBound(rawSeekColumn, new Date(query.snapshot_at).toISOString())
		conditions.push(sql`${seekColumn} <= ${snapshot}`)
	}
	if (includeKeyset && isCursorSeekActive(query)) {
		const lastCa = seekBound(
			rawSeekColumn,
			new Date(query.cursor_created_at as string).toISOString(),
		)
		const lastId = query.cursor_id as string
		const past = query.order === 'asc' ? sql`>` : sql`<`
		const seek = or(
			sql`${seekColumn} ${past} ${lastCa}`,
			and(sql`${seekColumn} = ${lastCa}`, gt(objects.id, lastId)),
		)
		if (seek) conditions.push(seek)
	}
	return conditions
}

// The tokenizer lives in lib/search-tokens.ts (the create path shares it); re-exported for its tests.
export { MAX_SEARCH_TOKENS, tokenizeSearchQuery }

function phraseWordPrefixPatterns(q: string): [string, string] | null {
	const phrase = q.trim().toLowerCase().replace(/\s+/g, ' ')
	if (!phrase) return null
	const escaped = phrase.replace(/[%_\\]/g, '\\$&')
	return [`${escaped}%`, `% ${escaped}%`]
}

/**
 * IANA zone name safe to inline into SQL. The date group axes put the zone in
 * both SELECT and GROUP BY, where two separate bind parameters would not be
 * recognised as the same expression — so it is validated and inlined instead.
 */
function safeTimeZone(tz?: string): string {
	if (!tz || !/^[A-Za-z0-9_+-/]{1,64}$/.test(tz)) return 'UTC'
	try {
		new Intl.DateTimeFormat('en', { timeZone: tz })
		return tz
	} catch {
		return 'UTC'
	}
}

/** The SQL expression an Objects-page group axis buckets rows by, or null for an
 *  axis the server does not know. Empty string = "no value". Mirrors
 *  `getObjectGroupValue` on the client. */
function resolveGroupExpression(groupBy: string | undefined, tz?: string): SQL | null {
	if (!groupBy || groupBy === 'status') return sql`${objects.status}`
	if (groupBy === 'type') return sql`${objects.type}`
	if (groupBy === 'driver') return sql`coalesce(${objects.driver}::text, '')`
	if (groupBy === 'createdBy') return sql`coalesce(${objects.createdBy}::text, '')`
	if (groupBy === 'createdAt' || groupBy === 'updatedAt') {
		const column = groupBy === 'createdAt' ? objects.createdAt : objects.updatedAt
		return sql`to_char(${column} at time zone '${sql.raw(safeTimeZone(tz))}', 'YYYY-MM-DD')`
	}
	if (groupBy.startsWith('metadata.')) {
		const fieldName = groupBy.slice('metadata.'.length)
		if (SAFE_METADATA_FIELD_NAME_RE.test(fieldName)) {
			return sql`coalesce(${objects.metadata}->>'${sql.raw(fieldName)}', '')`
		}
	}
	return null
}

// Literal, table-qualified SQL — Drizzle column objects inside a correlated
// subquery render unqualified (known-pitfalls.md).
function starredByCondition(actorId: string): SQL {
	return sql`exists (select 1 from star_state s where s.actor_id = ${actorId} and s.entity_type = 'object' and s.entity_id = objects.id)`
}

export function buildObjectListConditions(
	query: {
		type?: string
		status?: string
		driver?: string
		ids?: string
		q?: string
		updated_before?: string
		updated_after?: string
		include_archived?: boolean
		starred?: boolean
		working?: boolean
		attention_ids?: string
		group_by?: string
		group_value?: string
		tz?: string
		metadata_empty?: string
		metadata_not_empty?: string
		metadata_older_than_days?: string
		metadata_compare?: string
	},
	metadataFilters: MetadataFilter[] = [],
	context: { actorId?: string } = {},
): { conditions: SQL[]; searchRankExpr: SQL | null } {
	const conditions: SQL[] = []
	let searchRankExpr: SQL | null = null
	if (query.starred && context.actorId) conditions.push(starredByCondition(context.actorId))
	if (query.working) conditions.push(sql`${objects.activeSessionId} is not null`)
	if (query.attention_ids !== undefined) {
		const attentionIds = query.attention_ids.split(',').filter((id) => UUID_RE.test(id))
		conditions.push(attentionIds.length > 0 ? inArray(objects.id, attentionIds) : sql`false`)
	}
	if (query.group_value !== undefined) {
		// An axis the server does not know falls back to status, like the board.
		const groupExpr =
			resolveGroupExpression(query.group_by, query.tz) ?? resolveGroupExpression('status')
		conditions.push(sql`${groupExpr} = ${query.group_value}`)
	}
	if (query.type) conditions.push(eq(objects.type, query.type))
	if (query.status) {
		const statuses = query.status.split(',').filter(Boolean)
		if (statuses.length === 1) conditions.push(eq(objects.status, statuses[0] as string))
		else if (statuses.length > 1) conditions.push(inArray(objects.status, statuses))
	}
	if (query.driver) {
		const owners = query.driver.split(',').filter((id) => UUID_RE.test(id))
		if (owners.length === 1) conditions.push(eq(objects.driver, owners[0] as string))
		else if (owners.length > 1) conditions.push(inArray(objects.driver, owners))
	}
	if (query.ids) {
		const idList = query.ids.split(',').filter((id) => UUID_RE.test(id))
		if (idList.length > 0) conditions.push(inArray(objects.id, idList))
	}
	if (query.q) {
		const tokens = tokenizeSearchQuery(query.q)
		if (tokens.length > 0) {
			const perTokenMatches: SQL[] = []
			const perTokenHits: SQL[] = []
			for (const token of tokens) {
				const pattern = tokenIlikePattern(token)
				const match = or(ilike(objects.title, pattern), ilike(objects.content, pattern))
				if (match) perTokenMatches.push(match)
				perTokenHits.push(
					sql`((case when ${objects.title} ilike ${pattern} then ${TITLE_HIT_WEIGHT}::int + floor(${TITLE_COVERAGE_SCALE}::int * ${token.length}::int / greatest(length(${objects.title}), 1)) else 0 end) + (case when ${objects.content} ilike ${pattern} then 1 else 0 end))`,
				)
			}
			const phrasePatterns = phraseWordPrefixPatterns(query.q)
			if (phrasePatterns) {
				const [atStart, atWord] = phrasePatterns
				perTokenHits.push(
					sql`(case when (${objects.title} ilike ${atStart} or ${objects.title} ilike ${atWord}) then ${TITLE_PHRASE_PREFIX_BONUS}::int else 0 end)`,
				)
			}
			const combined = or(...perTokenMatches)
			if (combined) conditions.push(combined)
			searchRankExpr = sql.join(perTokenHits, sql` + `)
		}
	}
	// Half-open contract — Zod has already validated these as ISO-8601 strings.
	if (query.updated_before) conditions.push(lt(objects.updatedAt, new Date(query.updated_before)))
	if (query.updated_after) conditions.push(gt(objects.updatedAt, new Date(query.updated_after)))
	// Type-agnostic archive hide: unless the caller explicitly opts in with
	// `include_archived=true`, exclude any row whose status is 'archived'.
	// The gate is type-agnostic and applies uniformly to list, board, and
	// search reads — archived work stays hidden by default.
	if (!query.include_archived) {
		conditions.push(ne(objects.status, 'archived'))
	}
	// Field name pre-validated by extractMetadataFilters; value is parameter-bound.
	for (const filter of metadataFilters) conditions.push(metadataFilterCondition(filter))
	// Empty / not empty, older than N days, number compare: the same filters a cron scope takes.
	// The query schema has already refused a malformed value.
	conditions.push(...buildObjectFieldFilterConditions(objectFieldFiltersFromQuery(query)))
	return { conditions, searchRankExpr }
}

/**
 * Ordering when a tokenized `q` produced a rank expression: rank DESC (title
 * hits, weighted by how much of the title the query covers), then title ASC
 * (T1's deterministic tie-break), then id ASC to keep pagination stable across
 * ties.
 */
export function tokenRankOrderBy(rankExpr: SQL): SQL[] {
	return [desc(rankExpr), asc(objects.title), asc(objects.id)]
}

function resolveBoardGroupExpression(groupBy?: string): SQL {
	if (!groupBy || groupBy === 'status') return sql`${objects.status}`
	if (groupBy === 'driver') return sql`coalesce(${objects.driver}::text, '')`
	if (groupBy === 'createdBy') return sql`coalesce(${objects.createdBy}::text, '')`
	if (groupBy === 'type') return sql`${objects.type}`
	if (groupBy.startsWith('metadata.')) {
		const fieldName = groupBy.slice('metadata.'.length)
		if (SAFE_METADATA_FIELD_NAME_RE.test(fieldName)) {
			return sql`coalesce(${objects.metadata}->>'${sql.raw(fieldName)}', '')`
		}
	}
	return sql`${objects.status}`
}

function columnLabel(groupBy: string | undefined, value: string) {
	if (!value) return 'No value'
	if (!groupBy || groupBy === 'status') return value
	return value
}

function toCount(value: unknown) {
	if (typeof value === 'number') return value
	if (typeof value === 'string') return Number.parseInt(value, 10) || 0
	return 0
}

/** Fire type_rule_refused for a refused write. Fire and forget; carries names only. */
function reportTypeRuleRefusal(
	violations: TypeRuleViolation[],
	who: {
		workspaceId: string
		actorId: string
		actorType: string
		type: string
		clientSource: string | undefined
	},
) {
	void trackTypeRuleRefused({
		workspaceId: who.workspaceId,
		actorId: who.actorId,
		objectType: typeKeyForEvent(who.type),
		rules: violations.map((v) => v.rule),
		actorType: who.actorType,
		createdVia: resolveTypeRuleCreatedVia(who.clientSource),
	})
}

// POST / - Create object
const createObjectRoute = createRoute({
	method: 'post',
	path: '/',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: 'Create object',
	request: {
		headers: workspaceIdHeader,
		body: {
			content: {
				'application/json': {
					schema: createObjectSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: { 'application/json': { schema: objectResponseSchema } },
			description: 'Object created',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Flow limit for the workspace plan reached (FLOW_CAP_EXCEEDED)',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Workspace not found',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object with this ID already exists',
		},
		500: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Internal server error',
		},
	},
})

app.openapi(createObjectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const actorType = c.get('actorType')
	const sessionManager = c.get('sessionManager')
	const body = c.req.valid('json')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	// Fetch workspace to validate status
	const [workspace] = await db
		.select()
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)

	if (!workspace) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	const settings = workspace.settings as WorkspaceSettings

	// Validate object type against enabled extensions
	const enabledModules = getEnabledModuleIds(settings as Record<string, unknown>)
	const validTypes = getAllValidTypes(enabledModules, settings)
	if (!validTypes.includes(body.type)) {
		return c.json(createInvalidTypeError(body.type, 'type', validTypes), 400)
	}

	const validStatuses = settings?.statuses?.[body.type]
	if (validStatuses && !validStatuses.includes(body.status)) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				`Invalid status '${body.status}' for type '${body.type}'`,
				[
					{
						field: 'status',
						message: `'${body.status}' is not a valid status for type '${body.type}'`,
						expected: validStatuses.map((s) => `'${s}'`).join(' | '),
						received: `'${body.status}'`,
					},
				],
				`Valid statuses for '${body.type}': ${validStatuses.join(', ')}`,
			),
			400,
		)
	}

	const taskStatusError = checkTaskInitialStatus({
		type: body.type,
		status: body.status,
		actorId,
		field: 'status',
	})
	if (taskStatusError) return c.json(taskStatusError, 400)

	// A category sent as "product" or "how-we-sell" is saved with the listed spelling.
	if (body.metadata !== undefined) {
		body.metadata = normalizeLooseEnums({
			type: body.type,
			settings: settings as Record<string, unknown>,
			metadata: body.metadata,
		})
	}
	const ruleViolations = checkTypeRules({
		type: body.type,
		settings: settings as Record<string, unknown>,
		metadata: body.metadata as Record<string, unknown> | undefined,
		mode: 'create',
		status: body.status,
	})
	if (ruleViolations.length > 0) {
		reportTypeRuleRefusal(ruleViolations, {
			workspaceId,
			actorId,
			actorType,
			type: body.type,
			clientSource: c.req.header(CLIENT_SOURCE_HEADER),
		})
		return c.json(typeRuleRefusal(ruleViolations), 400)
	}
	// A page that is saved without a field it needs to validate is accepted, with a warning.
	const typeRuleWarning = typeRuleWarnings({
		type: body.type,
		settings: settings as Record<string, unknown>,
		metadata: body.metadata as Record<string, unknown> | undefined,
	})

	await assertInWorkspace(db, workspaceId, { actors: [body.driver] })

	if (body.possible_duplicate_of) {
		const target = await checkPossibleDuplicateTarget(db, {
			workspaceId,
			targetId: body.possible_duplicate_of,
			type: body.type,
		})
		if (!target.ok && target.reason === 'not_found') {
			return c.json(createApiError('NOT_FOUND', 'possible_duplicate_of: object not found'), 404)
		}
		if (!target.ok && target.reason === 'type_mismatch') {
			return c.json(
				createApiError(
					'BAD_REQUEST',
					`possible_duplicate_of must be an existing '${body.type}', not a '${target.actualType}'`,
					[
						{
							field: 'possible_duplicate_of',
							message: 'The item this one may repeat must be of the same type',
							received: `'${target.actualType}'`,
						},
					],
				),
				400,
			)
		}
	}

	// A flow is an object of type 'loop'; the plan caps how many a workspace holds.
	if (body.type === 'loop') {
		try {
			await assertFlowCapacity(db, workspace)
		} catch (err) {
			if (err instanceof FlowCapExceededError) return c.json(flowCapErrorBody(err), 403)
			throw err
		}
	}

	if (body.type === 'knowledge') {
		const duplicate = await findKnowledgeDuplicate(db, workspaceId, body.title)
		if (duplicate) {
			return c.json(
				createApiError(
					'CONFLICT',
					`A similar knowledge object already exists: '${duplicate.title}' (${duplicate.id})`,
					[
						{
							field: 'title',
							message: 'Title matches or overlaps an existing, non-archived knowledge object',
							received: `'${body.title}'`,
						},
					],
					`Update the existing object (PATCH /api/objects/${duplicate.id}) or link them with a 'duplicates' relationship instead of creating a new one.`,
				),
				409,
			)
		}
	}

	if (body.type === 'contact') {
		const duplicate = await findContactDuplicate(db, workspaceId, body.metadata)
		if (duplicate) {
			return c.json(
				contactDuplicateConflict(duplicate, {
					field: 'metadata.linkedin_url',
					received: (body.metadata as Record<string, unknown>).linkedin_url,
				}),
				409,
			)
		}
	}

	// The closest existing items of the same type, found before the insert so the new item cannot
	// match itself. Listed in the answer; the create goes ahead whatever it finds.
	const similarItems = await findSimilarItems(db, {
		workspaceId,
		type: body.type,
		title: body.title,
	})

	let created: typeof objects.$inferSelect | undefined
	try {
		const rows = await db
			.insert(objects)
			.values({
				...(body.id && { id: body.id }),
				workspaceId,
				type: body.type,
				title: body.title,
				content: body.content,
				status: body.status,
				metadata: body.metadata,
				driver: body.driver,
				createdBy: actorId,
			})
			.onConflictDoNothing({ target: objects.id })
			.returning()
		created = rows[0]
	} catch (err) {
		// TOCTOU backstop: two concurrent POSTs for the same knowledge title can
		// both pass the preflight in findKnowledgeDuplicate(); the partial unique
		// index in migration 0047 rejects the loser at insert time. Look up the
		// winning row so the 409 body still points at a concrete existing object.
		if (isKnowledgeTitleUniqueViolation(err)) {
			const existing = await findKnowledgeDuplicate(db, workspaceId, body.title)
			return c.json(
				createApiError(
					'CONFLICT',
					existing
						? `A similar knowledge object already exists: '${existing.title}' (${existing.id})`
						: 'A concurrent write produced a duplicate knowledge title',
					[
						{
							field: 'title',
							message:
								'Title matches an existing, non-archived knowledge object (concurrent-write backstop)',
							received: `'${body.title}'`,
						},
					],
					existing
						? `Update the existing object (PATCH /api/objects/${existing.id}) or link them with a 'duplicates' relationship instead of creating a new one.`
						: 'Retry the request; a concurrent write claimed this title.',
				),
				409,
			)
		}
		throw err
	}

	if (!created) {
		if (body.id) {
			return c.json(createApiError('BAD_REQUEST', 'An object with this ID already exists'), 409)
		}
		return c.json(createApiError('INTERNAL_ERROR', 'Failed to create object'), 500)
	}

	// Log event · pass the session context so `recordEvent` can also upsert
	// a `session → object` `produced_by` edge when the caller's session id
	// arrived on the `X-Maskin-Session-Id` header.
	await recordEvent(db, {
		workspaceId,
		actorId,
		action: 'created',
		entityType: body.type,
		entityId: created.id,
		data: created,
		provenance: { sessionId: c.get('maskinSessionId'), entityKind: 'object' },
	})

	// Auto-subscribe the creator so they're notified about future comments.
	await autoSubscribe(db, {
		workspaceId,
		actorId,
		entityType: 'object',
		entityId: created.id,
		source: 'author',
	})

	// Meaning copy for search by meaning. Not awaited: never blocks or fails the save, and does
	// nothing unless meaning copies are switched on.
	scheduleObjectEmbedding(db, created.id)

	void trackObjectCreated({
		workspaceId,
		actorId,
		objectId: created.id,
		objectType: created.type,
		createdVia: resolveCreatedVia(c.req.header(CLIENT_SOURCE_HEADER), actorType),
	})
	void trackDuplicateCandidatesReturned({
		workspaceId,
		actorId,
		objectId: created.id,
		objectType: created.type,
		matchCount: similarItems.length,
	})
	void trackSupportItemOpened({
		workspaceId,
		actorId,
		objectId: created.id,
		objectType: created.type,
		metadata: created.metadata,
	})

	if (created.type === 'knowledge') {
		void trackKnowledgeObjectCreated({
			workspaceId,
			actorId,
			objectId: created.id,
			createdVia: resolveCreatedVia(c.req.header(CLIENT_SOURCE_HEADER), actorType),
		})

		if ((created.metadata as Record<string, unknown> | null)?.source === SIGNUP_CAPTURE_SOURCE) {
			const signupMeta = created.metadata as {
				name?: string
				organization?: string
				role?: string
				welcome_in_chat?: boolean
			}
			// Awaited, unlike the comment below: the web sign-up opens this chat as
			// soon as this response lands, so it has to exist by then.
			let welcomeMessageId: number | undefined
			if (signupMeta.welcome_in_chat) {
				const welcomeChat = await startSignupWelcomeChat({
					db,
					workspaceId,
					humanActorId: actorId,
					knowledgeObjectId: created.id,
					metadata: signupMeta,
				}).catch((err) => {
					logger.error('Failed to open signup welcome chat', {
						workspaceId,
						knowledgeObjectId: created.id,
						error: String(err),
					})
					return null
				})
				welcomeMessageId = welcomeChat?.welcomeMessageId
			}
			// After the request commits, on the owner connection: the knowledge object and the welcome
			// message are the request's own rows, and its transaction ends with the response.
			const knowledgeObjectId = created.id
			const createdMetadata = created.metadata
			runAfterCommit(c.get('afterCommit'), () =>
				postSignupWelcomeComment({
					db: systemDbOf(c, db),
					sessionManager,
					workspaceId,
					knowledgeObjectId,
					metadata: createdMetadata,
					humanActorId: actorId,
					welcomeMessageId,
				}).catch((err) =>
					logger.error('Failed to post signup welcome comment', {
						workspaceId,
						knowledgeObjectId,
						error: String(err),
					}),
				),
			)
		}
	}

	// A person confirms or removes the link later. The object is saved either way, so a failure here
	// is logged, not turned into an error on a create that worked.
	if (body.possible_duplicate_of) {
		try {
			const link = await insertPendingDuplicateLink(db, {
				newId: created.id,
				existingId: body.possible_duplicate_of,
				actorId,
			})
			if (link) {
				await recordEvent(db, {
					workspaceId,
					actorId,
					action: 'created',
					entityType: 'relationship',
					entityId: link.id,
					data: link,
				})
			}
		} catch (err) {
			logger.error('Failed to link possible duplicate', {
				workspaceId,
				objectId: created.id,
				error: String(err),
			})
		}
	}

	return c.json(
		{
			...serialize(created),
			similar_items: similarItems,
			...(typeRuleWarning.length > 0 ? { warnings: typeRuleWarning } : {}),
		} as z.infer<typeof objectResponseSchema>,
		201,
	)
})

// GET / - List objects
const listObjectsRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['Objects'],
	summary: 'List objects',
	request: {
		headers: workspaceIdHeader,
		query: objectListQuerySchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.array(objectResponseSchema) } },
			description: 'List of objects',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
	},
})

app.openapi(listObjectsRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	const parsedMetadataFilters = extractMetadataFilters(c.req.query())
	if (!parsedMetadataFilters.ok) {
		return c.json(invalidMetadataFieldError(parsedMetadataFilters.invalidField), 400)
	}

	const { conditions: filterConditions, searchRankExpr } = buildObjectListConditions(
		query,
		parsedMetadataFilters.filters,
		{ actorId },
	)
	// When `q` tokenizes to a non-empty set the ORDER BY switches to
	// rank-by-token-hits, and the `(createdAt, id)` keyset seek in
	// `buildCursorConditions` no longer matches the walk order — silently
	// skipping or duplicating rows across pages. Disable the seek and the
	// paired `offset` fall-through together so callers that pair `q` with a
	// cursor drop back to offset pagination on the same snapshot.
	const useKeyset = isCursorSeekActive(query) && !searchRankExpr
	const conditions = [
		eq(objects.workspaceId, workspaceId),
		...filterConditions,
		...buildCursorConditions(query, useKeyset),
	]

	// When `q` tokenized to a non-empty set, rank rows by count of token hits
	// (DESC, title ASC tie-break) and let ranking override caller-supplied
	// sort — this is how the offline eval harness scores the fixture.
	const orderBy = searchRankExpr ? tokenRankOrderBy(searchRankExpr) : resolveOrderBy(query)

	// When the keyset seek is engaged, `offset` no longer makes sense — the
	// predicate itself skips past the last-seen row. Ignoring it also keeps
	// the walk snapshot-consistent when a caller accidentally forwards both.
	// X-Total-Count is the real match count under the walk's snapshot — the filters
	// and the `snapshot_at` freeze, but not the keyset seek, so it stays constant
	// across every page of one walk.
	const [results, [totalRow]] = await Promise.all([
		db
			.select()
			.from(objects)
			.where(and(...conditions))
			.limit(query.limit)
			.offset(useKeyset ? 0 : query.offset)
			.orderBy(...orderBy),
		db
			.select({ value: count() })
			.from(objects)
			.where(
				and(
					eq(objects.workspaceId, workspaceId),
					...filterConditions,
					...buildCursorConditions(query, false),
				),
			),
	])
	c.header('X-Total-Count', String(totalRow?.value ?? 0))

	// D2 · Working-ring predicate. Hydrate the active session's status as a
	// scalar the client reads with `=== 'running'` — mirrors the read_state
	// per-viewer scalar pattern in subscriptions.ts and stays a single bounded
	// batch call per list request. Rows without an active session get `null`.
	// D5 · one secondary query per list request for the actor's star_state
	// rows, merged into each row as `is_starred_by_me` — same pattern.
	const [sessionStatesByObjectId, lastSessionStatesByObjectId, starredIds] = await Promise.all([
		hydrateActiveSessionStates(db, results),
		hydrateLastSessionStates(db, workspaceId, results, {
			actorId,
			workspaceRole: c.get('workspaceRole'),
		}),
		getStarredObjectIds(db, {
			actorId,
			objectIds: results.map((r) => r.id),
		}),
	])

	return c.json(
		results.map((row) => ({
			...serialize(row),
			active_session_state: sessionStatesByObjectId.get(row.id) ?? null,
			last_session_state: lastSessionStatesByObjectId.get(row.id) ?? null,
			is_starred_by_me: starredIds.has(row.id),
		})) as z.infer<typeof objectResponseSchema>[],
		200,
	)
})

/**
 * Batch-fetch `sessions.status` for every object in `rows` that carries a
 * non-null `activeSessionId`. Returned map is keyed by object id (not session
 * id) so the caller can attach the scalar without a second lookup. If a row
 * points at a deleted session, its entry is absent from the map (client reads
 * `null` — no ring).
 */
async function hydrateActiveSessionStates(
	db: Database,
	rows: Array<typeof objects.$inferSelect>,
): Promise<Map<string, string>> {
	const sessionIdToObjectIds = new Map<string, string[]>()
	for (const row of rows) {
		if (!row.activeSessionId) continue
		const existing = sessionIdToObjectIds.get(row.activeSessionId)
		if (existing) existing.push(row.id)
		else sessionIdToObjectIds.set(row.activeSessionId, [row.id])
	}
	if (sessionIdToObjectIds.size === 0) return new Map()

	const sessionRows = await db
		.select({ id: sessions.id, status: sessions.status })
		.from(sessions)
		.where(inArray(sessions.id, [...sessionIdToObjectIds.keys()]))

	const statesByObjectId = new Map<string, string>()
	for (const s of sessionRows) {
		const objectIds = sessionIdToObjectIds.get(s.id) ?? []
		for (const objectId of objectIds) statesByObjectId.set(objectId, s.status)
	}
	return statesByObjectId
}

// GET /facets - Exact counts for the Objects page (tabs, group headers, filter chips)
const facetsObjectsRoute = createRoute({
	method: 'get',
	path: '/facets',
	tags: ['Objects'],
	summary: 'Counts for the Objects page',
	description:
		'Totals under the same filters as GET /objects. Each facet ignores its own axis (type counts ignore `type`, status counts ignore `status`, ...) so every option shows what picking it would give. `groups` is the total per `group_by` value, in display order, and ignores the filter on the grouped `metadata.<field>` itself. A custom field filter takes several comma-separated values (`metadata.<field>=a,b`, any of them) and `not.metadata.<field>=a,b` negates it (items with no value in the field are kept).',
	request: {
		headers: workspaceIdHeader,
		query: objectFacetsQuerySchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: objectFacetsResponseSchema } },
			description: 'Facet counts',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
	},
})

const DAY_MS = 86_400_000
const FACET_CONCURRENCY = 3

app.openapi(facetsObjectsRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	const parsedMetadataFilters = extractMetadataFilters(c.req.query())
	if (!parsedMetadataFilters.ok) {
		return c.json(invalidMetadataFieldError(parsedMetadataFilters.invalidField), 400)
	}

	// Conditions under every filter except the named axes. `group_*` never applies
	// here: the group totals are the point.
	const conditionsWithout = (
		omit: Partial<Record<keyof typeof query, true>>,
		ownField?: string,
	) => {
		const q = { ...query, group_by: undefined, group_value: undefined } as Record<string, unknown>
		for (const key of Object.keys(omit)) {
			q[key] = key === 'starred' || key === 'working' ? false : undefined
		}
		// `ownField`: the field being counted ignores its own filter, like every other axis.
		const filters = parsedMetadataFilters.filters.filter((filter) => filter.field !== ownField)
		return [
			eq(objects.workspaceId, workspaceId),
			...buildObjectListConditions(q, filters, { actorId }).conditions,
		]
	}
	const groupField = query.group_by?.startsWith('metadata.')
		? query.group_by.slice('metadata.'.length)
		: undefined
	const grouped = async (expr: SQL, where: SQL[]) => {
		const rows = (await db
			.select({ value: expr, total: count() })
			.from(objects)
			.where(and(...where))
			.groupBy(expr)) as Array<{ value: unknown; total: unknown }>
		return rows.map((row) => ({ value: String(row.value ?? ''), total: toCount(row.total) }))
	}
	const countWhere = async (where: SQL[]) => {
		const [row] = await db
			.select({ value: count() })
			.from(objects)
			.where(and(...where))
		return toCount(row?.value)
	}
	const toRecord = (rows: Array<{ value: string; total: number }>) =>
		Object.fromEntries(rows.map((row) => [row.value, row.total]))

	const dayStart = query.day_start ? new Date(query.day_start).getTime() : null
	const updatedBounds: Record<string, [number | null, number | null]> | null =
		dayStart === null
			? null
			: {
					today: [dayStart, null],
					yesterday: [dayStart - DAY_MS, dayStart],
					week: [dayStart - 6 * DAY_MS, dayStart - DAY_MS],
					older: [null, dayStart - 6 * DAY_MS],
				}
	const waitingIds = (query.waiting_ids ?? '').split(',').filter((id) => UUID_RE.test(id))
	const sinceWeek = new Date(Date.now() - 7 * DAY_MS)

	const noRecency = conditionsWithout({ updated_after: true, updated_before: true })
	const groupExpr = (resolveGroupExpression(query.group_by, query.tz) ??
		resolveGroupExpression('status')) as SQL

	// The four `updated` buckets and `fresh` share one condition set (every filter
	// but recency), so they are one scan with a FILTER per count instead of five
	// queries.
	const recencyCounts = async () => {
		const bucketEntries = Object.entries(updatedBounds ?? {})
		const selection: Record<string, SQL<unknown>> = {
			fresh: sql`count(*) filter (where ${gte(objects.updatedAt, sinceWeek)})`,
		}
		for (const [bucket, [from, to]] of bucketEntries) {
			const parts: SQL[] = []
			if (from !== null) parts.push(gte(objects.updatedAt, new Date(from)))
			if (to !== null) parts.push(lt(objects.updatedAt, new Date(to)))
			selection[`updated_${bucket}`] = sql`count(*) filter (where ${and(...parts) ?? sql`true`})`
		}
		const [row] = (await db
			.select(selection)
			.from(objects)
			.where(and(...noRecency))) as Array<Record<string, unknown>>
		return {
			fresh: toCount(row?.fresh),
			updated: bucketEntries.map(
				([bucket]) => [bucket, toCount(row?.[`updated_${bucket}`])] as const,
			),
		}
	}

	// At most FACET_CONCURRENCY queries on the pool at once: the page asks for ~10
	// independent counts on every filter change and SSE refresh.
	const [
		total,
		groupRows,
		typeRows,
		statusRows,
		driverRows,
		recency,
		starred,
		working,
		waiting,
		[workspace],
	] = (await runLimited<unknown>(FACET_CONCURRENCY, [
		() => countWhere(conditionsWithout({})),
		() => grouped(groupExpr, conditionsWithout({}, groupField)),
		() => grouped(sql`${objects.type}`, conditionsWithout({ type: true })),
		() => grouped(sql`${objects.status}`, conditionsWithout({ status: true })),
		() => grouped(sql`coalesce(${objects.driver}::text, '')`, conditionsWithout({ driver: true })),
		recencyCounts,
		() => countWhere([...conditionsWithout({ starred: true }), starredByCondition(actorId)]),
		() =>
			countWhere([
				...conditionsWithout({ working: true }),
				sql`${objects.activeSessionId} is not null`,
			]),
		() =>
			waitingIds.length === 0
				? Promise.resolve(0)
				: countWhere([
						...conditionsWithout({ attention_ids: true }),
						inArray(objects.id, waitingIds),
					]),
		() => db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1),
	])) as [
		number,
		Array<{ value: string; total: number }>,
		Array<{ value: string; total: number }>,
		Array<{ value: string; total: number }>,
		Array<{ value: string; total: number }>,
		Awaited<ReturnType<typeof recencyCounts>>,
		number,
		number,
		number,
		Array<typeof workspaces.$inferSelect>,
	]
	const { fresh, updated: updatedEntries } = recency

	// Group order: statuses follow the workspace's configured lifecycle order,
	// dates run newest first, everything else A to Z with "no value" last.
	const axis = query.group_by ?? 'status'
	const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
	let groups = groupRows
	if (axis === 'status') {
		const settings = workspace?.settings as WorkspaceSettings | undefined
		const configured = [...new Set(Object.values(settings?.statuses ?? {}).flat())]
		const rank = (value: string) => {
			const index = configured.indexOf(value)
			return index === -1 ? configured.length : index
		}
		groups = [...groupRows].sort(
			(a, b) => rank(a.value) - rank(b.value) || collator.compare(a.value, b.value),
		)
	} else if (axis === 'createdAt' || axis === 'updatedAt') {
		groups = [...groupRows].sort((a, b) => b.value.localeCompare(a.value))
	} else {
		groups = [...groupRows].sort((a, b) =>
			a.value === '' ? 1 : b.value === '' ? -1 : collator.compare(a.value, b.value),
		)
	}

	return c.json(
		{
			total,
			by_type: toRecord(typeRows),
			by_status: toRecord(statusRows),
			by_driver: toRecord(driverRows.filter((row) => row.value !== '')),
			updated: Object.fromEntries(updatedEntries),
			fresh,
			starred,
			working,
			waiting,
			groups,
		} as z.infer<typeof objectFacetsResponseSchema>,
		200,
	)
})

// GET /board - List board columns with per-column pagination
const boardObjectsRoute = createRoute({
	method: 'get',
	path: '/board',
	tags: ['Objects'],
	summary: 'List board columns',
	request: {
		headers: workspaceIdHeader,
		query: boardObjectQuerySchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: boardObjectResponseSchema } },
			description: 'Board columns with paged objects and totals',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Workspace not found',
		},
	},
})

app.openapi(boardObjectsRoute, async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const rawQuery = c.req.query()
	const query = c.req.valid('query') ?? {
		...rawQuery,
		sort: rawQuery.sort ?? 'createdAt',
		order: rawQuery.order === 'asc' ? 'asc' : 'desc',
		limit: rawQuery.limit ? Number.parseInt(rawQuery.limit, 10) : 20,
		offset: rawQuery.offset ? Number.parseInt(rawQuery.offset, 10) : 0,
	}
	const groupBy = query.groupBy
	const groupExpr = resolveBoardGroupExpression(groupBy)
	const orderBy = resolveOrderBy(query)

	const [workspace] = await db
		.select()
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)

	if (!workspace) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	const parsedMetadataFilters = extractMetadataFilters(rawQuery)
	if (!parsedMetadataFilters.ok) {
		return c.json(invalidMetadataFieldError(parsedMetadataFilters.invalidField), 400)
	}

	const { conditions: boardFilterConditions } = buildObjectListConditions(
		{
			type: query.type,
			status: query.status,
			driver: query.driver,
			ids: query.ids,
			q: query.q,
			updated_before: query.updated_before,
			updated_after: query.updated_after,
			include_archived: query.include_archived,
		},
		parsedMetadataFilters.filters,
	)
	const baseConditions = [eq(objects.workspaceId, workspaceId), ...boardFilterConditions]

	const countRows = await db
		.select({ value: groupExpr, total: count() })
		.from(objects)
		.where(and(...baseConditions))
		.groupBy(groupExpr)

	const totals = new Map<string, number>()
	for (const row of countRows as Array<{ value: unknown; total: unknown }>) {
		totals.set(String(row.value ?? ''), toCount(row.total))
	}

	let columnValues: string[]
	if (!groupBy || groupBy === 'status') {
		const settings = workspace.settings as WorkspaceSettings
		const configured = settings?.statuses?.[query.type] ?? []
		const requested = query.status ? new Set(query.status.split(',').filter(Boolean)) : null
		columnValues = configured.filter((status) => !requested || requested.has(status))
		for (const value of totals.keys()) {
			if (!columnValues.includes(value)) columnValues.push(value)
		}
	} else {
		columnValues = [...totals.keys()].sort((a, b) =>
			columnLabel(groupBy, a).localeCompare(columnLabel(groupBy, b), undefined, {
				numeric: true,
				sensitivity: 'base',
			}),
		)
	}

	if (query.column !== undefined) {
		columnValues = columnValues.filter((value) => value === query.column)
	}

	const columns = []
	for (const value of columnValues) {
		const columnConditions = [...baseConditions, eq(groupExpr, value)]
		const rows = await db
			.select()
			.from(objects)
			.where(and(...columnConditions))
			.limit(query.limit)
			.offset(query.offset)
			.orderBy(...orderBy)

		columns.push({
			id: `${groupBy ?? 'status'}:${value || 'none'}`,
			label: columnLabel(groupBy, value),
			value,
			total: totals.get(value) ?? 0,
			objects: serializeArray(rows),
		})
	}

	return c.json({ columns } as z.infer<typeof boardObjectResponseSchema>, 200)
})

// GET /search - Search objects by text
const searchObjectsRoute = createRoute({
	method: 'get',
	path: '/search',
	tags: ['Objects'],
	summary: 'Search objects by text',
	description:
		'Matches objects whose title or content contains any of the words in `q`, ranked by how many words hit (title hits first). Words shorter than 3 characters and common stopwords are ignored, and only the first 6 distinct words are used; any further words are ignored, not an error.',
	request: {
		headers: workspaceIdHeader,
		query: searchObjectsSchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.array(objectResponseSchema) } },
			description: 'Search results',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
	},
})

/**
 * WHERE conditions for the meaning leg of agent search: the workspace and every filter of
 * the word leg (type, status, driver, archive, metadata, snapshot and the rest) but NOT the
 * `q` text match. Reusing the word conditions would limit the meaning leg to items that
 * already contain the search words, so it could never add a meaning-only hit.
 */
export function buildMeaningLegConditions(
	query: Parameters<typeof buildObjectListConditions>[0] &
		Parameters<typeof buildCursorConditions>[0],
	metadataFilters: MetadataFilter[],
	workspaceId: string,
): SQL[] {
	const { conditions } = buildObjectListConditions({ ...query, q: undefined }, metadataFilters)
	return [
		eq(objects.workspaceId, workspaceId),
		...conditions,
		...buildCursorConditions(query, false),
	]
}

app.openapi(searchObjectsRoute, async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	const parsedMetadataFilters = extractMetadataFilters(c.req.query())
	if (!parsedMetadataFilters.ok) {
		return c.json(invalidMetadataFieldError(parsedMetadataFilters.invalidField), 400)
	}

	const { conditions: filterConditions, searchRankExpr } = buildObjectListConditions(
		query,
		parsedMetadataFilters.filters,
	)
	// See `listObjectsRoute` — when the rank ORDER BY takes over, the
	// `(createdAt, id)` seek predicate no longer matches the walk order.
	// Disable seek + offset fall-through together so callers pairing `q`
	// with a cursor drop to offset pagination on the same snapshot.
	const useKeyset = isCursorSeekActive(query) && !searchRankExpr
	const conditions = [
		eq(objects.workspaceId, workspaceId),
		...filterConditions,
		...buildCursorConditions(query, useKeyset),
	]

	const orderBy = searchRankExpr ? tokenRankOrderBy(searchRankExpr) : resolveOrderBy(query)

	const startedAt = performance.now()
	const wordRows = await db
		.select()
		.from(objects)
		.where(and(...conditions))
		.limit(query.limit)
		.offset(useKeyset ? 0 : query.offset)
		.orderBy(...orderBy)

	// A first page also gets the meaning match, merged by rank fusion. Later pages, and any
	// failure or the setting being off, return the word rows as they are.
	const merged = await mergeWithMeaning({
		db,
		workspaceId,
		q: query.q,
		limit: query.limit,
		meaningConditions: buildMeaningLegConditions(query, parsedMetadataFilters.filters, workspaceId),
		wordRows,
		firstPage: query.offset === 0 && !isCursorSeekActive(query),
	})
	trackObjectSearchRun({
		workspaceId,
		actorId: c.get('actorId'),
		actorType: c.get('actorType'),
		wordHits: wordRows.length,
		meaningOnlyHits: merged.meaningOnlyHits,
		ms: performance.now() - startedAt,
		meaningEnabled: merged.meaningEnabled,
		meaningOk: merged.meaningOk,
	})

	return c.json(serializeArray(merged.rows) as z.infer<typeof objectResponseSchema>[], 200)
})

// GET /{id}/graph - Get object with relationships and connected objects
const getObjectGraphRoute = createRoute({
	method: 'get',
	path: '/{id}/graph',
	tags: ['Objects'],
	summary: 'Get object with relationships and connected objects',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: objectGraphResponseSchema } },
			description: 'Object graph',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found',
		},
	},
})

app.openapi(getObjectGraphRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	const [object] = await db
		.select()
		.from(objects)
		.where(and(eq(objects.id, id), eq(objects.workspaceId, workspaceId)))
		.limit(1)

	if (!object) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	// Fetch all relationships where this object is source or target
	const directRels = await db
		.select()
		.from(relationships)
		.where(and(openLinks, or(eq(relationships.sourceId, id), eq(relationships.targetId, id))))

	// S2 · walk one hop upstream through `produced_by` — the session that
	// produced this object may itself have been spawned from a chat, and Task
	// 4's Origin block needs the conversation cell alongside the session
	// cell. The session's `spawned` edge does NOT touch this object directly,
	// so a second query is required. Skipped when no `produced_by` edges are
	// present (the absence contract: no session → no Origin block).
	const producingSessionIds = new Set<string>()
	for (const rel of directRels) {
		if (rel.type === 'produced_by' && rel.sourceType === 'session' && rel.targetId === id) {
			producingSessionIds.add(rel.sourceId)
		}
	}
	let ancestorRels: (typeof relationships.$inferSelect)[] = []
	if (producingSessionIds.size > 0) {
		ancestorRels = await db
			.select()
			.from(relationships)
			.where(
				and(
					openLinks,
					eq(relationships.type, 'spawned'),
					inArray(relationships.targetId, [...producingSessionIds]),
				),
			)
	}
	const rels = [...directRels, ...ancestorRels]

	// Resolve endpoints by object/file id, not by the stored `sourceType`/
	// `targetType` label. Some legacy edges were written with a specialised
	// label (`'insight'`, `'bet'`, ...) or a mismatched label, so filtering
	// on the label silently drops valid edges. Instead we take every non-self
	// endpoint id from `rels`, look up which of those live in `files` in one
	// query, and treat the rest as object endpoints.
	const endpointIds = new Set<string>()
	for (const rel of rels) {
		if (rel.sourceId !== id) endpointIds.add(rel.sourceId)
		if (rel.targetId !== id) endpointIds.add(rel.targetId)
	}

	const attachedFileIds = new Set<string>()
	if (endpointIds.size > 0) {
		const fileRows = await db
			.select({ id: files.id })
			.from(files)
			.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, [...endpointIds])))
		for (const row of fileRows) attachedFileIds.add(row.id)
	}

	const connectedIds = new Set<string>()
	for (const endpointId of endpointIds) {
		if (!attachedFileIds.has(endpointId)) connectedIds.add(endpointId)
	}

	// Batch-fetch connected objects
	let connectedObjects: (typeof objects.$inferSelect)[] = []
	if (connectedIds.size > 0) {
		connectedObjects = await db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, [...connectedIds])))
	}

	// Fetch recent activity + comments for this object. Events use the object's
	// type (task/bet/insight) as entityType for lifecycle events and 'object' for
	// comments — filter on entityId alone (scoped by workspace) to capture both.
	const objectEventRows = await db
		.select()
		.from(events)
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.entityId, id),
				// Comment edits and answer reasons are folded into their comment, not listed.
				notInArray(events.action, COMMENT_AMENDMENT_ACTIONS),
			),
		)
		.orderBy(desc(events.id))
		.limit(100)
	const objectEvents = await foldCommentAmendments(db, objectEventRows)

	// Resolve actor names referenced by driver-change clauses. Handles both the
	// new `{changes: [{field: 'driver', old, new}]}` shape and the legacy
	// `{previous, updated}` snapshot shape for historical rows.
	const referencedActorIds = new Set<string>()
	for (const event of objectEvents) {
		if (event.action !== 'updated' && event.action !== 'status_changed') continue
		const changes = getChangesFromEventData(event.data, OBJECT_DIFF_FIELDS)
		const driverChange = findChange(changes, 'driver')
		if (!driverChange) continue
		if (typeof driverChange.old === 'string') referencedActorIds.add(driverChange.old)
		if (typeof driverChange.new === 'string') referencedActorIds.add(driverChange.new)
	}

	const actorsById = new Map<string, ActorRef>()
	if (referencedActorIds.size > 0) {
		const rows = await db
			.select({ id: actors.id, name: actors.name })
			.from(actors)
			.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
			.where(
				and(
					eq(workspaceMembers.workspaceId, workspaceId),
					inArray(actors.id, [...referencedActorIds]),
				),
			)
		for (const row of rows) actorsById.set(row.id, row)
	}

	const serializedEvents = objectEvents.map((event) => ({
		...serialize(event),
		description: formatEventDescription(event, { actorsById }),
	}))

	const [
		subscribed,
		unreadCount,
		subscriberCount,
		activeSession,
		starredIds,
		continuation,
		lastSessionStates,
	] = await Promise.all([
		isSubscribed(db, { actorId, entityType: 'object', entityId: id }),
		getUnreadCount(db, { workspaceId, actorId, entityType: 'object', entityId: id }),
		getSubscriberCount(db, { workspaceId, entityType: 'object', entityId: id }),
		object.activeSessionId
			? db
					.select({ currentActivity: sessions.currentActivity, status: sessions.status })
					.from(sessions)
					.where(eq(sessions.id, object.activeSessionId))
					.limit(1)
					.then((rows) => rows[0] ?? null)
			: Promise.resolve(null),
		// Hydrate the star flag for the primary object plus every connected
		// object in a single round-trip — the graph payload's connected_objects
		// array is rendered as list rows on the client, same UX as the top-level
		// list, so parity is expected.
		getStarredObjectIds(db, {
			actorId,
			objectIds: [id, ...connectedObjects.map((co) => co.id)],
		}),
		// The runs the platform started on its own for a task or a bet, so agents see why it stopped too.
		object.type === 'task' || object.type === 'bet'
			? readContinuationSummary(db, object)
			: Promise.resolve(null),
		// Status of each connected claimed task's newest session, in one batch, so the bet
		// page's progress bar reads a failed last session as stalled, as the task page does.
		hydrateLastSessionStates(db, workspaceId, connectedObjects, {
			actorId,
			workspaceRole: c.get('workspaceRole'),
		}),
	])

	// Build a title lookup keyed by endpoint id so each relationship can carry
	// the titles of its endpoints. Agents reading this payload should reference
	// connected endpoints by title in human-facing output, not by UUID. Files
	// as first-class endpoints (Slice 1): the file's `name` populates the
	// title slot so an edge pointing at a file stops reading back as `null`;
	// files are hydrated further below into `filesSummary` as the source of
	// truth for the FE's `fileMap`. S2: `conversation` and `session` endpoints
	// batch-resolve through `resolveEndpointTitles` so a `spawned` /
	// `produced_by` edge doesn't render as an unlabelled row.
	const titleById = new Map<string, string | null>()
	titleById.set(object.id, object.title ?? null)
	for (const co of connectedObjects) titleById.set(co.id, co.title ?? null)
	if (attachedFileIds.size > 0) {
		const fileTitleRows = await db
			.select({ id: files.id, name: files.name })
			.from(files)
			.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, [...attachedFileIds])))
		for (const row of fileTitleRows) titleById.set(row.id, row.name ?? null)
	}

	const provenanceConversationIds = new Set<string>()
	const provenanceSessionIds = new Set<string>()
	for (const rel of rels) {
		if (rel.sourceType === 'conversation') provenanceConversationIds.add(rel.sourceId)
		else if (rel.sourceType === 'session') provenanceSessionIds.add(rel.sourceId)
		if (rel.targetType === 'conversation') provenanceConversationIds.add(rel.targetId)
		else if (rel.targetType === 'session') provenanceSessionIds.add(rel.targetId)
	}
	if (provenanceConversationIds.size > 0 || provenanceSessionIds.size > 0) {
		const provenanceTitles = await resolveEndpointTitles(db, workspaceId, {
			conversationIds: [...provenanceConversationIds],
			sessionIds: [...provenanceSessionIds],
		})
		for (const [id, title] of provenanceTitles) titleById.set(id, title)
	}

	// Collect every file id this object touches: (1) files attached via
	// relationships whose endpoint resolves to a row in `files` (already
	// resolved above into `attachedFileIds`), (2) files referenced by
	// `data.attachmentFileIds` on comment events. Resolving them here saves
	// agents an N+1 fan-out of /api/files/:id calls.
	const fileIds = new Set<string>(attachedFileIds)
	for (const event of objectEvents) {
		if (event.action !== 'commented') continue
		const data = event.data as { attachmentFileIds?: unknown } | null
		const ids = data?.attachmentFileIds
		if (!Array.isArray(ids)) continue
		// `event.data` is JSONB and only validated by the writer that produced
		// it. Skip anything that isn't a UUID so a stray string can't crash the
		// inArray query below with `invalid input syntax for type uuid`.
		for (const id of ids) {
			if (typeof id === 'string' && UUID_RE.test(id)) fileIds.add(id)
		}
	}

	let filesSummary: Array<{
		id: string
		name: string
		mimeType: string
		sizeBytes: number
		url: string
	}> = []
	if (fileIds.size > 0) {
		// Skip file resolution rather than 500 the whole graph when FRONTEND_URL
		// is missing in prod — the rest of the payload is still useful.
		let frontendUrl: string | null = null
		try {
			frontendUrl = frontendBaseUrl()
		} catch (err) {
			logger.error('Cannot mint file URLs for object graph', { error: String(err) })
		}
		if (frontendUrl) {
			const rows = await db
				.select({
					id: files.id,
					name: files.name,
					mimeType: files.mimeType,
					sizeBytes: files.sizeBytes,
				})
				.from(files)
				.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, [...fileIds])))
			filesSummary = rows.map((row) => ({
				...row,
				url: fileViewerUrl(frontendUrl as string, workspaceId, row.id),
			}))
		}
	}

	const basePreview = buildObjectPreview(object)
	const shownPreview = basePreview
		? await withDeliveryState(db, object.workspaceId, object.id, basePreview)
		: null
	const preview = await withMailboxWarning(
		db,
		c.get('actorId'),
		c.get('actorType'),
		object,
		shownPreview,
	)

	return c.json(
		{
			object: {
				...serialize(object),
				activeSessionCurrentActivity: activeSession?.currentActivity ?? null,
				active_session_state: activeSession?.status ?? null,
				is_subscribed: subscribed,
				unread_count: unreadCount,
				subscriber_count: subscriberCount,
				is_starred_by_me: starredIds.has(object.id),
				continuation,
				preview,
			},
			// Only edges whose both endpoints resolved inside this workspace: a
			// legacy or forged edge to a foreign id would otherwise leak that id
			// and its type as a raw row.
			relationships: rels
				.filter((r) => titleById.has(r.sourceId) && titleById.has(r.targetId))
				.map((r) => ({
					...serialize(r),
					sourceTitle: titleById.get(r.sourceId) ?? null,
					targetTitle: titleById.get(r.targetId) ?? null,
				})),
			connected_objects: connectedObjects.map((co) => ({
				...serialize(co),
				last_session_state: lastSessionStates.get(co.id) ?? null,
				is_starred_by_me: starredIds.has(co.id),
			})),
			events: serializedEvents,
			files: filesSummary,
		} as z.infer<typeof objectGraphResponseSchema>,
		200,
	)
})

// GET /{id}/session-activity - Sessions started for an object, for the structured timeline rows
const sessionActivityResponseSchema = z.object({
	sessions: z.array(
		z.object({
			session_id: z.string().uuid(),
			agent_id: z.string().uuid(),
			status: z.string(),
			started_at: z.string().nullable(),
			finished_at: z.string().nullable(),
			outcome: z.enum(['completed', 'failed', 'timeout', 'stopped']).nullable(),
			failure_reason: z.string().nullable(),
			result: z.object({ event_id: z.number(), text: z.string() }).nullable(),
			logs_kept: z.boolean(),
		}),
	),
})

const getObjectSessionActivityRoute = createRoute({
	method: 'get',
	path: '/{id}/session-activity',
	tags: ['Objects'],
	summary: 'Sessions started for an object, with how each ended',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: sessionActivityResponseSchema } },
			description: 'Sessions started for the object, newest first',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found',
		},
	},
})

app.openapi(getObjectSessionActivityRoute, async (c) => {
	const db = c.get('db')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	const [object] = await db
		.select({ id: objects.id, workspaceId: objects.workspaceId })
		.from(objects)
		.where(and(eq(objects.id, id), eq(objects.workspaceId, workspaceId)))
		.limit(1)
	if (!object) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	const rows = await loadObjectSessionActivity(db, object, {
		actorId: c.get('actorId'),
		workspaceRole: c.get('workspaceRole'),
	})
	return c.json({ sessions: rows }, 200)
})

// GET /{id}/graph/traverse - Bounded multi-hop BFS across the relationships
// table starting at {id}. Returns nodes (objects, files, chats and sessions) + edges as flat lists.
// Bounds: depth cap, node cap, and their product ceiling (5000). Cycles are
// broken by a visited set keyed on object id, so a workspace with a
// `supersedes`/`contradicts` loop returns a bounded, terminating response.
const TRAVERSE_MAX_DEPTH = 10
const TRAVERSE_MAX_NODES = 1000
const TRAVERSE_WORK_CEILING = 5000
const traverseGraphQuerySchema = z
	.object({
		max_depth: z.coerce.number().int().min(1).max(TRAVERSE_MAX_DEPTH).default(3),
		max_nodes: z.coerce.number().int().min(1).max(TRAVERSE_MAX_NODES).default(200),
		direction: z.enum(['outbound', 'inbound', 'both']).default('both'),
		// Comma-separated allow-list of edge types. Empty/absent means no filter.
		// String rather than array so it composes with URLSearchParams query encoding.
		edge_types: z
			.string()
			.optional()
			.transform((v) =>
				v
					? v
							.split(',')
							.map((s) => s.trim())
							.filter(Boolean)
					: [],
			),
	})
	.refine((v) => v.max_depth * v.max_nodes <= TRAVERSE_WORK_CEILING, {
		message: `max_depth * max_nodes must not exceed ${TRAVERSE_WORK_CEILING}`,
		path: ['max_nodes'],
	})

const traverseGraphRoute = createRoute({
	method: 'get',
	path: '/{id}/graph/traverse',
	tags: ['Objects'],
	summary: 'Bounded multi-hop graph traversal from an object',
	description:
		"Breadth-first walk from the given object across `relationships`, bounded by `max_depth`, `max_nodes`, and an optional `edge_types` allow-list. Visited set keyed on node id, so cyclic edges (e.g. `supersedes` loops) terminate. Nodes can be objects, files, chats (`conversation`) and sessions in the caller's workspace; cross-workspace ids are skipped. The start node must be an object.",
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		query: traverseGraphQuerySchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: traverseGraphResponseSchema } },
			description: 'Bounded subgraph reachable from the start object',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found in this workspace',
		},
	},
})

// GET /{id}/references - Count of unique consumer contexts that referenced this
// knowledge object in the last 7 rolling days. Reads T2's per-cite audit rows
// from the `events` table (action = 'workspace_knowledge_referenced'), joined
// by `data->>'consumer_context_id'` (the bet/task/insight the caller was
// reasoning on, per ADR Decision 5). The knowledge doc-header chip renders
// this as "Referenced by N contexts/week". Uses `events_ws_entity_id_idx
// (workspace_id, entity_id, id)` — no full scan.
const getObjectReferencesRoute = createRoute({
	method: 'get',
	path: '/{id}/references',
	tags: ['Objects'],
	summary: 'Reference-count for the knowledge doc-header chip (7-day rolling)',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
	},
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						window_days: z.number(),
						unique_contexts: z.number(),
					}),
				},
			},
			description: 'Reference counts for the last N rolling days',
		},
	},
})

app.openapi(traverseGraphRoute, async (c) => {
	const db = c.get('db')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	const [start] = await db
		.select({ id: objects.id, type: objects.type, title: objects.title })
		.from(objects)
		.where(and(eq(objects.id, id), eq(objects.workspaceId, workspaceId)))
		.limit(1)

	if (!start) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	const nodesById = new Map<string, { id: string; type: string; title: string | null }>()
	nodesById.set(start.id, { id: start.id, type: start.type, title: start.title ?? null })

	const edgesByKey = new Map<string, { source: string; target: string; type: string }>()
	const edgeKey = (source: string, target: string, type: string) =>
		`${source}\u0000${target}\u0000${type}`

	let frontier = new Set<string>([start.id])
	const visited = new Set<string>([start.id])
	let truncated = false
	let truncatedReason: 'max_nodes' | 'max_depth' | null = null

	const followOutbound = query.direction === 'outbound' || query.direction === 'both'
	const followInbound = query.direction === 'inbound' || query.direction === 'both'
	const edgeTypeFilter = query.edge_types.length > 0 ? new Set(query.edge_types) : null

	for (let depth = 0; depth < query.max_depth; depth++) {
		if (frontier.size === 0) break

		const frontierIds = [...frontier]
		const directionClauses: SQL[] = []
		if (followOutbound) directionClauses.push(inArray(relationships.sourceId, frontierIds))
		if (followInbound) directionClauses.push(inArray(relationships.targetId, frontierIds))
		if (directionClauses.length === 0) break

		const whereClauses: SQL[] = [
			// biome-ignore lint/style/noNonNullAssertion: at least one clause pushed above
			directionClauses.length === 1 ? directionClauses[0]! : or(...directionClauses)!,
		]
		if (edgeTypeFilter) whereClauses.push(inArray(relationships.type, [...edgeTypeFilter]))

		const rels = await db
			.select({
				sourceId: relationships.sourceId,
				targetId: relationships.targetId,
				type: relationships.type,
			})
			.from(relationships)
			.where(and(openLinks, ...whereClauses))

		if (rels.length === 0) break

		const candidateIds = new Set<string>()
		for (const r of rels) {
			if (frontier.has(r.sourceId) && followOutbound) candidateIds.add(r.targetId)
			if (frontier.has(r.targetId) && followInbound) candidateIds.add(r.sourceId)
		}
		for (const seen of visited) candidateIds.delete(seen)

		const discovered: { id: string; type: string; title: string | null }[] = []
		if (candidateIds.size > 0) {
			const candidateArr = [...candidateIds]
			// Every frontier admits all four endpoint kinds — `object`, `file`,
			// `conversation`, `session` — as first-class BFS nodes. Objects and
			// files fire in parallel (Slice 1 shape); the two provenance tables
			// then run on the remaining ids (S2, cheaper because most frontiers
			// resolve fully in the first pair). Cross-workspace ids drop out
			// via the workspaceId filter on every table.
			const [objectRows, fileRows] = await Promise.all([
				db
					.select({ id: objects.id, type: objects.type, title: objects.title })
					.from(objects)
					.where(and(eq(objects.workspaceId, workspaceId), inArray(objects.id, candidateArr))),
				db
					.select({ id: files.id, name: files.name })
					.from(files)
					.where(and(eq(files.workspaceId, workspaceId), inArray(files.id, candidateArr))),
			])
			for (const r of objectRows) {
				discovered.push({ id: r.id, type: r.type, title: r.title ?? null })
			}
			for (const r of fileRows) {
				discovered.push({ id: r.id, type: 'file', title: r.name ?? null })
			}

			// S2 · admit `conversation` and `session` endpoints too. Sessions
			// use a distilled `actionPrompt` headline as their title, matching
			// what `resolveEndpointTitles` returns for the flat read paths.
			const alreadySeen = new Set([...objectRows.map((r) => r.id), ...fileRows.map((r) => r.id)])
			const remaining = candidateArr.filter((id) => !alreadySeen.has(id))
			if (remaining.length > 0) {
				const conversationRows = await db
					.select({ id: conversations.id, title: conversations.title })
					.from(conversations)
					.where(
						and(eq(conversations.workspaceId, workspaceId), inArray(conversations.id, remaining)),
					)
				for (const r of conversationRows) {
					discovered.push({ id: r.id, type: 'conversation', title: r.title })
					alreadySeen.add(r.id)
				}

				const remaining2 = candidateArr.filter((id) => !alreadySeen.has(id))
				if (remaining2.length > 0) {
					const sessionRows = await db
						.select({ id: sessions.id, actionPrompt: sessions.actionPrompt })
						.from(sessions)
						.where(and(eq(sessions.workspaceId, workspaceId), inArray(sessions.id, remaining2)))
					for (const r of sessionRows) {
						discovered.push({
							id: r.id,
							type: 'session',
							title: sessionTitleFrom(r.actionPrompt, r.id),
						})
					}
				}
			}
		}

		const discoveredIds = new Set(discovered.map((n) => n.id))
		let hitNodeCap = false
		for (const n of discovered) {
			if (nodesById.size >= query.max_nodes) {
				hitNodeCap = true
				break
			}
			nodesById.set(n.id, n)
			visited.add(n.id)
		}

		// Record edges whose *both* endpoints are in the visited set (either
		// already-known nodes or nodes we just admitted). Edges dangling into
		// a truncated candidate are dropped so the response is self-consistent.
		for (const r of rels) {
			const sourceKept = nodesById.has(r.sourceId)
			const targetKept = nodesById.has(r.targetId)
			if (!sourceKept || !targetKept) continue
			const key = edgeKey(r.sourceId, r.targetId, r.type)
			if (!edgesByKey.has(key)) {
				edgesByKey.set(key, { source: r.sourceId, target: r.targetId, type: r.type })
			}
		}

		if (hitNodeCap) {
			truncated = true
			truncatedReason = 'max_nodes'
			break
		}

		// Next frontier is only the newly discovered, kept nodes.
		const nextFrontier = new Set<string>()
		for (const idFound of discoveredIds) {
			if (nodesById.has(idFound)) nextFrontier.add(idFound)
		}
		frontier = nextFrontier

		// If depth cap will stop expansion but more edges could exist, flag it.
		if (depth === query.max_depth - 1 && frontier.size > 0) {
			truncated = true
			truncatedReason = 'max_depth'
		}
	}

	return c.json(
		{
			nodes: [...nodesById.values()],
			edges: [...edgesByKey.values()],
			truncated,
			truncated_reason: truncatedReason,
		} satisfies z.infer<typeof traverseGraphResponseSchema>,
		200,
	)
})

app.openapi(getObjectReferencesRoute, async (c) => {
	const db = c.get('db')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	const WINDOW_DAYS = 7

	// Count DISTINCT non-null consumer_context_id across the last-7-day window
	// for this workspace + object. Cast the JSONB extract to text so DISTINCT
	// works on the same collation as the index-covered columns; the extract
	// itself yields `text`, so this is a cheap noop that keeps the plan stable.
	// The workspace_id + entity_id predicates are index-covered; action + time
	// filter runs as a heap filter on the (small) per-object result set.
	const [row] = await db
		.select({
			unique_contexts: sql<number>`COUNT(DISTINCT (${events.data}->>'consumer_context_id'))::int`,
		})
		.from(events)
		.where(
			and(
				eq(events.workspaceId, workspaceId),
				eq(events.entityId, id),
				eq(events.action, 'workspace_knowledge_referenced'),
				gt(events.createdAt, sql`NOW() - INTERVAL '${sql.raw(String(WINDOW_DAYS))} days'`),
			),
		)

	return c.json(
		{
			window_days: WINDOW_DAYS,
			unique_contexts: row?.unique_contexts ?? 0,
		},
		200,
	)
})

// GET /{id} - Get object by ID
const getObjectRoute = createRoute({
	method: 'get',
	path: '/{id}',
	tags: ['Objects'],
	summary: 'Get object by ID',
	request: {
		params: idParamSchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: objectResponseSchema } },
			description: 'Object found',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found',
		},
	},
})

app.openapi(getObjectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const actorType = c.get('actorType')
	const { id } = c.req.valid('param')

	const [object] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)

	if (!object || !(await isWorkspaceMember(db, actorId, object.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	if (object.type === 'knowledge') {
		void trackKnowledgeObjectRead({
			workspaceId: object.workspaceId,
			actorId,
			objectId: object.id,
			accessedVia: resolveAccessedVia(c.req.header(CLIENT_SOURCE_HEADER), actorType),
		})
	}

	const basePreview = buildObjectPreview(object)
	const [
		subscribed,
		unreadCount,
		subscriberCount,
		activeSession,
		starred,
		lastSession,
		nextStep,
		continuation,
		goAhead,
		doneWhen,
		work,
	] = await Promise.all([
		isSubscribed(db, { actorId, entityType: 'object', entityId: id }),
		getUnreadCount(db, {
			workspaceId: object.workspaceId,
			actorId,
			entityType: 'object',
			entityId: id,
		}),
		getSubscriberCount(db, {
			workspaceId: object.workspaceId,
			entityType: 'object',
			entityId: id,
		}),
		object.activeSessionId
			? db
					.select({ currentActivity: sessions.currentActivity, status: sessions.status })
					.from(sessions)
					.where(eq(sessions.id, object.activeSessionId))
					.limit(1)
					.then((rows) => rows[0] ?? null)
			: Promise.resolve(null),
		isObjectStarredByActor(db, { actorId, objectId: id }),
		loadObjectLastSession(db, object, { actorId, workspaceRole: c.get('workspaceRole') }),
		getLiveNextStep(db, id),
		object.type === 'task' || object.type === 'bet'
			? readContinuationSummary(db, object)
			: Promise.resolve(null),
		getLiveGoAhead(db, id),
		getDoneWhen(db, id),
		// The attempts summary is extra: a failed read must never take the object itself down.
		getObjectWork(db, id).catch((err) => {
			logger.warn('object.work_read_failed', { objectId: id, error: String(err) })
			return undefined
		}),
	])

	return c.json(
		{
			...serialize(object),
			work,
			next_step: nextStep ? serializeNextStep(nextStep) : null,
			continuation,
			go_ahead: goAhead,
			done_when: doneWhen,
			...(object.type === 'bet' ? { goal: readBetGoal(object.metadata, doneWhen) } : {}),
			activeSessionCurrentActivity: activeSession?.currentActivity ?? null,
			active_session_state: activeSession?.status ?? null,
			last_session: lastSession,
			is_subscribed: subscribed,
			unread_count: unreadCount,
			subscriber_count: subscriberCount,
			is_starred_by_me: starred,
			preview: await withMailboxWarning(
				db,
				actorId,
				actorType,
				object,
				basePreview ? await withDeliveryState(db, object.workspaceId, id, basePreview) : null,
			),
		} as z.infer<typeof objectResponseSchema>,
		200,
	)
})

/**
 * Rehearsal is a person's switch. An agent may not put its own flow into rehearsal, or take it
 * out, through a metadata write: only the rehearsal route, which refuses an agent, sets it.
 *
 * Both writes shallow-merge metadata into what is stored, so the comparison is against the value
 * the row would hold afterwards: a write that changes some other key leaves rehearsal where it is.
 */
function rehearsalFlipped(current: unknown, next: unknown): boolean {
	const on = (metadata: unknown): boolean =>
		!!metadata && typeof metadata === 'object'
			? (metadata as Record<string, unknown>).rehearsal === true
			: false
	return on(current) !== on(next)
}

/** The metadata the write would leave on the row: the stored keys with the patch laid over them. */
function mergedMetadata(current: unknown, patch: unknown): unknown {
	if (!patch || typeof patch !== 'object') return current
	if (!current || typeof current !== 'object') return patch
	return { ...(current as Record<string, unknown>), ...(patch as Record<string, unknown>) }
}

// PATCH /{id} - Update object
const updateObjectRoute = createRoute({
	method: 'patch',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: 'Update object',
	request: {
		params: idParamSchema,
		body: {
			content: {
				'application/json': {
					schema: updateObjectSchema.extend({
						/** The chat card a status change was made from: the agent behind it is told. */
						chat: z
							.object({ conversation_id: z.string().uuid(), agent_id: z.string().uuid() })
							.optional(),
						/** Apply only if the object is still in this status; otherwise nothing is written and the answer is 409. */
						expected_status: z.string().optional(),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: objectResponseSchema } },
			description: 'Object updated',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not allowed, such as an agent changing the rehearsal switch',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description:
				'The object is no longer in expected_status, or changed since expected_updated_at',
		},
	},
})

/** What an object update needs from its caller. The route and an approval both pass one. */
export interface ObjectPatchContext {
	id: string
	actorId: string
	/** From the auth middleware. Only 'human' is a person. */
	actorType: string | undefined
	sessionId?: string | undefined
	body: z.infer<typeof updateObjectSchema>
	/** Apply only if the object is still in this status. */
	expectedStatus?: string | undefined
	/** The client-source header of the request, for the type-rule refusal report. */
	clientSource?: string | undefined
}

export interface ObjectPatchResult extends ApplyResult {
	/** Set on success: the row as written, and the row as it was before. The body is then unused. */
	updated?: typeof objects.$inferSelect
	existing?: typeof objects.$inferSelect
}

/**
 * The whole of PATCH /api/objects/{id} up to the answer, as a function: the route calls it for the
 * caller, and Approve calls it for the person approving, with the stored change as the body. An
 * agent's edit of a locked object is stored as a pending change and answered with 423 (see
 * lib/pending-item-changes.ts); everything else runs as before.
 */
export async function applyObjectPatch(
	db: Database,
	ctx: ObjectPatchContext,
): Promise<ObjectPatchResult> {
	const { id, actorId, body, expectedStatus } = ctx
	const reply = (payload: unknown, status = 200): ObjectPatchResult => ({ status, body: payload })

	// Get existing object for workspace context
	const [existing] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)

	if (!existing || !(await isWorkspaceWriter(db, actorId, existing.workspaceId))) {
		return reply(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	await assertInWorkspace(db, existing.workspaceId, { actors: [body.driver] })

	// Rehearsal is a person's switch. An agent may not put its own flow into rehearsal (or take it
	// out) through a metadata write: only the rehearsal route, which refuses an agent, sets it.
	if (
		ctx.actorType === 'agent' &&
		body.metadata !== undefined &&
		rehearsalFlipped(existing.metadata, mergedMetadata(existing.metadata, body.metadata))
	) {
		return reply(
			createApiError(
				'FORBIDDEN',
				'Rehearsal is a setting only a person changes. Nothing was written.',
			),
			403,
		)
	}

	// The lock. An agent that would change the lock is refused here, on a locked or an unlocked
	// item. Any other agent edit of a locked item is not refused yet: it is checked like any edit
	// (a bad status is a 400, a stale version a 409) and then stored as a pending change below,
	// so an invalid request never becomes a card a person cannot approve.
	const lockGuard = await guardEdit(db, {
		kind: 'object',
		id,
		caller: { actorId, actorType: ctx.actorType, workspaceId: existing.workspaceId },
		operation: 'update',
		payload: objectGuardPayload(body),
		entity: {
			workspaceId: existing.workspaceId,
			metadata: existing.metadata,
			objectType: existing.type,
		},
		deferProposal: true,
	})
	if (lockGuard.refusal) return reply(lockGuard.refusal.body, lockGuard.refusal.status)

	// The workspace row is read once, for the status check and for the type rules.
	const [updateWorkspace] =
		body.status || body.metadata !== undefined
			? await db.select().from(workspaces).where(eq(workspaces.id, existing.workspaceId)).limit(1)
			: []

	// If status is being updated, validate against workspace settings
	if (body.status) {
		const workspace = updateWorkspace

		if (workspace) {
			const settings = workspace.settings as WorkspaceSettings
			const validStatuses = settings?.statuses?.[existing.type]
			if (validStatuses && !validStatuses.includes(body.status)) {
				return reply(
					createApiError(
						'BAD_REQUEST',
						`Invalid status '${body.status}' for type '${existing.type}'`,
						[
							{
								field: 'status',
								message: `'${body.status}' is not a valid status for type '${existing.type}'`,
								expected: validStatuses.map((s) => `'${s}'`).join(' | '),
								received: `'${body.status}'`,
							},
						],
						`Valid statuses for '${existing.type}': ${validStatuses.join(', ')}`,
					),
					400,
				)
			}
		}
	}

	// Type rules: only the metadata this write sets is checked, and a status is checked only for
	// the move to a status a field is required for (summary, to validate).
	if ((body.metadata !== undefined || body.status) && updateWorkspace) {
		if (body.metadata !== undefined) {
			body.metadata = normalizeLooseEnums({
				type: existing.type,
				settings: updateWorkspace.settings as Record<string, unknown>,
				metadata: body.metadata,
			})
		}
		const ruleViolations = checkTypeRules({
			type: existing.type,
			settings: updateWorkspace.settings as Record<string, unknown>,
			metadata: body.metadata as Record<string, unknown> | undefined,
			mode: 'update',
			status: body.status,
			currentStatus: existing.status,
			currentMetadata: existing.metadata as Record<string, unknown> | null,
		})
		if (ruleViolations.length > 0) {
			reportTypeRuleRefusal(ruleViolations, {
				workspaceId: existing.workspaceId,
				actorId,
				actorType: ctx.actorType ?? 'human',
				type: existing.type,
				clientSource: ctx.clientSource,
			})
			return reply(typeRuleRefusal(ruleViolations), 400)
		}
	}

	// An agent's risky write (a status change on the short list, archive, an edit of another
	// actor's work) is checked against its rung here, before the transaction and before the
	// outcome check, so a refused write never starts a model check or holds a row lock.
	const writeHold = await holdAgentObjectWrite(db, {
		actorId,
		actorType: ctx.actorType,
		sessionId: ctx.sessionId,
		existing,
		via: 'update',
		patch: body,
	})
	if (writeHold.held) {
		return writeHold.outcome === 'refused'
			? reply(createApiError('FORBIDDEN', writeHold.message, undefined, writeHold.hint), 403)
			: reply(createApiError('CONFLICT', writeHold.message, undefined, writeHold.hint), 409)
	}

	// An agent closing a job that has an approved done-when list is held for the outcome check.
	// The check runs here, before the write, and the write refuses a close that skipped it.
	let outcomeCheckId: string | undefined
	if (ctx.actorType === 'agent' && existing.type !== TARGET_TYPE && !lockGuard.propose) {
		const hold = await holdAgentClose(db, {
			existing,
			toStatus: body.status,
			actorId,
			sessionId: ctx.sessionId,
		})
		if (hold.held) {
			return reply(
				createApiError(
					'CONFLICT',
					hold.message,
					undefined,
					'The job stays where it is. Fix what the message names, then ask to close it again.',
				),
				409,
			)
		}
		outcomeCheckId = hold.checkId
	}

	// One transaction for the update, its status event and the notification fan-out.
	let updated: typeof objects.$inferSelect | undefined
	let staleStatus: string | null | undefined
	let staleUpdatedAt: Date | null | undefined
	let lockRefusal: { status: 403 | 423; body: unknown } | undefined
	let propose = false
	let lockChangedTo: boolean | null = null
	try {
		const result = await db.transaction((tx) =>
			applyObjectUpdate(tx, {
				id,
				actorId,
				body,
				sessionId: ctx.sessionId,
				actorType: ctx.actorType,
				onlyIfStatus: expectedStatus,
				outcomeCheckId,
			}),
		)
		updated = result.row
		staleStatus = result.staleStatus
		staleUpdatedAt = result.staleUpdatedAt
		lockRefusal = result.lockRefusal
		propose = result.propose === true
		lockChangedTo = result.lockChangedTo ?? null
	} catch (err) {
		if (err instanceof OutcomeCheckError) {
			return reply(createApiError('CONFLICT', err.message), 409)
		}
		if (err instanceof BodyEditError || err instanceof SuccessEventRefusedError) {
			return reply(createApiError('BAD_REQUEST', err.message), 400)
		}
		throw err
	}

	// The object was locked by the time the write held its row: the lock is checked on that row.
	if (lockRefusal) return reply(lockRefusal.body, lockRefusal.status)
	if (propose) {
		const refusal = await proposeChange(db, {
			kind: 'object',
			id,
			workspaceId: existing.workspaceId,
			proposedBy: actorId,
			operation: 'update',
			payload: body as Record<string, unknown>,
			objectType: existing.type,
		})
		return reply(refusal.body, refusal.status)
	}

	if (staleStatus !== undefined) {
		return reply(
			createApiError(
				'CONFLICT',
				`This item is no longer ${expectedStatus}. It is ${staleStatus ?? 'gone'} now, so nothing was changed.`,
				undefined,
				'Read the item again and decide from its current status.',
			),
			409,
		)
	}
	if (staleUpdatedAt !== undefined) {
		return reply(
			createApiError(
				'CONFLICT',
				`This object changed after you read it. Read it again and redo your edit. Nothing was written. It was last changed at ${staleUpdatedAt?.toISOString() ?? 'an unknown time'} (updatedAt).`,
				undefined,
				'Read the object again, take its updatedAt, and send your edit again with that value.',
			),
			409,
		)
	}
	if (!updated) {
		return reply(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	// Re-make the meaning copy when the text may have changed (only re-made if its hash did).
	if (
		body.title !== undefined ||
		body.content !== undefined ||
		body.append !== undefined ||
		body.replace !== undefined
	) {
		scheduleObjectEmbedding(db, updated.id)
	}

	if (lockChangedTo !== null) {
		void trackLockSet({
			workspaceId: existing.workspaceId,
			actorId,
			kind: 'object',
			entityId: id,
			locked: lockChangedTo,
			objectType: existing.type,
		})
	}
	return { status: 200, body: null, updated, existing }
}

app.openapi(updateObjectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { chat, expected_status: expectedStatus, ...body } = c.req.valid('json')

	const result = await applyObjectPatch(db, {
		id,
		actorId,
		actorType: c.get('actorType'),
		sessionId: c.get('maskinSessionId'),
		body,
		expectedStatus,
		clientSource: c.req.header(CLIENT_SOURCE_HEADER),
	})
	if (!result.updated || !result.existing) {
		return c.json(result.body as never, result.status as never)
	}
	const { updated, existing } = result

	// Moved from a card in a chat: tell the agent behind the card, without posting a message
	// in the person's name. Not awaited, since waking the agent may start its session.
	if (chat && updated.status !== existing.status) {
		// After the request commits, on the owner connection (the request's own ends with it).
		const sessionManager = c.get('sessionManager')
		const instruction = movedInstruction(updated, updated.status)
		runAfterCommit(c.get('afterCommit'), () =>
			wakeAgentFromCard({
				db: systemDbOf(c, db),
				sessionManager,
				workspaceId: updated.workspaceId,
				callerId: actorId,
				card: chat,
				instruction,
			}),
		)
	}

	const mailboxWarning = await draftMailboxWarning(db, {
		workspaceId: updated.workspaceId,
		actorId,
		actorType: c.get('actorType'),
		object: updated,
	})
	return c.json(
		{
			...serialize(updated),
			...(mailboxWarning ? { warnings: [mailboxWarning] } : {}),
		} as z.infer<typeof objectResponseSchema>,
		200,
	)
})

// POST /{id}/verification — human-only stamp/unstamp on a Knowledge Author write.
// Object-level (not per-field). Sets `metadata.verified_by` + `metadata.verified_at`
// on stamp, clears both on unstamp — so the chip state persists across sessions
// via metadata rather than ephemeral UI. Emits a dedicated `verified` /
// `unverified` event action so the object timeline reads "verified by <human>"
// instead of the generic "updated custom field: verified_by".
const verifyObjectRoute = createRoute({
	method: 'post',
	path: '/{id}/verification',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: 'Stamp or unstamp verification on a Knowledge Author write',
	request: {
		params: idParamSchema,
		body: {
			content: {
				'application/json': {
					schema: z.object({ verified: z.boolean() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: objectResponseSchema } },
			description: 'Verification state updated',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Caller is not a workspace human admin/owner',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object is not a Knowledge Author write',
		},
	},
})

app.openapi(verifyObjectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { verified } = c.req.valid('json')

	const [existing] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)

	if (!existing || !(await isWorkspaceMember(db, actorId, existing.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	if (existing.type !== 'knowledge' || !hasWriterProvenance(existing.metadata)) {
		return c.json(
			createApiError(
				'CONFLICT',
				'Verification is only available on Knowledge Author writes (knowledge objects with provenance:writer).',
			),
			409,
		)
	}

	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, existing.workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only workspace human admins or owners can stamp verification.'),
			403,
		)
	}

	let updated: typeof objects.$inferSelect | undefined

	await db.transaction(async (tx) => {
		const [current] = await tx
			.select()
			.from(objects)
			.where(eq(objects.id, id))
			.for('update')
			.limit(1)
		if (!current) return

		const currentMeta = (current.metadata ?? {}) as Record<string, unknown>
		let nextMeta: Record<string, unknown>

		if (verified) {
			nextMeta = {
				...currentMeta,
				verified_by: actorId,
				verified_at: new Date().toISOString(),
			}
		} else {
			// Omit `verified_by` + `verified_at` by rebuilding the object without them
			// so unstamping leaves no residual keys in the jsonb payload.
			const { verified_by: _vb, verified_at: _va, ...rest } = currentMeta
			nextMeta = rest
		}

		const [row] = await tx
			.update(objects)
			.set({ metadata: nextMeta, updatedAt: new Date() })
			.where(eq(objects.id, id))
			.returning()
		if (!row) return

		updated = row

		await recordEvent(tx, {
			workspaceId: current.workspaceId,
			actorId,
			action: verified ? 'verified' : 'unverified',
			entityType: current.type,
			entityId: id,
			data: {
				verified,
				verified_by: verified ? actorId : (currentMeta.verified_by ?? null),
				verified_at: verified ? nextMeta.verified_at : (currentMeta.verified_at ?? null),
			},
			provenance: { sessionId: c.get('maskinSessionId'), entityKind: 'object' },
		})
	})

	if (!updated) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	return c.json(serialize(updated) as z.infer<typeof objectResponseSchema>, 200)
})

// POST /{id}/undo-write — human-only single-write reversal of a Knowledge
// Author update to a knowledge object. Safety valve for Direction A: writes
// land as normal activity events with no gating, and this endpoint lets a
// workspace human admin/owner roll one back within 7 days.
//
// Reversal is partial-field: only fields in the original event's `changes`
// list are restored to their `old` value. Other fields the object has picked
// up in the meantime (including from concurrent authors) are untouched. This
// is the "not object delete" guarantee from the DoD — we never destroy the
// object, we surgically undo one write. A `knowledge_write_undone` event is
// inserted so the reversal is itself a first-class timeline row.
const undoWriteRoute = createRoute({
	method: 'post',
	path: '/{id}/undo-write',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: 'Undo a Knowledge Author write on a knowledge object',
	request: {
		params: idParamSchema,
		body: {
			content: {
				'application/json': {
					schema: z.object({ eventId: z.number().int().positive() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: objectResponseSchema } },
			description: 'Write reversed',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Caller is not a workspace human admin/owner',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object or event not found',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Event is not an undoable Knowledge Author write',
		},
		410: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Undo window has expired',
		},
	},
})

app.openapi(undoWriteRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { eventId } = c.req.valid('json')

	const [existing] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)

	if (!existing || !(await isWorkspaceWriter(db, actorId, existing.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	// A locked object is not rolled back by an agent: undo rewrites its fields, so a person does it.
	const lock = await guardEdit(db, {
		kind: 'object',
		id,
		caller: { actorId, actorType: c.get('actorType'), workspaceId: existing.workspaceId },
		operation: 'undo_write',
		entity: {
			workspaceId: existing.workspaceId,
			metadata: existing.metadata,
			objectType: existing.type,
		},
	})
	if (lock.refusal) return c.json(lock.refusal.body as never, lock.refusal.status as never)

	if (existing.type !== 'knowledge') {
		return c.json(createApiError('CONFLICT', 'Undo is only available on knowledge objects.'), 409)
	}

	// Fetch the event, then its author, so we can enforce the Knowledge Author identity. The event
	// read is scoped by workspace so an event id from a different workspace can't leak. The author
	// is read by id on the owner connection when there is one: on the runtime login an actor is
	// visible only while it is a member of the workspace, and a writer that has since left would
	// hide its own write from the undo.
	const [eventOnly] = await db
		.select({
			id: events.id,
			workspaceId: events.workspaceId,
			actorId: events.actorId,
			action: events.action,
			entityType: events.entityType,
			entityId: events.entityId,
			data: events.data,
			createdAt: events.createdAt,
		})
		.from(events)
		.where(
			and(
				eq(events.id, eventId),
				eq(events.entityId, id),
				eq(events.workspaceId, existing.workspaceId),
			),
		)
		.limit(1)
	const [author] = eventOnly
		? await (c.get('systemDb') ?? db)
				.select({ type: actors.type, name: actors.name })
				.from(actors)
				.where(eq(actors.id, eventOnly.actorId))
				.limit(1)
		: []
	const eventRow =
		eventOnly && author
			? { ...eventOnly, authorType: author.type, authorName: author.name }
			: undefined

	if (!eventRow) {
		return c.json(createApiError('NOT_FOUND', 'Event not found for this object'), 404)
	}

	if (eventRow.action !== 'updated' && eventRow.action !== 'status_changed') {
		return c.json(
			createApiError(
				'CONFLICT',
				'Only field-level Knowledge Author writes (updated / status_changed) can be undone.',
			),
			409,
		)
	}

	if (
		eventRow.authorType !== 'agent' ||
		eventRow.authorName !== DEV_ACTOR_RETRO_KNOWLEDGE_AUTHOR_NAME
	) {
		return c.json(createApiError('CONFLICT', 'Event is not a Knowledge Author write.'), 409)
	}

	const originalCreatedAt = eventRow.createdAt ?? new Date(0)
	const ageMs = Date.now() - originalCreatedAt.getTime()
	if (ageMs > KNOWLEDGE_WRITE_UNDO_WINDOW_MS) {
		return c.json(
			createApiError('CONFLICT', 'The 7-day undo window for this write has expired.'),
			410,
		)
	}

	const changes = getChangesFromEventData(eventRow.data, OBJECT_DIFF_FIELDS)
	if (!changes || changes.length === 0) {
		return c.json(createApiError('CONFLICT', 'This write has no field diff to reverse.'), 409)
	}

	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, existing.workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only workspace human admins or owners can undo a write.'),
			403,
		)
	}

	let reverted: typeof objects.$inferSelect | undefined

	await db.transaction(async (tx) => {
		const [current] = await tx
			.select()
			.from(objects)
			.where(eq(objects.id, id))
			.for('update')
			.limit(1)
		if (!current) return

		// reversePatch restores only the fields carried by the original event's
		// changes list — anything else on the object (including writes that
		// happened after the KA write) survives.
		const patched = reversePatch(current as unknown as Record<string, unknown>, changes)
		const updateSet: Partial<typeof objects.$inferInsert> = { updatedAt: new Date() }
		for (const change of changes) {
			const field = change.field as keyof typeof objects.$inferInsert
			// biome-ignore lint/suspicious/noExplicitAny: field is validated against OBJECT_DIFF_FIELDS
			;(updateSet as any)[field] = patched[change.field]
		}

		const [row] = await tx.update(objects).set(updateSet).where(eq(objects.id, id)).returning()
		if (!row) return

		reverted = row

		await recordEvent(tx, {
			workspaceId: current.workspaceId,
			actorId,
			action: 'knowledge_write_undone',
			entityType: current.type,
			entityId: id,
			data: {
				original_event_id: eventRow.id,
				original_actor_id: eventRow.actorId,
				changes,
			},
			provenance: { sessionId: c.get('maskinSessionId'), entityKind: 'object' },
		})
	})

	if (!reverted) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	return c.json(serialize(reverted) as z.infer<typeof objectResponseSchema>, 200)
})

// A knowledge object counts as a "Knowledge Author write" — and gets the
// Verified chip + stamp control — when its `provenance` metadata field
// contains the "writer" tag. `provenance` is the comma-separated text field
// T3 added to KNOWLEDGE_FIELDS; the sibling T2 pipeline additionally stamps
// `provenance:writer` into `metadata.tags`, but the object-detail surface
// keys off the `provenance` column that's rendered on the Objects page.
function hasWriterProvenance(metadata: unknown): boolean {
	if (!metadata || typeof metadata !== 'object') return false
	const raw = (metadata as Record<string, unknown>).provenance
	if (typeof raw !== 'string') return false
	return raw
		.split(',')
		.map((tag) => tag.trim().toLowerCase())
		.includes('writer')
}

// DELETE /{id} - Delete object
const deleteObjectRoute = createRoute({
	method: 'delete',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: 'Delete object',
	request: {
		params: idParamSchema,
	},
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						deleted: z.boolean(),
						// Loop only: the member object ids whose in_loop edges were removed.
						removed_member_object_ids: z.array(z.string().uuid()).optional(),
					}),
				},
			},
			description: 'Object deleted',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'An agent whose access does not allow deleting. Nothing was deleted.',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description:
				"The object is the flow of an installed marketplace flow (uninstall it instead), or an agent's delete waits for a person's go",
		},
	},
})

// POST /migrate-type - Bulk migrate or delete every object of a given type
const migrateObjectTypeRoute = createRoute({
	method: 'post',
	path: '/migrate-type',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: 'Migrate or delete all objects of a given type in a workspace',
	request: {
		headers: workspaceIdHeader,
		body: {
			content: {
				'application/json': {
					schema: migrateObjectTypeSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: migrateObjectTypeResponseSchema } },
			description: 'Migration completed',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Caller is not a human workspace admin or owner',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Workspace not found',
		},
	},
})

app.openapi(migrateObjectTypeRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const body = c.req.valid('json')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))

	// Retyping or deleting every object of a type is a workspace-wide change, so
	// it is limited to human admins and owners (the extension removal dialog is
	// the only caller, and removing an extension is already admin-only).
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'Only a workspace admin or owner can migrate or delete all objects of a type',
			),
			403,
		)
	}

	const [workspace] = await db
		.select()
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)

	if (!workspace) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	const settings = workspace.settings as WorkspaceSettings

	if (body.mode === 'migrate') {
		// At this point Zod refine guarantees toType is defined; assert for TS narrowing.
		const toType = body.toType as string
		const enabledModules = getEnabledModuleIds(settings as Record<string, unknown>)
		const validTypes = getAllValidTypes(enabledModules, settings)
		if (!validTypes.includes(toType)) {
			return c.json(createInvalidTypeError(toType, 'toType', validTypes), 400)
		}

		const targetStatuses = settings?.statuses?.[toType] ?? []
		const fallbackStatus = targetStatuses[0]
		if (!fallbackStatus) {
			return c.json(
				createApiError(
					'BAD_REQUEST',
					`Target type '${toType}' has no statuses configured`,
					undefined,
					'Configure at least one status for the target type before migrating.',
				),
				400,
			)
		}

		// Pull every object of fromType so we can compute per-row status mapping.
		const rows = await db
			.select()
			.from(objects)
			.where(and(eq(objects.workspaceId, workspaceId), eq(objects.type, body.fromType)))

		if (rows.length === 0) {
			return c.json({ mode: 'migrate' as const, fromType: body.fromType, toType, count: 0 }, 200)
		}

		// Group rows by their resolved target status so we can emit one UPDATE per
		// group instead of one per row — keeps the transaction short on large
		// workspaces. Map preserves insertion order, so groups appear in the order
		// statuses are first encountered while iterating rows.
		const statusMap = body.statusMap ?? {}
		const idsByStatus = new Map<string, string[]>()
		const eventValues: (typeof events.$inferInsert)[] = []
		for (const row of rows) {
			const mappedStatus = statusMap[row.status] ?? row.status
			const newStatus = targetStatuses.includes(mappedStatus) ? mappedStatus : fallbackStatus
			const bucket = idsByStatus.get(newStatus)
			if (bucket) bucket.push(row.id)
			else idsByStatus.set(newStatus, [row.id])
			eventValues.push({
				workspaceId,
				actorId,
				action: 'type_migrated',
				entityType: toType,
				entityId: row.id,
				data: { fromType: body.fromType, toType, fromStatus: row.status, toStatus: newStatus },
			})
		}

		const now = new Date()
		await db.transaction(async (tx) => {
			for (const [newStatus, ids] of idsByStatus) {
				await tx
					.update(objects)
					.set({ type: toType, status: newStatus, updatedAt: now })
					.where(inArray(objects.id, ids))
			}
			await recordEvents(tx, eventValues)
		})

		return c.json(
			{ mode: 'migrate' as const, fromType: body.fromType, toType, count: rows.length },
			200,
		)
	}

	// mode === 'delete'
	const toDelete = await db
		.select({ id: objects.id })
		.from(objects)
		.where(and(eq(objects.workspaceId, workspaceId), eq(objects.type, body.fromType)))

	if (toDelete.length === 0) {
		return c.json({ mode: 'delete' as const, fromType: body.fromType, count: 0 }, 200)
	}

	const deletedIds = toDelete.map(({ id }) => id)

	await db.transaction(async (tx) => {
		// Clean up polymorphic subscription + read_state rows before the
		// objects vanish — there is no FK because (entity_type, entity_id)
		// is polymorphic, so cascade can't do this for us.
		await tx
			.delete(subscriptions)
			.where(
				and(eq(subscriptions.entityType, 'object'), inArray(subscriptions.entityId, deletedIds)),
			)
		await tx
			.delete(readState)
			.where(and(eq(readState.entityType, 'object'), inArray(readState.entityId, deletedIds)))

		await tx
			.delete(objects)
			.where(and(eq(objects.workspaceId, workspaceId), eq(objects.type, body.fromType)))

		await recordEvents(
			tx,
			toDelete.map(({ id: objectId }) => ({
				workspaceId,
				actorId,
				action: 'deleted' as const,
				entityType: body.fromType,
				entityId: objectId,
				data: { reason: 'extension_removed' },
			})),
		)
	})

	return c.json({ mode: 'delete' as const, fromType: body.fromType, count: toDelete.length }, 200)
})

/**
 * A record a bulk write leaves alone unless the caller lifts protection: erased on request, or
 * carrying a hold, park, do-not-contact or needs-review marker with a value. Same test the
 * PostHog sign-up sync uses for the markers.
 */
function isBulkProtected(status: string, metadata: Record<string, unknown>): boolean {
	if ((BULK_PROTECTED_STATUSES as readonly string[]).includes(status)) return true
	return BULK_PROTECTED_MARKERS.some((key) => {
		const v = metadata[key]
		return v !== undefined && v !== null && v !== false && v !== ''
	})
}

// POST /bulk-update - Update many objects in one call with per-id partial failure
const bulkUpdateObjectsRoute = createRoute({
	method: 'post',
	path: '/bulk-update',
	'x-viewer-policy': 'writer',
	tags: ['Objects'],
	summary: 'Bulk update objects',
	request: {
		headers: workspaceIdHeader,
		body: {
			content: {
				'application/json': {
					schema: bulkUpdateObjectsSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: bulkUpdateObjectsResponseSchema } },
			description: 'Bulk update completed (per-id results, including failures)',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
	},
})

app.openapi(bulkUpdateObjectsRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const {
		ids,
		patch: patchIn,
		dry_run: dryRun,
		skip,
		add_edges: addEdges,
		flow_id: flowId,
	} = c.req.valid('json')
	const patch = patchIn ?? {}
	// Protection is on by default for an agent, which may run unattended over a long list. A person
	// (the board drag, for one) moves a card they chose, so it is off unless the call asks for it.
	const protectMarked =
		skip?.include_protected === undefined ? c.get('actorType') === 'agent' : !skip.include_protected
	const hasPatch = Object.values(patch).some((v) => v !== undefined)

	await assertInWorkspace(db, workspaceId, { actors: [patch.driver] })

	// Edge targets and the flow must be objects of this workspace (a flow is an object of type 'loop').
	// Checked once for the whole call: a bad target is a request error, not a per-id failure.
	const targetIds = [
		...new Set([...(addEdges ?? []).map((e) => e.target_id), ...(flowId ? [flowId] : [])]),
	]
	if (targetIds.length > 0) {
		const found = await db
			.select({ id: objects.id, type: objects.type })
			.from(objects)
			.where(and(inArray(objects.id, targetIds), eq(objects.workspaceId, workspaceId)))
		const typeById = new Map(found.map((r) => [r.id, r.type]))
		const missing = targetIds.find((t) => !typeById.has(t))
		if (missing) {
			return c.json(createApiError('BAD_REQUEST', `Edge target or flow not found: ${missing}`), 400)
		}
		if (flowId && typeById.get(flowId) !== 'loop') {
			return c.json(createApiError('BAD_REQUEST', `flow_id is not a flow: ${flowId}`), 400)
		}
	}

	// Dedup so duplicates in the request don't double-write or double-report.
	const uniqueIds = Array.from(new Set(ids))

	// A type may list the types it can link to (same rule as POST /api/relationships). Checked once
	// for the whole call, before anything is written: a refused link is a request error.
	if (addEdges && addEdges.length > 0) {
		const linkRefusals = await checkLinksAgainstTypeRules(
			db,
			workspaceId,
			uniqueIds.flatMap((id) =>
				addEdges.map((e) =>
					e.direction === 'in'
						? { type: e.type, sourceId: e.target_id, targetId: id }
						: { type: e.type, sourceId: id, targetId: e.target_id },
				),
			),
		)
		if (linkRefusals.length > 0) {
			reportTypeRuleRefusals(linkRefusals, {
				workspaceId,
				actorId,
				actorType: c.get('actorType'),
				header: (name) => c.req.header(name),
			})
			return c.json(typeRuleRefusalBody(linkRefusals), 400)
		}
	}

	// Scope the fetch to the header workspace — ids that don't belong here
	// collapse into "Object not found" without revealing whether they exist
	// elsewhere. authMiddleware has already verified the caller is a member
	// of this workspace, so no inline membership check is needed.
	const existingRows = await db
		.select()
		.from(objects)
		.where(and(inArray(objects.id, uniqueIds), eq(objects.workspaceId, workspaceId)))
	const existingById = new Map(existingRows.map((row) => [row.id, row]))

	// One locked item refuses the whole call, with nothing written and nothing stored for approval.
	// A call that only adds links (edges, a flow) changes no item field, so it stays open.
	if (hasPatch) {
		const lock = await guardEditMany(db, {
			ids: existingRows.map((row) => row.id),
			caller: { actorId, actorType: c.get('actorType'), workspaceId },
			operation: 'bulk_update',
			payload: objectGuardPayload(patch),
		})
		if (lock.refusal) return c.json(lock.refusal.body as never, lock.refusal.status as never)
	}

	let workspaceSettings: WorkspaceSettings | undefined
	if ((patch.status !== undefined || patch.metadata !== undefined) && existingRows.length > 0) {
		const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1)
		workspaceSettings = ws?.settings as WorkspaceSettings | undefined
	}

	type ResultEntry = { id: string; ok: boolean; error?: string }
	type Plan = {
		id: string
		previous: (typeof existingRows)[number]
		/** Null when the call only adds edges: the row itself is not written. */
		updateData: Partial<typeof objects.$inferInsert> | null
		action: 'updated' | 'status_changed'
		resultEntry: ResultEntry
	}
	const plans: Plan[] = []
	const results: ResultEntry[] = []
	const skipped: string[] = []
	const now = new Date()

	for (const id of uniqueIds) {
		const existing = existingById.get(id)
		if (!existing) {
			results.push({ id, ok: false, error: 'Object not found' })
			continue
		}

		const meta = (existing.metadata ?? {}) as Record<string, unknown>
		const hit =
			(protectMarked && isBulkProtected(existing.status, meta)) ||
			(skip?.statuses?.includes(existing.status) ?? false) ||
			Object.entries(skip?.metadata_eq ?? {}).some(([k, v]) => String(meta[k] ?? '') === v)
		if (hit) {
			skipped.push(id)
			continue
		}

		// Rehearsal is a person's switch. Checked per id, so the same guard the single update has
		// covers a batch: an agent turns it on or off for no object here, and the rest still apply.
		if (
			c.get('actorType') === 'agent' &&
			patch.metadata !== undefined &&
			rehearsalFlipped(existing.metadata, mergedMetadata(existing.metadata, patch.metadata))
		) {
			results.push({
				id,
				ok: false,
				error: 'Rehearsal is a setting only a person changes. Nothing was written for this item.',
			})
			continue
		}

		if (patch.status !== undefined) {
			const validStatuses = workspaceSettings?.statuses?.[existing.type]
			if (validStatuses && !validStatuses.includes(patch.status)) {
				results.push({
					id,
					ok: false,
					error: `Invalid status '${patch.status}' for type '${existing.type}'`,
				})
				continue
			}
		}

		// Type rules: only the metadata this patch sets (and a move to validated) is checked, row by row, so one broken row
		// does not hold back the others.
		let patchMetadata = patch.metadata as Record<string, unknown> | undefined
		if (patchMetadata !== undefined || patch.status !== undefined) {
			patchMetadata = normalizeLooseEnums({
				type: existing.type,
				settings: workspaceSettings as Record<string, unknown> | undefined,
				metadata: patchMetadata,
			})
			const ruleViolations = checkTypeRules({
				type: existing.type,
				settings: workspaceSettings as Record<string, unknown> | undefined,
				metadata: patchMetadata,
				mode: 'update',
				status: patch.status,
				currentStatus: existing.status,
				currentMetadata: existing.metadata as Record<string, unknown> | null,
			})
			if (ruleViolations.length > 0) {
				reportTypeRuleRefusal(ruleViolations, {
					workspaceId,
					actorId,
					actorType: c.get('actorType'),
					type: existing.type,
					clientSource: c.req.header(CLIENT_SOURCE_HEADER),
				})
				results.push({ id, ok: false, error: typeRuleRefusalLine(ruleViolations) })
				continue
			}
		}

		// The same check as a single update, once per item, before anything is planned. A held or
		// refused item is reported and the rest still apply.
		const writeHold = await holdAgentObjectWrite(db, {
			actorId,
			actorType: c.get('actorType'),
			sessionId: c.get('maskinSessionId'),
			existing,
			via: 'bulk_update',
			patch,
		})
		if (writeHold.held) {
			results.push({ id, ok: false, error: writeHold.message })
			continue
		}

		// A close behind the outcome check goes through the single update, where the check runs.
		if (
			c.get('actorType') === 'agent' &&
			(await requiresOutcomeCheck(db, existing, patch.status))
		) {
			results.push({
				id,
				ok: false,
				error:
					'This job has an approved done-when list, so it only closes after the outcome check. Close it with a single update (update_objects) and the check runs.',
			})
			continue
		}

		// A bet moves to active or live only with a countable success event, read as it will be
		// after this patch so one call can fix the field and move the bet.
		const successEventMessage = successEventRefusal({
			type: existing.type,
			fromStatus: existing.status,
			toStatus: patch.status,
			metadata: { ...(existing.metadata as Record<string, unknown> | null), ...patchMetadata },
		})
		if (successEventMessage) {
			results.push({ id, ok: false, error: successEventMessage })
			continue
		}

		const updateData: Partial<typeof objects.$inferInsert> = { updatedAt: now }
		if (patch.title !== undefined) updateData.title = patch.title
		if (patch.content !== undefined) updateData.content = patch.content
		if (patch.status !== undefined) updateData.status = patch.status
		if (patch.driver !== undefined) updateData.driver = patch.driver
		if (patchMetadata !== undefined) {
			updateData.metadata = existing.metadata
				? { ...(existing.metadata as Record<string, unknown>), ...patchMetadata }
				: patchMetadata
		}

		const resultEntry: ResultEntry = { id, ok: true }
		plans.push({
			id,
			previous: existing,
			updateData: hasPatch ? updateData : null,
			action:
				patch.status !== undefined && patch.status !== existing.status
					? 'status_changed'
					: 'updated',
			resultEntry,
		})
		results.push(resultEntry)
	}

	if (dryRun) {
		const okIds = results.filter((r) => r.ok).map((r) => r.id)
		return c.json(
			{
				results: results.filter((r) => !r.ok),
				skipped,
				dry_run: { matched: okIds.length, sample_ids: okIds.slice(0, 10) },
			},
			200,
		)
	}

	let edgesAdded = 0
	if (plans.length > 0) {
		await db.transaction(async (tx) => {
			for (const plan of plans) {
				if (plan.updateData) {
					// Re-scope the UPDATE to the planned workspace so a row that moved
					// workspaces between the SELECT and here doesn't get touched.
					const [updated] = await tx
						.update(objects)
						.set(plan.updateData)
						.where(and(eq(objects.id, plan.id), eq(objects.workspaceId, plan.previous.workspaceId)))
						.returning()
					// The row was deleted (or moved out of the workspace) between the
					// initial SELECT and this UPDATE — flip the result to a failure and
					// skip the event so we don't log a no-op.
					if (!updated) {
						plan.resultEntry.ok = false
						plan.resultEntry.error = 'Object not found'
						continue
					}
					const changes = computeChanges(
						plan.previous as unknown as Record<string, unknown>,
						updated as unknown as Record<string, unknown>,
						OBJECT_DIFF_FIELDS,
					)
					await recordEvent(tx, {
						workspaceId: plan.previous.workspaceId,
						actorId,
						action: plan.action,
						entityType: plan.previous.type,
						entityId: plan.id,
						data: { changes },
						provenance: { sessionId: c.get('maskinSessionId'), entityKind: 'object' },
					})
					if (plan.action === 'status_changed' && plan.previous.type === 'task') {
						await trackSupportItemResolved(tx, {
							workspaceId: plan.previous.workspaceId,
							actorId,
							taskId: plan.id,
							fromStatus: plan.previous.status,
							toStatus: updated.status,
							resolvedAt: updated.updatedAt ?? now,
						})
						await trackAgentOnboardingDone(tx, {
							workspaceId: plan.previous.workspaceId,
							actorId,
							task: { id: plan.id, metadata: updated.metadata },
							fromStatus: plan.previous.status,
							toStatus: updated.status,
						})
					}
				}

				// Edges and flow membership. Idempotent on (source, target, type), like POST /api/relationships:
				// an existing edge is left alone and fires no event.
				const wanted = [
					...(addEdges ?? []).map((e) =>
						e.direction === 'in'
							? { type: e.type, sourceId: e.target_id, targetId: plan.id }
							: { type: e.type, sourceId: plan.id, targetId: e.target_id },
					),
					...(flowId ? [{ type: 'in_loop', sourceId: flowId, targetId: plan.id }] : []),
				].filter((e) => e.sourceId !== e.targetId)
				for (const edge of wanted) {
					const [created] = await tx
						.insert(relationships)
						.values({
							sourceType: 'object',
							sourceId: edge.sourceId,
							targetType: 'object',
							targetId: edge.targetId,
							type: edge.type,
							createdBy: actorId,
						})
						.onConflictDoNothing(openLinkConflictTarget)
						.returning()
					if (!created) continue
					edgesAdded += 1
					await recordEvent(tx, {
						workspaceId: plan.previous.workspaceId,
						actorId,
						action: 'created',
						entityType: 'relationship',
						entityId: created.id,
						data: created,
					})
				}
			}
		})
	}

	const okCount = results.filter((r) => r.ok).length
	logger.info('bulk-update objects', {
		actorId,
		requested: ids.length,
		deduped: uniqueIds.length,
		updated: okCount,
		failed: uniqueIds.length - okCount,
	})

	return c.json(
		{
			results,
			...(skipped.length > 0 ? { skipped } : {}),
			...(addEdges || flowId ? { edges_added: edgesAdded } : {}),
		},
		200,
	)
})

app.openapi(deleteObjectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')

	const [existing] = await db.select().from(objects).where(eq(objects.id, id)).limit(1)

	if (!existing || !(await isWorkspaceWriter(db, actorId, existing.workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)
	}

	// A locked item, or a locked flow, is deleted by a person. Nothing is stored for approval.
	const lock = await guardEdit(db, {
		kind: 'object',
		id,
		caller: { actorId, actorType: c.get('actorType'), workspaceId: existing.workspaceId },
		operation: 'delete',
		entity: {
			workspaceId: existing.workspaceId,
			metadata: existing.metadata,
			objectType: existing.type,
		},
	})
	if (lock.refusal) return c.json(lock.refusal.body as never, lock.refusal.status as never)

	// An agent's delete is checked against its rung before anything is removed.
	const writeHold = await holdAgentObjectWrite(db, {
		actorId,
		actorType: c.get('actorType'),
		sessionId: c.get('maskinSessionId'),
		existing,
		via: 'delete',
	})
	if (writeHold.held) {
		return writeHold.outcome === 'refused'
			? c.json(createApiError('FORBIDDEN', writeHold.message, undefined, writeHold.hint), 403)
			: c.json(createApiError('CONFLICT', writeHold.message, undefined, writeHold.hint), 409)
	}

	// The flow object of an installed marketplace flow is referenced by its install row
	// (installed_loops.object_id, no cascade). Refuse plainly instead of letting the delete
	// fail on the foreign key with a server error. Uninstalling removes the row and the object.
	const [install] = await db
		.select({ id: installedLoops.id })
		.from(installedLoops)
		.where(eq(installedLoops.objectId, id))
		.limit(1)
	if (install) {
		return c.json(
			createApiError(
				'CONFLICT',
				'This is the flow object of an installed marketplace flow, so it cannot be deleted directly. Uninstall the flow from the Marketplace instead.',
			),
			409,
		)
	}

	let removedMemberObjectIds: string[] = []
	await db.transaction(async (tx) => {
		// A flow is an object of type 'loop'. Capture its in_loop edges for the trash and
		// remove them here, so a restore can put them back and a direct object delete no
		// longer leaves orphaned membership edges behind.
		const loopMembership =
			existing.type === 'loop'
				? await tx
						.select()
						.from(relationships)
						.where(
							and(openLinks, eq(relationships.sourceId, id), eq(relationships.type, 'in_loop')),
						)
				: []
		removedMemberObjectIds = loopMembership.map((edge) => edge.targetId)

		await moveToTrash(tx, {
			workspaceId: existing.workspaceId,
			kind: 'object',
			entityId: id,
			row: existing,
			extra: loopMembership.length > 0 ? { loop_membership: loopMembership } : null,
			deletedBy: actorId,
		})

		// Polymorphic subscription + read_state + star_state rows aren't FK'd to
		// objects, so drop them explicitly to avoid orphans pointing at a freed
		// entity_id.
		await tx
			.delete(subscriptions)
			.where(and(eq(subscriptions.entityType, 'object'), eq(subscriptions.entityId, id)))
		await tx
			.delete(readState)
			.where(and(eq(readState.entityType, 'object'), eq(readState.entityId, id)))
		await tx
			.delete(starState)
			.where(and(eq(starState.entityType, 'object'), eq(starState.entityId, id)))

		if (loopMembership.length > 0) {
			await tx
				.delete(relationships)
				.where(and(eq(relationships.sourceId, id), eq(relationships.type, 'in_loop')))
			// Every entity mutation gets an audit row. The old delete_loop removed each edge
			// through DELETE /api/relationships, which logged one per edge; keep that trail.
			await recordEvents(
				tx,
				loopMembership.map((edge) => ({
					workspaceId: existing.workspaceId,
					actorId,
					action: 'deleted' as const,
					entityType: 'relationship',
					entityId: edge.id,
					data: edge,
				})),
			)
		}

		await tx.delete(objects).where(eq(objects.id, id))

		await recordEvent(tx, {
			workspaceId: existing.workspaceId,
			actorId,
			action: 'deleted',
			entityType: existing.type,
			entityId: id,
			data: existing,
			provenance: { sessionId: c.get('maskinSessionId'), entityKind: 'object' },
		})
	})

	return c.json(
		{
			deleted: true as const,
			...(existing.type === 'loop' ? { removed_member_object_ids: removedMemberObjectIds } : {}),
		},
		200,
	)
})

// ── POST/DELETE /{id}/star — server-persisted per-actor star toggle ──────
//
// Cross-device sync for D5 of the Objects v4 polish bet. Toggle is idempotent
// on both sides (repeat POST = still starred, repeat DELETE = still not), no
// request body, actor derived from the API-key middleware. Both writes emit
// an events row tagged `mutation_type: 'star'` — this is the signal the D5
// Won criterion (PostHog cross-device check) reads. Do not drop the tag.
//
// Cross-workspace guard: the lookup is scoped to the caller's `X-Workspace-Id`
// header, so an object in another workspace answers 404 exactly like one that
// does not exist. A 403 here would confirm that a foreign id exists.

const toggleStarResponseSchema = z.object({
	is_starred_by_me: z.boolean(),
	starred_at: z.string().nullable(),
})

const starObjectRoute = createRoute({
	method: 'post',
	path: '/{id}/star',
	tags: ['Objects'],
	summary: 'Star an object as the current actor (idempotent)',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: toggleStarResponseSchema } },
			description: 'Object is starred (was or is now)',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found, or not in the caller’s workspace',
		},
	},
})

const unstarObjectRoute = createRoute({
	method: 'delete',
	path: '/{id}/star',
	tags: ['Objects'],
	summary: 'Unstar an object as the current actor (idempotent)',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: toggleStarResponseSchema } },
			description: 'Object is not starred (was or is now)',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Object not found, or not in the caller’s workspace',
		},
	},
})

app.openapi(starObjectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	const [object] = await db
		.select()
		.from(objects)
		.where(and(eq(objects.id, id), eq(objects.workspaceId, workspaceId)))
		.limit(1)
	if (!object) return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)

	const result = await starObject(db, {
		workspaceId: object.workspaceId,
		actorId,
		objectId: id,
		objectType: object.type,
	})

	return c.json(
		{ is_starred_by_me: result.isStarredByMe, starred_at: result.starredAt.toISOString() },
		200,
	)
})

app.openapi(unstarObjectRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	const [object] = await db
		.select()
		.from(objects)
		.where(and(eq(objects.id, id), eq(objects.workspaceId, workspaceId)))
		.limit(1)
	if (!object) return c.json(createApiError('NOT_FOUND', 'Object not found'), 404)

	const result = await unstarObject(db, {
		workspaceId: object.workspaceId,
		actorId,
		objectId: id,
		objectType: object.type,
	})

	return c.json({ is_starred_by_me: result.isStarredByMe, starred_at: null }, 200)
})

export default app
