import type {
	AgentState,
	DesignMark,
	WebhookConfig as ExtensionWebhookConfig,
	FileAnnotation,
	FileCommentAttachmentsInput,
	HeldSendCancelReason,
	HeldSendStatus,
	MandateAudience,
	MandateInitiator,
	MandateSource,
	MandateTier,
	McpConfig,
	SessionResult,
	ToolGrants,
} from '@maskin/shared'
import { sql } from 'drizzle-orm'
import {
	type AnyPgColumn,
	bigint,
	bigserial,
	boolean,
	check,
	date,
	doublePrecision,
	index,
	integer,
	jsonb,
	numeric,
	pgTable,
	primaryKey,
	smallint,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
	vector,
} from 'drizzle-orm/pg-core'

// ── Actors ──────────────────────────────────────────────────────────────────

export const actors = pgTable('actors', {
	id: uuid('id').defaultRandom().primaryKey(),
	type: text('type').notNull(),
	name: text('name').notNull(),
	email: text('email').unique(),
	// Legacy plaintext column. Nullable and no longer written (migration 0112); keys live
	// hashed in api_keys. Emptied and dropped by the contract step.
	apiKey: text('api_key').unique(),
	passwordHash: text('password_hash'),
	description: text('description'),
	systemPrompt: text('system_prompt'),
	tools: jsonb('tools'),
	memory: jsonb('memory'),
	llmProvider: text('llm_provider'),
	llmConfig: jsonb('llm_config'),
	isSystem: boolean('is_system').notNull().default(false),
	agentState: text('agent_state').notNull().default('idle').$type<AgentState>(),
	agentStateUpdatedAt: timestamp('agent_state_updated_at', { withTimezone: true }),
	// Per-row marker keys for managed-loop installs. Nullable everywhere;
	// install-provisioned rows carry { installed_loop_id, source_item_id }
	// so the T5 version-push cron can find them. See marketplaceLoops comment.
	metadata: jsonb('metadata'),
	// The workspace this human prefers to land in. Nullable: NULL means "no
	// preference". Only ever set for the actor itself, and only to a workspace it
	// is a member of (enforced in PATCH /api/actors/:id). A stale value (membership
	// removed later) is harmless: readers match it against the actor's current
	// memberships. SET NULL when the workspace itself is deleted.
	// biome-ignore lint/suspicious/noExplicitAny: workspaces is declared below this table
	defaultWorkspaceId: uuid('default_workspace_id').references((): any => workspaces.id, {
		onDelete: 'set null',
	}),
	// biome-ignore lint/suspicious/noExplicitAny: self-referential FK requires type escape
	createdBy: uuid('created_by').references((): any => actors.id),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
})

// ── Workspaces ──────────────────────────────────────────────────────────────

export const workspaces = pgTable(
	'workspaces',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		name: text('name').notNull(),
		settings: jsonb('settings').notNull().default({}),
		onboardingEnabled: boolean('onboarding_enabled').notNull().default(true),
		// Admin-only entitlement: workspaces default to the Maskin-provided LLM plan
		// (trial → pro/team). Only workspaces explicitly flagged here may use
		// BYO LLM credentials (Claude OAuth, custom_llm, llm_keys). See PR #970.
		enterpriseGranted: boolean('enterprise_granted').notNull().default(false),
		// Single accountable human payer for this workspace's plan. Distinct from
		// workspaceMembers.role='owner' (access control; many allowed per
		// workspace). Must always reference a CURRENT member of this workspace —
		// enforced at the app layer, not a DB constraint. Only ever mutated via
		// POST /api/workspaces/:id/transfer-ownership. Gates the per-actor
		// workspace-ownership cap (see apps/dev/src/lib/workspace-capacity.ts).
		billingOwnerId: uuid('billing_owner_id').references(() => actors.id),
		createdBy: uuid('created_by').references(() => actors.id),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [index('workspaces_billing_owner_idx').on(t.billingOwnerId)],
)

// ── Workspace Members ───────────────────────────────────────────────────────

export const workspaceMembers = pgTable(
	'workspace_members',
	{
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id)
			.notNull(),
		role: text('role').notNull(),
		joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.workspaceId, t.actorId] })],
)

// ── Workspace Invitations ──────────────────────────────────────────────────
// Email-based invites into a workspace. The admin flow inserts a pending row
// and dispatches an email carrying an opaque token; the invitee redeems the
// token to attach (existing actor) or sign up + attach (new actor). Only the
// SHA-256 of the token lives here — the raw string only ever appears in the
// email URL and the accept-request path parameter. See bet
// 6fe44b48-3939-4c29-80cf-533b4976601c for the shape.

export const workspaceInvitations = pgTable(
	'workspace_invitations',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		// Case-preserving on storage so the members list can render the email
		// exactly as the admin typed it; case-insensitive uniqueness for the
		// pending-per-workspace-per-email guard is enforced by the partial
		// unique index on `lower(email)` below.
		email: text('email').notNull(),
		// 'member' | 'viewer'. Owner is deliberately excluded from the invite
		// flow — ownership is transferred via POST /api/workspaces/:id/transfer-ownership.
		role: text('role').notNull(),
		// SHA-256 (hex) of the opaque token from the invite URL. Defense in
		// depth against DB dumps and query-log leaks: a leaked hash cannot be
		// redeemed. Never store the raw token.
		tokenHash: text('token_hash').notNull(),
		invitedByActorId: uuid('invited_by_actor_id')
			.notNull()
			.references(() => actors.id, { onDelete: 'restrict' }),
		// 'pending' | 'accepted' | 'revoked' | 'expired'
		status: text('status').notNull().default('pending'),
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		acceptedAt: timestamp('accepted_at', { withTimezone: true }),
		acceptedByActorId: uuid('accepted_by_actor_id').references(() => actors.id, {
			onDelete: 'set null',
		}),
		revokedAt: timestamp('revoked_at', { withTimezone: true }),
		revokedByActorId: uuid('revoked_by_actor_id').references(() => actors.id, {
			onDelete: 'set null',
		}),
		// Free-form audit context, e.g. { email_mismatch: true } when an
		// invitee accepted from a signed-in actor whose email differs from
		// the invite email.
		metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		// Token lookup on POST /api/invites/:token/accept.
		index('workspace_invitations_token_hash_idx').on(t.tokenHash),
		// "Does this workspace already have a pending invite for ada@example.com?"
		// Case-insensitive via a functional index on lower(email); scoped to
		// pending so a revoked/expired row does not block a re-invite.
		uniqueIndex('workspace_invitations_pending_ws_email_uniq')
			.on(t.workspaceId, sql`lower(${t.email})`)
			.where(sql`status = 'pending'`),
		// Drives GET /api/invites?workspaceId=… (members-list pending row shape).
		index('workspace_invitations_workspace_status_idx').on(t.workspaceId, t.status),
	],
)

export type WorkspaceInvitation = typeof workspaceInvitations.$inferSelect
export type NewWorkspaceInvitation = typeof workspaceInvitations.$inferInsert

// ── MCP OAuth ───────────────────────────────────────────────────────────────
// Claude connector sign-in. Tokens and codes live here as SHA-256 hex only: a raw
// mat_ / mrt_ value or authorization code is never written to any column or event.

export const oauthGrants = pgTable(
	'oauth_grants',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		actorId: uuid('actor_id')
			.notNull()
			.references(() => actors.id, { onDelete: 'cascade' }),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		// The client's metadata URL, exactly as presented at consent.
		clientId: text('client_id').notNull(),
		// Snapshot at consent time, for the grants list.
		clientName: text('client_name').notNull(),
		scope: text('scope').notNull().default('mcp'),
		// Canonical MCP URL the grant was issued for.
		resource: text('resource').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		// Written at most once per 5 minutes per grant.
		lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
		revokedAt: timestamp('revoked_at', { withTimezone: true }),
		revokedByActorId: uuid('revoked_by_actor_id').references(() => actors.id, {
			onDelete: 'set null',
		}),
		// user | member_removed | code_reuse | refresh_reuse | pkce_failure | admin
		revokeReason: text('revoke_reason'),
	},
	(t) => [
		// One live grant per person, workspace and client. A second approval revokes the
		// old grant in the same transaction; this index is the backstop.
		uniqueIndex('oauth_grants_live_uniq')
			.on(t.actorId, t.workspaceId, t.clientId)
			.where(sql`${t.revokedAt} IS NULL`),
		index('oauth_grants_workspace_live_idx').on(t.workspaceId).where(sql`${t.revokedAt} IS NULL`),
	],
)

export const oauthAuthorizationCodes = pgTable(
	'oauth_authorization_codes',
	{
		// SHA-256 hex of the code.
		codeHash: text('code_hash').primaryKey(),
		grantId: uuid('grant_id')
			.notNull()
			.references(() => oauthGrants.id, { onDelete: 'cascade' }),
		// The exact string from the authorize request.
		redirectUri: text('redirect_uri').notNull(),
		// S256 only, so there is no method column.
		codeChallenge: text('code_challenge').notNull(),
		resource: text('resource').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		// created_at + 60 s
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		consumedAt: timestamp('consumed_at', { withTimezone: true }),
	},
	(t) => [
		index('oauth_authorization_codes_grant_idx').on(t.grantId),
		index('oauth_authorization_codes_expires_at_idx').on(t.expiresAt),
	],
)

export const oauthTokens = pgTable(
	'oauth_tokens',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		grantId: uuid('grant_id')
			.notNull()
			.references(() => oauthGrants.id, { onDelete: 'cascade' }),
		// 'access' | 'refresh'
		kind: text('kind').notNull(),
		// SHA-256 hex of the raw token.
		tokenHash: text('token_hash').notNull().unique(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		// access: +1 h. refresh: +30 d, set again on each rotation.
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		revokedAt: timestamp('revoked_at', { withTimezone: true }),
		// Refresh only: set when rotated. A second presentation is reuse.
		usedAt: timestamp('used_at', { withTimezone: true }),
		replacedBy: uuid('replaced_by').references((): AnyPgColumn => oauthTokens.id, {
			onDelete: 'set null',
		}),
	},
	(t) => [
		check('oauth_tokens_kind_check', sql`${t.kind} in ('access', 'refresh')`),
		index('oauth_tokens_grant_idx').on(t.grantId),
		index('oauth_tokens_expires_at_idx').on(t.expiresAt),
	],
)

export type OauthGrant = typeof oauthGrants.$inferSelect
export type NewOauthGrant = typeof oauthGrants.$inferInsert
export type OauthAuthorizationCode = typeof oauthAuthorizationCodes.$inferSelect
export type NewOauthAuthorizationCode = typeof oauthAuthorizationCodes.$inferInsert
export type OauthToken = typeof oauthTokens.$inferSelect
export type NewOauthToken = typeof oauthTokens.$inferInsert

// ── Objects ─────────────────────────────────────────────────────────────────

export const objects = pgTable(
	'objects',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		type: text('type').notNull(),
		title: text('title'),
		content: text('content'),
		status: text('status').notNull(),
		metadata: jsonb('metadata'),
		driver: uuid('driver').references(() => actors.id),
		activeSessionId: uuid('active_session_id'),
		createdBy: uuid('created_by')
			.references(() => actors.id)
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [
		index('objects_ws_type_status_idx').on(t.workspaceId, t.type, t.status),
		// Range-scan path for list_objects(updated_before/updated_after) — the
		// watchdog's stalled-work query. Built CONCURRENTLY in migration 0043.
		index('objects_ws_updated_at_idx').on(t.workspaceId, t.updatedAt),
		// Serves list_objects sort=updatedAt, which orders and seeks on the UTC
		// millisecond-truncated value. Built CONCURRENTLY in migration 0088.
		index('objects_ws_updated_at_ms_idx').on(
			t.workspaceId,
			sql`date_trunc('milliseconds', ${t.updatedAt} AT TIME ZONE 'UTC')`,
		),
		// Session teardown clears objects by active_session_id. Built CONCURRENTLY
		// in migration 0083.
		index('objects_active_session_idx')
			.on(t.activeSessionId)
			.where(sql`${t.activeSessionId} IS NOT NULL`),
		// Workspace id + trigram indexes for the object word filter in the search (services/search.ts,
		// the objects source). Extensions are from migrations 0122 and 0123; these are 0129 and 0130,
		// built CONCURRENTLY.
		index('objects_ws_title_trgm_idx').using('gin', t.workspaceId, t.title.op('gin_trgm_ops')),
		index('objects_ws_content_trgm_idx').using('gin', t.workspaceId, t.content.op('gin_trgm_ops')),
		// Plain trigram indexes (migrations 0146 and 0147, CONCURRENTLY) for the object list/search
		// `q` filter in routes/objects.ts. The workspace-keyed pair above is not picked by the planner
		// for that query; these are. See 0146 for the EXPLAIN evidence.
		index('objects_title_trgm_idx').using('gin', t.title.op('gin_trgm_ops')),
		index('objects_content_trgm_idx').using('gin', t.content.op('gin_trgm_ops')),
	],
)

// ── Relationships ───────────────────────────────────────────────────────────

export const relationships = pgTable(
	'relationships',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		sourceType: text('source_type').notNull(),
		sourceId: uuid('source_id').notNull(),
		targetType: text('target_type').notNull(),
		targetId: uuid('target_id').notNull(),
		type: text('type').notNull(),
		// S2 · edge-level context the writer hook persists at CREATE time.
		// Currently the spawning `messageId` on a `conversation → session`
		// `spawned` edge (surfaces the deep-link into a chat at the exact
		// message). Nullable and jsonb so future edge types can add their own
		// shape without another migration. Added in migration 0074.
		metadata: jsonb('metadata'),
		createdBy: uuid('created_by')
			.references(() => actors.id)
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
		// End date. NULL = open link (every existing row). Closing a link sets it and deletes
		// nothing; default reads hide closed links (see apps/dev/src/lib/relationship-links.ts).
		endedAt: timestamp('ended_at', { withTimezone: true }),
		// The workspace both ends belong to (migrations 0209 to 0212). NOT NULL in the database and
		// filled by a trigger from the ends when a writer leaves it out, so it is optional on insert
		// here and writers need not change. The trigger refuses a link whose ends are in another
		// workspace. No foreign key: edges have none by design. The runtime login's row policy keys
		// on it.
		workspaceId: uuid('workspace_id'),
	},
	(t) => [
		// Open links are unique per (source, target, type); a closed link frees the slot so the
		// same link can be added again. Built CONCURRENTLY in migration 0203.
		uniqueIndex('relationships_open_src_tgt_type_uniq')
			.on(t.sourceId, t.targetId, t.type)
			.where(sql`${t.endedAt} IS NULL`),
		// Target-side edge lookups (graph, relationships list, spawned-session lookup); the unique
		// above leads with source_id. Built CONCURRENTLY in migration 0143.
		index('relationships_target_type_idx').on(t.targetId, t.type),
		// Row policy and workspace deletion. Built CONCURRENTLY in migration 0210.
		index('relationships_workspace_idx').on(t.workspaceId),
		// S2 · widened to admit `conversation` and `session` endpoint kinds so
		// the writer hook can persist automatic provenance edges
		// (conversation→session `spawned`, session→object|file `produced_by`).
		// Applied via migration 0074.
		check(
			'relationships_source_target_type_kind',
			sql`${t.sourceType} IN ('object', 'file', 'conversation', 'session') AND ${t.targetType} IN ('object', 'file', 'conversation', 'session')`,
		),
	],
)

// ── Events ──────────────────────────────────────────────────────────────────

export const events = pgTable(
	'events',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		// No foreign key to actors: history outlives the actor. Deleting an agent keeps its rows
		// (migration 0207). The table is append-only by trigger, so rows are never edited or deleted.
		actorId: uuid('actor_id').notNull(),
		action: text('action').notNull(),
		entityType: text('entity_type').notNull(),
		entityId: uuid('entity_id').notNull(),
		data: jsonb('data'),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [
		index('events_ws_created_at_idx').on(t.workspaceId, t.createdAt),
		index('events_ws_entity_id_idx').on(t.workspaceId, t.entityId, t.id),
		// Session self-heal's "does this session already have its completion event?" probe,
		// answered from the index alone. Built CONCURRENTLY in migration 0114.
		index('events_session_entity_action_idx')
			.on(t.entityId, t.action, t.workspaceId)
			.where(sql`${t.entityType} = 'session'`),
		// The agent page's Objects tab: which objects an actor changed. Partial, so it holds only
		// updates and status changes. Built CONCURRENTLY in migration 0139.
		index('events_actor_changed_idx')
			.on(t.actorId, t.entityId)
			.where(sql`${t.action} IN ('updated', 'status_changed')`),
		// For You unread feed: comments only. Built CONCURRENTLY in migration 0084.
		index('events_ws_entity_commented_idx')
			.on(t.workspaceId, t.entityId, t.id)
			.where(sql`${t.action} = 'commented'`),
		// "Which comments mention this actor?", behind the unread feed (GET /api/subscriptions/unread)
		// and the For You decision cards. Without it both read every comment in the workspace to
		// find a few (144 ms and 500 ms on production data; 3 ms and 41 ms with it). Holds only
		// comment rows. Built CONCURRENTLY in migration 0142.
		index('events_commented_mentions_idx')
			.using('gin', sql`(${t.data} -> 'mentions')`)
			.where(sql`${t.action} = 'commented'`),
		// The daily-budget summary scheduler's "already posted for this day?" check, once per
		// workspace per tick (services/daily-budget-events.ts). Holds one entry per workspace per
		// day. Built CONCURRENTLY in migration 0143.
		index('events_daily_budget_summary_day_idx')
			.on(t.workspaceId, sql`(${t.data} ->> 'day')`)
			.where(sql`${t.action} = 'daily_budget_summary'`),
		// The newest approved, delivered or auto_sent event of one object, behind the draft cards on
		// For You (lib/object-delivery.ts). Partial, so it holds only those three actions. Built
		// CONCURRENTLY in migration 0170.
		index('events_approval_lookup_idx')
			.on(t.workspaceId, t.entityId, t.id)
			.where(sql`${t.action} IN ('approved', 'delivered', 'auto_sent')`),
		// "Was this notification card already sent?" before a card is written (self-start limits,
		// run-death alerts, daily-budget cards). Built CONCURRENTLY in migration 0174.
		index('events_notification_dedupe_idx')
			.on(
				t.workspaceId,
				sql`(${t.data} -> 'metadata' ->> 'source')`,
				sql`(${t.data} -> 'metadata' ->> 'dedupe_key')`,
			)
			.where(sql`${t.entityType} = 'notification' AND ${t.action} = 'created'`),
		// Comment edits and answer reasons are new rows that point at the comment (history is
		// append-only). Folding them back in looks them up by object. Built CONCURRENTLY in
		// migration 0208.
		index('events_comment_amendments_idx')
			.on(t.entityId, t.id)
			.where(sql`${t.action} IN ('comment_edited', 'comment_answer_reason')`),
	],
)

// ── Integrations ───────────────────────────────────────────────────────────

/**
 * The complete status vocabulary for an `integrations` row. Applied to the
 * column via `$type<>()` below so a reader that filters on a literal outside
 * this union is a compile error rather than a query that silently matches
 * nothing — the failure mode that shipped a permanently-hidden LinkedIn
 * billing line (a reader filtering `'connected'`, a writer writing `'active'`).
 *
 * `active` is the only value that means "credentials are live and usable";
 * every reader fetching usable credentials must filter on
 * `INTEGRATION_STATUS_ACTIVE` rather than re-spelling the literal.
 */
export type IntegrationStatus =
	| 'active'
	| 'pending'
	| 'revoked'
	| 'error'
	| 'awaiting_secret'
	/**
	 * Written only by `buildIntegrationInsert` (loop provisioning): a row
	 * installed from a snapshot, which by construction carries no credentials
	 * and needs the user to re-run OAuth. Matches no credential reader, which
	 * is the intent — it must never be mistaken for a live connection.
	 */
	| 'inactive'
	/**
	 * Keychain chat capture (see credentials.source = 'chat_capture'): vaulted and
	 * readable through getCredential during the undo window, before the sweeper
	 * flips it to 'active'. Written by the capture endpoint (a later Keychain PR).
	 */
	| 'pending_undo'
	/** Keychain undo: the row survives for FK integrity and audit; credentials and dek_ciphertext are zeroised. */
	| 'undone'

/** The one status meaning "connected and usable". See `IntegrationStatus`. */
export const INTEGRATION_STATUS_ACTIVE = 'active' satisfies IntegrationStatus

export type IntegrationProviderMode =
	| 'registered'
	| 'byo_apikey'
	| 'byo_login'
	| 'byo_oauth'
	/** A workspace's own sign-in app (id in config, secret in credentials). Settings, not an integration: no agent access. */
	| 'oauth_app'

export type IntegrationSource = 'admin_ui' | 'chat_capture' | 'oauth_callback' | 'registry_install'

/**
 * What an agent may do with an integration. 'none' is an explicit no that beats a read default.
 * 'draft' prepares something a person checks and never sends, books or deletes. 'read_write' is
 * shown as Full. Keychain credentials only ever use 'read_write' (on/off): no row is off.
 */
export type AgentGrantAccess = 'none' | 'read' | 'draft' | 'read_write'

/**
 * What an agent with no grant row gets. 'none' for Keychain credentials, 'read' for everything
 * else unless a person picked 'read_write' (every agent may write) or 'none'.
 */
export type IntegrationDefaultAccess = 'read' | 'draft' | 'read_write' | 'none'

/**
 * The level of one named group of actions (LinkedIn posts, Slack deletes) inside an agent's row.
 * Never 'none': the integration level switches everything off, a group only sets its own tools.
 */
export type AgentGroupLevel = 'read' | 'draft' | 'read_write'

/** Group key (from the code map in apps/dev/src/lib/integrations/tool-groups.ts) to its level. */
export type GroupLevels = Record<string, AgentGroupLevel>

export const integrations = pgTable(
	'integrations',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		provider: text('provider').notNull(),
		status: text('status').$type<IntegrationStatus>().notNull(),
		externalId: text('external_id'),
		// NULL only on an undone row (Keychain undo zeroises it); see migration 0088.
		credentials: text('credentials'),
		config: jsonb('config').notNull().default({}),
		// Per-row marker keys for managed-package installs; nullable everywhere.
		metadata: jsonb('metadata'),
		// Nullable everywhere. Only providers in the actor-scoped allow-list
		// declared in apps/dev/src/lib/integrations/lookup.ts populate this;
		// every other provider keeps actor_id = NULL and stays workspace-scoped.
		actorId: uuid('actor_id').references(() => actors.id),
		// R11-A · Fan-out registration foundation. Populated only for
		// `provider = 'linkedin-unipile'` rows — the value is
		// `unipileClient.getProfile({ identifier: 'me' }).public_identifier`,
		// resolved once at connect-time and used as the account half of the
		// per-identity MCP instance slug `linkedin-{unipile_acc_slug}-{identity_slug}`.
		// Phase 1 rows that predate R11 carry NULL until the next
		// `account.reconnect` webhook or the admin refresh-identities call fills it.
		unipileAccSlug: text('unipile_acc_slug'),
		// Keychain columns. providerMode: 'registered' | 'byo_apikey' | 'byo_login' | 'byo_oauth'.
		providerMode: text('provider_mode')
			.$type<IntegrationProviderMode>()
			.notNull()
			.default('registered'),
		// Required (CHECK) when providerMode != 'registered'; NULL for registered providers.
		displayName: text('display_name'),
		// What an agent with no agent_grants row may do: 'read' (default), 'draft', 'read_write' or 'none'.
		// Keychain credentials are always 'none': explicit grant only. See agent_grants.
		defaultAgentAccess: text('default_agent_access')
			.$type<IntegrationDefaultAccess>()
			.notNull()
			.default('read'),
		// The one agent that owns this integration: checks it, reports on it. NULL until a person
		// picks one on the owner card. Cleared if the agent is deleted (ON DELETE SET NULL).
		ownerActorId: uuid('owner_actor_id').references((): AnyPgColumn => actors.id, {
			onDelete: 'set null',
		}),
		// Group levels for agents with no agent_grants row (see agent_grants.group_levels). NULL: no
		// group is set, every group follows the level.
		defaultGroupLevels: jsonb('default_group_levels').$type<GroupLevels>(),
		// Master-key-wrapped per-credential DEK. NULL = legacy row, decrypted under
		// INTEGRATION_ENCRYPTION_KEY and upgraded to envelope on its next write.
		dekCiphertext: text('dek_ciphertext'),
		source: text('source').$type<IntegrationSource>().notNull().default('admin_ui'),
		originSessionId: uuid('origin_session_id').references((): AnyPgColumn => sessions.id, {
			onDelete: 'set null',
		}),
		undoExpiresAt: timestamp('undo_expires_at', { withTimezone: true }),
		createdBy: uuid('created_by')
			.references(() => actors.id)
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [
		uniqueIndex('integrations_ws_actor_provider_external_uniq')
			.on(t.workspaceId, t.actorId, t.provider, t.externalId)
			.where(sql`${t.externalId} IS NOT NULL`),
		// One per provider for registered and OAuth connections. A bring-your-own API key
		// or login is a named credential, so a workspace may hold several for one provider
		// (0089, 0093).
		uniqueIndex('integrations_ws_actor_provider_null_external_uniq')
			.on(t.workspaceId, t.actorId, t.provider)
			.where(sql`${t.externalId} IS NULL AND ${t.providerMode} NOT IN ('byo_apikey', 'byo_login')`),
		index('integrations_ws_provider_idx').on(t.workspaceId, t.provider),
		index('integrations_ws_mode_idx').on(t.workspaceId, t.providerMode),
		index('integrations_undo_sweeper_idx')
			.on(t.status, t.undoExpiresAt)
			.where(sql`${t.status} = 'pending_undo'`),
		check(
			'integrations_byo_needs_display_name',
			sql`${t.providerMode} = 'registered' OR ${t.displayName} IS NOT NULL`,
		),
		check(
			'integrations_default_agent_access_enum',
			sql`${t.defaultAgentAccess} IN ('read', 'draft', 'read_write', 'none')`,
		),
		check(
			'integrations_source_enum',
			sql`${t.source} IN ('admin_ui', 'chat_capture', 'oauth_callback', 'registry_install')`,
		),
		check(
			'integrations_credentials_null_only_when_undone',
			sql`${t.credentials} IS NOT NULL OR ${t.status} = 'undone'`,
		),
		index('integrations_unipile_acc_slug_idx')
			.on(t.unipileAccSlug)
			.where(sql`${t.unipileAccSlug} IS NOT NULL`),
	],
)
export type Integration = typeof integrations.$inferSelect

/**
 * Which agents may use an integration, and how. One row per (integration, agent);
 * an agent with no row falls back to integrations.default_agent_access. Humans are
 * not subject to grants. Resolution lives in apps/dev/src/lib/integrations/agent-access.ts.
 */
export const agentGrants = pgTable(
	'agent_grants',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		integrationId: uuid('integration_id')
			.references(() => integrations.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		access: text('access').$type<AgentGrantAccess>().notNull(),
		// Optional level per named action group, on providers that have groups (LinkedIn, Gmail,
		// Slack, Resend). A group not listed follows `access`. NULL: none is set. Unknown keys are
		// ignored when read; apps/dev/src/lib/integrations/tool-groups.ts holds the groups.
		groupLevels: jsonb('group_levels').$type<GroupLevels>(),
		createdBy: uuid('created_by').references(() => actors.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique('agent_grants_integration_actor_uniq').on(t.integrationId, t.actorId),
		index('agent_grants_ws_actor_idx').on(t.workspaceId, t.actorId),
		check('agent_grants_access_enum', sql`${t.access} IN ('none', 'read', 'draft', 'read_write')`),
	],
)
export type AgentGrant = typeof agentGrants.$inferSelect

/**
/**
 * The mandate rules: exceptions to the ladder (Read, Ask, Check then do, Do and tell) that the
 * group level of a tool already gives. A row can only tighten a group level, except that a Check
 * then do row on a Draft group is the owner's standing approval. A null agent_id is the whole
 * workspace, a null audience or initiator matches any. Only an owner or admin writes a row; an
 * agent gets a refusal. The system may lower a row, never raise one, and writes source 'system'
 * with its cause. Read on every call, never cached, by apps/dev/src/lib/mandates/rows.ts.
 */
export const mandates = pgTable(
	'mandates',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		// Null is every agent in the workspace.
		agentId: uuid('agent_id').references(() => actors.id, { onDelete: 'cascade' }),
		kind: text('kind').notNull(),
		// Null is every audience.
		audience: text('audience').$type<MandateAudience>(),
		// Null is whoever started the run. A named initiator makes the row apply to that one only.
		initiator: text('initiator').$type<MandateInitiator>(),
		tier: text('tier').$type<MandateTier>().notNull(),
		maxAmount: numeric('max_amount'),
		maxPerDay: integer('max_per_day'),
		// The action types the row covers (create, update, send, delete, ...). Null covers them all.
		actionTypes: text('action_types').array(),
		source: text('source').$type<MandateSource>().notNull(),
		setBy: uuid('set_by').references(() => actors.id, { onDelete: 'set null' }),
		// Why the system lowered a row, when it did.
		cause: text('cause'),
		// The row holds its sends until the next digest (24 hours at most) instead of the 15 minute window.
		holdUntilDigest: boolean('hold_until_digest').notNull().default(false),
		setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('mandates_scope_uniq').on(
			t.workspaceId,
			sql`coalesce(${t.agentId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
			t.kind,
			sql`coalesce(${t.audience}, '')`,
			sql`coalesce(${t.initiator}, '')`,
		),
		index('mandates_workspace_kind_idx').on(t.workspaceId, t.kind),
		check('mandates_tier_enum', sql`${t.tier} IN ('ask', 'check_then_do', 'do_and_tell')`),
		check('mandates_source_enum', sql`${t.source} IN ('starting', 'person', 'earned', 'system')`),
		check(
			'mandates_audience_enum',
			sql`${t.audience} IS NULL OR ${t.audience} IN ('internal', 'existing_thread', 'warm_contact', 'first_contact', 'public')`,
		),
		check(
			'mandates_initiator_enum',
			sql`${t.initiator} IS NULL OR ${t.initiator} IN ('person', 'routine', 'agent', 'unknown')`,
		),
	],
)
export type Mandate = typeof mandates.$inferSelect

/**
 * The one ladder an agent's grants sit on, lowest to highest: Off, Read, Ask, Check then do, Do
 * and tell, Do. The code that reads it lives in apps/dev/src/lib/mandat.
 */
export type CapabilityGrantRung = 'off' | 'read' | 'ask' | 'check_then_do' | 'do_and_tell' | 'do'

/**
 * What one agent may do with one capability (a tool group, named by its row kind), on one ladder.
 * A row with narrows false is the agent's own grant: one per agent and capability, no scope, no
 * caps. A row with narrows true is an exception to it: a scope (audience, initiator), a cap (an
 * amount, a count per day), or every agent when agent_id is null. An exception only asks, checks
 * or does and tells, and only ever tightens. Read on every try and never cached.
 * Two shapes sit beside these: the default row (an own grant with no agent, for agents added
 * later; never read for an agent that exists) and a chat lift (an own-type grant with a chat and an
 * expiry, which holds only in that chat until it expires).
 */
export const capabilityGrants = pgTable(
	'capability_grants',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		// Null is every agent in the workspace, and only an exception may say so.
		agentId: uuid('agent_id').references(() => actors.id, { onDelete: 'cascade' }),
		// The row kind the mandates are keyed on today (email, slack_message, tool:gmail, ...).
		capability: text('capability').notNull(),
		rung: text('rung').$type<CapabilityGrantRung>().notNull(),
		narrows: boolean('narrows').notNull().default(false),
		audience: text('audience').$type<MandateAudience>(),
		initiator: text('initiator').$type<MandateInitiator>(),
		maxAmount: numeric('max_amount'),
		maxPerDay: integer('max_per_day'),
		// The action types the grant covers (create, update, send, delete, ...). Null covers them all.
		actionTypes: text('action_types').array(),
		source: text('source').$type<MandateSource>().notNull(),
		setBy: uuid('set_by').references(() => actors.id, { onDelete: 'set null' }),
		cause: text('cause'),
		// The grant holds its sends until the next digest (24 hours at most) instead of the 15 minute window.
		holdUntilDigest: boolean('hold_until_digest').notNull().default(false),
		setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
		// A chat lift: the grant holds only in this chat and only until it expires. A row with a chat
		// must have an expiry, so a lift is never permanent.
		expiresAt: timestamp('expires_at', { withTimezone: true }),
		conversationId: uuid('conversation_id').references((): AnyPgColumn => conversations.id, {
			onDelete: 'cascade',
		}),
	},
	(t) => [
		uniqueIndex('capability_grants_scope_uniq').on(
			t.workspaceId,
			sql`coalesce(${t.agentId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
			t.capability,
			t.narrows,
			sql`coalesce(${t.audience}, '')`,
			sql`coalesce(${t.initiator}, '')`,
			sql`coalesce(${t.conversationId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
		),
		index('capability_grants_workspace_capability_idx').on(t.workspaceId, t.capability),
		check(
			'capability_grants_rung_enum',
			sql`${t.rung} IN ('off', 'read', 'ask', 'check_then_do', 'do_and_tell', 'do')`,
		),
		check(
			'capability_grants_source_enum',
			sql`${t.source} IN ('starting', 'person', 'earned', 'system')`,
		),
		check(
			'capability_grants_audience_enum',
			sql`${t.audience} IS NULL OR ${t.audience} IN ('internal', 'existing_thread', 'warm_contact', 'first_contact', 'public')`,
		),
		check(
			'capability_grants_initiator_enum',
			sql`${t.initiator} IS NULL OR ${t.initiator} IN ('person', 'routine', 'agent', 'unknown')`,
		),
		check(
			'capability_grants_own_shape',
			sql`${t.narrows} OR (${t.audience} IS NULL AND ${t.initiator} IS NULL AND ${t.maxAmount} IS NULL AND ${t.maxPerDay} IS NULL AND ${t.actionTypes} IS NULL AND (${t.agentId} IS NOT NULL OR (${t.conversationId} IS NULL AND ${t.expiresAt} IS NULL)))`,
		),
		check(
			'capability_grants_lift_expires',
			sql`${t.conversationId} IS NULL OR ${t.expiresAt} IS NOT NULL`,
		),
		check(
			'capability_grants_lift_shape',
			sql`${t.conversationId} IS NULL OR (NOT ${t.narrows} AND ${t.agentId} IS NOT NULL)`,
		),
		// Only a chat lift may expire, so an own grant never lapses and falls back to the old level.
		check(
			'capability_grants_only_lift_expires',
			sql`${t.expiresAt} IS NULL OR ${t.conversationId} IS NOT NULL`,
		),
		check(
			'capability_grants_narrows_rung',
			sql`NOT ${t.narrows} OR ${t.rung} IN ('ask', 'check_then_do', 'do_and_tell')`,
		),
	],
)
export type CapabilityGrant = typeof capabilityGrants.$inferSelect

/**
 * A stop: one agent (or, with a null agent_id, the whole workspace) is stopped by a person. While
 * a row has no resumed_at, the resolver refuses every write, send, spend and delete from the agent
 * through every door, and waiting holds stop. Reads stay. Nothing is deleted: the grants are
 * untouched, so resuming restores the earlier rungs by closing the row. The row is the record of
 * who pressed it and when.
 */
export const accessStops = pgTable(
	'access_stops',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		// Null stops every agent in the workspace.
		agentId: uuid('agent_id').references(() => actors.id, { onDelete: 'cascade' }),
		stoppedBy: uuid('stopped_by').references(() => actors.id, { onDelete: 'set null' }),
		stoppedAt: timestamp('stopped_at', { withTimezone: true }).notNull().defaultNow(),
		resumedBy: uuid('resumed_by').references(() => actors.id, { onDelete: 'set null' }),
		resumedAt: timestamp('resumed_at', { withTimezone: true }),
		// Why it paused, in words a person reads ("Paused after 14 sends"). Null for a person's own press.
		reason: text('reason'),
	},
	(t) => [
		// One live stop per agent (or per workspace): a second press finds the first.
		uniqueIndex('access_stops_live_uniq')
			.on(t.workspaceId, sql`coalesce(${t.agentId}, '00000000-0000-0000-0000-000000000000'::uuid)`)
			.where(sql`${t.resumedAt} IS NULL`),
		index('access_stops_workspace_idx').on(t.workspaceId, t.resumedAt),
	],
)
export type AccessStop = typeof accessStops.$inferSelect

/**
 * The daily caps a person set for one agent. One row per agent. A column left null means the
 * default applies for sends (send_cap) and no cap for spend when spend_cap_none is set. Only a
 * person writes it: an agent's own key cannot. No row means the defaults.
 */
export const agentCaps = pgTable(
	'agent_caps',
	{
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		agentId: uuid('agent_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		// Sends per day: 10, 20 or 50. Null: the default.
		sendCap: integer('send_cap'),
		// kr per day: 500 or 2000. Null with spend_cap_none false: the default.
		spendCap: integer('spend_cap'),
		// A person picked "no spend cap".
		spendCapNone: boolean('spend_cap_none').notNull().default(false),
		// The cancel window a person picked for this agent: 1, 5 or 15 minutes. Null: 15.
		cancelWindowMinutes: integer('cancel_window_minutes'),
		setBy: uuid('set_by').references(() => actors.id, { onDelete: 'set null' }),
		setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.workspaceId, t.agentId] })],
)
export type AgentCapsRow = typeof agentCaps.$inferSelect

/**
 * Whether one of the new protections of the one resolver enforces or only counts. A protection
 * with no row counts only (shadow). A person turns it on with one tap; the row says who and when.
 * decide_by is 30 days after it started in shadow, so none stays in shadow for good.
 */
export const accessProtections = pgTable(
	'access_protections',
	{
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		protection: text('protection').notNull(),
		mode: text('mode').$type<'shadow' | 'on'>().notNull(),
		shadowStartedAt: timestamp('shadow_started_at', { withTimezone: true }).notNull().defaultNow(),
		decideBy: timestamp('decide_by', { withTimezone: true }).notNull(),
		setBy: uuid('set_by').references(() => actors.id, { onDelete: 'set null' }),
		setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.workspaceId, t.protection] }),
		check('access_protections_mode_enum', sql`${t.mode} IN ('shadow', 'on')`),
		check(
			'access_protections_id_enum',
			sql`${t.protection} IN ('stopped', 'outside_content', 'handoff_cap', 'daily_cap', 'batch_hold', 'person_only_changes')`,
		),
	],
)
export type AccessProtection = typeof accessProtections.$inferSelect

/**
 * A change an agent asked for on a locked item, kept until a person approves or rejects it (bet
 * "Lock items against agent changes", task "Approve one exact change"). One live proposal per item:
 * a newer one voids the older one. The payload is the stored request, with tool secrets masked.
 * Not tied to the item by a foreign key: the item may be an agent, trigger, object or skill, and a
 * delete of the item must not be blocked by, or lose, its history here.
 */
export const pendingItemChanges = pgTable(
	'pending_item_changes',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		entityType: text('entity_type').$type<'agent' | 'trigger' | 'object' | 'skill'>().notNull(),
		entityId: text('entity_id').notNull(),
		operation: text('operation').notNull(),
		payload: jsonb('payload').notNull(),
		proposedBy: uuid('proposed_by').references(() => actors.id, { onDelete: 'set null' }),
		proposedAt: timestamp('proposed_at', { withTimezone: true }).notNull().defaultNow(),
		contentHash: text('content_hash').notNull(),
		status: text('status')
			.$type<'pending' | 'approved' | 'rejected' | 'void'>()
			.notNull()
			.default('pending'),
		resolvedBy: uuid('resolved_by').references(() => actors.id, { onDelete: 'set null' }),
		resolvedAt: timestamp('resolved_at', { withTimezone: true }),
	},
	(t) => [
		// A newer proposal replaces the older one, which goes void in the same write.
		uniqueIndex('pending_item_changes_one_pending_uniq')
			.on(t.entityType, t.entityId)
			.where(sql`${t.status} = 'pending'`),
		index('pending_item_changes_workspace_status_idx').on(t.workspaceId, t.status, t.entityType),
		check(
			'pending_item_changes_entity_type_enum',
			sql`${t.entityType} IN ('agent', 'trigger', 'object', 'skill')`,
		),
		check(
			'pending_item_changes_status_enum',
			sql`${t.status} IN ('pending', 'approved', 'rejected', 'void')`,
		),
	],
)
export type PendingItemChange = typeof pendingItemChanges.$inferSelect

/**
 * One allowed send that waits for its release time (the undo window). The sweep releases due
 * rows with the database clock; a cancel moves the same status column, so only one of them wins.
 * The row remembers the mandate row the action came from and the drop a cancel made to it (once
 * per action), so a Put back can restore the tier. See apps/dev/src/lib/held-sends.
 */
export const heldSends = pgTable(
	'held_sends',
	{
		// The action id: a later bounce or complaint on the same action points at this row.
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		agentId: uuid('agent_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		kind: text('kind').notNull(),
		objectId: uuid('object_id').notNull(),
		objectType: text('object_type').notNull(),
		contentHash: text('content_hash').notNull(),
		authorActorId: uuid('author_actor_id').references(() => actors.id, { onDelete: 'set null' }),
		sessionId: uuid('session_id'),
		// The row that allowed the send, at the time it was held. No foreign key: the row may go.
		mandateId: uuid('mandate_id'),
		// The grant that allowed the send (its id is the old row's id for a moved row). No foreign key: it may go.
		grantId: uuid('grant_id'),
		tier: text('tier').$type<'check_then_do' | 'do_and_tell'>().notNull(),
		audience: text('audience').$type<MandateAudience>(),
		initiator: text('initiator').$type<MandateInitiator>(),
		// The integration (and, for a fan-out provider, the identity) that will send: a held send
		// must go out through the same account the agent called from. No foreign key: it may go.
		integrationId: uuid('integration_id'),
		identitySlug: text('identity_slug'),
		// The destination the tool call named rather than the draft: a Slack reply's parent message
		// ts, so a held reply lands in its thread instead of at the channel root.
		target: text('target'),
		// A delayed tool call (kind "tool_call") keeps the call itself: the tool's name, and its
		// arguments as JSON text. The arguments are financial data at rest: cleared when the row
		// settles, is cancelled or is put back.
		toolName: text('tool_name'),
		toolArgs: text('tool_args'),
		status: text('status').$type<HeldSendStatus>().notNull().default('held'),
		windowSeconds: integer('window_seconds').notNull(),
		releaseAt: timestamp('release_at', { withTimezone: true }).notNull(),
		claimedAt: timestamp('claimed_at', { withTimezone: true }),
		settledAt: timestamp('settled_at', { withTimezone: true }),
		// Why a due send went back to Ask instead of out (see HELD_SEND_ASK_CAUSES).
		askCause: text('ask_cause'),
		cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
		cancelledBy: uuid('cancelled_by').references(() => actors.id, { onDelete: 'set null' }),
		cancelReason: text('cancel_reason').$type<HeldSendCancelReason>(),
		// The one drop of the mandate row for this action, and what it changed, for Put back.
		droppedAt: timestamp('dropped_at', { withTimezone: true }),
		droppedCause: text('dropped_cause'),
		droppedFromTier: text('dropped_from_tier').$type<MandateTier>(),
		droppedToTier: text('dropped_to_tier').$type<MandateTier>(),
		droppedPrevSource: text('dropped_prev_source').$type<MandateSource>(),
		droppedPrevSetBy: uuid('dropped_prev_set_by'),
		putBackAt: timestamp('put_back_at', { withTimezone: true }),
		putBackBy: uuid('put_back_by').references(() => actors.id, { onDelete: 'set null' }),
		// The hold was taken under a row that holds until the next digest, not the 15 minute window.
		holdUntilDigest: boolean('hold_until_digest').notNull().default(false),
		// When a person opened a digest that listed this action. Written by the digest, read by it.
		digestOpenedAt: timestamp('digest_opened_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('held_sends_due_idx').on(t.releaseAt).where(sql`${t.status} = 'held'`),
		index('held_sends_claimed_idx').on(t.claimedAt).where(sql`${t.status} = 'claimed'`),
		index('held_sends_workspace_object_idx').on(t.workspaceId, t.objectId, t.createdAt),
		// One live hold per send, not per draft text: the kind, the agent and the account that will
		// send are part of the key, so a Slack edit is never folded into the post's hold and a
		// Resend send is never folded into the Gmail one. The target is too, because two posts of
		// the same text into two threads are two sends. Nulls are folded to one value each (the
		// zero uuid, the empty string) so a retry with the same nulls still matches its own row;
		// Postgres treats nulls as distinct in a unique index, which would let every retry insert.
		uniqueIndex('held_sends_live_uniq')
			.on(
				t.workspaceId,
				t.objectId,
				t.contentHash,
				t.kind,
				t.agentId,
				sql`coalesce(${t.integrationId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
				sql`coalesce(${t.identitySlug}, '')`,
				sql`coalesce(${t.target}, '')`,
			)
			.where(sql`${t.status} IN ('held', 'claimed')`),
		check(
			'held_sends_status_enum',
			sql`${t.status} IN ('held', 'claimed', 'released', 'cancelled', 'asked', 'failed')`,
		),
		check('held_sends_tier_enum', sql`${t.tier} IN ('check_then_do', 'do_and_tell')`),
		check(
			'held_sends_cancel_reason_enum',
			sql`${t.cancelReason} IS NULL OR ${t.cancelReason} IN ('wrong', 'changed_mind')`,
		),
	],
)
export type HeldSend = typeof heldSends.$inferSelect

/**
 * Access to a saved credential for one conversation ("Allow in this chat"). Reaches only
 * sessions of this agent in this conversation; removed with the chat or the credential.
 */
export const agentChatGrants = pgTable(
	'agent_chat_grants',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		integrationId: uuid('integration_id')
			.references(() => integrations.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		conversationId: uuid('conversation_id')
			.references(() => conversations.id, { onDelete: 'cascade' })
			.notNull(),
		createdBy: uuid('created_by').references(() => actors.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		/** Null: lasts until the chat or the credential is removed (Keychain). Set: an Allow in this chat that stops counting at this time. */
		expiresAt: timestamp('expires_at', { withTimezone: true }),
	},
	(t) => [
		unique('agent_chat_grants_uniq').on(t.integrationId, t.actorId, t.conversationId),
		index('agent_chat_grants_actor_conv_idx').on(t.actorId, t.conversationId),
	],
)
export type AgentChatGrant = typeof agentChatGrants.$inferSelect

// ── Keychain ────────────────────────────────────────────────────────────────

export type CredentialAccessAction =
	| 'read'
	| 'create'
	| 'undone'
	| 'rotated'
	| 'sweeper_activated'
	| 'scope_changed'

/**
 * Hash-chained audit log of credential use. Insert-only: the app role has no
 * UPDATE or DELETE. prev_row_hash, row_hash, read_at and id are all assigned by
 * the credential_access_log_insert() BEFORE INSERT trigger under a per-workspace
 * lock, so a caller cannot set them (see migration 0087).
 */
export const credentialAccessLog = pgTable(
	'credential_access_log',
	{
		id: bigserial('id', { mode: 'bigint' }).primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		// No FKs on integration_id and actor_id: the log is insert-only, so a reference
		// would make the actor or integration undeletable (migration 0094).
		integrationId: uuid('integration_id').notNull(),
		actorId: uuid('actor_id').notNull(),
		sessionId: uuid('session_id'),
		loopId: uuid('loop_id'),
		outboundTarget: text('outbound_target'),
		action: text('action').$type<CredentialAccessAction>().notNull().default('read'),
		source: text('source').notNull().default('unknown'),
		requestId: text('request_id').notNull(),
		readAt: timestamp('read_at', { withTimezone: true }).notNull().defaultNow(),
		detail: text('detail'),
		prevRowHash: text('prev_row_hash').notNull().default(''),
		rowHash: text('row_hash').notNull().default(''),
	},
	(t) => [
		index('cal_ws_read_at_idx').on(t.workspaceId, t.readAt),
		index('cal_integration_read_at_idx').on(t.integrationId, t.readAt),
		index('cal_actor_read_at_idx').on(t.actorId, t.readAt),
		index('cal_action_idx').on(t.workspaceId, t.action),
	],
)
/**
 * The audit-chain head, once per workspace per UTC day. Append-only: a trigger
 * rejects UPDATE and DELETE (see migration 0092).
 */
export const credentialChainSnapshots = pgTable(
	'credential_chain_snapshots',
	{
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		snapshotDate: date('snapshot_date').notNull(),
		maxId: bigint('max_id', { mode: 'bigint' }).notNull(),
		rowHash: text('row_hash').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.workspaceId, t.snapshotDate] })],
)
export type NewIntegration = typeof integrations.$inferInsert

// ── Event seals ────────────────────────────────────────────────────────────
// A hash over a range of one workspace's history, chained to the previous seal, so an exported
// history file can be checked offline. Append-only by trigger. See
// drizzle/0209_event_seals.sql and lib/history-seals.ts.
export const eventSeals = pgTable(
	'event_seals',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		fromEventId: bigint('from_event_id', { mode: 'number' }).notNull(),
		toEventId: bigint('to_event_id', { mode: 'number' }).notNull(),
		rowCount: integer('row_count').notNull(),
		firstCreatedAt: timestamp('first_created_at', { withTimezone: true }).notNull(),
		lastCreatedAt: timestamp('last_created_at', { withTimezone: true }).notNull(),
		prevSealHash: text('prev_seal_hash').notNull().default(''),
		sealHash: text('seal_hash').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [unique('event_seals_workspace_from_unique').on(t.workspaceId, t.fromEventId)],
)

// ── Workspace usage snapshot claims ────────────────────────────────────────
// One row per workspace per UTC day: the claim that lets only one server send that day's usage
// snapshot to PostHog. Monitoring, not audit, so it is a plain table (history is append-only).
// See drizzle/0206_workspace_usage_snapshot_claims.sql.
export const workspaceUsageSnapshotClaims = pgTable(
	'workspace_usage_snapshot_claims',
	{
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		day: date('day').notNull(),
		data: jsonb('data').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.workspaceId, t.day] })],
)

// ── Slack User Links ───────────────────────────────────────────────────────
// Per-(Slack team, Slack user) routing into a Maskin actor + default
// workspace. Read by the Slack webhook route on every @mention; written by
// the OAuth account-link step (T2) and reaped on disconnect (T5). See
// drizzle/0040_slack_user_links.sql.

export const slackUserLinks = pgTable(
	'slack_user_links',
	{
		slackTeamId: text('slack_team_id').notNull(),
		slackUserId: text('slack_user_id').notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		defaultWorkspaceId: uuid('default_workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
	},
	(t) => [primaryKey({ columns: [t.slackTeamId, t.slackUserId] })],
)

// ── Triggers ────────────────────────────────────────────────────────────────

export const triggers = pgTable('triggers', {
	id: uuid('id').defaultRandom().primaryKey(),
	workspaceId: uuid('workspace_id')
		.references(() => workspaces.id)
		.notNull(),
	name: text('name').notNull(),
	type: text('type').notNull(),
	config: jsonb('config').notNull(),
	actionPrompt: text('action_prompt').notNull(),
	targetActorId: uuid('target_actor_id')
		.references(() => actors.id)
		.notNull(),
	enabled: boolean('enabled').notNull().default(true),
	// Loops v4 vertical-story fields (D6a). All three nullable and dormant on
	// this task — the reconciler (D6b) and the vertical-story renderer (D6c)
	// wire them up in stacked follow-up PRs. `hands_off_to_actor_id` is kept
	// explicit rather than derived from the next step's `target_actor_id` so
	// the renderer treats HANDS OFF as a first-class row (Architect + Designer
	// alignment 2026-09-03; SPEC Q2 Option A). `escalates_to_actor_id` +
	// `escalate_after_ms` together define the fixed-shape escalation the D6b
	// cron in trigger-runner scans for.
	handsOffToActorId: uuid('hands_off_to_actor_id').references(() => actors.id),
	escalatesToActorId: uuid('escalates_to_actor_id').references(() => actors.id),
	escalateAfterMs: integer('escalate_after_ms'),
	// The last time an escalation comment was posted for this step. The
	// escalation reconciler that wrote it has been removed; the column remains.
	lastEscalatedAt: timestamp('last_escalated_at', { withTimezone: true }),
	// How a repeat start on the same work is treated. Real columns, not metadata, because a
	// template push replaces the whole metadata. NULL means the platform default.
	// dedup_scope: NULL or 'assignee' (one claim per agent and object) or 'trigger' (one claim
	// per trigger, so two different jobs for one agent never merge into one run).
	dedupScope: text('dedup_scope'),
	staleAfterMs: integer('stale_after_ms'),
	waitForBlockers: boolean('wait_for_blockers').notNull().default(false),
	backfillPolicy: text('backfill_policy'),
	concurrency: integer('concurrency'),
	// Per-row marker keys for managed-package installs; nullable everywhere.
	metadata: jsonb('metadata'),
	createdBy: uuid('created_by')
		.references(() => actors.id)
		.notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
})

// ── Sessions ───────────────────────────────────────────────────────────────

export const sessions = pgTable(
	'sessions',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id)
			.notNull(),
		triggerId: uuid('trigger_id').references(() => triggers.id, { onDelete: 'set null' }),
		status: text('status').notNull(),
		containerId: text('container_id'),
		// Set by the SessionDispatcher (T6) on a successful production dispatch
		// to apps/agent-server. NULL for local-dev sessions launched via Docker
		// directly from session-manager.
		agentServerId: uuid('agent_server_id').references((): AnyPgColumn => agentServers.id),
		actionPrompt: text('action_prompt').notNull(),
		config: jsonb('config').notNull().default({}),
		interactive: boolean('interactive').notNull().default(false),
		// Denormalized from config.conversation.conversation_id — same treatment
		// `interactive` already got — so the conversation-responder's "does a
		// running interactive session already exist for this (conversation,
		// agent)?" lookup can use an indexed column instead of an unindexed
		// JSONB path scan.
		conversationId: uuid('conversation_id').references((): AnyPgColumn => conversations.id, {
			onDelete: 'set null',
		}),
		// The thread a chat session answers in: the id of the thread's root message in
		// the same conversation (same type as messages.thread_root_id). NULL = the main
		// chat, which is every session today. No FK on purpose: a session row outlives
		// the message and must not cascade with it. Added in migration 0119.
		threadRootId: bigint('thread_root_id', { mode: 'number' }),
		result: jsonb('result').$type<SessionResult>(),
		snapshotPath: text('snapshot_path'),
		sourceSessionId: uuid('source_session_id'),
		// The session whose create_sub_chat / @mention call started this
		// one: the sender a finished helper reports back to. Only ever set after the
		// claimed session was checked to belong to the authenticated caller. NULL =
		// no known sender. NOT source_session_id, which means "restore that session's
		// workspace snapshot". No FK on purpose: the pointer must survive a purge of
		// the sender's row. Index in migration 0090.
		spawnedBySessionId: uuid('spawned_by_session_id'),
		// One-shot claim taken by services/helper-return.ts before it posts the
		// outcome. NULL = not returned yet. Migration 0089.
		helperReturnedAt: timestamp('helper_returned_at', { withTimezone: true }),
		// Handed-off strip anchors: the assistant message that triggered this
		// sub-agent spawn, and the sessions this one is blocked behind. Both
		// nullable — pre-migration rows read NULL ("no strip"). Written from the
		// create_sub_chat path when the caller supplies a message id / blockers.
		// ON DELETE SET NULL: the anchor is a pointer, not ownership — a deleted
		// message must not delete the session, it just stops rendering a strip.
		spawnedByMessageId: bigint('spawned_by_message_id', { mode: 'number' }).references(
			(): AnyPgColumn => messages.id,
			{ onDelete: 'set null' },
		),
		dependsOnSessionIds: uuid('depends_on_session_ids').array(),
		startedAt: timestamp('started_at', { withTimezone: true }),
		completedAt: timestamp('completed_at', { withTimezone: true }),
		// Set by the log retention sweep once it has deleted this session's logs past the
		// retention cutoff (or found none), so the sweep never reads the session again.
		logsPrunedAt: timestamp('logs_pruned_at', { withTimezone: true }),
		// Set by the YouTube retention sweep once it has checked this interactive session
		// for youtube__ log lines past the cutoff (and deleted them, or found none), so the
		// sweep never reads the session again. Migration 0199.
		youtubeLogsPrunedAt: timestamp('youtube_logs_pruned_at', { withTimezone: true }),
		// The work item (attempt record) this session was started for, and which attempt of it this
		// is. NULL for chat sessions and for sessions started while work_items_mode is off.
		// Migrations 0207 (columns) and 0208 (index, CONCURRENTLY).
		workItemId: uuid('work_item_id').references((): AnyPgColumn => workItems.id, {
			onDelete: 'set null',
		}),
		attempt: integer('attempt'),
		timeoutAt: timestamp('timeout_at', { withTimezone: true }),
		totalCostUsd: numeric('total_cost_usd', { precision: 12, scale: 6 }),
		// OpenRouter model id that actually ran this session (e.g.
		// `deepseek/deepseek-v4-flash`). Stamped at spawn on the maskin_plan
		// route from `MASKIN_FALLBACK_MODEL`; null on every other route so
		// `claude_oauth` and BYO paths keep pricing off Claude Code's own
		// `total_cost_usd`. Load-bearing for the follow-on local cost resolver,
		// which prices maskin_plan sessions from OpenRouter's pricing table
		// keyed on this value.
		modelName: text('model_name'),
		// The object this session was started for — a bet, task, insight, or
		// any first-class object. Threaded onto the `session_failed` event's
		// `data.initiated_from` block so a failure card can link back to what
		// the session was doing, and onto the PostHog `runtime_session_ended`
		// event as `context_object_id` so Criterion 3 of the parent bet is
		// measurable. The id column is nullable; NULL means
		// "no originating object known" (direct API create, onboarding,
		// notification response, cron trigger). FK uses ON DELETE SET NULL so
		// deleting the object nulls the linkage rather than blocking the row.
		// Partial index (WHERE NOT NULL) lives in migration 0078.
		initiatedFromObjectId: uuid('initiated_from_object_id').references(
			(): AnyPgColumn => objects.id,
			{ onDelete: 'set null' },
		),
		// Deprecated: no longer written or read (the object's type is looked up
		// from initiated_from_object_id). Kept so the column and this schema stay
		// in step until a follow-up migration drops it.
		initiatedFromObjectType: text('initiated_from_object_type'),
		// bigint (mode 'number'): cumulative counters outgrow int4 on long-lived
		// sessions (cache reads reached 2.1B). Drizzle maps them back to JS
		// numbers, exact below 2^53. Widened in migration 0082.
		inputTokens: bigint('input_tokens', { mode: 'number' }),
		outputTokens: bigint('output_tokens', { mode: 'number' }),
		cacheCreationInputTokens: bigint('cache_creation_input_tokens', { mode: 'number' }),
		cacheReadInputTokens: bigint('cache_read_input_tokens', { mode: 'number' }),
		durationMs: bigint('duration_ms', { mode: 'number' }),
		// Usage watermark (migration 0113): the newest session_logs.id whose `result`
		// envelope is already added into the usage columns above, and the CLI's cumulative
		// cost at that point. Lets a per-turn write and every settle path add only the
		// results not yet counted, so none of them double-counts.
		usageCountedLogId: bigint('usage_counted_log_id', { mode: 'number' }),
		usageCountedCliCost: numeric('usage_counted_cli_cost', { precision: 12, scale: 6 }),
		currentActivity: text('current_activity'),
		// Redesigned lifecycle state (§15.1) — distinct from the ambiguous
		// `status` text because reaper + retry-scheduler need to tell
		// waiting-on-machine apart from a genuine stall. Landed in migration
		// 0076; readers/writers land in Commits 5, 6, 7.
		sessionState: text('session_state')
			.notNull()
			.default('queued')
			.$type<'queued' | 'waiting_for_machine' | 'starting' | 'running' | 'done'>(),
		stateEnteredAt: timestamp('state_entered_at', { withTimezone: true }).notNull().defaultNow(),
		retryAt: timestamp('retry_at', { withTimezone: true }),
		retriedSessionId: uuid('retried_session_id').references((): AnyPgColumn => sessions.id),
		retryOf: uuid('retry_of').references((): AnyPgColumn => sessions.id),
		attemptNumber: integer('attempt_number').notNull().default(1),
		driverHeartbeatAt: timestamp('driver_heartbeat_at', { withTimezone: true }),
		createdBy: uuid('created_by')
			.references(() => actors.id)
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [
		check(
			'sessions_session_state_check',
			sql`${t.sessionState} IN ('queued','waiting_for_machine','starting','running','done')`,
		),
		index('sessions_ws_status_idx').on(t.workspaceId, t.status),
		// Range-scan path for list_sessions(updated_before/updated_after) — the
		// watchdog's stalled-work query. Built CONCURRENTLY in migration 0044.
		index('sessions_ws_updated_at_idx').on(t.workspaceId, t.updatedAt),
		index('sessions_actor_idx').on(t.actorId),
		// Sessions spawned by a chat message, and the ON DELETE SET NULL FK. Built CONCURRENTLY in
		// migration 0144.
		index('sessions_spawned_by_message_id_idx')
			.on(t.spawnedByMessageId)
			.where(sql`${t.spawnedByMessageId} IS NOT NULL`),
		// Self-reference FKs. Without these every session deleted by an agent delete scans all of
		// sessions. Built CONCURRENTLY in migrations 0160 and 0161.
		index('sessions_retried_session_id_idx')
			.on(t.retriedSessionId)
			.where(sql`${t.retriedSessionId} IS NOT NULL`),
		index('sessions_retry_of_idx').on(t.retryOf).where(sql`${t.retryOf} IS NOT NULL`),
		// "Does this agent have another live session?" on every completion. Built
		// CONCURRENTLY in migration 0087.
		index('sessions_actor_status_idx').on(t.actorId, t.status),
		// Helper → sender lookups. Built CONCURRENTLY in migration 0090.
		index('sessions_spawned_by_session_id_idx')
			.on(t.spawnedBySessionId)
			.where(sql`${t.spawnedBySessionId} IS NOT NULL`),
		// Reconciler self-heal window scan over a session's settled time. Built
		// CONCURRENTLY in migration 0086.
		index('sessions_settled_at_idx').on(sql`coalesce(${t.completedAt}, ${t.updatedAt})`),
		// Period usage sum behind GET /api/billing/usage; maskin_plan sessions only.
		// Built CONCURRENTLY in migration 0085.
		index('sessions_ws_plan_usage_idx')
			.on(t.workspaceId, t.createdAt)
			.where(sql`${t.config}->>'llm_route' = 'maskin_plan'`),
		index('sessions_actor_completed_idx')
			.on(t.actorId, t.completedAt)
			.where(sql`${t.completedAt} IS NOT NULL`),
		// Hot path for the dispatcher's least-loaded lookup: counts active
		// sessions grouped by agent_server_id.
		index('sessions_agent_server_active_idx')
			.on(t.agentServerId, t.status)
			.where(sql`${t.agentServerId} IS NOT NULL`),
		// Backs the conversation-responder's "is there already a running
		// interactive session for this (conversation, agent)?" lookup.
		index('sessions_conversation_actor_idx')
			.on(t.conversationId, t.actorId)
			.where(sql`${t.conversationId} IS NOT NULL`),
		// Authoritative concurrency guard, not just an optimization: at most one
		// interactive session may be actively spawning/running for a given
		// (conversation, agent, thread). Enforced at the DB layer because the
		// application-level lookup-then-insert in evaluateAndRespond has a race
		// window between two near-simultaneous replies from the same agent.
		// COALESCE maps the main chat (NULL thread) to 0, which no message id takes,
		// so two main-chat sessions still collide. Built CONCURRENTLY in migration 0120;
		// it replaced the (conversation, agent) index sessions_conversation_actor_active_uniq,
		// dropped in migration 0122.
		uniqueIndex('sessions_conversation_actor_thread_active_uniq')
			.on(t.conversationId, t.actorId, sql`(coalesce(${t.threadRootId}, 0))`)
			.where(sql`${t.interactive} = true AND ${t.status} IN ('pending','starting','running')`),
		// Backs the session-log retention sweep. Interactive sessions are excluded
		// from the index entirely — their logs are never pruned, so a chat keeps
		// its full activity trace for as long as the conversation exists.
		index('sessions_prune_candidates_idx')
			.on(t.completedAt)
			.where(sql`${t.interactive} = false AND ${t.completedAt} IS NOT NULL`),
		// The sweep's work list: finished non-interactive sessions whose logs it has not
		// pruned yet, oldest first. A session leaves the index when the sweep marks it, so
		// steady state reads only the sessions that crossed the cutoff since the last run
		// instead of walking every old session. Built CONCURRENTLY in migration 0135.
		index('sessions_logs_unpruned_idx')
			.on(t.completedAt)
			.where(
				sql`${t.interactive} = false AND ${t.completedAt} IS NOT NULL AND ${t.logsPrunedAt} IS NULL`,
			),
		// The YouTube sweep's work list: interactive sessions whose logs the sweep has not
		// checked yet, oldest first. The general prune exempts interactive sessions, so
		// they are the only ones that can still hold logs past the cutoff. Built
		// CONCURRENTLY in migration 0200.
		// ON DELETE SET NULL FK to work_items. Built CONCURRENTLY in migration 0208.
		index('sessions_work_item_id_idx')
			.on(t.workItemId)
			.where(sql`${t.workItemId} IS NOT NULL`),
		index('sessions_youtube_logs_unpruned_idx')
			.on(t.completedAt)
			.where(
				sql`${t.interactive} = true AND ${t.completedAt} IS NOT NULL AND ${t.youtubeLogsPrunedAt} IS NULL`,
			),
		// Reaper's live-session scan (Commit 6): only the states the reaper
		// cares about, so the index carries a tiny slice of the table.
		index('sessions_session_state_state_entered_at_idx')
			.on(t.sessionState, t.stateEnteredAt)
			.where(sql`${t.sessionState} IN ('starting','running','waiting_for_machine')`),
		// Retry-scheduler's 30s tick (Commit 7): excludes rows already retried,
		// so each retry_at is picked at most once.
		index('sessions_retry_at_idx')
			.on(t.retryAt)
			.where(sql`${t.retryAt} IS NOT NULL AND ${t.retriedSessionId} IS NULL`),
	],
)

// ── API Keys ───────────────────────────────────────────────────────────────

export type ApiKeyKind = 'primary' | 'login' | 'login_ios' | 'session' | 'personal'

/**
 * Hashed API keys. One actor holds many: a primary key (shown once at creation or rotation),
 * one per web or iOS login, one per agent session launch, and any number of named personal keys a
 * person makes by hand (capped in lib/api-keys). key_hash is the hex SHA-256 of
 * the full ank_ token, so a lookup is one indexed equality and a database leak yields no
 * usable keys. A key authenticates while revoked_at is null and expires_at is null or future.
 */
export const apiKeys = pgTable(
	'api_keys',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		keyHash: text('key_hash').notNull().unique(),
		last4: text('last4').notNull(),
		kind: text('kind').$type<ApiKeyKind>().notNull(),
		/** Set only on personal keys: the label the person gave it. */
		name: text('name'),
		sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		expiresAt: timestamp('expires_at', { withTimezone: true }),
		revokedAt: timestamp('revoked_at', { withTimezone: true }),
		lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
	},
	(t) => [
		index('api_keys_actor_kind_idx').on(t.actorId, t.kind),
		index('api_keys_session_idx').on(t.sessionId).where(sql`${t.sessionId} IS NOT NULL`),
		check(
			'api_keys_kind_enum',
			sql`${t.kind} IN ('primary', 'login', 'login_ios', 'session', 'personal')`,
		),
	],
)
export type ApiKey = typeof apiKeys.$inferSelect

// ── Password Reset Tokens ──────────────────────────────────────────────────

/**
 * One-time links for "Forgot password". token_hash is the hex SHA-256 of the token in the emailed
 * link; the token itself is never stored. A row works while used_at is null and expires_at is in
 * the future. A newer request deletes the actor's older unused rows (lib/password-reset).
 */
export const passwordResetTokens = pgTable(
	'password_reset_tokens',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		tokenHash: text('token_hash').notNull().unique(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		usedAt: timestamp('used_at', { withTimezone: true }),
	},
	(t) => [index('password_reset_tokens_actor_idx').on(t.actorId)],
)
export type PasswordResetToken = typeof passwordResetTokens.$inferSelect

// ── Comment Responder Claims ───────────────────────────────────────────────
// One responder session per (comment event, actor). The thread-reply spawn and the
// CommentDispatcher fallback ladder both claim here before starting a session; the INSERT that
// wins starts it, the other stands down. See migration 0115.
export type CommentResponderClaimedBy = 'thread_reply' | 'comment_fallback'
export const commentResponderClaims = pgTable(
	'comment_responder_claims',
	{
		sourceCommentEventId: bigint('source_comment_event_id', { mode: 'number' })
			.references(() => events.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		claimedBy: text('claimed_by').$type<CommentResponderClaimedBy>().notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({
			name: 'comment_responder_claims_pk',
			columns: [t.sourceCommentEventId, t.actorId],
		}),
		check(
			'comment_responder_claims_claimed_by_enum',
			sql`${t.claimedBy} IN ('thread_reply', 'comment_fallback')`,
		),
	],
)

// ── For You dismissals ─────────────────────────────────────────────────────
//
// One row per person and source comment: the person pressed Dismiss on the For You card
// that comment raised. Dismissing is its own record because the read position moves on
// every page open, so it cannot tell "I looked" from "I am done with this". Curated
// cards carry a status on their notification row; this table is for decision cards,
// which have no row of their own. Deleting the row is Undo.
export const forYouDismissals = pgTable(
	'for_you_dismissals',
	{
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		sourceCommentId: bigint('source_comment_id', { mode: 'number' })
			.references(() => events.id, { onDelete: 'cascade' })
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ name: 'for_you_dismissals_pk', columns: [t.actorId, t.sourceCommentId] })],
)

// ── For You withdrawals ────────────────────────────────────────────────────
//
// One row per withdrawn decision card, keyed on the card's source comment. The agent that wrote
// the comment, or the Chief of Staff, retires a card that is dead (a test card, a passed
// deadline, a duplicate). Global: the card leaves every list that reads the For You loaders.
// withdrawn_by is SET NULL, not cascade: removing the withdrawer must not bring the card back.
// Deleting the row is the undo.
export const forYouWithdrawals = pgTable('for_you_withdrawals', {
	sourceCommentId: bigint('source_comment_id', { mode: 'number' })
		.primaryKey()
		.references(() => events.id, { onDelete: 'cascade' }),
	workspaceId: uuid('workspace_id')
		.references(() => workspaces.id, { onDelete: 'cascade' })
		.notNull(),
	withdrawnBy: uuid('withdrawn_by').references(() => actors.id, { onDelete: 'set null' }),
	reason: text('reason').notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

// ── Next Steps ─────────────────────────────────────────────────────────────

// The next step on a driven object: action, owner, due time. At most one open or blocked step
// per object (partial unique index); done and skipped rows stay as history. A blocked step
// names exactly one thing it waits on (check constraint). See 0155_next_steps.sql.
export const nextSteps = pgTable(
	'next_steps',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		objectId: uuid('object_id')
			.references(() => objects.id, { onDelete: 'cascade' })
			.notNull(),
		action: text('action').notNull(),
		ownerActorId: uuid('owner_actor_id').references(() => actors.id, { onDelete: 'set null' }),
		dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
		status: text('status').notNull().default('open'),
		blockedOnObjectId: uuid('blocked_on_object_id').references(() => objects.id, {
			onDelete: 'cascade',
		}),
		blockedOnActorId: uuid('blocked_on_actor_id').references(() => actors.id, {
			onDelete: 'cascade',
		}),
		blockedOnDecisionCommentId: bigint('blocked_on_decision_comment_id', {
			mode: 'number',
		}).references(() => events.id, { onDelete: 'cascade' }),
		blockedReason: text('blocked_reason'),
		// What an open step due more than 4 hours away waits on, in one plain sentence. A step with
		// it set is a wait: the platform does not start the next run for it. See 0206.
		waitsFor: text('waits_for'),
		evidence: text('evidence'),
		wakeTriggerId: uuid('wake_trigger_id').references(() => triggers.id, {
			onDelete: 'set null',
		}),
		wakeCount: integer('wake_count').notNull().default(0),
		lastWokenAt: timestamp('last_woken_at', { withTimezone: true }),
		createdBy: uuid('created_by').references(() => actors.id, { onDelete: 'set null' }),
		sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
		closedAt: timestamp('closed_at', { withTimezone: true }),
	},
	(t) => [
		uniqueIndex('next_steps_one_live_per_object_idx')
			.on(t.objectId)
			.where(sql`${t.status} in ('open', 'blocked')`),
		index('next_steps_open_due_idx').on(t.dueAt).where(sql`${t.status} = 'open'`),
		// ON DELETE CASCADE FK to objects: a deleted object finds its blocked steps here. Built
		// CONCURRENTLY in migration 0168.
		index('next_steps_blocked_on_object_idx')
			.on(t.blockedOnObjectId)
			.where(sql`${t.blockedOnObjectId} IS NOT NULL`),
		check('next_steps_status_check', sql`${t.status} in ('open', 'blocked', 'done', 'skipped')`),
		check(
			'next_steps_blocked_on_check',
			sql`case when ${t.status} = 'blocked'
				then num_nonnulls(${t.blockedOnObjectId}, ${t.blockedOnActorId}, ${t.blockedOnDecisionCommentId}) = 1
				else num_nonnulls(${t.blockedOnObjectId}, ${t.blockedOnActorId}, ${t.blockedOnDecisionCommentId}) = 0 end`,
		),
	],
)

// ── Readings ───────────────────────────────────────────────────────────────

// Numbers only server code can write (registrations, payments), each with the time it was read
// and where it came from. Append-only: a trigger refuses UPDATE, and the newest row per subject
// and measure is the current reading. Written through apps/dev/src/lib/readings.ts by webhook
// handlers and scheduled jobs; there is no REST or MCP write path. See 0156_readings.sql.
export const readings = pgTable(
	'readings',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		// The object or flow (loops are objects) the number is about.
		subjectId: uuid('subject_id')
			.references(() => objects.id, { onDelete: 'cascade' })
			.notNull(),
		// <namespace>.<key>, for example luma.registrations.
		measure: text('measure').notNull(),
		value: doublePrecision('value').notNull(),
		// When the source was read, not when the row was written.
		readAt: timestamp('read_at', { withTimezone: true }).notNull(),
		// Where it came from, for example luma-api or stripe.
		source: text('source').notNull(),
		// The source's own id for this reading (invoice id, poll slot); dedupes repeated writes.
		sourceRef: text('source_ref').notNull(),
		// Small extra facts, for example counts by status.
		detail: jsonb('detail').notNull().default({}),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('readings_dedupe_idx').on(t.subjectId, t.measure, t.source, t.sourceRef),
		index('readings_latest_idx').on(t.subjectId, t.measure, t.readAt.desc()),
		index('readings_workspace_idx').on(t.workspaceId),
		check('readings_measure_check', sql`${t.measure} ~ '^[a-z0-9_]+(\\.[a-z0-9_]+)+$'`),
		check('readings_value_check', sql`${t.value} <> 'NaN'::double precision`),
	],
)

// ── Comment Mentions ───────────────────────────────────────────────────────

// Who was mentioned by someone else's comment, on which entity: one row per person and entity,
// however many comments mention them. Filled by the comment_mentions_record trigger on `events`
// as each comment is inserted (plus a one-time backfill), so it is never written from app code.
// It answers "which entities can have an unread mention for this person?" without reading every
// comment (GET /api/subscriptions/unread, apps/dev/src/lib/unread-candidates.ts). actor_id and
// entity_id have no foreign keys on purpose: mentions come straight from the request body and may
// name actors that no longer exist, and entities are not only objects. See 0171_comment_mentions.sql.
export const commentMentions = pgTable(
	'comment_mentions',
	{
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id').notNull(),
		entityId: uuid('entity_id').notNull(),
	},
	(t) => [primaryKey({ columns: [t.workspaceId, t.actorId, t.entityId] })],
)

// ── Plan Limit Emails ──────────────────────────────────────────────────────

// One row per workspace, billing period and kind of mail sent when a workspace uses up its plan.
// Inserting the row is the claim: the unique constraint lets exactly one server instance (and one
// run of the process) send the mail for a period, so a restart never sends it twice. A failed send
// deletes its claim so the next refusal can try again. period_end is the end of the period the plan
// was used up in. See 0163_plan_limit_emails.sql.
export const planLimitEmails = pgTable(
	'plan_limit_emails',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
		kind: text('kind').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique('plan_limit_emails_ws_period_kind_uniq').on(t.workspaceId, t.periodEnd, t.kind),
		check('plan_limit_emails_kind_check', sql`${t.kind} in ('plan_used_up')`),
	],
)

// ── Next Step Sweep Claims ─────────────────────────────────────────────────

// What the sweep for overdue or missing next steps decided about an object in a time bucket.
// The unique indexes are the claim: one decision per object, reason and bucket across all server
// instances (a day bucket for recorded rows, an hour bucket for the rest). mode: recorded (record-only period, nothing started), woken, or refused by the
// self-start limits. No actor foreign key: it is a log. See 0157_next_step_sweep_claims.sql.
export const nextStepSweepClaims = pgTable(
	'next_step_sweep_claims',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		objectId: uuid('object_id')
			.references(() => objects.id, { onDelete: 'cascade' })
			.notNull(),
		driverActorId: uuid('driver_actor_id').notNull(),
		reason: text('reason').notNull(),
		bucketStart: timestamp('bucket_start', { withTimezone: true }).notNull(),
		mode: text('mode').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('next_step_sweep_claims_recorded_idx')
			.on(t.objectId, t.reason, t.bucketStart)
			.where(sql`${t.mode} = 'recorded'`),
		uniqueIndex('next_step_sweep_claims_decided_idx')
			.on(t.objectId, t.reason, t.bucketStart)
			.where(sql`${t.mode} <> 'recorded'`),
		index('next_step_sweep_claims_workspace_created_idx').on(t.workspaceId, t.createdAt),
		check(
			'next_step_sweep_claims_reason_check',
			sql`${t.reason} in ('step_overdue', 'no_next_step', 'task_ready', 'behind_pace')`,
		),
		check('next_step_sweep_claims_mode_check', sql`${t.mode} in ('recorded', 'woken', 'refused')`),
	],
)

// One person's yes for one job: "keep going without asking me for each step". Own table, not
// object metadata, so no writer of the object can edit it and an agent cannot grant itself the
// yes. At most one live row per object (taken_back_at is null). It ends when the job closes; that
// is read from the object's status, never stored. via: chat (a person's message, quoted by
// message_id) or card (a person approved a card). No actor foreign key on taken_back_by: it is a
// record. See 0158_job_go_aheads.sql.
export const jobGoAheads = pgTable(
	'job_go_aheads',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		objectId: uuid('object_id')
			.references(() => objects.id, { onDelete: 'cascade' })
			.notNull(),
		grantedBy: uuid('granted_by')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		via: text('via').notNull(),
		messageId: bigint('message_id', { mode: 'number' }).references(() => messages.id, {
			onDelete: 'set null',
		}),
		recordedBy: uuid('recorded_by').notNull(),
		grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
		takenBackAt: timestamp('taken_back_at', { withTimezone: true }),
		takenBackBy: uuid('taken_back_by'),
	},
	(t) => [
		uniqueIndex('job_go_aheads_one_live_per_object_idx')
			.on(t.objectId)
			.where(sql`${t.takenBackAt} is null`),
		index('job_go_aheads_workspace_idx').on(t.workspaceId),
		check('job_go_aheads_via_check', sql`${t.via} in ('chat', 'card')`),
	],
)

// ── Done-when lines ────────────────────────────────────────────────────────

// One line of a job's done-when list. draft rows are written by the agent through a decision card;
// approved rows exist only after a person taps Approve. Not object metadata, so no writer of the
// object can edit what defines done. See 0159_done_when_lines.sql.
export const doneWhenLines = pgTable(
	'done_when_lines',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		objectId: uuid('object_id')
			.references(() => objects.id, { onDelete: 'cascade' })
			.notNull(),
		version: integer('version').notNull().default(1),
		position: integer('position').notNull(),
		text: text('text').notNull(),
		checkedBy: text('checked_by').notNull(),
		needsYes: boolean('needs_yes').notNull().default(false),
		reading: text('reading'),
		comparison: text('comparison'),
		listStatus: text('list_status').notNull().default('draft'),
		cardEventId: bigint('card_event_id', { mode: 'number' }),
		state: text('state').notNull().default('not_checked'),
		stateSetAt: timestamp('state_set_at', { withTimezone: true }),
		stateSetBy: uuid('state_set_by'),
		approvedBy: uuid('approved_by').references(() => actors.id, { onDelete: 'set null' }),
		approvedAt: timestamp('approved_at', { withTimezone: true }),
		createdBy: uuid('created_by').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('done_when_lines_object_idx').on(t.objectId, t.listStatus),
		index('done_when_lines_workspace_idx').on(t.workspaceId),
		check('done_when_lines_checked_by_check', sql`${t.checkedBy} in ('code', 'checker', 'person')`),
		check(
			'done_when_lines_list_status_check',
			sql`${t.listStatus} in ('draft', 'approved', 'superseded')`,
		),
		check(
			'done_when_lines_state_check',
			sql`${t.state} in ('true', 'false', 'cannot_tell', 'not_checked')`,
		),
	],
)

// "List skipped, because X": the agent's reason for not writing a done-when list on a job. One per
// job. Counted for the skip rate.
export const doneWhenSkips = pgTable(
	'done_when_skips',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		objectId: uuid('object_id')
			.references(() => objects.id, { onDelete: 'cascade' })
			.notNull(),
		reason: text('reason').notNull(),
		skippedBy: uuid('skipped_by').notNull(),
		skippedAt: timestamp('skipped_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('done_when_skips_one_per_object_idx').on(t.objectId),
		index('done_when_skips_workspace_idx').on(t.workspaceId),
	],
)

// ── Outcome checks ─────────────────────────────────────────────────────────

// One row per check round on a job with an approved done-when list: one mark per line, who made it,
// the readings used, the ending and the time. Every round is kept, so a person can pick an earlier
// one. kind blind is a person's own mark of the same lines, made without seeing the checker's, and
// is the blind sample. Not object metadata, so no writer of the object can edit a mark. See
// 0164_outcome_checks.sql.
export const outcomeChecks = pgTable(
	'outcome_checks',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		objectId: uuid('object_id')
			.references(() => objects.id, { onDelete: 'cascade' })
			.notNull(),
		kind: text('kind').notNull().default('round'),
		round: integer('round'),
		marks: jsonb('marks').notNull().default([]),
		readings: jsonb('readings').notNull().default([]),
		ending: text('ending'),
		flags: jsonb('flags').notNull().default([]),
		requestedStatus: text('requested_status'),
		checkerModel: text('checker_model'),
		sessionId: uuid('session_id'),
		createdBy: uuid('created_by').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('outcome_checks_object_idx').on(t.objectId, t.createdAt),
		index('outcome_checks_workspace_idx').on(t.workspaceId),
		uniqueIndex('outcome_checks_round_idx').on(t.objectId, t.round).where(sql`${t.kind} = 'round'`),
		check('outcome_checks_kind_check', sql`${t.kind} in ('round', 'blind')`),
		check(
			'outcome_checks_ending_check',
			sql`${t.ending} is null or ${t.ending} in ('checks_passed', 'sent_back', 'round_limit_reached', 'list_does_not_fit', 'stopped_by_person')`,
		),
	],
)

// How checking of a job ended, and whether a person accepted it. Two separate things: the check
// sets the ending and never touches accepted_by / accepted_at. One row per job.
export const jobOutcomes = pgTable(
	'job_outcomes',
	{
		objectId: uuid('object_id')
			.primaryKey()
			.references(() => objects.id, { onDelete: 'cascade' }),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		ending: text('ending'),
		endedAt: timestamp('ended_at', { withTimezone: true }),
		acceptedBy: uuid('accepted_by').references(() => actors.id, { onDelete: 'set null' }),
		acceptedAt: timestamp('accepted_at', { withTimezone: true }),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('job_outcomes_workspace_idx').on(t.workspaceId),
		check(
			'job_outcomes_ending_check',
			sql`${t.ending} is null or ${t.ending} in ('checks_passed', 'sent_back', 'round_limit_reached', 'list_does_not_fit', 'stopped_by_person')`,
		),
	],
)

// ── Session Logs ───────────────────────────────────────────────────────────

export const sessionLogs = pgTable(
	'session_logs',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		sessionId: uuid('session_id')
			.references(() => sessions.id)
			.notNull(),
		stream: text('stream').notNull(),
		content: text('content').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [
		// Serves the retention sweep's per-session (session_id, created_at < cutoff)
		// range delete.
		index('session_logs_session_idx').on(t.sessionId, t.createdAt),
		// Serves every hot read: the logs route's `since` (id >) and `before` (id <)
		// cursors, and the turn finalizer's backward walk to the nearest
		// maskin_message_id envelope. (session_id, created_at) cannot order by id.
		index('session_logs_session_id_id_idx').on(t.sessionId, t.id),
	],
)

// ── Conversations ────────────────────────────────────────────────────────

export const conversations = pgTable(
	'conversations',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		title: text('title').notNull(),
		// Who owns `title`. 'none' → never auto-titled, 'initial' → auto-titled
		// once and still eligible for one refinement, 'refined' → final auto
		// title, 'manual' → renamed by a human, never overwrite. The background
		// titler (services/conversation-titler.ts) claims a transition here with
		// a conditional UPDATE before calling the LLM, which is what makes it
		// safe to fire from every message post without a lock.
		titleAutoState: text('title_auto_state').notNull().default('none'),
		createdBy: uuid('created_by')
			.references(() => actors.id)
			.notNull(),
		// Denormalized so "my conversations ordered by last activity" is a plain
		// index scan instead of a MAX(messages.id) aggregate per row. Bumped in
		// the same transaction as every message insert.
		lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull().defaultNow(),
		// What a group chat is about: an object (task/bet/insight) or an installed
		// loop. Polymorphic, so no FK; the create route checks the target exists in
		// the workspace. NULL for ordinary chats.
		subjectType: text('subject_type'),
		subjectId: uuid('subject_id'),
		// Marks the one direct message (DM) between two actors: the two actor ids,
		// lowest first, joined with ':' (directPairKey in services/direct-chat.ts).
		// NULL for every topical chat, however many people are in it.
		directPairKey: text('direct_pair_key'),
		// Labels for grouping chats, for example a team name. A JSON array of short strings,
		// written only through PATCH /api/conversations/:id (strict) and read through
		// normalizeTags. Same shape as a flow's metadata.tags and an agent's metadata.tags.
		tags: jsonb('tags').notNull().default(sql`'[]'::jsonb`),
		// The one message pinned at the top of the chat, shared by everyone in it. Null when
		// nothing is pinned. A message deleted or removed with the chat clears it. See migration 0180.
		pinnedMessageId: bigint('pinned_message_id', { mode: 'number' }).references(
			(): AnyPgColumn => messages.id,
			{ onDelete: 'set null' },
		),
		// Soft delete: set when a person deletes the chat for everyone. The row and its messages stay
		// so an admin can restore it for 30 days; every read and the two unique indexes below skip a
		// deleted chat, so it never blocks a new DM or subject chat. See migration 0180.
		deletedAt: timestamp('deleted_at', { withTimezone: true }),
		deletedBy: uuid('deleted_by').references(() => actors.id, { onDelete: 'set null' }),
		// The one end state a person asked this chat for (Gmail inbox count for one account), set by
		// the agent at the start of a turn and read by the end-of-turn check. Null when none. The
		// shape is EndStateCheck in lib/end-state-check.ts. See migration 0201.
		endStateCheck: jsonb('end_state_check'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('conversations_ws_last_message_at_idx').on(t.workspaceId, t.lastMessageAt),
		// One DM per pair of actors in a workspace (a deleted chat does not count).
		uniqueIndex('conversations_direct_pair_uniq')
			.on(t.workspaceId, t.directPairKey)
			.where(sql`${t.directPairKey} IS NOT NULL AND ${t.deletedAt} IS NULL`),
		// One group chat per subject: asking for it again finds the existing one (a deleted chat
		// does not count).
		uniqueIndex('conversations_subject_uniq')
			.on(t.workspaceId, t.subjectType, t.subjectId)
			.where(sql`${t.subjectId} IS NOT NULL AND ${t.deletedAt} IS NULL`),
		check(
			'conversations_subject_check',
			sql`(${t.subjectType} IS NULL AND ${t.subjectId} IS NULL) OR (${t.subjectType} IN ('object', 'loop') AND ${t.subjectId} IS NOT NULL)`,
		),
		check(
			'conversations_title_auto_state_check',
			sql`${t.titleAutoState} IN ('none', 'initial', 'refined', 'manual')`,
		),
	],
)

export type Conversation = typeof conversations.$inferSelect
export type NewConversation = typeof conversations.$inferInsert

// ── Conversation Participants ──────────────────────────────────────────────
//
// Per-user pin/archive/read state lives here rather than on `conversations` —
// two humans in the same conversation can have independently pinned/archived/
// read state. `leftAt` is a soft-remove (not a DELETE) so a re-added
// participant keeps their prior pin/archive/read history and a removed
// participant keeps a stable author FK on their historical messages.

export const conversationParticipants = pgTable(
	'conversation_participants',
	{
		conversationId: uuid('conversation_id')
			.references(() => conversations.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id)
			.notNull(),
		addedBy: uuid('added_by').references(() => actors.id),
		joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
		leftAt: timestamp('left_at', { withTimezone: true }),
		pinned: boolean('pinned').notNull().default(false),
		archived: boolean('archived').notNull().default(false),
		// When this person put the chat on Later; null when they have not. The chat counts as Later
		// only while no message has arrived since (later_at is not before conversations.last_message_at),
		// so a new message brings it back without writing to anyone's row. Set from the database
		// clock so it compares with last_message_at on the same clock. See migration 0165.
		laterAt: timestamp('later_at', { withTimezone: true }),
		// When this person muted the chat; null when they have not. Their own mark on their own row,
		// never visible to others, and nothing ends it but them. See migration 0180.
		mutedAt: timestamp('muted_at', { withTimezone: true }),
		// High-water mark into messages.id (bigserial, monotonic).
		lastReadMessageId: bigint('last_read_message_id', { mode: 'number' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.conversationId, t.actorId] }),
		// Leading column actorId (reverse of the PK's leading column) — required
		// for "list my active conversations" to be an index scan.
		index('conversation_participants_actor_active_idx')
			.on(t.actorId, t.conversationId)
			.where(sql`${t.leftAt} IS NULL`),
	],
)

export type ConversationParticipant = typeof conversationParticipants.$inferSelect
export type NewConversationParticipant = typeof conversationParticipants.$inferInsert

// ── Messages ────────────────────────────────────────────────────────────────
//
// One row per chat turn in a conversation, human- or agent-authored.
// `sessionId` links an agent-authored message back to the session that
// produced it (NULL for human messages) — cost/token drill-down is a join at
// read time, same nullable-FK shape as notifications.sessionId and
// agentFiles.sessionId. sessionId is intentionally NOT unique: an
// interactive session is long-lived and reused across many replies in the
// same conversation (see conversation-responder.ts), so many messages
// legitimately share one session_id over that session's lifetime.

export const messages = pgTable(
	'messages',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		conversationId: uuid('conversation_id')
			.references(() => conversations.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id)
			.notNull(),
		kind: text('kind').notNull().default('message'),
		content: text('content').notNull(),
		metadata: jsonb('metadata'),
		sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		// Set when the author edits the message; null for never-edited messages.
		editedAt: timestamp('edited_at', { withTimezone: true }),
		// Set when the author deletes the message. The row stays (threads and read markers keep
		// pointing at it) but its content is cleared and its metadata nulled. Null while live.
		deletedAt: timestamp('deleted_at', { withTimezone: true }),
		// Set on a reply inside a thread: the id of the thread's root message in the
		// same conversation. Roots are never replies themselves (one level only), so
		// this never chains. Cascades with the root.
		threadRootId: bigint('thread_root_id', { mode: 'number' }).references(
			(): AnyPgColumn => messages.id,
			{ onDelete: 'cascade' },
		),
		// A thread reply the author also posted to the main timeline ("also send to
		// channel"). Only meaningful when thread_root_id is set.
		threadAlsoInChannel: boolean('thread_also_in_channel').notNull().default(false),
	},
	(t) => [
		index('messages_conversation_id_idx').on(t.conversationId, t.id),
		index('messages_thread_root_idx')
			.on(t.threadRootId, t.id)
			.where(sql`${t.threadRootId} IS NOT NULL`),
		index('messages_session_id_idx').on(t.sessionId),
		// Chat id + trigram index for the chat message-text search (services/search.ts, deepHit).
		// Migrations 0122 and 0123 (extensions), 0124 (this index, built CONCURRENTLY).
		index('messages_conv_content_trgm_idx').using(
			'gin',
			t.conversationId,
			t.content.op('gin_trgm_ops'),
		),
		// Idempotency guard for auto-posted end-of-turn agent output. Load-bearing:
		// the Docker log stream replays a live session's ENTIRE log on first
		// connect (`tail: 'all'`), so without this an apps/dev restart would
		// re-post every past turn of every live chat. See migration 0061.
		// A comment copied into an object's chat lands once, however often the copy runs.
		uniqueIndex('messages_comment_event_uniq')
			.on(t.conversationId, sql`((${t.metadata}->>'comment_event_id'))`)
			.where(sql`(${t.metadata}->>'comment_event_id') IS NOT NULL`),
		uniqueIndex('messages_final_output_dedupe_uniq')
			.on(t.sessionId, sql`((${t.metadata}->'final_output'->>'dedupe_key'))`)
			.where(sql`(${t.metadata}->'final_output'->>'dedupe_key') IS NOT NULL`),
		check('messages_kind_check', sql`${t.kind} IN ('message', 'system')`),
	],
)

export type Message = typeof messages.$inferSelect
export type NewMessage = typeof messages.$inferInsert

// One emoji one actor put on one message. The primary key makes adding idempotent and lets
// the same person use several different emoji on a message.
export const messageReactions = pgTable(
	'message_reactions',
	{
		messageId: bigint('message_id', { mode: 'number' })
			.references(() => messages.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		emoji: text('emoji').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.messageId, t.actorId, t.emoji] })],
)

// Per-actor read cursor for one thread. Advance-only (GREATEST on write), like
// conversation_participants.last_read_message_id. A missing row means the actor
// has not opened the thread; replies by others then all count as unread.
export const messageThreadReads = pgTable(
	'message_thread_reads',
	{
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		rootMessageId: bigint('root_message_id', { mode: 'number' })
			.references(() => messages.id, { onDelete: 'cascade' })
			.notNull(),
		lastReadMessageId: bigint('last_read_message_id', { mode: 'number' }).notNull(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.actorId, t.rootMessageId] })],
)

// Chat turns waiting for an agent's interactive conversation session to
// become writable. A message that arrives while the (conversation, agent)
// session is still booting (pending/starting/queued) is buffered here by the
// conversation responder instead of being dropped, and drained via
// writeInput once the session's stdin attaches — see
// SessionManager.drainPendingConversationTurns. Rows are claimed with
// DELETE ... RETURNING so concurrent drains can't double-deliver.
export const conversationPendingTurns = pgTable(
	'conversation_pending_turns',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		conversationId: uuid('conversation_id')
			.references(() => conversations.id, { onDelete: 'cascade' })
			.notNull(),
		// The agent the turn is addressed to (not the message's author).
		actorId: uuid('actor_id')
			.references(() => actors.id)
			.notNull(),
		messageId: bigint('message_id', { mode: 'number' })
			.references(() => messages.id, { onDelete: 'cascade' })
			.notNull(),
		// The thread the turn belongs to, as sessions.thread_root_id; NULL = the main
		// chat. A session drains only the turns of its own thread. Migration 0119.
		threadRootId: bigint('thread_root_id', { mode: 'number' }),
		// The exact stream-json user envelope to deliver via writeInput.
		payload: jsonb('payload').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		// Idempotency: one buffered turn per (conversation, agent, message) —
		// doubles as the (conversation, agent) drain-lookup index.
		uniqueIndex('conversation_pending_turns_conv_actor_msg_uniq').on(
			t.conversationId,
			t.actorId,
			t.messageId,
		),
	],
)

export type ConversationPendingTurn = typeof conversationPendingTurns.$inferSelect

// ── Agent Files ────────────────────────────────────────────────────────────

export const agentFiles = pgTable(
	'agent_files',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		actorId: uuid('actor_id')
			.references(() => actors.id)
			.notNull(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		fileType: text('file_type').notNull(),
		path: text('path').notNull(),
		storageKey: text('storage_key').notNull(),
		sizeBytes: integer('size_bytes'),
		sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [
		index('agent_files_actor_type_idx').on(t.actorId, t.fileType),
		unique('agent_files_actor_path_uniq').on(t.actorId, t.workspaceId, t.path),
	],
)

// ── Workspace Skills ───────────────────────────────────────────────────────

export const workspaceSkills = pgTable(
	'workspace_skills',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		description: text('description'),
		content: text('content').notNull(),
		storageKey: text('storage_key').notNull(),
		sizeBytes: integer('size_bytes').notNull(),
		isValid: boolean('is_valid').notNull().default(true),
		isFolder: boolean('is_folder').notNull().default(false),
		fileCount: integer('file_count'),
		// Per-row marker keys for managed-package installs; nullable everywhere.
		metadata: jsonb('metadata'),
		createdBy: uuid('created_by').references(() => actors.id),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('workspace_skills_ws_name_uniq').on(t.workspaceId, t.name),
		check('workspace_skills_name_format', sql`${t.name} ~ '^[a-z0-9-]{1,64}$'`),
	],
)

export type WorkspaceSkill = typeof workspaceSkills.$inferSelect
export type NewWorkspaceSkill = typeof workspaceSkills.$inferInsert

// ── Agent Skills ───────────────────────────────────────────────────────────

export const agentSkills = pgTable(
	'agent_skills',
	{
		actorId: uuid('actor_id')
			.notNull()
			.references(() => actors.id, { onDelete: 'cascade' }),
		workspaceSkillId: uuid('workspace_skill_id')
			.notNull()
			.references(() => workspaceSkills.id, { onDelete: 'cascade' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.actorId, t.workspaceSkillId] }),
		index('agent_skills_actor_idx').on(t.actorId),
	],
)

export type AgentSkill = typeof agentSkills.$inferSelect
export type NewAgentSkill = typeof agentSkills.$inferInsert

// ── Voice Sessions ──────────────────────────────────────────────────────────
//
// One row per 1:1 voice call between a workspace human and a voice-enabled
// agent. `status` moves pending → active → ended; the partial unique index
// (`voice_sessions_active_per_human_uniq`) is the concurrency guard for "one
// live call per human" and produces the 409 branch on POST /api/voice-sessions
// without an application-level TOCTOU shim. The audio/token/cost columns are
// populated by the session-end pipeline (Task 4); this table's writers here
// only fill the routing + auth fields at mint.
export const voiceSessions = pgTable('voice_sessions', {
	id: uuid('id').defaultRandom().primaryKey(),
	workspaceId: uuid('workspace_id')
		.notNull()
		.references(() => workspaces.id, { onDelete: 'cascade' }),
	agentActorId: uuid('agent_actor_id')
		.notNull()
		.references(() => actors.id),
	humanActorId: uuid('human_actor_id')
		.notNull()
		.references(() => actors.id),
	conversationId: uuid('conversation_id').references(() => conversations.id, {
		onDelete: 'set null',
	}),
	status: text('status').notNull(),
	vendor: text('vendor').notNull().default('openai_realtime'),
	vendorSessionId: text('vendor_session_id'),
	model: text('model'),
	transcriptStorageKey: text('transcript_storage_key'),
	inputAudioSeconds: integer('input_audio_seconds'),
	outputAudioSeconds: integer('output_audio_seconds'),
	// Running totals written as the call goes (each completed turn, each tool
	// call), so ending a call does not depend on server memory.
	inputAudioMs: integer('input_audio_ms').notNull().default(0),
	outputAudioMs: integer('output_audio_ms').notNull().default(0),
	turnCount: integer('turn_count').notNull().default(0),
	toolCallsCount: integer('tool_calls_count').notNull().default(0),
	inputTokens: integer('input_tokens'),
	outputTokens: integer('output_tokens'),
	totalCostUsd: numeric('total_cost_usd', { precision: 12, scale: 6 }),
	endedReason: text('ended_reason'),
	startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
	endedAt: timestamp('ended_at', { withTimezone: true }),
	timeoutAt: timestamp('timeout_at', { withTimezone: true }).notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export type VoiceSession = typeof voiceSessions.$inferSelect
export type NewVoiceSession = typeof voiceSessions.$inferInsert

// ── Voice tool call log ─────────────────────────────────────────────────────
//
// One row per tool call the voice model made during a call: what it asked for
// (redacted, size-capped), whether it worked, and the first part of what the
// model was told back. An internal diagnostic log, not an entity: rows are never
// edited, so there is no events row, and they are swept after 30 days
// (services/voice-tool-call-log-cleaner.ts). Written best-effort; a missing row
// never means the call failed.
export const voiceToolCalls = pgTable(
	'voice_tool_calls',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		voiceSessionId: uuid('voice_session_id')
			.notNull()
			.references(() => voiceSessions.id, { onDelete: 'cascade' }),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		// The id the realtime model gave the call; ties a row to the transcript.
		callId: text('call_id'),
		startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
		toolName: text('tool_name').notNull(),
		// Redacted and capped; see lib/voice-tool-call-redaction.ts.
		argsSummary: jsonb('args_summary').$type<unknown>(),
		success: boolean('success').notNull(),
		errorCode: text('error_code'),
		errorMessage: text('error_message'),
		// Length of the tool's output before voice's cap, and whether the cap cut it.
		outputChars: integer('output_chars').notNull(),
		outputTruncated: boolean('output_truncated').notNull().default(false),
		latencyMs: integer('latency_ms').notNull(),
		outputPreview: text('output_preview'),
	},
	(t) => [
		index('voice_tool_calls_session_started_idx').on(t.voiceSessionId, t.startedAt),
		index('voice_tool_calls_started_at_idx').on(t.startedAt),
	],
)

export type VoiceToolCall = typeof voiceToolCalls.$inferSelect
export type NewVoiceToolCall = typeof voiceToolCalls.$inferInsert

// ── Imports ───────────────────────────────────────────────────────────

export const imports = pgTable(
	'imports',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		status: text('status')
			.$type<'uploading' | 'mapping' | 'importing' | 'completed' | 'failed'>()
			.notNull(),
		fileName: text('file_name').notNull(),
		fileType: text('file_type').notNull(),
		fileStorageKey: text('file_storage_key').notNull(),
		totalRows: integer('total_rows'),
		processedRows: integer('processed_rows').notNull().default(0),
		successCount: integer('success_count').notNull().default(0),
		errorCount: integer('error_count').notNull().default(0),
		// Rows that matched an existing object via the mapping's `matchOn` key
		skippedCount: integer('skipped_count').notNull().default(0),
		updatedCount: integer('updated_count').notNull().default(0),
		mapping: jsonb('mapping'),
		preview: jsonb('preview'),
		errors: jsonb('errors'),
		source: text('source').notNull().default('file'),
		createdBy: uuid('created_by')
			.references(() => actors.id)
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
		completedAt: timestamp('completed_at', { withTimezone: true }),
	},
	(t) => [
		index('imports_ws_status_idx').on(t.workspaceId, t.status),
		check(
			'imports_status_check',
			sql`${t.status} IN ('uploading', 'mapping', 'importing', 'completed', 'failed')`,
		),
	],
)

// ── MCP Telemetry ─────────────────────────────────────────────────────────
//
// Records the two events the MCP server emits on every response:
//   - event_type='tool_call'  — per tool response, with hasRichRender + durationMs.
//                                Powers the bet's "50%+ of MCP tool calls render
//                                a rich card" success metric.
//   - event_type='mutation'   — per successful update_objects / delete_object
//                                call. Powers the "20%+ of MCP sessions include
//                                at least one in-chat object mutation" metric.
//
// `session_id` is whatever stable identifier the MCP transport surfaces (the
// MCP session id when present, else a per-process correlation id) and is text,
// not uuid, because we do not control the upstream id format.
export const mcpTelemetry = pgTable(
	'mcp_telemetry',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		// Aggregate-only metric rows — cascade-delete with the workspace so
		// dashboards never read telemetry for a workspace the user has removed.
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		eventType: text('event_type').notNull(),
		toolName: text('tool_name').notNull(),
		sessionId: text('session_id'),
		hasRichRender: boolean('has_rich_render'),
		durationMs: integer('duration_ms'),
		objectType: text('object_type'),
		mutationKind: text('mutation_kind'),
		// tool_call rows of the six list-family tools only: whether the call carried a
		// cursor or offset. Null for every other row. `object_type` on those rows is the
		// type the call listed (see listCallObjectType in @maskin/shared).
		hasCursor: boolean('has_cursor'),
		data: jsonb('data'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('mcp_telemetry_ws_created_at_idx').on(t.workspaceId, t.createdAt),
		index('mcp_telemetry_ws_event_type_idx').on(t.workspaceId, t.eventType, t.createdAt),
	],
)

// ── Subscriptions ─────────────────────────────────────────────────────────
//
// Polymorphic per-actor subscriptions keyed on (entity_type, entity_id).
// `source` tracks how the row was created — 'author' (creator), 'commenter'
// (auto-attached when they comment), 'mentioned' (auto-attached when they are
// @-mentioned in a comment), or 'manual' (explicit subscribe). Manual/author
// should never be downgraded by a later auto-subscribe.

export const subscriptions = pgTable(
	'subscriptions',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id)
			.notNull(),
		entityType: text('entity_type').notNull(),
		entityId: uuid('entity_id').notNull(),
		source: text('source').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [
		unique('subscriptions_actor_entity_uniq').on(t.actorId, t.entityType, t.entityId),
		index('subscriptions_ws_actor_idx').on(t.workspaceId, t.actorId),
		index('subscriptions_entity_idx').on(t.entityType, t.entityId),
		check(
			'subscriptions_source_check',
			sql`${t.source} IN ('manual', 'author', 'commenter', 'mentioned')`,
		),
	],
)

export type Subscription = typeof subscriptions.$inferSelect
export type NewSubscription = typeof subscriptions.$inferInsert

// ── Read State ────────────────────────────────────────────────────────────
//
// Per-actor high-water-mark per subscribable entity. `last_read_event_id`
// references events.id (bigint, monotonic) so the unread query is just a
// simple `> last_read_event_id`. No FK to events — events are not deleted.

export const readState = pgTable(
	'read_state',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id)
			.notNull(),
		entityType: text('entity_type').notNull(),
		entityId: uuid('entity_id').notNull(),
		lastReadEventId: bigint('last_read_event_id', { mode: 'number' }).notNull(),
		lastReadAt: timestamp('last_read_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [
		unique('read_state_actor_entity_uniq').on(t.actorId, t.entityType, t.entityId),
		index('read_state_ws_actor_idx').on(t.workspaceId, t.actorId),
	],
)

export type ReadState = typeof readState.$inferSelect
export type NewReadState = typeof readState.$inferInsert

// ── Star State ────────────────────────────────────────────────────────────
//
// Per-actor "starred" flag on a polymorphic (entity_type, entity_id) target.
// Mirrors `read_state` in shape and reason: server-persisted per-caller state
// so a toggle from one device shows up on the caller's other devices without
// a client-only localStorage cache. Presence of the row means starred; unstar
// is a row DELETE (see services/star-state.ts), no soft-flag or unstarred_at
// column — boolean semantics match the payload's `is_starred_by_me` scalar.
//
// `entity_type = 'object'` at ship; `comment` / `session` are deliberately
// left open in the schema so the same table backs future starrable entities
// without a migration, but no code path writes them yet.

export const starState = pgTable(
	'star_state',
	{
		actorId: uuid('actor_id')
			.references(() => actors.id)
			.notNull(),
		entityType: text('entity_type').notNull(),
		entityId: uuid('entity_id').notNull(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		starredAt: timestamp('starred_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.actorId, t.entityType, t.entityId] }),
		index('star_state_lookup_idx').on(t.workspaceId, t.actorId),
		index('star_state_reverse_idx').on(t.entityType, t.entityId),
	],
)

export type StarState = typeof starState.$inferSelect
export type NewStarState = typeof starState.$inferInsert

// ── Notifications ─────────────────────────────────────────────────────────

export const notifications = pgTable(
	'notifications',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		type: text('type').notNull(),
		title: text('title').notNull(),
		content: text('content'),
		metadata: jsonb('metadata'),
		sourceActorId: uuid('source_actor_id')
			.references(() => actors.id)
			.notNull(),
		targetActorId: uuid('target_actor_id').references(() => actors.id),
		objectId: uuid('object_id').references(() => objects.id, { onDelete: 'set null' }),
		sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
		// The work item the notification belongs to. Nothing writes it yet. Migration 0207.
		workItemId: uuid('work_item_id').references((): AnyPgColumn => workItems.id, {
			onDelete: 'set null',
		}),
		status: text('status').notNull(),
		resolvedAt: timestamp('resolved_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
	},
	(t) => [
		index('notifications_ws_status_idx').on(t.workspaceId, t.status),
		// ON DELETE SET NULL FK to work_items. Built CONCURRENTLY in migration 0209.
		index('notifications_work_item_id_idx')
			.on(t.workItemId)
			.where(sql`${t.workItemId} IS NOT NULL`),
		index('notifications_target_actor_idx').on(t.targetActorId, t.status),
		// ON DELETE SET NULL FK to sessions. Built CONCURRENTLY in migration 0162.
		index('notifications_session_id_idx')
			.on(t.sessionId)
			.where(sql`${t.sessionId} IS NOT NULL`),
		// ON DELETE SET NULL FK to objects. Built CONCURRENTLY in migration 0167.
		index('notifications_object_id_idx')
			.on(t.objectId)
			.where(sql`${t.objectId} IS NOT NULL`),
		// GET /api/for-you: one person's live For You cards. Built CONCURRENTLY in migration 0187.
		index('notifications_for_you_idx')
			.on(t.targetActorId, t.workspaceId)
			.where(
				sql`${t.type} = 'needs_input' AND ${t.status} IN ('pending', 'seen') AND (${t.metadata} ->> 'kind') = 'for_you'`,
			),
	],
)

// ── Work items ────────────────────────────────────────────────────────────
//
// One record per agent start: which object, which agent, why, what it waits for, how it ended.
// work_item_claims holds one row per object a live item covers; its unique index is the "one
// active item per piece of work" rule, and a claim row lives only while its item is live.
// See 0207_work_items.sql and docs/reference/work.md.
export const workItems = pgTable(
	'work_items',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		objectId: uuid('object_id').references(() => objects.id, { onDelete: 'set null' }),
		assigneeActorId: uuid('assignee_actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		cause: text('cause').notNull(),
		triggerId: uuid('trigger_id').references(() => triggers.id, { onDelete: 'set null' }),
		loopId: uuid('loop_id'),
		sourceEventId: bigint('source_event_id', { mode: 'number' }),
		sourceCommentEventId: bigint('source_comment_event_id', { mode: 'number' }),
		parentWorkItemId: uuid('parent_work_item_id').references((): AnyPgColumn => workItems.id, {
			onDelete: 'set null',
		}),
		parentSessionId: uuid('parent_session_id'),
		conversationId: uuid('conversation_id'),
		dedupKey: text('dedup_key').notNull(),
		claimKey: text('claim_key').notNull(),
		mode: text('mode').notNull(),
		state: text('state').notNull().default('running'),
		attemptCount: integer('attempt_count').notNull().default(1),
		maxAttempts: integer('max_attempts').notNull().default(3),
		pendingCauses: jsonb('pending_causes').notNull().default([]),
		coalescedInto: uuid('coalesced_into').references((): AnyPgColumn => workItems.id, {
			onDelete: 'set null',
		}),
		deferredUntil: timestamp('deferred_until', { withTimezone: true }),
		deferredReason: text('deferred_reason'),
		blockedOnActorId: uuid('blocked_on_actor_id').references(() => actors.id, {
			onDelete: 'set null',
		}),
		blockedOnObjectId: uuid('blocked_on_object_id').references(() => objects.id, {
			onDelete: 'set null',
		}),
		blockedOnWorkItemId: uuid('blocked_on_work_item_id').references(
			(): AnyPgColumn => workItems.id,
			{ onDelete: 'set null' },
		),
		blockedReason: text('blocked_reason'),
		blockedQuestion: text('blocked_question'),
		lastOutcome: jsonb('last_outcome').$type<WorkItemOutcome>(),
		// What the running agent said it did and what is left (report_work). Survives the close, so
		// a retry can read it. Added in migration 0212.
		progress: jsonb('progress').$type<WorkItemProgress>(),
		// Fingerprint of the facts of the last attempt that got a continue verdict. Added in 0209.
		continueSig: text('continue_sig'),
		startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
		closedAt: timestamp('closed_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('work_items_dedup_key_idx').on(t.workspaceId, t.dedupKey),
		index('work_items_object_idx')
			.on(t.objectId, t.createdAt.desc())
			.where(sql`${t.objectId} IS NOT NULL`),
		// SET NULL FK to objects: a deleted object finds its blocked items here. Built CONCURRENTLY
		// in migration 0210.
		index('work_items_blocked_on_object_idx')
			.on(t.blockedOnObjectId)
			.where(sql`${t.blockedOnObjectId} IS NOT NULL`),
		index('work_items_live_idx')
			.on(t.workspaceId, t.assigneeActorId)
			.where(sql`${t.state} IN ('queued', 'running', 'deferred', 'blocked')`),
		check(
			'work_items_state_check',
			sql`${t.state} IN ('queued', 'running', 'deferred', 'blocked', 'done', 'failed', 'cancelled', 'coalesced')`,
		),
		check('work_items_mode_check', sql`${t.mode} IN ('shadow', 'enforce')`),
		check(
			'work_items_cause_check',
			sql`${t.cause} IN ('trigger_event', 'trigger_cron', 'trigger_reminder', 'mention', 'human_comment', 'human_gate', 'handoff', 'manual', 'notification_response', 'sla_stale', 'no_dispatch_path', 'backfill', 'continue')`,
		),
	],
)

export const workItemClaims = pgTable(
	'work_item_claims',
	{
		workItemId: uuid('work_item_id')
			.references(() => workItems.id, { onDelete: 'cascade' })
			.notNull(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		claimKey: text('claim_key').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.workItemId, t.claimKey] }),
		uniqueIndex('work_item_claims_claim_key_idx').on(t.workspaceId, t.claimKey),
	],
)

export interface WorkItemOutcome {
	status: 'completed' | 'failed' | 'timeout' | 'user_stopped'
	reason_code: string | null
	human_message: string | null
	summary: string | null
	produced_object_ids?: string[]
	reported_by: 'platform' | 'agent'
	// The independent verdict on the attempt (bet Judge and budget per attempt). One per item: a
	// second write updates these fields, it never adds a second verdict.
	judge_label?: 'done' | 'continue' | 'blocked' | 'failed'
	// What the agent said about itself through report_work, null when it never called it.
	self_report?: 'done' | 'continue' | 'blocked' | null
	// A short code saying why the judge chose the label (facts agree, model decided, and so on).
	judge_reason?: string
	// 'facts' when the cheap check settled it, 'model' when the classifier decided.
	judge_source?: 'facts' | 'model'
}

/** The progress note an agent writes with report_work: capped text, ids and names only. */
export interface WorkItemProgress {
	done: string | null
	left: string | null
	branch: string | null
	files: string[]
	self_report: 'done' | 'continue' | 'blocked' | null
	updated_at: string
}

// ── Files ─────────────────────────────────────────────────────────────────
//
// Workspace-scoped files authored by agents (or members) and shared via a
// stable URL. Bytes live in S3 under `workspaces/{workspaceId}/files/{id}`;
// this row holds metadata only.
export const files = pgTable(
	'files',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		description: text('description'),
		mimeType: text('mime_type').notNull(),
		// bigint: files can exceed the 2 GiB an integer holds. mode 'number' is exact up to 2^53.
		sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
		storageKey: text('storage_key').notNull(),
		// sha256 (lowercase hex) of the stored bytes. Set on every write; null
		// only for rows that predate the column, which are hashed from storage
		// on first read or first save. Echoed by clients as if_match.
		contentHash: text('content_hash'),
		// What the file is *for*, when that matters beyond its mime type. `'briefing'`
		// marks an HTML page written to be read in For you; nothing else is surfaced
		// there, so a loop's incidental output files stay out of the row. Null for
		// ordinary files.
		kind: text('kind'),
		// Free-form labels, trimmed and lowercased on write (see fileTagsSchema). Empty for
		// a file nobody tagged. GIN-indexed for the "has all" (@>) and "has any" (&&) filters.
		tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
		// Pinned review annotations (humans pin comments on rendered HTML files).
		// Stored on the row so they round-trip with the file for every reader —
		// UI and MCP get_file — without an extra S3 fetch.
		annotations: jsonb('annotations').notNull().default([]).$type<FileAnnotation[]>(),
		createdBy: uuid('created_by')
			.references(() => actors.id)
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('files_ws_created_at_idx').on(t.workspaceId, t.createdAt),
		index('files_ws_name_idx').on(t.workspaceId, t.name),
		index('files_ws_kind_created_at_idx').on(t.workspaceId, t.kind, t.createdAt),
		index('files_tags_gin_idx').using('gin', t.tags),
	],
)

export type File = typeof files.$inferSelect
export type NewFile = typeof files.$inferInsert

// ── File Uploads ────────────────────────────────────────────────────────────
// An in-flight direct-to-storage upload of a large file. The browser PUTs parts
// straight to S3 (multipart); this row remembers what the caller declared so
// that completing the upload can check the stored object against it and only
// then create the `files` row. `file_id` is the id the file will have.
export const fileUploads = pgTable(
	'file_uploads',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		fileId: uuid('file_id').notNull().unique(),
		name: text('name').notNull(),
		description: text('description'),
		kind: text('kind'),
		// Copied onto the file row when the upload completes.
		tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
		mimeType: text('mime_type').notNull(),
		sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
		storageKey: text('storage_key').notNull(),
		s3UploadId: text('s3_upload_id').notNull(),
		partSize: integer('part_size').notNull(),
		partCount: integer('part_count').notNull(),
		// pending → completing → completed, or → aborted. Only pending uploads can be
		// completed; completing means one request is stitching it right now.
		status: text('status').notNull().default('pending'),
		createdBy: uuid('created_by')
			.references(() => actors.id)
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		// When a complete request took the upload. A completing row older than a
		// complete can take belongs to a request that died.
		claimedAt: timestamp('claimed_at', { withTimezone: true }),
	},
	(t) => [
		index('file_uploads_ws_status_idx').on(t.workspaceId, t.status),
		index('file_uploads_open_idx')
			.on(t.expiresAt)
			.where(sql`${t.status} IN ('pending', 'completing')`),
		check(
			'file_uploads_status_check',
			sql`${t.status} IN ('pending', 'completing', 'completed', 'aborted')`,
		),
	],
)

export type FileUpload = typeof fileUploads.$inferSelect
export type NewFileUpload = typeof fileUploads.$inferInsert

// ── Extensions ──────────────────────────────────────────────────────────────
// Workspace-owned custom (bring-your-own) integrations. One row can carry an
// MCP server config, a webhook config, or both. The slug is the join key to
// `integrations.provider = 'extension:{slug}'` (the encrypted signing secret /
// API key) and `webhook_deliveries.provider = 'extension:{slug}'`, so it is
// immutable after creation. `webhook_token` is the opaque URL segment of
// POST /api/webhooks/x/:token and is globally unique because the route resolves
// it before it knows the workspace. See drizzle/0092_extensions.sql.

export const extensions = pgTable(
	'extensions',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		slug: text('slug').notNull(),
		name: text('name').notNull(),
		status: text('status').$type<'active' | 'disabled' | 'draft'>().notNull().default('draft'),
		mcpConfig: jsonb('mcp_config').$type<McpConfig | null>(),
		webhookConfig: jsonb('webhook_config').$type<ExtensionWebhookConfig | null>(),
		webhookToken: text('webhook_token'),
		toolGrants: jsonb('tool_grants').$type<ToolGrants>().notNull().default({}),
		// Runtime-populated skip reason (e.g. tool cap exceeded) so the UI can
		// show an inline warning without adding a status value.
		mcpLastError: text('mcp_last_error'),
		createdBy: uuid('created_by').references(() => actors.id),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('extensions_workspace_slug_uniq').on(t.workspaceId, t.slug),
		uniqueIndex('extensions_webhook_token_uniq')
			.on(t.webhookToken)
			.where(sql`${t.webhookToken} IS NOT NULL`),
		index('extensions_workspace_status_idx').on(t.workspaceId, t.status),
	],
)
export type Extension = typeof extensions.$inferSelect
export type NewExtension = typeof extensions.$inferInsert

// ── Blocked tool calls ──────────────────────────────────────────────────────
// One row per tool call the guard wrapper refused on a custom extension. Rows
// older than 30 days are dropped by BlockedToolCallsCleaner. session_id is
// nullable and set null on session delete so the audit row outlives the
// session. See drizzle/0093_blocked_tool_calls.sql.

export const blockedToolCalls = pgTable(
	'blocked_tool_calls',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		extensionId: uuid('extension_id')
			.references(() => extensions.id, { onDelete: 'cascade' })
			.notNull(),
		agentId: uuid('agent_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		toolName: text('tool_name').notNull(),
		sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
		blockedAt: timestamp('blocked_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('blocked_tool_calls_ext_agent_idx').on(
			t.extensionId,
			t.agentId,
			sql`${t.blockedAt} DESC`,
		),
		index('blocked_tool_calls_ws_time_idx').on(t.workspaceId, sql`${t.blockedAt} DESC`),
	],
)
export type BlockedToolCall = typeof blockedToolCalls.$inferSelect
export type NewBlockedToolCall = typeof blockedToolCalls.$inferInsert

// ── Webhook Deliveries ──────────────────────────────────────────────────────
// Idempotency ledger for inbound webhook deliveries. Each row claims a single
// (provider, external_id, workspace_id) tuple so that retries (which reuse the
// same external_id) are short-circuited per workspace instead of being
// reprocessed and creating duplicate events or duplicate downloaded files.
// The key is per-workspace because a single external install (e.g. one Slack
// team) can be connected to multiple Maskin workspaces, and a failed insert
// for one workspace must not block retries for that workspace while still
// deduping workspaces that already succeeded.

export const webhookDeliveries = pgTable(
	'webhook_deliveries',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		provider: text('provider').notNull(),
		externalId: text('external_id').notNull(),
		workspaceId: uuid('workspace_id').notNull(),
		receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
		// Set when downstream work (events insert + any fan-out side effects) commits.
		// NULL means the claim was committed but its work never finished — either
		// still in flight (within threshold) or orphaned by a restart (past threshold).
		// The reconciler releases orphans so the provider's retry can reprocess them.
		processedAt: timestamp('processed_at', { withTimezone: true }),
	},
	(t) => [
		unique('webhook_deliveries_provider_external_id_workspace_id_uniq').on(
			t.provider,
			t.externalId,
			t.workspaceId,
		),
		index('webhook_deliveries_received_at_idx').on(t.receivedAt),
	],
)

// ── Workspace Overage Usage (retired) ───────────────────────────────────────
// Idempotency ledger for the old Stripe-metered overage billing mechanism —
// once a pro/team workspace exceeded its hard cap, each new block of usage
// claimed a row here before being reported to Stripe as a meter event.
// Retired in favor of the prepaid usage-credits model (see
// `workspaceCreditLedger` below); no longer written to. Kept, unmigrated, so
// historical rows stay queryable for support/finance.

export const workspaceOverageUsage = pgTable(
	'workspace_overage_usage',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		// Unix seconds — matches `billing.period_start` so a ledger row is scoped
		// to the exact Stripe billing period it was incurred in.
		periodStart: integer('period_start').notNull(),
		// 1-based index of the overage block within this period.
		blockIndex: integer('block_index').notNull(),
		// Cumulative maskin_plan overage tokens observed when this block was
		// claimed — audit trail only, not used for billing math after the fact.
		tokensAtBlock: integer('tokens_at_block').notNull(),
		// Session whose completion crossed this block. Nullable because the
		// reconciler's retries don't have a specific session in hand.
		sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
		stripeMeterEventId: text('stripe_meter_event_id'),
		// NULL = claimed but not yet confirmed billed (in flight, or orphaned by
		// a crash — the reconciler retries these past a staleness threshold).
		reportedAt: timestamp('reported_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique('workspace_overage_usage_ws_period_block_uniq').on(
			t.workspaceId,
			t.periodStart,
			t.blockIndex,
		),
		index('workspace_overage_usage_unreported_idx')
			.on(t.reportedAt)
			.where(sql`${t.reportedAt} IS NULL`),
	],
)

// ── Workspace Credit Ledger ─────────────────────────────────────────────────
// Append-only audit + idempotency ledger for the prepaid usage-credits
// balance cached at `workspaces.settings.billing.credit_balance_cents`. Two
// row kinds:
//   'topup' — written inside the Stripe webhook's existing row-locked
//     transaction (routes/stripe-webhook.ts) when a `mode: 'payment'`
//     Checkout session completes. `stripeCheckoutSessionId` is the
//     idempotency key (defense-in-depth on top of `webhookDeliveries` dedup).
//   'debit' — written on `maskin_plan` session completion once a pro/team
//     workspace over its hard cap has a spendable balance
//     (lib/credit-billing.ts). `sessionId` is the idempotency key — a session
//     can debit the balance at most once even if completion fires twice.
// The balance itself lives on `workspaces.settings` (JSONB) for O(1) reads on
// `GET /billing/usage`; this table exists so a double-fired debit/topup can't
// double-apply, and so support can reconstruct what happened to a balance.

export const workspaceCreditLedger = pgTable(
	'workspace_credit_ledger',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		// 'topup' | 'debit'
		type: text('type').notNull(),
		// Signed cents: positive for topup, negative for debit.
		amountCents: integer('amount_cents').notNull(),
		// Balance snapshot immediately after this entry applied — audit only.
		balanceAfterCents: integer('balance_after_cents').notNull(),
		// Debit rows: how many cents of cumulative period overage this row
		// accounts for, BEFORE clamping to the available balance. Deliberately
		// distinct from `amountCents` (what was actually taken): a session that
		// outspends the balance has its excess written off, so billing the next
		// session off summed `amountCents` would re-charge those written-off
		// cents after a top-up. `lib/credit-billing.ts` sums this over the
		// period so each session is billed only its own slice. 0 on topup rows.
		accountedOverageCents: integer('accounted_overage_cents').notNull().default(0),
		// Idempotency key for 'topup' rows only.
		stripeCheckoutSessionId: text('stripe_checkout_session_id'),
		// Idempotency key for 'debit' rows only. Nullable because topup rows
		// have no session; `set null` on delete mirrors
		// `workspaceOverageUsage.sessionId`.
		sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
		// Debit rows: the session's own cumulative cost in USD cents when this
		// debit was written. A session is billed on PAUSE as well as on
		// completion, so `sessionId` alone is not the idempotency key — keying
		// on it collapsed every segment after the first into a no-op and the
		// post-resume spend was never charged. This value is monotonic in the
		// quantity being billed, so it separates segments while still
		// collapsing a retry of the same segment (unchanged cost -> same key).
		// NULL on topup rows and on debits predating migration 0064.
		sessionUsageCents: integer('session_usage_cents'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('workspace_credit_ledger_topup_uniq')
			.on(t.stripeCheckoutSessionId)
			.where(sql`${t.type} = 'topup' AND ${t.stripeCheckoutSessionId} IS NOT NULL`),
		uniqueIndex('workspace_credit_ledger_debit_session_segment_uniq')
			.on(t.sessionId, t.sessionUsageCents)
			.where(sql`${t.type} = 'debit' AND ${t.sessionId} IS NOT NULL`),
		index('workspace_credit_ledger_workspace_created_idx').on(t.workspaceId, t.createdAt),
	],
)

// ── Workspace AI Usage ──────────────────────────────────────────────────────
// Plan spend on the Maskin-funded OpenRouter account that does not belong to a
// session, such as `transcribe_file`. Plan usage is otherwise summed from
// `sessions` rows (`getWorkspacePlanUsdCentsUsage`); that function adds this
// table's `cost_usd` on top, so the cap check, the usage page and the prepaid
// credit overage all count these calls without a fake session row.
//
// `cost_usd` is what OpenRouter reported for the request (`usage.cost`), never
// an estimate. `actor_id` and `file_id` are `set null` so deleting an agent or a
// file never deletes the spend it caused.
export const workspaceAiUsage = pgTable(
	'workspace_ai_usage',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id').references(() => actors.id, { onDelete: 'set null' }),
		// 'transcription'
		kind: text('kind').notNull(),
		// The provider model that served the call, for the usage breakdown.
		model: text('model').notNull(),
		costUsd: numeric('cost_usd', { precision: 12, scale: 6 }).notNull(),
		// Seconds of audio sent for transcription.
		audioSeconds: numeric('audio_seconds', { precision: 10, scale: 2 }),
		fileId: uuid('file_id').references(() => files.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [index('workspace_ai_usage_workspace_created_idx').on(t.workspaceId, t.createdAt)],
)

// ── Idempotency Records ─────────────────────────────────────────────────────
// Outbound-side idempotency ledger for the API's `Idempotency-Key` header.
// Replaces the previous in-memory cache so that a session snapshot + replay
// (T11/T12 of the session-infra-scale bet) does NOT double-fire side effects:
// the snapshotted agent re-emits the same tool call with the same derived key,
// the ledger short-circuits the duplicate and returns the original response.
//
// `key` is the cache key (`{actorId|anon}:{idempotency-key-header}`).
// `actorId` is stored separately so cleanup queries can scope by actor and
// so the row is interpretable in audit. Anonymous calls (signup) carry NULL.
// `status` + `response` mirror what the original handler returned; replays
// re-emit them as-is.
// `createdAt` drives the 24h sliding TTL — see webhook-deliveries-cleaner.ts
// for the established cleanup pattern.

export const idempotencyRecords = pgTable(
	'idempotency_records',
	{
		key: text('key').primaryKey(),
		actorId: uuid('actor_id'),
		method: text('method').notNull(),
		path: text('path').notNull(),
		status: integer('status').notNull(),
		response: jsonb('response').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [index('idempotency_records_created_at_idx').on(t.createdAt)],
)

// ── LinkedIn Tool Calls (content-hash idempotency) ──────────────────────────
// Dedup ledger for the LinkedIn (LinkedIn-backed) content/community tools whose
// v2 endpoints — unlike the messaging surface — do NOT accept an
// Idempotency-Key header. Two identical tool-call requests (same actor, same
// tool, same canonical-JSON request body → same sha256 content hash) collide
// on the primary key: the first request claims the row and hits LinkedIn; the
// second loses the insert race and either replays the winner's stored response
// or, if the winner is still in flight, refuses. Replay-on-hit guards a specific
// failure mode: a caller that retries after a network blip would otherwise
// publish the same post twice, comment on the same post twice, etc. The 24h
// TTL matches the reasonable window for retry — longer would balloon the
// table, shorter would let real duplicates slip through.
//
// `actor_id` is text, NOT uuid: keeping it identical to `idempotencyRecords`'
// column type isn't the constraint here — the constraint is that the value
// bound at INSERT time is the caller's actor id as it flows through the MCP
// context, and text avoids coupling to whether that path is uuid-typed all
// the way down. `tool` is the wire tool name (e.g. `linkedin_publish_post`).
// `content_hash` is `sha256(canonical-json(request-body))` — see
// `apps/dev/src/lib/integrations/providers/linkedin-unipile/operations.ts`
// for the canonicalisation helper. `response` stores the normalised, tool-
// facing response payload so a replay returns the exact bytes the first
// caller received.
//
// `status` is what makes the primary key *serialise* callers rather than just
// deduplicate their bookkeeping: the row is inserted BEFORE the LinkedIn call
// (status 0, in flight) and flipped to 200 with the response afterwards. The
// natural ordering — read, call, write — is check-then-act, and for these
// tools losing that race means a duplicate public post. Same discipline as
// `idempotencyRecords`, which this table is the header-less counterpart to.
export const linkedinToolCalls = pgTable(
	'linkedin_tool_calls',
	{
		actorId: text('actor_id').notNull(),
		tool: text('tool').notNull(),
		contentHash: text('content_hash').notNull(),
		// 0 = in flight (claim held, response not yet stored), 200 = completed.
		status: integer('status').notNull(),
		response: jsonb('response').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.actorId, t.tool, t.contentHash] }),
		index('linkedin_tool_calls_created_at_idx').on(t.createdAt),
	],
)

// ── LinkedIn Actions (permanent action log) ─────────────────────────────────
// One append-only row per call to any LinkedIn MCP tool, old and new. It is the
// source for the server-side caps (rolling 24h counts under an advisory lock),
// the per-person rules, and the outreach measurement join, so unlike
// `linkedin_tool_calls` above (a 24h duplicate-send guard) it keeps rows 180
// days. A row is inserted `pending` before the call and moved to its final
// outcome after it.
//
// It carries NO content: no message or post text, no names, no file contents.
// `target_provider_id` and `ref_id` are opaque provider ids; `data` holds only
// credits_before / credits_after for InMail. `workspace_id` has no foreign key
// on purpose (like webhook_deliveries): the log must outlive nothing it does not
// own, and the workspace purge deletes it explicitly.
//
// The unique partial index makes "already withdrawn" / "already liked" a
// database fact: only one `ok` row can exist per (account, tool, ref_id).
export const linkedinActions = pgTable(
	'linkedin_actions',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id').notNull(),
		// The connected account row (integrations.id). Caps key on this.
		integrationId: uuid('integration_id').notNull(),
		actorId: uuid('actor_id').notNull(),
		tool: text('tool').notNull(),
		// read | write | send
		kind: text('kind').notNull(),
		targetProviderId: text('target_provider_id'),
		refId: text('ref_id'),
		objectId: uuid('object_id'),
		approvalId: text('approval_id'),
		// pending | ok | noop | refused_cap | refused_rule | refused_flag | error
		outcome: text('outcome').notNull(),
		errorCode: text('error_code'),
		data: jsonb('data'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('linkedin_actions_integration_tool_created_idx').on(t.integrationId, t.tool, t.createdAt),
		index('linkedin_actions_workspace_target_created_idx').on(
			t.workspaceId,
			t.targetProviderId,
			t.createdAt,
		),
		uniqueIndex('linkedin_actions_ok_ref_uniq')
			.on(t.integrationId, t.tool, t.refId)
			.where(sql`${t.outcome} = 'ok'`),
		// The nightly purge deletes by age.
		index('linkedin_actions_created_at_idx').on(t.createdAt),
	],
)

export type LinkedinAction = typeof linkedinActions.$inferSelect

// ── User Display Settings ───────────────────────────────────────────────────
//
// Per-actor, per-workspace, per-object-type display preferences for the
// objects page (sort, filter, view, column visibility, etc.). v1 only ever
// writes/reads the `'default'` row per (actor, object_type) — the `name`
// column is a forward-compatible carve-out for the Board View bet's named
// saved views, which land as additive rows without a migration.
//
// `settings` is opaque JSONB on purpose: the persistence layer is decoupled
// from the display panel's evolving shape. The toolbar (Task 6) owns the
// concrete `{sort, filter, view, viewConfig}` schema.

export const userDisplaySettings = pgTable(
	'user_display_settings',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		actorId: uuid('actor_id')
			.notNull()
			.references(() => actors.id, { onDelete: 'cascade' }),
		objectType: text('object_type').notNull(),
		name: text('name').notNull().default('default'),
		settings: jsonb('settings').notNull().default({}),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique('user_display_settings_ws_actor_type_name_uniq').on(
			t.workspaceId,
			t.actorId,
			t.objectType,
			t.name,
		),
		index('user_display_settings_ws_actor_type_idx').on(t.workspaceId, t.actorId, t.objectType),
	],
)

export type UserDisplaySettings = typeof userDisplaySettings.$inferSelect
export type NewUserDisplaySettings = typeof userDisplaySettings.$inferInsert

// ── Saved Views ─────────────────────────────────────────────────────────────
//
// A named, shared way to look at a list: which tags (and, for flows, which driver) to keep and
// what to group by. One per workspace and kind, shared by every member. Unlike
// user_display_settings these are not per person. `filter` holds { tags?, driverId? } and is
// checked at the route (savedViewFilterSchema), `group_by` is null, 'tag' or 'driver'.

export const savedViews = pgTable(
	'saved_views',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		kind: text('kind').notNull(),
		name: text('name').notNull(),
		filter: jsonb('filter').notNull().default({}),
		groupBy: text('group_by'),
		// Kept when the author is deleted, so a shared view outlives the person who made it.
		createdBy: uuid('created_by').references(() => actors.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		// One name per kind in a workspace, whatever the capitalisation.
		uniqueIndex('saved_views_ws_kind_name_uniq').on(t.workspaceId, t.kind, sql`lower(${t.name})`),
		check('saved_views_kind_check', sql`${t.kind} IN ('flow', 'agent', 'chat')`),
		check(
			'saved_views_group_by_check',
			sql`${t.groupBy} IS NULL OR ${t.groupBy} IN ('tag', 'driver')`,
		),
	],
)

export type SavedView = typeof savedViews.$inferSelect
export type NewSavedView = typeof savedViews.$inferInsert

// ── Workspace Onboarding Prompts ──────────────────────────────────────────────
//
// One row per prompt type per workspace. Written when onboarding is enabled;
// `answered_at` and `object_id` are filled in once the owner replies and the
// knowledge object is created.

export const workspaceOnboardingPrompts = pgTable(
	'workspace_onboarding_prompts',
	{
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		promptType: text('prompt_type').notNull(),
		sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
		answeredAt: timestamp('answered_at', { withTimezone: true }),
		objectId: uuid('object_id'),
	},
	(t) => [
		primaryKey({ columns: [t.workspaceId, t.promptType] }),
		check(
			'workspace_onboarding_prompts_prompt_type_check',
			sql`${t.promptType} IN ('product_vision','icp','first_bet_hypothesis','north_star_metric','customer_evidence')`,
		),
	],
)

export type WorkspaceOnboardingPrompt = typeof workspaceOnboardingPrompts.$inferSelect
export type NewWorkspaceOnboardingPrompt = typeof workspaceOnboardingPrompts.$inferInsert

// ── Marketplace Loops ──────────────────────────────────────────────────────────
//
// Vetted, installable bundles of actors, triggers, skills,
// and integrations. Any workspace can install a loop and Maskin pushes
// version updates to locked installs via the cron in T5. A marketplace loop is
// a single row here; the elements it ships with live in `marketplace_loop_items`
// as frozen snapshots, one per published version.
//
// Not to be confused with the `objects` table's `type = 'loop'` rows (the
// loops-first-class bet's "persistent multi-agent process" concept) — a
// marketplace loop is the installable *template*; installing one creates a
// `type = 'loop'` object that is the *running instance*, linked back via
// `installedLoops.objectId` and `objects.metadata.installed_from_marketplace_loop_id`.
//
// Re-provisioning convention — every actor/trigger/skill/integration row
// created by an install must carry `metadata.installed_loop_id` (the
// `installed_loops.id` row) and `metadata.source_item_id` (the
// `marketplace_loop_items.source_item_id` it was provisioned from). The
// version-push cron uses both keys to find what to update and to resolve
// intra-loop wiring (e.g. a trigger whose `target_actor_id` points at an
// agent in the same loop) against the snapshot graph instead of the live
// publisher workspace. Carried as a nullable `metadata jsonb` column on each
// of the four element tables (added by 0035_install_metadata.sql) so non-
// install rows pay nothing and install rows are findable by a partial
// expression index on `metadata->>'installed_loop_id'`.

export const marketplaceLoops = pgTable('marketplace_loops', {
	id: uuid('id').defaultRandom().primaryKey(),
	name: text('name').notNull(),
	slug: text('slug').notNull().unique(),
	description: text('description').notNull(),
	version: text('version').notNull(),
	useCase: text('use_case'),
	// What the loop page needs beyond a title: entry condition, close condition, tags and
	// starter targets (camelCase keys, see apps/dev/src/lib/marketplace-loops/loop-settings.ts).
	// Null for a loop that ships none. Copied onto the installer's loop object.
	loopSettings: jsonb('loop_settings'),
	// Set by seedMarketplaceLoops when the slug is no longer in the code-defined seed list.
	// A retired loop is hidden from the marketplace and refused for new installs, but the
	// row stays so existing installs (installed_loops.source_loop_id) keep updating.
	retiredAt: timestamp('retired_at', { withTimezone: true }),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export type MarketplaceLoop = typeof marketplaceLoops.$inferSelect
export type NewMarketplaceLoop = typeof marketplaceLoops.$inferInsert

// ── Marketplace Loop Items ─────────────────────────────────────────────────────
//
// Frozen snapshots of each element that ships with a published marketplace
// loop. `source_item_id` is the original actor/trigger/skill/integration id in
// the publishing workspace (for a `view`, a stable id minted for that tab) — kept so intra-loop wiring inside `item_snapshot`
// (e.g. a `target_actor_id` referencing another item in the same loop) can
// be resolved against this set of rows during install and re-provisioning.

export const marketplaceLoopItems = pgTable(
	'marketplace_loop_items',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		loopId: uuid('loop_id')
			.notNull()
			.references(() => marketplaceLoops.id, { onDelete: 'cascade' }),
		itemType: text('item_type').notNull(),
		sourceItemId: uuid('source_item_id').notNull(),
		itemSnapshot: jsonb('item_snapshot').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('marketplace_loop_items_loop_idx').on(t.loopId),
		index('marketplace_loop_items_loop_source_idx').on(t.loopId, t.sourceItemId),
		check(
			'marketplace_loop_items_item_type_check',
			sql`${t.itemType} IN ('actor', 'trigger', 'skill', 'integration', 'view')`,
		),
	],
)

export type MarketplaceLoopItem = typeof marketplaceLoopItems.$inferSelect
export type NewMarketplaceLoopItem = typeof marketplaceLoopItems.$inferInsert

// ── Installed Loops ────────────────────────────────────────────────────────────
//
// One row per marketplace loop installed into a workspace. `is_locked`
// defaults to true — Maskin owns the install and pushes version updates via
// the cron in T5 until the workspace explicitly forks. Forking sets
// `forked_at` and flips `is_locked` to false; the row is preserved so install
// lineage survives the fork. The `source_locked_idx` keys the cron's "all
// locked installs of this loop" lookup; the `(workspace_id, source_loop_id)`
// unique key prevents double-installs of the same marketplace loop into one
// workspace.
//
// `objectId` points at the `objects` row (`type = 'loop'`) created at install
// time to represent this install as a running loops-first-class Loop — see
// the comment above `marketplaceLoops`. Nullable because it's only set inside
// the install transaction after the object insert returns its id.

export const installedLoops = pgTable(
	'installed_loops',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		sourceLoopId: uuid('source_loop_id')
			.notNull()
			.references(() => marketplaceLoops.id),
		objectId: uuid('object_id').references(() => objects.id),
		installedVersion: text('installed_version').notNull(),
		isLocked: boolean('is_locked').notNull().default(true),
		forkedAt: timestamp('forked_at', { withTimezone: true }),
		installedAt: timestamp('installed_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique('installed_loops_ws_source_uniq').on(t.workspaceId, t.sourceLoopId),
		index('installed_loops_source_locked_idx').on(t.sourceLoopId, t.isLocked),
		// NO ACTION FK to objects: deleting an object checks this column. Built CONCURRENTLY in
		// migration 0169.
		index('installed_loops_object_id_idx')
			.on(t.objectId)
			.where(sql`${t.objectId} IS NOT NULL`),
	],
)

export type InstalledLoop = typeof installedLoops.$inferSelect
export type NewInstalledLoop = typeof installedLoops.$inferInsert

// ── Loop Active Days ──────────────────────────────────────────────────────────
//
// One row per (installed_loop_id, UTC day) that has emitted a
// `loop_active_day` PostHog event. The PRIMARY KEY is the idempotency
// guarantee: the session-completion path runs INSERT ... ON CONFLICT DO
// NOTHING and only fires the analytics event when the insert actually
// added a row. The ON DELETE CASCADE drops the rows automatically when an
// install is deleted, so an install re-created later for the same
// workspace + loop can emit `loop_active_day` again from day one.

export const loopActiveDays = pgTable(
	'loop_active_days',
	{
		installedLoopId: uuid('installed_loop_id')
			.notNull()
			.references(() => installedLoops.id, { onDelete: 'cascade' }),
		utcDay: text('utc_day').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.installedLoopId, t.utcDay] })],
)

export type LoopActiveDay = typeof loopActiveDays.$inferSelect
export type NewLoopActiveDay = typeof loopActiveDays.$inferInsert

// ── Agent Servers ─────────────────────────────────────────────────────────
//
// Pool of microsandbox-running hosts. `SessionDispatcher` in apps/dev picks
// an `active` row with capacity (least-loaded) and routes session-start over
// HTTPS, using `secret` as the bearer token. v1 seeds one row for the Finland
// host via env-var-backed `seed-agent-servers.ts`; adding a second host is
// a single row insert with no code change.

export const agentServers = pgTable(
	'agent_servers',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		url: text('url').notNull().unique(),
		secret: text('secret').notNull(),
		maxConcurrentSessions: integer('max_concurrent_sessions').notNull(),
		status: text('status').notNull().$type<'active' | 'draining' | 'disabled'>(),
		lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check('agent_servers_status_check', sql`${t.status} IN ('active', 'draining', 'disabled')`),
	],
)

export type AgentServer = typeof agentServers.$inferSelect
export type NewAgentServer = typeof agentServers.$inferInsert

// ── Session Dispatch Attempts ───────────────────────────────────────────────
//
// Postgres-backed dispatch queue for session-start calls from apps/dev to
// apps/agent-server. Absorbs backpressure when no agent-server has capacity
// and retries failed dispatches with exponential backoff. The same
// `idempotency_key` is reused across every retry of a given session — the
// receiver and downstream side-effect layer (per the idempotency middleware)
// dedupe any double-fire.
//
// One row per session_id (UNIQUE). Re-enqueueing the same session is an
// UPSERT. Status moves pending → row deleted on dispatch, or pending →
// failed on permanent failure or after max_attempts is exhausted.

export const sessionDispatchAttempts = pgTable(
	'session_dispatch_attempts',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		sessionId: uuid('session_id')
			.notNull()
			.references(() => sessions.id, { onDelete: 'cascade' }),
		idempotencyKey: text('idempotency_key').notNull(),
		attempt: integer('attempt').notNull().default(0),
		maxAttempts: integer('max_attempts').notNull().default(5),
		status: text('status').notNull().default('pending'),
		nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
		lastError: text('last_error'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique('session_dispatch_attempts_session_id_uniq').on(t.sessionId),
		check('session_dispatch_attempts_status_check', sql`${t.status} IN ('pending','failed')`),
		index('session_dispatch_attempts_ready_idx').on(t.status, t.nextAttemptAt),
	],
)

export type SessionDispatchAttempt = typeof sessionDispatchAttempts.$inferSelect
export type NewSessionDispatchAttempt = typeof sessionDispatchAttempts.$inferInsert

// ── Orphan Thread Detections ────────────────────────────────────────────────
//
// Idempotency ledger for the `orphan_thread_detected` analytics signal. One
// row per root comment (`root_comment_event_id` is the UNIQUE key) so the
// detector can run on an interval without double-firing the PostHog event
// when a slow tick overlaps a faster one. The ledger row is written in the
// same transaction as the capture attempt — if PostHog is down the row is
// still written (the signal is best-effort by design; see the service's
// docstring) so we never re-scan an already-decided thread.

export const orphanThreadDetections = pgTable(
	'orphan_thread_detections',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
		objectId: uuid('object_id').notNull(),
		rootCommentEventId: bigint('root_comment_event_id', { mode: 'number' }).notNull(),
		expectedReplyActorId: uuid('expected_reply_actor_id')
			.references(() => actors.id)
			.notNull(),
		hoursWithoutReply: numeric('hours_without_reply', { precision: 10, scale: 2 }).notNull(),
		threadKind: text('thread_kind').notNull(),
		detectedAt: timestamp('detected_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique('orphan_thread_detections_root_comment_event_id_uniq').on(t.rootCommentEventId),
		check(
			'orphan_thread_detections_thread_kind_check',
			sql`${t.threadKind} IN ('decision_required','question','flag')`,
		),
		index('orphan_thread_detections_detected_at_idx').on(t.detectedAt),
	],
)

export type OrphanThreadDetection = typeof orphanThreadDetections.$inferSelect

// ── VAT / awaiting_vies ─────────────────────────────────────────────────────
//
// Rows written by the Stripe webhook (Task 2) when a Checkout Session
// completes with a `tax_id.verification.status='pending'` — fulfilment is
// HELD until Stripe fires `customer.tax_id.updated(verified)` and the row is
// deleted, at which point credits/subscription land. Row lifecycle:
//   • verified   → delete + fulfil
//   • unverified → delete + refund (+ cancel subscription)
//   • 24h timeout → delete + refund (+ cancel subscription)
//
// Architect fold-in: intentionally NO `status` column. Row existence IS the
// held state and deletion IS the resolved state — adding a status column
// would double-track a state already carried by row lifecycle and introduce
// a "resolved but not deleted" failure mode.
//
// Researcher fold-in: `reminder_sent_at` is NOT a status column. It's a
// one-way idempotency marker for the T+2h "still verifying" reminder email
// (Task 3's sweep) that fires WHILE the row is still open. A row can be
// reminder_sent_at IS NOT NULL and still open. Row deletion still means
// resolved. Nullable rather than DEFAULT — the marker is genuinely absent
// on a fresh row.
export const awaitingVies = pgTable(
	'awaiting_vies',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		// Stripe Checkout Session id — natural idempotency key for webhook
		// replays of the same session.completed event.
		sessionId: text('session_id').notNull().unique(),
		// Stripe Customer id — Task 2 looks up rows by this on the tax_id.*
		// event chain.
		customerId: text('customer_id').notNull(),
		// 'topup' | 'subscription' — controls the void path shape (refund on
		// topup vs cancel-subscription + refund-first-invoice on subscription).
		kind: text('kind').notNull(),
		paymentIntentId: text('payment_intent_id'),
		subscriptionId: text('subscription_id'),
		currency: text('currency').notNull(),
		amountTotal: integer('amount_total').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true }),
		// FK to workspaces so a workspace deletion doesn't leave orphaned held
		// rows behind — mirrors workspaceCreditLedger's shape.
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id)
			.notNull(),
	},
	(t) => [
		check('awaiting_vies_kind_check', sql`${t.kind} IN ('topup','subscription')`),
		index('awaiting_vies_customer_idx').on(t.customerId),
		index('awaiting_vies_created_at_idx').on(t.createdAt),
	],
)

export type AwaitingViesRow = typeof awaitingVies.$inferSelect
export type NewOrphanThreadDetection = typeof orphanThreadDetections.$inferInsert

// ── File Comments ───────────────────────────────────────────────────────────
// Threaded review comments pinned to positions on a file's rendered document.
// Replaces the viewport-fraction `files.annotations` blob so pins can (a)
// round-trip across resize / zoom and (b) group into batched review "rounds"
// that write ONE rollup timeline event on the attaching object (see
// routes/file-comments.ts) instead of one event per pin. Legacy pins on the
// old blob are ported into rows on first read (see
// lib/file-comments-migration.ts) with `selector='legacy'` as the idempotence
// marker.

export const fileComments = pgTable(
	'file_comments',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		fileId: uuid('file_id')
			.notNull()
			.references(() => files.id, { onDelete: 'cascade' }),
		// Null when the file isn't paged (a single-page mockup / doc). Set to the
		// 1-based page/slide index the pin was dropped on for a deck.
		page: integer('page'),
		// { x, y } floats in [0, 1] of the natural document dimensions — NOT
		// viewport fractions. See spec §Coord math.
		positionDoc: jsonb('position_doc').notNull().$type<{ x: number; y: number }>(),
		// Kept from the pre-refactor annotation-overlay so a CSS-selector-based
		// pin still round-trips. `'legacy'` is reserved as the migration marker.
		selector: text('selector'),
		// Text comments: the quoted passage plus a little context each side, so
		// the editor can find it again by matching. Null for pin comments.
		textAnchor: jsonb('text_anchor').$type<{ quote: string; prefix: string; suffix: string }>(),
		// Design mode: a comment on a whole element. Page of the mockup, element text, bounds
		// and kind (shape: designMarkSchema in packages/shared). Null for pins and old rows.
		designMark: jsonb('design_mark').$type<DesignMark>(),
		// Files and items the reviewer attached to the comment: ids only (shape:
		// fileCommentAttachmentsInputSchema in packages/shared). Names and titles are read from the
		// workspace when the comment is read. Null when none.
		attachments: jsonb('attachments').$type<FileCommentAttachmentsInput>(),
		authorId: uuid('author_id')
			.notNull()
			.references(() => actors.id),
		body: text('body').notNull(),
		// biome-ignore lint/suspicious/noExplicitAny: self-referential FK requires type escape
		parentId: uuid('parent_id').references((): any => fileComments.id, { onDelete: 'cascade' }),
		// Set on send; null while the comment is a draft. Every comment in a
		// single sent round shares one uuid so the round endpoint's upsert makes
		// retries idempotent.
		roundId: uuid('round_id'),
		resolvedAt: timestamp('resolved_at', { withTimezone: true }),
		resolvedBy: uuid('resolved_by').references(() => actors.id),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		// Panel reads: "all comments on this file", ordered by page then time.
		index('file_comments_file_page_created_at_idx').on(t.fileId, t.page, t.createdAt),
		// Round-scoped re-hydration (?round=<id> deep-links from the rollup event).
		index('file_comments_round_id_idx')
			.on(t.roundId)
			.where(sql`${t.roundId} IS NOT NULL`),
	],
)

export type FileComment = typeof fileComments.$inferSelect
export type NewFileComment = typeof fileComments.$inferInsert

// ── File Proposals ──────────────────────────────────────────────────────────
// An agent's proposed text changes to a markdown file. Two tables, not objects
// or events: proposals are high volume and short lived, and event payloads are
// capped at 8 KB. Whether a change is stale is NOT stored; it is computed on
// every read from the file's current bytes (see lib/file-proposals.ts).

export const fileProposals = pgTable(
	'file_proposals',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		fileId: uuid('file_id')
			.notNull()
			.references(() => files.id, { onDelete: 'cascade' }),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		authorId: uuid('author_id')
			.notNull()
			.references(() => actors.id),
		// From the X-Maskin-Session-Id header file writes already use.
		sessionId: uuid('session_id'),
		summary: text('summary'),
		// SHA-256 (hex) of the file at submit time. Audit and a softer "file
		// changed since this was proposed" hint only; staleness is per change.
		baseSha256: text('base_sha256').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [index('file_proposals_file_created_at_idx').on(t.fileId, t.createdAt)],
)

export const fileProposalChanges = pgTable(
	'file_proposal_changes',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		proposalId: uuid('proposal_id')
			.notNull()
			.references(() => fileProposals.id, { onDelete: 'cascade' }),
		ordinal: integer('ordinal').notNull(),
		oldText: text('old_text').notNull(),
		newText: text('new_text').notNull(),
		reason: text('reason'),
		// About 40 characters of the file on each side of old_text, taken at submit.
		contextBefore: text('context_before').notNull().default(''),
		contextAfter: text('context_after').notNull().default(''),
		// pending | accepted | rejected
		status: text('status').notNull().default('pending'),
		decidedBy: uuid('decided_by').references(() => actors.id),
		decidedAt: timestamp('decided_at', { withTimezone: true }),
		// What was actually written; differs from new_text when the human edited it.
		appliedText: text('applied_text'),
	},
	(t) => [
		unique('file_proposal_changes_proposal_ordinal_unique').on(t.proposalId, t.ordinal),
		check(
			'file_proposal_changes_status_check',
			sql`${t.status} IN ('pending', 'accepted', 'rejected')`,
		),
	],
)

export type FileProposal = typeof fileProposals.$inferSelect
export type NewFileProposal = typeof fileProposals.$inferInsert
export type FileProposalChange = typeof fileProposalChanges.$inferSelect
export type NewFileProposalChange = typeof fileProposalChanges.$inferInsert

// ── Google Meet — create_space idempotency ─────────────────────────────────
// Maskin-side dedup ledger for `google_meet__create_space`. Meet's spaces.create
// endpoint does NOT accept a client-side idempotency key (unlike GCal's
// events.insert, which does via conferenceData.createRequest.requestId — the
// create_meet_backed_event path uses Google-native replay and does not touch
// this table). So `create_space` two identical calls (same workspace, same
// idempotency_key) would otherwise provision two spaces and burn Meet quota.
//
// Default key derives to sha256(actor_id + purpose_normalised + YYYY-MM-DD)
// so an agent that retries within a day gets the cached space back; callers
// that need tighter or looser dedupe pass their own key.
//
// Composite unique index (workspace_id, idempotency_key) is what makes the
// replay contract hold — a second insert with the same key races, loses on
// the constraint, and the tool reads back the winner's space_name.
export const googleMeetSpaceIdempotency = pgTable(
	'google_meet_space_idempotency',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		idempotencyKey: text('idempotency_key').notNull(),
		spaceName: text('space_name').notNull(),
		meetingCode: text('meeting_code').notNull(),
		meetingUri: text('meeting_uri').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('google_meet_space_idempotency_workspace_key_uniq').on(
			t.workspaceId,
			t.idempotencyKey,
		),
		index('google_meet_space_idempotency_created_at_idx').on(t.createdAt),
	],
)

export type GoogleMeetSpaceIdempotency = typeof googleMeetSpaceIdempotency.$inferSelect
export type NewGoogleMeetSpaceIdempotency = typeof googleMeetSpaceIdempotency.$inferInsert

// ── Device Tokens (APNs push) ───────────────────────────────────────────────
//
// One row per (APNs token, environment). The token is the identity: when a
// device changes hands (sign-out / sign-in as someone else) re-registering the
// same token by a different actor MOVES the row to that actor via
// ON CONFLICT DO UPDATE — otherwise the previous user would keep receiving the
// new user's pushes. Cascades with the actor.

export const deviceTokens = pgTable(
	'device_tokens',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		actorId: uuid('actor_id')
			.notNull()
			.references(() => actors.id, { onDelete: 'cascade' }),
		// 'ios' | 'macos' | 'watchos' | 'tvos' — validated by registerDeviceSchema.
		platform: text('platform').notNull(),
		apnsToken: text('apns_token').notNull(),
		// 'sandbox' | 'production' — selects the APNs host.
		environment: text('environment').notNull(),
		appVersion: text('app_version'),
		// SHA-256 (hex) of the secret the device generated and sent at registration. After sign-out the
		// phone has no API key; POST /api/devices/unregister takes this secret as its credential. Null
		// for rows registered by a client that does not send one: those cannot use that route.
		unregisterSecretHash: text('unregister_secret_hash'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique('device_tokens_apns_token_environment_uniq').on(t.apnsToken, t.environment),
		index('device_tokens_actor_id_idx').on(t.actorId),
	],
)

// ── Web Push subscriptions ──────────────────────────────────────────────────
//
// One row per browser push subscription (RFC 8030 / 8291). Kept apart from `device_tokens`,
// whose APNs token is a hex string used as a URL path segment toward Apple; a browser
// subscription is an opaque endpoint URL plus an encryption key pair. `endpoint` is unique so
// re-subscribing from the same browser upserts, and a browser that changes hands moves to the
// new actor. The p256dh/auth keys are per-subscription secrets: never logged, never returned
// by the API. Cascades with the actor.

export const webPushSubscriptions = pgTable(
	'web_push_subscriptions',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		actorId: uuid('actor_id')
			.notNull()
			.references(() => actors.id, { onDelete: 'cascade' }),
		endpoint: text('endpoint').notNull(),
		p256dh: text('p256dh').notNull(),
		auth: text('auth').notNull(),
		userAgent: text('user_agent'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		unique('web_push_subscriptions_endpoint_uniq').on(t.endpoint),
		index('web_push_subscriptions_actor_id_idx').on(t.actorId),
	],
)

export type WebPushSubscription = typeof webPushSubscriptions.$inferSelect

// ── Notification preferences ────────────────────────────────────────────────
//
// Per-actor push policy settings (quiet hours, categories, muted workspaces,
// morning briefing). One row per actor; a missing row means all defaults.
// quiet_hours_* are minutes from local midnight in `timezone` (null => UTC).

export const notificationPreferences = pgTable(
	'notification_preferences',
	{
		actorId: uuid('actor_id')
			.primaryKey()
			.references(() => actors.id, { onDelete: 'cascade' }),
		timezone: text('timezone'),
		quietHoursStart: smallint('quiet_hours_start'),
		quietHoursEnd: smallint('quiet_hours_end'),
		categories: jsonb('categories')
			.$type<Record<string, boolean>>()
			.notNull()
			.default(sql`'{"needs_you":true,"conversation":true,"digest":true,"tips":true}'::jsonb`),
		// Browser switch per kind, e.g. { conversation: false }. null or a missing kind means never
		// asked: it follows that kind's push switch. Empty on every existing row. Migration 0139.
		browserCategories: jsonb('browser_categories').$type<Record<string, boolean>>(),
		briefingEnabled: boolean('briefing_enabled').notNull().default(true),
		briefingTime: smallint('briefing_time').notNull().default(510),
		mutedWorkspaceIds: uuid('muted_workspace_ids').array().notNull().default(sql`'{}'::uuid[]`),
		// Local date (in `timezone`) of the last daily briefing push; the scheduler claims a day
		// with one conditional UPDATE, so it is sent once across restarts and replicas. Migration 0105.
		briefingLastSentOn: date('briefing_last_sent_on', { mode: 'string' }),
		// One-time lifecycle pushes already sent: { first_task, activation, reminder_at,
		// 'reminded:<notification id>' } -> ISO timestamp. Migration 0105.
		lifecycleSent: jsonb('lifecycle_sent')
			.$type<Record<string, string>>()
			.notNull()
			.default(sql`'{}'::jsonb`),
		// Email switch per kind other than the summary, e.g. { flow_activity: true }. null or a
		// missing kind means off. Empty on every existing row. Migration 0147.
		emailCategories: jsonb('email_categories').$type<Record<string, boolean>>(),
		// { <flow id>: ISO time } of the last Flow activity email per flow; the hourly claim. Migration 0147.
		flowEmailSent: jsonb('flow_email_sent').$type<Record<string, string>>(),
		// The summary email choice. null means no choice yet (every row that existed before
		// migration 0138); true/false is a saved choice and always wins. Migration 0138.
		emailDigestEnabled: boolean('email_digest_enabled'),
		// Summary email series: 0 = none sent, 1 to 3 = onboarding mails sent. Migration 0138.
		emailOnboardingStep: smallint('email_onboarding_step').notNull().default(0),
		// Date of the last summary email, set by the email sender. Migration 0138.
		emailLastSentOn: date('email_last_sent_on', { mode: 'string' }),
		// The "Marketplace picks" switch for the summary email. Off for everyone until the person
		// turns it on. Migration 0146.
		marketplacePicksEnabled: boolean('marketplace_picks_enabled').notNull().default(false),
		// Marketplace flows the person marked "Not useful"; never picked for them again. Migration 0146.
		marketplaceDismissedLoopIds: uuid('marketplace_dismissed_loop_ids')
			.array()
			.notNull()
			.default(sql`'{}'::uuid[]`),
		// Date of the last summary email that carried a pick; at most one a week. Migration 0146.
		marketplacePickLastSentOn: date('marketplace_pick_last_sent_on', { mode: 'string' }),
		// How often the summary email comes: 'daily' or 'weekly'. null means no choice, which is
		// daily. Off is email_digest_enabled = false, not a value here. Migration 0145.
		emailRhythm: text('email_rhythm'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check(
			'notification_preferences_quiet_start_chk',
			sql`${t.quietHoursStart} IS NULL OR (${t.quietHoursStart} >= 0 AND ${t.quietHoursStart} <= 1439)`,
		),
		check(
			'notification_preferences_quiet_end_chk',
			sql`${t.quietHoursEnd} IS NULL OR (${t.quietHoursEnd} >= 0 AND ${t.quietHoursEnd} <= 1439)`,
		),
		check(
			'notification_preferences_briefing_time_chk',
			sql`${t.briefingTime} >= 0 AND ${t.briefingTime} <= 1439`,
		),
		check(
			'notification_preferences_email_step_chk',
			sql`${t.emailOnboardingStep} >= 0 AND ${t.emailOnboardingStep} <= 3`,
		),
		check(
			'notification_preferences_email_rhythm_chk',
			sql`${t.emailRhythm} IS NULL OR ${t.emailRhythm} IN ('daily', 'weekly')`,
		),
	],
)

export type NotificationPreferencesRow = typeof notificationPreferences.$inferSelect

// ── Live Activity tokens ────────────────────────────────────────────────────
//
// ActivityKit push tokens. Two kinds share one table:
//  - 'push_to_start': one per device (iOS 17.2+), lets the server START an activity while
//    the app is not running. At most one row per device (it rotates, so it is upserted).
//  - 'update': one per running activity, tied to a session. Used for update/end pushes.
// The APNs environment is taken from the owning device row. Rows cascade with the device,
// the actor and (update tokens only) the session.

export const liveActivityTokens = pgTable(
	'live_activity_tokens',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		actorId: uuid('actor_id')
			.notNull()
			.references(() => actors.id, { onDelete: 'cascade' }),
		deviceId: uuid('device_id')
			.notNull()
			.references(() => deviceTokens.id, { onDelete: 'cascade' }),
		// 'push_to_start' | 'update' — validated by registerLiveActivityTokenSchema.
		kind: text('kind').notNull(),
		token: text('token').notNull(),
		// Set for 'update' tokens only: the workspace of the aggregate "Agents working" activity
		// the token belongs to (one activity per device and workspace).
		workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		check(
			'live_activity_tokens_kind_workspace_chk',
			sql`(${t.kind} = 'push_to_start' AND ${t.workspaceId} IS NULL) OR (${t.kind} = 'update' AND ${t.workspaceId} IS NOT NULL)`,
		),
		uniqueIndex('live_activity_tokens_push_to_start_uniq')
			.on(t.deviceId)
			.where(sql`${t.kind} = 'push_to_start'`),
		uniqueIndex('live_activity_tokens_update_uniq')
			.on(t.deviceId, t.token)
			.where(sql`${t.kind} = 'update'`),
		index('live_activity_tokens_workspace_idx').on(t.workspaceId, t.actorId),
		index('live_activity_tokens_actor_idx').on(t.actorId),
	],
)

// The (actor, workspace) pairs the backend believes have an "Agents working" card outstanding.
// `endPending`: the last agent stopped while no per-activity update token was registered, so the
// end could not be addressed (ActivityKit ends a card only through that card's own token;
// push-to-start tokens can only start). Flushed when the device registers the update token.
export const liveActivityCards = pgTable(
	'live_activity_cards',
	{
		actorId: uuid('actor_id')
			.notNull()
			.references(() => actors.id, { onDelete: 'cascade' }),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		endPending: boolean('end_pending').notNull().default(false),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.actorId, t.workspaceId] }),
		index('live_activity_cards_workspace_idx').on(t.workspaceId),
	],
)

// The runs a person chose to follow from an agent's working banner (opt-in "Following an agent"
// Live Activity). The app starts the card itself and registers the card's own push token here, so
// the backend can push the agent's latest step and its end. One row per device and session; the
// row goes when the person stops following or the run ends. Rows cascade with the actor, device,
// workspace and session.
export const liveActivityFollows = pgTable(
	'live_activity_follows',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		actorId: uuid('actor_id')
			.notNull()
			.references(() => actors.id, { onDelete: 'cascade' }),
		deviceId: uuid('device_id')
			.notNull()
			.references(() => deviceTokens.id, { onDelete: 'cascade' }),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		sessionId: uuid('session_id')
			.notNull()
			.references(() => sessions.id, { onDelete: 'cascade' }),
		token: text('token').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		uniqueIndex('live_activity_follows_device_session_uniq').on(t.deviceId, t.sessionId),
		index('live_activity_follows_workspace_idx').on(t.workspaceId),
		index('live_activity_follows_actor_idx').on(t.actorId),
		index('live_activity_follows_session_idx').on(t.sessionId),
	],
)

export type LiveActivityToken = typeof liveActivityTokens.$inferSelect
// ── Trial cards (bet "A card to start a 7-day trial", task T2) ──────────────
//
// One row per plain-entry card that has started a free trial, keyed by the Stripe card
// fingerprint. The unique index is what refuses a second trial on the same card, even when two
// requests race. Wallet cards (Apple Pay, Google Pay) are never stored: their fingerprint comes
// from a device number. workspace_id is SET NULL on workspace delete so the card stays used.
export const trialCards = pgTable(
	'trial_cards',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		fingerprint: text('fingerprint').notNull(),
		workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [uniqueIndex('trial_cards_fingerprint_uniq').on(t.fingerprint)],
)

export type TrialCard = typeof trialCards.$inferSelect

// ── Trial promo codes (bet "A card to start a 7-day trial", task "Promo code on the start-trial page") ──
//
// A code starts the trial with no card, for `trial_days` days. Stored upper case. `redemptions` is raised by one
// conditional UPDATE inside the transaction that starts the trial, so `max_redemptions` holds even
// when two requests race. No code is created by the app; a person adds rows by hand.
export const trialPromoCodes = pgTable(
	'trial_promo_codes',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		code: text('code').notNull(),
		maxRedemptions: integer('max_redemptions').notNull(),
		redemptions: integer('redemptions').notNull().default(0),
		// How long the trial lasts for a person who starts it with this code. A code gives 14 unless set otherwise.
		trialDays: integer('trial_days').notNull().default(14),
		expiresAt: timestamp('expires_at', { withTimezone: true }),
		active: boolean('active').notNull().default(true),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [uniqueIndex('trial_promo_codes_code_uniq').on(t.code)],
)

export type TrialPromoCode = typeof trialPromoCodes.$inferSelect

export type LiveActivityFollow = typeof liveActivityFollows.$inferSelect
export type NewLiveActivityToken = typeof liveActivityTokens.$inferInsert

export type DeviceToken = typeof deviceTokens.$inferSelect
export type NewDeviceToken = typeof deviceTokens.$inferInsert

// ── Trigger cooldowns (S1 of the trigger-engine fix bet) ────────────────────
//
// Persisted mirror of trigger-runner.ts's in-memory `triggerFailures` Map
// (per-trigger exponential backoff) and `workspaceSuppressions` Map
// (workspace-wide pause). Both existed only in memory before this migration,
// so every server restart wiped them and freed cooling triggers to fire the
// moment we deployed — bet #7 of the trigger-engine fix bet.
//
// Write path is unconditional (persist FIRST, then update the in-memory
// cache) so rollback is safe. Read path (loadCooldowns / loadSuppressions at
// boot) is gated per tech spec §7.1 so a workspace can opt out of the v2
// deploy-safety net if it wants to.

export const triggerCooldowns = pgTable(
	'trigger_cooldowns',
	{
		triggerId: uuid('trigger_id')
			.primaryKey()
			.references(() => triggers.id, { onDelete: 'cascade' }),
		count: integer('count').notNull().default(0),
		lastFailedAt: timestamp('last_failed_at', { withTimezone: true }).notNull(),
		backoffUntil: timestamp('backoff_until', { withTimezone: true }).notNull(),
		reason: text('reason'),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [index('trigger_cooldowns_backoff_until_idx').on(t.backoffUntil)],
)

export type TriggerCooldown = typeof triggerCooldowns.$inferSelect
export type NewTriggerCooldown = typeof triggerCooldowns.$inferInsert

export const workspaceSuppressions = pgTable(
	'workspace_suppressions',
	{
		workspaceId: uuid('workspace_id')
			.primaryKey()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		suppressedUntil: timestamp('suppressed_until', { withTimezone: true }).notNull(),
		reason: text('reason').notNull(),
		metadata: jsonb('metadata'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [index('workspace_suppressions_until_idx').on(t.suppressedUntil)],
)

export type WorkspaceSuppressionRow = typeof workspaceSuppressions.$inferSelect
export type NewWorkspaceSuppressionRow = typeof workspaceSuppressions.$inferInsert

// ── Trigger dispatches (S2 of the trigger-engine fix bet) ───────────────────
//
// Idempotency guard for the dispatch path. Every trigger fire INSERTs the
// (trigger_id, event_id) pair with ON CONFLICT DO NOTHING before calling
// sessionManager.createSession(). If two trigger-runner instances (blue+green
// during a rolling deploy, or a future horizontal scale-out) race on the
// same event, exactly one INSERT claims — the loser's returning() is empty
// and the dispatch is skipped.
//
// Ships unconditional (tech spec §3.4 + §7.3): the table exists to prevent the
// double-fire window during a rolling deploy.
//
// session_id is diagnostic only. If the UPDATE that stamps it after
// createSession() fails, the row still guards against double-fire — its
// presence is the guarantee.

export const triggerDispatches = pgTable(
	'trigger_dispatches',
	{
		triggerId: uuid('trigger_id')
			.notNull()
			.references(() => triggers.id, { onDelete: 'cascade' }),
		eventId: bigint('event_id', { mode: 'number' }).notNull(),
		dispatchedAt: timestamp('dispatched_at', { withTimezone: true }).notNull().defaultNow(),
		sessionId: uuid('session_id'),
	},
	(t) => [
		primaryKey({ columns: [t.triggerId, t.eventId] }),
		index('trigger_dispatches_dispatched_at_idx').on(t.dispatchedAt),
	],
)

export type TriggerDispatch = typeof triggerDispatches.$inferSelect
export type NewTriggerDispatch = typeof triggerDispatches.$inferInsert

// ── Trigger event queue (S3 of the trigger-engine fix bet) ──────────────────
//
// Hold-and-replay store for events that used to be dropped: an event whose
// trigger is in a backoff window, or whose workspace is suppressed, lands here
// instead of vanishing, and replays when the window lifts (tech spec §4).
//
// trigger_id is nullable on purpose: a workspace-suppression drop is one row
// per (workspace, event) at drop time and fans out to per-trigger dispatches
// when the drain re-runs the matcher. event_snapshot carries the PgEvent so a
// replay does not depend on anything else. replayed_at is set on drain; all
// three indexes are partial on replayed_at IS NULL so they only ever cover
// the pending backlog.
//
// The table ships unconditional (additive).

export const triggerEventQueue = pgTable(
	'trigger_event_queue',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		triggerId: uuid('trigger_id').references(() => triggers.id, { onDelete: 'cascade' }),
		eventId: bigint('event_id', { mode: 'number' }).notNull(),
		eventSnapshot: jsonb('event_snapshot').notNull(),
		enqueuedAt: timestamp('enqueued_at', { withTimezone: true }).notNull().defaultNow(),
		replayAfter: timestamp('replay_after', { withTimezone: true }).notNull(),
		reason: text('reason').notNull(),
		replayedAt: timestamp('replayed_at', { withTimezone: true }),
	},
	(t) => [
		index('queue_pending_by_replay_after_idx')
			.on(t.replayAfter)
			.where(sql`${t.replayedAt} IS NULL`),
		index('queue_pending_by_trigger_idx')
			.on(t.triggerId, t.eventId)
			.where(sql`${t.replayedAt} IS NULL AND ${t.triggerId} IS NOT NULL`),
		index('queue_pending_by_workspace_idx')
			.on(t.workspaceId, t.eventId)
			.where(sql`${t.replayedAt} IS NULL`),
	],
)

export type TriggerEventQueueRow = typeof triggerEventQueue.$inferSelect
export type NewTriggerEventQueueRow = typeof triggerEventQueue.$inferInsert

// A device (Apple TV) asking to be signed in by a person who is already signed in elsewhere:
// the OAuth device-authorization pattern (RFC 8628). The device shows `user_code`; the person
// types it into maskin.io/tv on a phone or laptop and approves; the device, polling with
// `device_code`, then receives the actor's session exactly as `POST /api/auth/login` would give it.
//
// Both codes are stored only as SHA-256 hashes, so a database read cannot be replayed as a sign-in.
// A row is single-use (`approved` -> `consumed` in one UPDATE) and short-lived (`expires_at`).
export const deviceAuthCodes = pgTable(
	'device_auth_codes',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		deviceCodeHash: text('device_code_hash').notNull(),
		userCodeHash: text('user_code_hash').notNull(),
		// Which client is asking ('tvos'); the approver sees it so they know what they are signing in.
		clientSource: text('client_source').notNull(),
		deviceName: text('device_name'),
		// pending -> approved -> consumed, or pending -> denied.
		status: text('status').notNull().default('pending'),
		// Who approved. Null until then.
		actorId: uuid('actor_id').references(() => actors.id, { onDelete: 'cascade' }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		approvedAt: timestamp('approved_at', { withTimezone: true }),
		consumedAt: timestamp('consumed_at', { withTimezone: true }),
	},
	(t) => [
		uniqueIndex('device_auth_codes_device_code_hash_uniq').on(t.deviceCodeHash),
		uniqueIndex('device_auth_codes_user_code_hash_uniq').on(t.userCodeHash),
		index('device_auth_codes_expires_at_idx').on(t.expiresAt),
		check(
			'device_auth_codes_status_check',
			sql`${t.status} IN ('pending','approved','denied','consumed')`,
		),
	],
)

export type DeviceAuthCode = typeof deviceAuthCodes.$inferSelect
export type NewDeviceAuthCode = typeof deviceAuthCodes.$inferInsert

// ── API route timing counts ─────────────────────────────────────────────────
// One row per minute, per route, per server build, per sender, per app build, per app release: how many requests the API
// answered and how long they took. Counts and sums only. No actor, workspace, URL or free text is stored;
// the route is the pattern (`/api/objects/:id`) and client_build is the iOS build number from
// X-Client-Build (1 to 12 digits) and client_version is the release from X-Client-Version (digits and dots,
// 1 to 12), each '' for web, agents and anything else. Written by the once-a-minute
// timing flush
// (apps/dev/src/lib/route-timing-store.ts) and deleted after 30 days, so the load per route can be
// read over a week. `minute` is the minute the flush ran in; two replicas (or two flushes in one
// minute) add into the same row.
export const apiRouteTimingMinutes = pgTable(
	'api_route_timing_minutes',
	{
		minute: timestamp('minute', { withTimezone: true }).notNull(),
		build: text('build').notNull(),
		method: text('method').notNull(),
		route: text('route').notNull(),
		stream: boolean('stream').notNull(),
		// Who sent the requests: ui, ios, mcp, other or none (no header). '' on rows written before
		// this column existed, which stay in the all-traffic sum.
		clientSource: text('client_source').notNull().default(''),
		// iOS build number from X-Client-Build (1 to 12 digits); '' for web, agents and anything else.
		clientBuild: text('client_build').notNull().default(''),
		// iOS release from X-Client-Version (digits and dots, 1 to 12); '' for web, agents and anything else.
		clientVersion: text('client_version').notNull().default(''),
		requests: integer('requests').notNull(),
		slowRequests: integer('slow_requests').notNull(),
		errors5xx: integer('errors_5xx').notNull(),
		totalMsSum: doublePrecision('total_ms_sum').notNull(),
		dbMsSum: doublePrecision('db_ms_sum').notNull(),
		dbQueries: integer('db_queries').notNull(),
	},
	(t) => [
		primaryKey({
			columns: [
				t.minute,
				t.build,
				t.method,
				t.route,
				t.stream,
				t.clientSource,
				t.clientBuild,
				t.clientVersion,
			],
		}),
	],
)

// ── Receipt intake ──────────────────────────────────────────────────────────
//
// How an owner hands receipts to an accounting flow besides uploading in chat (task: Let owners
// send receipts three ways). One row per flow object. The email route is one address with a long
// random part (email_token) on a domain Maskin owns; only senders in allowed_senders are read, and
// everything else is counted in held_count and dropped before any agent sees it. day_utc and
// day_count are the daily cap shared by both routes. Counters hold numbers only, never mail text.
export const receiptIntakes = pgTable(
	'receipt_intakes',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		// The flow (an object of type loop) the receipts belong to. One intake per flow.
		loopObjectId: uuid('loop_object_id')
			.references(() => objects.id, { onDelete: 'cascade' })
			.notNull()
			.unique(),
		// The owner who set it up. Receipt files are created under this actor, so the intake goes
		// with them (account deletion erases it by hand, as the actor row is kept).
		createdBy: uuid('created_by')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		// The random part of the receiving address. Rotating it makes the old address dead.
		emailToken: text('email_token').notNull().unique(),
		emailEnabled: boolean('email_enabled').notNull().default(false),
		// Lowercase addresses the owner allows. Empty means the owner's own login email only.
		allowedSenders: text('allowed_senders').array().notNull().default(sql`'{}'::text[]`),
		acceptedCount: integer('accepted_count').notNull().default(0),
		heldCount: integer('held_count').notNull().default(0),
		// The UTC day (YYYY-MM-DD) day_count counts receipts for.
		dayUtc: text('day_utc'),
		dayCount: integer('day_count').notNull().default(0),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [index('receipt_intakes_workspace_idx').on(t.workspaceId)],
)
export type ReceiptIntake = typeof receiptIntakes.$inferSelect

/**
 * Keys for the command route. Not an actor API key: a key here can only add receipt files to its
 * one flow and opens nothing else (the route reads only this table). key_hash is the hex SHA-256
 * of the full key; last4 is what the owner sees. A key works while revoked_at is null.
 */
export const receiptIntakeKeys = pgTable(
	'receipt_intake_keys',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		intakeId: uuid('intake_id')
			.references(() => receiptIntakes.id, { onDelete: 'cascade' })
			.notNull(),
		keyHash: text('key_hash').notNull().unique(),
		last4: text('last4').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
		revokedAt: timestamp('revoked_at', { withTimezone: true }),
		lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
	},
	(t) => [index('receipt_intake_keys_intake_idx').on(t.intakeId)],
)
export type ReceiptIntakeKey = typeof receiptIntakeKeys.$inferSelect

// ── Owner approvals ────────────────────────────────────────────────────────

// The owner approval record: one row per "the owner approved this", shared by every step that needs
// one. kind says what was approved (dinero_books: the final approval of a period's books), subject
// says which one, figures_hash is the sha256 of the figures the owner saw. expires_at and used_at
// are for steps that consume an approval once. approved_by carries no foreign key: it is a record.
// See 0175_owner_approvals.sql.
export const ownerApprovals = pgTable(
	'owner_approvals',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		kind: text('kind').notNull(),
		subject: text('subject').notNull(),
		figuresHash: text('figures_hash').notNull(),
		approvedBy: uuid('approved_by').notNull(),
		approvedAt: timestamp('approved_at', { withTimezone: true }).notNull().defaultNow(),
		expiresAt: timestamp('expires_at', { withTimezone: true }),
		usedAt: timestamp('used_at', { withTimezone: true }),
	},
	(t) => [
		// One open approval per subject: two clicks at the same instant cannot write two rows. A used
		// approval is out of the way, so a later step can approve the same subject again.
		uniqueIndex('owner_approvals_open_ws_kind_subject_uniq')
			.on(t.workspaceId, t.kind, t.subject)
			.where(sql`${t.usedAt} IS NULL`),
	],
)

// ── Search opens (frecency) ────────────────────────────────────────────────

// One row per person and result they opened from a search. decayed_opens is the open count with
// age folded in: each open adds 1 to the old value halved per 14 days, last_opened_at says when
// the value was current. Search reads it back decayed to now. Only the caller's own rows are read.
// entity_id has no foreign key: it points at a chat, object, agent or person. See 0177_search_opens.sql.
export const searchOpens = pgTable(
	'search_opens',
	{
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		actorId: uuid('actor_id')
			.references(() => actors.id, { onDelete: 'cascade' })
			.notNull(),
		entityId: uuid('entity_id').notNull(),
		decayedOpens: doublePrecision('decayed_opens').notNull().default(0),
		lastOpenedAt: timestamp('last_opened_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.workspaceId, t.actorId, t.entityId] })],
)

// ── Support chats ──────────────────────────────────────────────────────────

// One row per customer workspace: the customer's copy of the support chat, our copy of it, and the
// one hidden relay actor each workspace uses to author the other side's text. Found by this row
// only, never by an id a caller passes in. A relay actor is a human-type actor whose
// metadata.support_relay.workspace_id names its workspace (unique), with no email, key or
// membership row. See 0181_support_relay.sql and services/support-relay.ts.
export const supportRelayPairs = pgTable(
	'support_relay_pairs',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		customerWorkspaceId: uuid('customer_workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull()
			.unique(),
		internalWorkspaceId: uuid('internal_workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		customerConversationId: uuid('customer_conversation_id')
			.references(() => conversations.id, { onDelete: 'cascade' })
			.notNull()
			.unique(),
		internalConversationId: uuid('internal_conversation_id')
			.references(() => conversations.id, { onDelete: 'cascade' })
			.notNull()
			.unique(),
		customerRelayActorId: uuid('customer_relay_actor_id')
			.references(() => actors.id)
			.notNull(),
		internalRelayActorId: uuid('internal_relay_actor_id')
			.references(() => actors.id)
			.notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [index('support_relay_pairs_internal_ws_idx').on(t.internalWorkspaceId)],
)

export type SupportRelayPair = typeof supportRelayPairs.$inferSelect

// ── YouTube approval gate ──────────────────────────────────────────────────

// One write an agent wants to make on YouTube, held until a person approves it. A tool call only
// ever creates a row here; the server-side executor is the one caller of the Google write client,
// and it runs a row only after a person approved it. payload is the exact request; it is cleared
// when the action ends (executed, rejected, expired, failed) and never kept past 30 days.
// requested_by_actor, requested_by_session and approved_by carry no foreign key: they are a record.
// The person who approved is read from approved_by, never from anything an agent wrote.
// status: pending, approved, rejected, expired, executed, failed. claimed_at is set once, by the
// executor, in one conditional update, which is what makes an approved action run at most once.
// See 0167_youtube_pending_actions.sql.
export const youtubePendingActions = pgTable(
	'youtube_pending_actions',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		integrationId: uuid('integration_id')
			.references(() => integrations.id, { onDelete: 'cascade' })
			.notNull(),
		kind: text('kind').notNull(),
		payload: jsonb('payload'),
		payloadHash: text('payload_hash').notNull(),
		targetVideoId: text('target_video_id'),
		// The channel's public name, resolved by the server when the action was made, for the card.
		channelLabel: text('channel_label'),
		agentNote: text('agent_note'),
		// sha256 of a comment's normalized text, so "no identical comment twice" holds after the
		// payload is cleared. Null for every other kind. See 0168_youtube_action_text_hash.sql.
		textHash: text('text_hash'),
		requestedByActor: uuid('requested_by_actor').notNull(),
		requestedBySession: uuid('requested_by_session'),
		cardEventId: bigint('card_event_id', { mode: 'number' }),
		status: text('status').notNull().default('pending'),
		approvedBy: uuid('approved_by'),
		approvedPayloadHash: text('approved_payload_hash'),
		decidedAt: timestamp('decided_at', { withTimezone: true }),
		expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
		claimedAt: timestamp('claimed_at', { withTimezone: true }),
		executedAt: timestamp('executed_at', { withTimezone: true }),
		resultCode: text('result_code'),
		// Google's reason and message when it refused the call, cut to 300 characters. Null for every
		// other ending. See 0182_youtube_result_detail.sql.
		resultDetail: text('result_detail'),
		// Upload progress (kind upload_video), written back so a cut-off upload resumes. The session
		// address is cleared when the action ends. See 0169_youtube_upload_progress.sql.
		uploadSessionUri: text('upload_session_uri'),
		uploadBytesSent: bigint('upload_bytes_sent', { mode: 'number' }),
		uploadAttempts: integer('upload_attempts').notNull().default(0),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('youtube_pending_actions_workspace_status_idx').on(t.workspaceId, t.status),
		index('youtube_pending_actions_status_expires_idx').on(t.status, t.expiresAt),
		index('youtube_pending_actions_text_hash_idx')
			.on(t.workspaceId, t.textHash)
			.where(sql`${t.textHash} is not null`),
		check(
			'youtube_pending_actions_status_check',
			sql`${t.status} in ('pending', 'approved', 'rejected', 'expired', 'executed', 'failed')`,
		),
	],
)

// One row per decision on a YouTube action, kept 12 months. Ids, counts and codes only: never the
// payload, a comment, a title or an error string. The safety line "no public action without
// approval" is read from here (an executed row with no approved row for the same action). No
// foreign key to the action or the integration, so the record outlives both.
// decision: approved, rejected, expired, executed, failed, refused. See 0167_youtube_pending_actions.sql.
export const youtubeActionAudit = pgTable(
	'youtube_action_audit',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		workspaceId: uuid('workspace_id')
			.references(() => workspaces.id, { onDelete: 'cascade' })
			.notNull(),
		pendingActionId: uuid('pending_action_id').notNull(),
		integrationId: uuid('integration_id').notNull(),
		kind: text('kind').notNull(),
		decision: text('decision').notNull(),
		actorId: uuid('actor_id'),
		actorType: text('actor_type'),
		payloadHash: text('payload_hash'),
		resultCode: text('result_code'),
		requestedBySession: uuid('requested_by_session'),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('youtube_action_audit_action_idx').on(t.pendingActionId),
		index('youtube_action_audit_workspace_created_idx').on(t.workspaceId, t.createdAt),
		check(
			'youtube_action_audit_decision_check',
			sql`${t.decision} in ('approved', 'rejected', 'expired', 'executed', 'failed', 'refused')`,
		),
	],
)

// ── YouTube quota ──────────────────────────────────────────────────────────

// Units charged against the YouTube Data API today. One row per (Pacific date, scope, bucket):
// scope is the word global or a workspace id, bucket is the Google quota bucket (data, search,
// upload, analytics). Holds no YouTube data, only the date, the scope, the bucket and a count. See
// 0166_youtube_quota_usage.sql and 0170_youtube_quota_bucket.sql.
export const youtubeQuotaUsage = pgTable(
	'youtube_quota_usage',
	{
		quotaDate: date('quota_date').notNull(),
		scope: text('scope').notNull(),
		bucket: text('bucket').notNull().default('data'),
		unitsUsed: integer('units_used').notNull().default(0),
	},
	(t) => [
		primaryKey({
			columns: [t.quotaDate, t.scope, t.bucket],
			name: 'youtube_quota_usage_pkey',
		}),
		check('youtube_quota_usage_units_check', sql`${t.unitsUsed} >= 0`),
		check(
			'youtube_quota_usage_bucket_check',
			sql`${t.bucket} IN ('data', 'search', 'upload', 'analytics')`,
		),
	],
)

// ── Trash ──────────────────────────────────────────────────────────────────
//
// Reversible deletes. Every agent delete path (object, file, flow/loop, trigger,
// relationship, workspace skill) copies the deleted row here before deleting it, so
// a person can restore it from the Trash view. Files and workspace skills keep their
// stored bytes until purge_at, when the purge job removes the bytes and the row. A
// loop object also stores its in_loop membership edges in `extra` so a restore can
// rebuild them; a workspace skill stores its agent_skills attachments there too.
//
// The row is a copy, not a soft-delete flag, so no existing read path changes and
// nothing deleted can leak back into a list. Added in migration 0181.
export const trash = pgTable(
	'trash',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		/** Which table the row belongs to: object | file | trigger | relationship | workspace_skill. */
		kind: text('kind').notNull(),
		/** The original row's id, kept so the Trash view can link and restore it. */
		entityId: uuid('entity_id').notNull(),
		/** The full deleted row, verbatim, so restore can re-insert it. */
		row: jsonb('row').notNull(),
		/** Restore aid: a loop's in_loop edges, or a workspace skill's agent attachments. */
		extra: jsonb('extra'),
		/** Who deleted it. Null if that actor is later removed. */
		deletedBy: uuid('deleted_by').references(() => actors.id, { onDelete: 'set null' }),
		deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
		/** When the purge job may delete the row (and any stored bytes): deleted_at + 30 days. */
		purgeAt: timestamp('purge_at', { withTimezone: true }).notNull(),
	},
	(t) => [
		index('trash_ws_deleted_at_idx').on(t.workspaceId, t.deletedAt),
		index('trash_purge_at_idx').on(t.purgeAt),
		check(
			'trash_kind_check',
			sql`${t.kind} IN ('object','file','trigger','relationship','workspace_skill')`,
		),
	],
)

// ── Check before release ───────────────────────────────────────────────────
//
// check_results: what a checker found when it read the exact text of a draft. The send gate
// reads this table and nothing else about checks. One row per submit_check_result call. A row
// counts only for the content hash it was written for, only when the checker is not the
// draft's author, and only when its verdict is pass (a fail, an unknown or no row at all means
// Ask). The verdict is worked out by the server from the check lines, never taken from the
// caller. Added in migration 0183.
export const checkResults = pgTable(
	'check_results',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		objectId: uuid('object_id').notNull(),
		/** The preview content hash the checker read. A changed draft has another hash. */
		contentHash: text('content_hash').notNull(),
		kind: text('kind').notNull(),
		checkerActorId: uuid('checker_actor_id')
			.notNull()
			.references(() => actors.id),
		/** The draft's author when the check ran, so a later reader can see the two differed. */
		authorActorId: uuid('author_actor_id').references(() => actors.id),
		/** pass | fail | unknown, derived from `checks`. */
		verdict: text('verdict').notNull(),
		/** One line per check: { id, source, result, evidence }. Counts and ids, no message text. */
		checks: jsonb('checks').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		index('check_results_object_idx').on(t.workspaceId, t.objectId, t.createdAt),
		check('check_results_verdict_check', sql`${t.verdict} IN ('pass','fail','unknown')`),
	],
)

// check_eval_cases: one case per past or live person verdict on a draft, with what the
// checker would have said. The replay set and the shadow check share this one shape. The send
// gate never reads it: a verdict stored here releases nothing. `source` says where the case
// came from: ask_card (a person answered an Ask live, the shadow check), past_draft (built from
// the event log), rehearsal (a captured write, judged by the owner) or cancel. Only the
// person's verdict is truth.
//
// A case is keyed by exactly one of two keys: `object_id` for a draft (the draft, shadow and
// cancel cases), or `decision_event_id` for a rehearsal case, which has no draft object because
// nothing was sent. A rehearsal case starts `pending` until the owner gives it a verdict.
// Added in migration 0183; decision key, tool, flow and pending added in 0187.
export const checkEvalCases = pgTable(
	'check_eval_cases',
	{
		id: uuid('id').defaultRandom().primaryKey(),
		workspaceId: uuid('workspace_id')
			.notNull()
			.references(() => workspaces.id, { onDelete: 'cascade' }),
		kind: text('kind').notNull(),
		/** The draft the case is about. Null for a rehearsal case, which has no draft. */
		objectId: uuid('object_id'),
		/** The gate decision a rehearsal case belongs to. Null for every other source. */
		decisionEventId: bigint('decision_event_id', { mode: 'number' }),
		/** The flow whose rehearsal switch captured the write. Null outside rehearsal. */
		flowId: uuid('flow_id'),
		source: text('source').notNull(),
		/** For a tool call: the provider's tool name, so the kind is never guessed from the text. */
		tool: text('tool'),
		/** What the agent proposed: the draft text, or the exact output of a rehearsed call. */
		proposedText: text('proposed_text'),
		/** What the person ended with: the edit, or the proposal when approved as is. Null when rejected. */
		finalText: text('final_text'),
		/** as_is | edited | rejected | pending */
		personVerdict: text('person_verdict').notNull(),
		/** For an edit: whether it changed the meaning, not only the wording. Null when unjudged. */
		meaningChanged: boolean('meaning_changed'),
		/** pass | fail | unknown, or null while the checker has not looked at the case. */
		checkerVerdict: text('checker_verdict'),
		checks: jsonb('checks'),
		/** Why the checker verdict is unknown, when it is (daily cap, no checker found). */
		unknownReason: text('unknown_reason'),
		answeredBy: uuid('answered_by').references(() => actors.id),
		/** For a cancelled send: wrong or changed_mind. For a rejected rehearsal: the reason. */
		cancelReason: text('cancel_reason'),
		/** When the checker's verdict was stored. The daily cap counts these, not creation. */
		judgedAt: timestamp('judged_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		// One case per draft, whatever its source: a live answer and the backfill must not count twice.
		// Postgres keeps nulls distinct, so the rehearsal rows (object_id null) never collide here.
		uniqueIndex('check_eval_cases_object_idx').on(t.workspaceId, t.objectId),
		uniqueIndex('check_eval_cases_decision_idx')
			.on(t.workspaceId, t.decisionEventId)
			.where(sql`${t.decisionEventId} IS NOT NULL`),
		index('check_eval_cases_kind_idx').on(t.workspaceId, t.kind, t.createdAt),
		index('check_eval_cases_flow_idx').on(t.workspaceId, t.flowId, t.kind),
		check(
			'check_eval_cases_source_check',
			sql`${t.source} IN ('ask_card','past_draft','rehearsal','cancel')`,
		),
		check(
			'check_eval_cases_person_verdict_check',
			sql`${t.personVerdict} IN ('as_is','edited','rejected','pending')`,
		),
		check(
			'check_eval_cases_checker_verdict_check',
			sql`${t.checkerVerdict} IS NULL OR ${t.checkerVerdict} IN ('pass','fail','unknown')`,
		),
		check(
			'check_eval_cases_one_key_check',
			sql`(${t.objectId} IS NOT NULL) <> (${t.decisionEventId} IS NOT NULL)`,
		),
	],
)

/**
 * One meaning copy (embedding) per item, for search by meaning. The migration (0205) creates
 * this table only when the database offers the pgvector extension, so on a plain Postgres it
 * does not exist: never query it without the on/off check in lib/object-embeddings.ts.
 * The vector size is fixed by the embedding model; changing the model means a full re-copy.
 */
export const OBJECT_EMBEDDING_DIMENSIONS = 1024

export const objectEmbeddings = pgTable('object_embeddings', {
	objectId: uuid('object_id')
		.primaryKey()
		.references(() => objects.id, { onDelete: 'cascade' }),
	workspaceId: uuid('workspace_id')
		.references(() => workspaces.id, { onDelete: 'cascade' })
		.notNull(),
	embedding: vector('embedding', { dimensions: OBJECT_EMBEDDING_DIMENSIONS }).notNull(),
	model: text('model').notNull(),
	textHash: text('text_hash').notNull(),
	updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
