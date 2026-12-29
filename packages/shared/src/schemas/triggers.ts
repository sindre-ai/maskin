import { z } from 'zod'
import { objectFieldFiltersShape } from './object-filters'
import { SAFE_METADATA_FIELD_NAME_RE } from './objects'
import { safeJsonValue } from './primitives'

export const triggerTypeSchema = z.enum(['cron', 'event', 'reminder'])

// A cron `scope` filter narrows the pass to the objects the target agent should
// act on. When set, the trigger runner pre-queries `objects` and skips session
// creation entirely on a zero-row pass — no session, no `trigger_fired` event.
// Matched rows are appended to the action prompt so the agent gets the batch
// without a round-trip through get_objects.
//
// `metadata_eq` keys and `metadata_before_now` are inlined into `sql.raw`, so
// they're pinned to `SAFE_METADATA_FIELD_NAME_RE` (same contract the
// `metadata.<field>` filter on `/api/objects` enforces). Values in
// `metadata_eq` are always parameter-bound.
const safeFieldName = z.string().regex(SAFE_METADATA_FIELD_NAME_RE)
export const cronScopeSchema = z.object({
	entity_type: z.string().min(1),
	// One status or a list meaning "any of these".
	status: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
	metadata_eq: z.record(safeFieldName, z.string()).optional(),
	metadata_before_now: safeFieldName.optional(),
	// Empty / not empty, older than N days and number compare: see object-filters.ts. The list
	// read (`list_objects`) takes the same filters.
	...objectFieldFiltersShape,
})

// The model this trigger's sessions run on, instead of the agent's setting. Stored in the config
// (jsonb), so it needs no migration. Declared here because zod strips unknown keys: without it a
// caller's model is dropped on save and the trigger quietly keeps the agent's. Unset means the
// agent's setting. The route checks the id against the models the workspace can run.
const triggerModelField = { model: z.string().trim().min(1).optional() }

// What a cron tick does. 'session' (the default, and what every trigger did before) starts the
// target agent. 'handler' runs a named piece of reviewed server code and starts nothing.
// 'handler_then_session' runs the code first; the code hands back a short list and one session
// starts with that list, or none when the list is empty.
export const triggerActionKindSchema = z.enum(['session', 'handler', 'handler_then_session'])

// The fixed list of handlers. A handler is code in apps/dev/src/services/trigger-handlers, added
// by pull request only: there is no user-written script and no way to name a handler that is not
// in this list. A new handler needs a name here, a settings schema below, and its code.
export const TRIGGER_HANDLER_NAMES = [
	'link_flow_pool',
	'posthog_signup_sync',
	'publish_due_posts',
	'stalled_work',
] as const
export const triggerHandlerNameSchema = z.enum(TRIGGER_HANDLER_NAMES)
export type TriggerHandlerName = z.infer<typeof triggerHandlerNameSchema>

/** Most edges one link_flow_pool run writes. A bigger pool is finished by the next ticks. */
export const LINK_FLOW_POOL_MAX_PER_RUN = 1000
export const LINK_FLOW_POOL_DEFAULT_PER_RUN = 500

// link_flow_pool: link every object that matches the filter into the flow (an in_loop edge from
// the flow to the object), skipping the ones already linked. The filter is the one cron scopes
// have today: type, status and metadata fields equal to a value.
export const linkFlowPoolSettingsSchema = z.object({
	flow_id: z.string().uuid(),
	entity_type: z.string().min(1),
	status: z.string().min(1).optional(),
	metadata_eq: z.record(safeFieldName, z.string()).optional(),
	limit: z.number().int().min(1).max(LINK_FLOW_POOL_MAX_PER_RUN).optional(),
})
export type LinkFlowPoolSettings = z.infer<typeof linkFlowPoolSettingsSchema>

// posthog_signup_sync: sync PostHog sign-ups into contact fields and status, as the model session
// of the same name did. Code updates what always goes the same way; the session gets only what
// needs judgment (a sign-up with no contact, a stalled trial).
export const signupSyncSettingsSchema = z.object({
	workspaceId: z.string().uuid(),
	/** The agent that holds the Keychain grant for the PostHog key and that the writes are made as. */
	actorId: z.string().uuid(),
	/** Display name of the PostHog read key in the Keychain (a bring-your-own API key). */
	keyName: z.string().min(1).default('PostHog'),
	projectId: z.string().regex(/^\d+$/),
	host: z.string().url().default('https://eu.i.posthog.com'),
	/** Every contact the handler touches is linked into this flow. */
	activationLoopId: z.string().uuid(),
	/** When several contacts share an email, the one in this flow wins. */
	salesLoopId: z.string().uuid(),
	/** Contact owner names (metadata.owner is sebk, magnus, ...) to the actor to mention. */
	ownerActors: z.record(z.string().uuid()).default({}),
	/** Emails at these domains are ours and are ignored. */
	internalEmailDomains: z.array(z.string().min(1)).default([]),
	windowHours: z.number().int().min(1).max(168).default(36),
})
export type SignupSyncSettings = z.infer<typeof signupSyncSettingsSchema>

export const PUBLISH_DUE_POSTS_DEFAULT_LIMIT = 30

/**
 * One Facebook Page a post account publishes to. The Page access token lives in the Keychain as
 * a bring-your-own API key; only its display name is stored here, so the secret never sits in a
 * trigger config. A Page token can post to `me`, but a Business Manager system user token cannot:
 * `me` is then the system user. The Page id is resolved from the token's accounts edge when it is
 * not set here, and setting it skips that lookup.
 */
export const facebookPageSchema = z.object({
	/** Display name of the Page access token in the Keychain (a bring-your-own API key). */
	keyName: z.string().min(1).default('Facebook page token'),
	/** Numeric Graph id of the Page. Optional; needed only when the token reaches several Pages. */
	pageId: z.string().regex(/^\d+$/, 'a Facebook Page id is numeric').optional(),
})
export type FacebookPage = z.infer<typeof facebookPageSchema>

// publish_due_posts: post the approved LinkedIn and Facebook posts that are due, after a hold check
// on comments. Fails closed: a check that cannot run skips the post and hands it to the session.
// Instagram, YouTube, posts with media, posts on hold and failed posts stay with the model.
export const publishSettingsSchema = z.object({
	workspaceId: z.string().uuid(),
	/** The agent the post is made as: its send setting decides, and its writes are logged. */
	actorId: z.string().uuid(),
	/** Posts are linked into this flow. */
	loopId: z.string().uuid(),
	/** content.account to the person whose hold comment counts. */
	accountOwners: z.record(z.string().uuid()),
	/** content.account to the full LinkedIn instance name (linkedin-{account}-{identity}) of the connected profile or page. */
	linkedinIdentities: z.record(z.string().min(1)),
	/** content.account to the Facebook Page it publishes to. An account not named here is never posted by code. */
	facebookPages: z.record(facebookPageSchema).default({}),
	/** Mentioned when a post fails twice. */
	contentLeadActorId: z.string().uuid().optional(),
	timeZone: z.string().default('Europe/Copenhagen'),
	limit: z.number().int().min(1).max(100).default(PUBLISH_DUE_POSTS_DEFAULT_LIMIT),
})
export type PublishSettings = z.infer<typeof publishSettingsSchema>

// stalled_work: the stalled-work sweep (services/stalled-work.ts) for this trigger's workspace. The
// lanes live in code, so there is nothing to set.
export const stalledWorkSettingsSchema = z.object({}).strict()
export type StalledWorkSettings = z.infer<typeof stalledWorkSettingsSchema>

export const triggerHandlerSettingsSchemas = {
	link_flow_pool: linkFlowPoolSettingsSchema,
	posthog_signup_sync: signupSyncSettingsSchema,
	publish_due_posts: publishSettingsSchema,
	stalled_work: stalledWorkSettingsSchema,
} satisfies Record<TriggerHandlerName, z.ZodTypeAny>

export const cronConfigSchema = z
	.object({
		expression: z.string(),
		...triggerModelField,
		scope: cronScopeSchema.optional(),
		// Opt-in: skip a tick when no person has acted in the workspace since this
		// trigger last fired. Stops scheduled sweeps from spending a customer's
		// allowance on a workspace nobody is using.
		skip_when_idle: z.boolean().optional(),
		// Opt-in, per daily heartbeat trigger: skip a tick when the heartbeat pre-check finds nothing
		// due (no overdue or missing next step, nothing new from others, the 3 day floor not reached).
		// Off unless set. Turning it on needs the owners' agreement, after the Won, Lost or
		// Inconclusive call on the owner-heartbeat bet. Without it the pre-check only records.
		skip_when_nothing_due: z.boolean().optional(),
		// What the tick does. Absent means 'session'. See triggerActionKindSchema.
		action_kind: triggerActionKindSchema.optional(),
		handler: triggerHandlerNameSchema.optional(),
		handler_settings: z.record(z.string(), z.unknown()).optional(),
	})
	.superRefine((config, ctx) => {
		const runsHandler =
			config.action_kind === 'handler' || config.action_kind === 'handler_then_session'
		if (!runsHandler) {
			if (config.handler !== undefined || config.handler_settings !== undefined) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message:
						"handler and handler_settings need action_kind 'handler' or 'handler_then_session'",
					path: ['action_kind'],
				})
			}
			return
		}
		if (config.handler === undefined) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: `action_kind '${config.action_kind}' needs a handler`,
				path: ['handler'],
			})
			return
		}
		if (config.scope !== undefined) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'scope cannot be combined with a handler: the handler finds the work',
				path: ['scope'],
			})
		}
		const result = triggerHandlerSettingsSchemas[config.handler].safeParse(
			config.handler_settings ?? {},
		)
		if (!result.success) {
			for (const issue of result.error.issues) {
				ctx.addIssue({ ...issue, path: ['handler_settings', ...issue.path] })
			}
		}
	})

export const conditionOperatorSchema = z.enum([
	'equals',
	'not_equals',
	'greater_than',
	'less_than',
	'before',
	'after',
	'within_days',
	'is_set',
	'is_not_set',
	'contains',
	'in',
	'not_in',
])

export const triggerConditionSchema = z.object({
	field: z.string(),
	operator: conditionOperatorSchema,
	value: safeJsonValue.optional(),
})

// `writes`, `stops_for_you` and `skill` are reader-only fields: the trigger
// detail page renders a section for each when it is present, and nothing in
// the matching logic reads them. They are declared here because zod strips
// unknown keys — without them a caller can store the section content but the
// page can never show it.
const triggerReaderFields = {
	writes: z
		.array(
			z.object({
				act: z.string().optional(),
				type: z.string().optional(),
				state: z.string().optional(),
			}),
		)
		.optional(),
	stops_for_you: z.string().optional(),
	skill: z.string().optional(),
}

// Start whoever drives the item the event is about, instead of a fixed agent.
// Stored in the event config (jsonb), so it needs no migration; `target_actor_id`
// is still a required column, so a trigger with this target keeps the actor who
// saved it there as an inert placeholder that the runner never reads.
export const ITEM_DRIVER_TARGET = 'item_driver'

// Object events: the ones whose entity is an item that can have a driver.
const ITEM_DRIVER_ACTIONS = ['created', 'updated', 'status_changed', 'commented']

// Bounds for config.batch_window_seconds: long enough to catch a run of filings, short
// enough that a company is not left waiting.
export const BATCH_WINDOW_MIN_SECONDS = 30
export const BATCH_WINDOW_MAX_SECONDS = 3600

export const eventConfigSchema = z.object({
	entity_type: z.string(),
	action: z.string(),
	target: z.literal(ITEM_DRIVER_TARGET).optional(),
	filter: z.record(z.string(), safeJsonValue).optional(),
	conditions: z.array(triggerConditionSchema).optional(),
	from_status: z.string().optional(),
	to_status: z.string().optional(),
	...triggerModelField,
	// Collect the matching events for this many seconds and start ONE session with the
	// list, instead of one session per event. The window opens at the first event.
	batch_window_seconds: z
		.number()
		.int()
		.min(BATCH_WINDOW_MIN_SECONDS)
		.max(BATCH_WINDOW_MAX_SECONDS)
		.optional(),
	...triggerReaderFields,
})

export const reminderConfigSchema = z.object({
	scheduled_at: z.string().datetime(),
	// Pin the wake-up to an object. The session starts on it and its prompt names it.
	object_id: z.string().uuid().optional(),
	// A step-pinned reminder does nothing when it fires more than an hour late.
	step_id: z.string().uuid().optional(),
	...triggerModelField,
})

export const triggerConfigSchema = z.union([
	cronConfigSchema,
	eventConfigSchema,
	reminderConfigSchema,
])

const baseTriggerFields = {
	id: z.string().uuid().optional(),
	name: z.string().min(1),
	action_prompt: z.string().min(1),
	target_actor_id: z.string().uuid(),
	enabled: z.boolean().default(true),
}

/** True when an event config starts the driver of the item instead of a fixed agent. */
export function usesItemDriverTarget(config: unknown): boolean {
	return (
		typeof config === 'object' &&
		config !== null &&
		(config as { target?: unknown }).target === ITEM_DRIVER_TARGET
	)
}

/**
 * Why a trigger cannot start the item's driver, or null when it can (or does not
 * ask to). Only event triggers on object events have an item to read a driver from.
 */
export function itemDriverTargetError(type: string, config: unknown): string | null {
	if (!usesItemDriverTarget(config)) return null
	if (type !== 'event') return "Only event triggers can start the item's driver"
	const action = (config as { action?: unknown }).action
	if (typeof action !== 'string' || !ITEM_DRIVER_ACTIONS.includes(action)) {
		return `The item's driver is only available for ${ITEM_DRIVER_ACTIONS.join(', ')} events`
	}
	return null
}

/**
 * Why a trigger cannot batch its events, or null when it can (or does not ask to).
 * A batch starts one fixed agent; the item's driver differs per item.
 */
export function batchWindowError(type: string, config: unknown): string | null {
	if (typeof config !== 'object' || config === null) return null
	const c = config as { batch_window_seconds?: unknown; target?: unknown }
	if (c.batch_window_seconds === undefined) return null
	if (type !== 'event') return 'Only event triggers can batch events'
	if (c.target === ITEM_DRIVER_TARGET) {
		return "A trigger that starts the item's driver cannot batch events"
	}
	return null
}

export const createTriggerSchema = z.discriminatedUnion('type', [
	z.object({
		...baseTriggerFields,
		type: z.literal('cron'),
		config: cronConfigSchema,
	}),
	z.object({
		...baseTriggerFields,
		// Optional only because config.target 'item_driver' replaces it; the route
		// rejects an event trigger that has neither.
		target_actor_id: z.string().uuid().optional(),
		type: z.literal('event'),
		config: eventConfigSchema,
	}),
	z.object({
		...baseTriggerFields,
		type: z.literal('reminder'),
		config: reminderConfigSchema,
	}),
])

// `type` is optional (a PATCH may only touch `enabled`, `name`, etc.) but when
// present it must arrive together with a `config` that matches its shape —
// otherwise a caller could flip `type` to 'event' while leaving a stale cron
// `config` (or vice versa) on the row, which is exactly the corruption this
// schema previously allowed by omitting `type` entirely.
export const configSchemaForType: Record<z.infer<typeof triggerTypeSchema>, z.ZodTypeAny> = {
	cron: cronConfigSchema,
	event: eventConfigSchema,
	reminder: reminderConfigSchema,
}

export const updateTriggerSchema = z
	.object({
		name: z.string().min(1).optional(),
		type: triggerTypeSchema.optional(),
		config: triggerConfigSchema.optional(),
		action_prompt: z.string().min(1).optional(),
		target_actor_id: z.string().uuid().optional(),
		enabled: z.boolean().optional(),
		// Narrow escape hatch for the Slack auto-resume UX (PR D). When true,
		// the PATCH handler strips `auto_paused` from the row's metadata jsonb —
		// the resume needs the field REMOVED (not just skipped) so the next
		// `member_left_channel` handler pass captures a fresh `previous_enabled`
		// instead of inheriting a stale one. Deliberately narrower than
		// exposing a generic `metadata` write on this endpoint; other keys on
		// `metadata` (notably PR B's `slack_setup`) are preserved.
		clear_auto_paused: z.boolean().optional(),
		// The Lock switch (stored at metadata.edit_locked). While on, an agent cannot change the
		// trigger. Only a person can set it: an agent that sends it is refused.
		edit_locked: z.boolean().optional(),
	})
	.superRefine((data, ctx) => {
		if (!data.type) return
		if (!data.config) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'config is required when changing type',
				path: ['config'],
			})
			return
		}
		const result = configSchemaForType[data.type].safeParse(data.config)
		if (!result.success) {
			for (const issue of result.error.issues) {
				ctx.addIssue({ ...issue, path: ['config', ...issue.path] })
			}
		}
	})

export const triggerParamsSchema = z.object({
	id: z.string().uuid(),
})

// Slack trigger-save setup outcomes, persisted on `triggers.metadata.slack_setup`.
// Written by `runSlackTriggerSetup` and read by `SlackTriggerSetupStatus` on the
// trigger detail form. Additive on an existing jsonb column — no migration.
export const slackSetupJoinStatusSchema = z.enum([
	'joined',
	'already_in',
	'not_public',
	'not_authed',
	'channel_not_found',
	'restricted_action',
	'error',
])

export const slackSetupJoinAttemptSchema = z.object({
	channel_id: z.string(),
	status: slackSetupJoinStatusSchema,
	error: z.string().optional(),
	attempted_at: z.string(),
})

export const slackSetupMetadataSchema = z.object({
	channel_ids: z.array(z.string()),
	join_attempts: z.array(slackSetupJoinAttemptSchema),
	confirmation_posted_at: z.record(z.string(), z.string()).optional(),
	last_setup_at: z.string(),
})

// HTTP shape returned by `GET /api/triggers`. Lives here so the MCP server and
// web client both consume the same canonical fields — a rename like
// `targetActorId → target_actor_id` would otherwise null out trigger owners in
// the heroCard payload without a compile error.
export const triggerResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	name: z.string(),
	type: z.string(),
	config: z.record(z.string(), z.unknown()).nullable(),
	actionPrompt: z.string(),
	targetActorId: z.string().uuid(),
	enabled: z.boolean(),
	// Additive JSONB — carries `slack_setup` from `runSlackTriggerSetup` and
	// (in later PRs) `auto_paused` from the `member_left_channel` handler.
	// Nullable everywhere; the form only reads it, never writes it.
	metadata: z.record(z.string(), z.unknown()).nullable().optional(),
	createdBy: z.string().uuid(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	// When the trigger last fired. Only on a single-trigger read, or a list asked
	// for it with include_last_run; null when it has never fired.
	lastRunAt: z.string().nullable().optional(),
	// Set while the trigger is in backoff: the runner skips its ticks and events
	// until `until`. Same availability as lastRunAt; null when not in backoff.
	backoff: z
		.object({
			until: z.string(),
			failureCount: z.number().int(),
			reason: z.string().nullable(),
		})
		.nullable()
		.optional(),
	// Set when the runner could not register the cron schedule (a bad expression):
	// the trigger is enabled but will never fire until it is edited. Same availability
	// as lastRunAt; null when registration is fine.
	registrationFailure: z
		.object({ at: z.string(), error: z.string().nullable() })
		.nullable()
		.optional(),
})

export type TriggerResponse = z.infer<typeof triggerResponseSchema>
export type SlackSetupJoinStatus = z.infer<typeof slackSetupJoinStatusSchema>
export type SlackSetupJoinAttempt = z.infer<typeof slackSetupJoinAttemptSchema>
export type SlackSetupMetadata = z.infer<typeof slackSetupMetadataSchema>
