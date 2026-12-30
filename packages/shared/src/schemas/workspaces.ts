import { z } from 'zod'
import { loopViewRowSchema } from '../loops/loop-views'
import { storedDailyBudgetSchema } from './daily-budget'
import { LOOP_STATUSES } from './objects'
import { agentDailyBudgetSchema } from './self-start-limits'
import { typeRuleSchema } from './type-rules'

const fieldDefinitionSchema = z.object({
	name: z.string(),
	type: z.enum(['text', 'number', 'date', 'enum', 'boolean']),
	required: z.boolean().default(false),
	values: z.array(z.string()).optional(),
})

// Per-type Hero Card render annotations. The MCP widget reads object metadata
// from these to render any type without per-type widget code — a workspace can
// expose a new object type as a Hero Card simply by adding an entry here.
const heroCardMetaSchema = z.object({
	label: z.string(),
	field: z.string().optional(),
})

const heroCardPrimaryActionSchema = z.object({
	label: z.string(),
	kind: z.string(),
})

const heroCardTypeAnnotationSchema = z.object({
	hero_card_context: z.string().optional(),
	hero_card_metas: z.array(heroCardMetaSchema).optional(),
	primary_action: heroCardPrimaryActionSchema.optional(),
})

export type HeroCardTypeAnnotation = z.infer<typeof heroCardTypeAnnotationSchema>

const customExtensionEntrySchema = z.object({
	name: z.string(),
	types: z.array(z.string()),
	relationship_types: z.array(z.string()).optional(),
	enabled: z.boolean().default(true),
})

export type CustomExtensionEntry = z.infer<typeof customExtensionEntrySchema>

const claudeOAuthLegacySlotSchema = z
	.object({
		encryptedAccessToken: z.string(),
		encryptedRefreshToken: z.string(),
		expiresAt: z.number(),
		subscriptionType: z.string().optional(),
		scopes: z.array(z.string()).optional(),
		// User-authored label for the slot. Omitting it here did NOT strip it
		// (the schema is strict, not stripping) — it failed the whole
		// `workspaceSettingsSchema` parse for any workspace that had named a
		// slot, which is how `billing` silently read back as undefined on the
		// credit-checkout and plan-cap paths.
		nickname: z.string().optional(),
	})
	.strict()

// Slot ids are chain positions: `primary`, `backup`, then `slot_3`… — see
// apps/dev/src/lib/claude-oauth-slots.ts, which owns the ordering.
const claudeOAuthExtraSlotIdSchema = z.string().regex(/^slot_(?:[3-9]|10)$/)

const claudeOAuthSlotFailureSchema = z
	.object({
		at: z.number().optional(),
		reason: z.string().optional(),
	})
	.strict()

// Last token refresh failure per slot, so a failure can be read from the row
// without container logs. Never holds token values or response text.
const claudeOAuthRefreshErrorSchema = z
	.object({
		at: z.number(),
		// HTTP status of the token endpoint, null for a timeout or network error.
		status: z.number().nullable(),
		// OAuth error code (invalid_grant, ...) or timeout / network / unknown.
		error_type: z.string(),
		// Which code path asked for the refresh.
		caller: z.string(),
	})
	.strict()

const claudeOAuthFailoverStateSchema = z
	.object({
		// A slot id, no longer only the first two — a workspace can hold up to
		// MAX_OAUTH_SLOTS subscriptions and any of them can be the active one.
		active_slot: z.string(),
		// Per-slot failure records keyed by slot id. The four `last_*` fields
		// below are legacy mirrors of the primary/backup entries, still written
		// so a rollback to a two-slot build reads the same state.
		failures: z.record(claudeOAuthSlotFailureSchema).optional(),
		last_primary_failure_at: z.number().optional(),
		last_classified_reason: z.string().optional(),
		last_backup_failure_at: z.number().optional(),
		last_backup_classified_reason: z.string().optional(),
	})
	.strict()

// Strict so malformed-legacy values (e.g. encryptedAccessToken alone) don't
// silently parse as an empty new-shape object — they fail both union branches.
// `.refine()` requires at least one field so `{}` is rejected too — an empty
// object would otherwise validate (every field is optional) and silently wipe
// both slots + failover state for any caller that merges it into settings.
const claudeOAuthSlotStorageSchema = z
	.object({
		primary: claudeOAuthLegacySlotSchema.optional(),
		backup: claudeOAuthLegacySlotSchema.optional(),
		// Slots beyond the second. `primary`/`backup` stay top-level keys so
		// existing rows need no migration and an older build still finds them.
		extras: z.record(claudeOAuthExtraSlotIdSchema, claudeOAuthLegacySlotSchema).optional(),
		failover: claudeOAuthFailoverStateSchema.optional(),
		// Keyed by slot id. Only ever written next to a slot, so the refine below
		// does not count it.
		refresh_errors: z
			.record(
				z.string().regex(/^(?:primary|backup|slot_(?:[3-9]|10))$/),
				claudeOAuthRefreshErrorSchema,
			)
			.optional(),
	})
	.strict()
	.refine(
		(v) =>
			v.primary !== undefined ||
			v.backup !== undefined ||
			v.extras !== undefined ||
			v.failover !== undefined,
		{
			message: 'claude_oauth must define at least one of primary, backup, extras, or failover',
		},
	)

export const workspaceSettingsSchema = z.object({
	display_names: z.record(z.string()).default({
		insight: 'Insight',
		bet: 'Bet',
		task: 'Task',
		loop: 'Flow',
	}),
	statuses: z.record(z.array(z.string())).default({
		insight: ['new', 'processing', 'clustered', 'scored', 'parked', 'discarded'],
		// `archived` is a silent terminal — intentionally NOT in TERMINAL_BET_STATUSES
		// (packages/shared/src/schemas/objects.ts) so archive doesn't fire retro or
		// notification fan-out. Add other terminal states there, not archived.
		bet: ['opportunity', 'define', 'active', 'live', 'succeeded', 'failed', 'paused', 'archived'],
		task: ['backlog', 'todo', 'in_progress', 'in_review', 'validated', 'done', 'discarded'],
		loop: [...LOOP_STATUSES],
	}),
	field_definitions: z.record(z.array(fieldDefinitionSchema)).default({
		bet: [{ name: 'archive_reason', type: 'text', required: false }],
	}),
	hero_card: z.record(heroCardTypeAnnotationSchema).default({}),
	// Per-type description, agent rule, field limit and allowed link types (keyed by type id).
	type_rules: z.record(typeRuleSchema).default({}),
	relationship_types: z
		.array(z.string())
		.default(['informs', 'breaks_into', 'blocks', 'relates_to', 'duplicates']),
	custom_extensions: z.record(customExtensionEntrySchema).default({}),
	// Extensions a brand-new workspace ships with. Existing workspace rows that
	// predate an id being added here keep whatever they stored — this default
	// only applies when settings are parsed at creation time (POST /workspaces,
	// signup in routes/actors.ts). The runtime fallback for rows with no
	// `enabled_modules` at all stays `['work']` (module-sdk `getEnabledModuleIds`).
	enabled_modules: z.array(z.string()).default(['work', 'knowledge', 'crm']),
	max_concurrent_sessions: z.coerce.number().int().min(1).max(50).default(10),
	// Chat sessions bypass max_concurrent_sessions entirely (a live human is
	// waiting), but still need *some* aggregate ceiling so a workspace with
	// many conversations can't spawn unbounded concurrent containers. Default
	// is generous relative to max_concurrent_sessions since chat is meant to
	// stay responsive even when the background/trigger budget is saturated.
	max_concurrent_chat_sessions: z.coerce.number().int().min(1).max(200).default(20),
	llm_keys: z
		.object({
			// `null` on PATCH signals deletion of that provider; see the deep-merge
			// in PATCH /api/workspaces/:id.
			anthropic: z.string().nullable().optional(),
			openai: z.string().nullable().optional(),
		})
		.default({}),
	// claude_oauth has two valid on-disk shapes — legacy single-slot (kept for
	// back-compat per AC-T1 of the subscription-failover bet, no migration of
	// existing rows) and the slot-chain shape (primary, backup, extras,
	// failover). Resolver lives in apps/dev/src/lib/claude-oauth-slots.ts.
	claude_oauth: z.union([claudeOAuthLegacySlotSchema, claudeOAuthSlotStorageSchema]).optional(),
	// Privacy & data block surfaced in workspace Settings → General.
	// `share_usage` toggles posthog opt-in capturing; `anonymize_workspace` swaps
	// the distinct_id for a SHA-256 hash before identify so the Synthesizer's
	// property-keyed joins keep working without raw IDs leaving the browser.
	privacy: z
		.object({
			share_usage: z.boolean().default(true),
			anonymize_workspace: z.boolean().default(false),
		})
		.default({ share_usage: true, anonymize_workspace: false }),
	// Bring-your-own model: when enabled, sessions point Claude Code at this
	// endpoint via ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL. Works for OpenRouter,
	// self-hosted vLLM/Ollama, LM Studio — anything speaking the Anthropic
	// Messages API. Takes precedence over Claude OAuth + workspace api keys.
	// `null` on api_key signals deletion (mirrors llm_keys deep-merge convention).
	custom_llm: z
		.object({
			enabled: z.boolean().default(false),
			base_url: z.string().url().nullable().optional(),
			api_key: z.string().nullable().optional(),
			model: z.string().nullable().optional(),
			small_fast_model: z.string().nullable().optional(),
			// EU-only model calls. When true (and `enabled`), the endpoint above is not used:
			// every session runs Claude Code in AWS Bedrock mode with `api_key` as the Bedrock
			// token, `aws_region` (default eu-central-1) and `model` / `small_fast_model` as EU
			// inference profile ids (eu.anthropic...). No other route is tried, chat-side calls,
			// OpenAI agents and voice are refused. See apps/dev/src/lib/eu-only-llm.ts.
			eu_only: z.boolean().optional(),
			aws_region: z.string().nullable().optional(),
		})
		.optional(),
	// Maskin-funded LLM subscription. When `plan` is `starter`, `standard`, `pro`, `team` or `ultra` the
	// session routes through Maskin's OpenRouter account (Deepseek v4 Flash),
	// and usage is attributed to the current billing period via
	// `sessions.config.llm_route = 'maskin_plan'`. Mutually exclusive with
	// `custom_llm` / Claude OAuth / workspace `llm_keys.anthropic` at the
	// write layer; the router enforces the precedence at read time.
	// `period_start`, `period_end`, and `hard_cap_usd_cents` are written by the
	// Stripe webhook; `status` mirrors the Stripe subscription status string.
	// `period_end` is the Stripe `current_period_end` — surfaced on the
	// `PLAN_CAP_EXCEEDED` error so the frontend can show a reset ETA.
	billing: z
		.object({
			plan: z.enum(['trial', 'starter', 'standard', 'pro', 'team', 'ultra', 'enterprise']),
			stripe_customer_id: z.string().nullable().optional(),
			stripe_subscription_id: z.string().nullable().optional(),
			period_start: z.number().nullable().optional(),
			period_end: z.number().nullable().optional(),
			// Included-usage cap for the period, in USD cents. Different agents
			// can run different model tiers with different $/token ratios, so the
			// cap (and the usage compared against it) is tracked in actual dollar
			// cost rather than a token count — see lib/llm-routing.ts.
			hard_cap_usd_cents: z.number().nullable().optional(),
			// Total paid user seats on a per-seat subscription (Starter, Pro and
			// Ultra). Written by the Stripe webhook from the subscription's line
			// items; the seat cap reads it. Absent on Free and on workspaces still
			// on a legacy price, which fall back to the static cap for their plan.
			seats: z.number().int().positive().optional(),
			// Card-at-sign-up trial (bet "A card to start a 7-day trial"). Absent on every workspace
			// that did not go through the card step. `awaiting_card`: signed up, no card yet, so no
			// session starts. `started`: the card is saved and the 7 days run (period_start /
			// period_end hold the window). `trial_wallet` records how the card was entered.
			trial_state: z.enum(['awaiting_card', 'started']).optional(),
			trial_wallet: z.enum(['apple_pay', 'google_pay', 'other', 'none']).optional(),
			// Set when the trial started with a promo code instead of a card: the id of the row in
			// trial_promo_codes (never the code text). Such a workspace has no card, so no trial_wallet.
			trial_promo_code_id: z.string().uuid().optional(),
			status: z.enum(['active', 'past_due', 'canceled', 'incomplete']).optional(),
			// Prepaid usage-credits balance, in USD cents. Depletes as
			// `maskin_plan` usage crosses the plan's included cap
			// (lib/credit-billing.ts); topped up via
			// `POST /billing/credits/checkout` + the Stripe webhook's
			// `mode: 'payment'` branch. Persists across plan downgrades — it's
			// the customer's money, not forfeited — but is only spendable while
			// `canUseCreditBalance()` (pro/team + status active) is true.
			credit_balance_cents: z.number().int().nonnegative().optional(),
			// Prospecting tier: how many lookups the tier includes per period, and when that period
			// started (unix seconds). Absent without a tier. modules/prospekt/api/src/lookup-billing.ts draws these before
			// credits; the subscription that writes them is not built yet.
			lookup_included: z.number().int().nonnegative().optional(),
			lookup_period_start: z.number().int().nonnegative().optional(),
			// ── LinkedIn Identity add-on ($49/connected identity/month) ──
			// Two shapes, because the add-on has to bill a workspace that may
			// not have a plan subscription to hang an item on:
			//   pro/team — an item on the plan subscription itself, so the
			//     $49 lines lands on the same invoice as the plan. Only
			//     `linkedin_addon_item_id` is set.
			//   trial — its own single-line subscription created by its own
			//     Checkout, since there is no plan subscription. BOTH ids are
			//     set, and `linkedin_addon_subscription_id` is what tells the
			//     Stripe webhook that an incoming subscription event is the
			//     add-on's and must not be mistaken for a plan change.
			// Quantity always equals the count of `active` linkedin-unipile
			// integration rows on the workspace — see lib/linkedin-addon.ts.
			linkedin_addon_subscription_id: z.string().nullable().optional(),
			linkedin_addon_item_id: z.string().nullable().optional(),
		})
		.optional(),
	// The one daily spend target (bet A daily token budget, slice 1a). Absent means
	// off. Written only by PUT /api/billing/daily-budget, which owns the owner check
	// and the dollar-unit gate; PATCH /api/workspaces/:id rejects it.
	daily_budget: storedDailyBudgetSchema.optional(),
	// Daily token budget per agent for self-started runs (bet Agents take the lead). Absent means
	// no per-agent limit; the amounts are a person's call. Read at session start by
	// services/self-start-limits.ts.
	agent_daily_budget: agentDailyBudgetSchema.optional(),
	// Work items (bet Every attempt is a record): off or absent writes nothing, shadow records every
	// start and blocks nothing, enforce is stored but behaves like shadow until the queue task
	// lands. Read at session start by services/work-service.ts. Changed only by a human admin or
	// owner (PATCH /api/workspaces/:id).
	work_items_mode: z.enum(['off', 'shadow', 'enforce']).optional(),
	// Work judge (bet Judge and budget per attempt): off or absent judges nothing, shadow writes a
	// verdict on every attempt that ends and acts on none, enforce acts only on the budget
	// line (services/work-budget.ts) until the continue and retry tasks land. Needs work_items_mode on.
	// Read by services/work-judge.ts. Changed only by a human admin or owner (PATCH /api/workspaces/:id).
	work_judge: z.enum(['off', 'shadow', 'enforce']).optional(),
	// Voice v1 (bet 16bd0042). Absent means transcripts persist; only an explicit
	// `persist_transcripts: false` opts the workspace out (no transcript rows,
	// no audio blob). Deliberately no default so existing workspaces' stored
	// settings are unchanged. Read by services/voice-transcript.ts.
	voice: z.object({ persist_transcripts: z.boolean().optional() }).optional(),
	// North Star onboarding prompt answer — stored when a user submits the
	// "What's your product's North Star metric?" card on the For You page.
	north_star_metric: z.string().optional(),
	// Actor id that new chats should open with when the caller doesn't pass an
	// explicit agent (slash-picker overrides still win). `null` — the default
	// on existing workspace rows — keeps the pre-existing per-caller
	// resolution path (Workspace Coach by name) unchanged. Set by the Chief of
	// Staff prototype bet so owner chats route through CoS instead of Workspace
	// Coach when this is populated.
	default_agent_id: z.string().uuid().nullable().optional(),
	// File ids (uuid strings) pinned into the sidebar Favorites group by the
	// Mini-apps bet. References only — the sidebar resolves each id against the
	// live file object, so the nightly regen's in-place byte swap flows through
	// reopen-after-regen, and a deleted file stops appearing instead of
	// dead-linking. PATCH /api/workspaces/:id shallow-merges top-level keys, so
	// pin/unpin writes replace the whole array.
	pinned_files: z.array(z.string().uuid()).default([]),
	// Who may approve a post for an account: { account: [person actor ids] }, matched against the
	// post's metadata.account with dash and underscore alike. Absent means no restriction. Read by
	// apps/dev/src/lib/approval-owner.ts on every approval path.
	approval_owners: z.record(z.string(), z.array(z.string().uuid())).optional(),
	// Custom views shown as tabs on the Items list, keyed by object type ("all" for the list with
	// no type picked): { name, file_id } rows, the same shape as a flow's metadata.views.
	// References only, like pinned_files. PATCH /api/workspaces/:id replaces this top-level key
	// wholesale, so a writer re-reads the whole map first.
	list_views: z.record(z.string(), z.array(loopViewRowSchema)).optional(),
	// Public "method site" publishing config (ADR #6 on the Publish bet).
	// `enabled` is the master switch — false by default so a workspace opts in
	// before any object metadata surfaces at /method/*. `version` bumps on any
	// publish-visible edit and drives ETag invalidation (ADR-2/ADR-4).
	publish: z
		.object({
			enabled: z.boolean().default(false),
			slug: z.string().optional(),
			title: z.string().optional(),
			description: z.string().optional(),
			visibility: z.enum(['public', 'unlisted']).default('public'),
			version: z.number().int().nonnegative().default(0),
		})
		.optional(),
})

export const createWorkspaceSchema = z.object({
	name: z.string().min(1),
	settings: workspaceSettingsSchema.optional(),
})

export const updateWorkspaceSchema = z.object({
	name: z.string().min(1).optional(),
	settings: workspaceSettingsSchema.partial().optional(),
})

export const updateWorkspaceAdminSchema = z
	.object({
		onboarding_enabled: z.boolean().optional(),
		// Entitlement to BYO LLM credentials (Claude OAuth, custom_llm, llm_keys).
		// Defaults to false for every workspace; only ops-flagged exceptions may
		// bypass the Maskin-provided LLM plan. See PR #970.
		enterprise_granted: z.boolean().optional(),
	})
	.refine((v) => v.onboarding_enabled !== undefined || v.enterprise_granted !== undefined, {
		message: 'At least one of onboarding_enabled or enterprise_granted must be provided',
	})

export const workspaceParamsSchema = z.object({
	id: z.string().uuid(),
})

// Body for POST /api/workspaces/:id/transfer-ownership. The new owner must
// already be an existing HUMAN member of the workspace — transfer never
// creates a new membership and never targets an agent. See
// apps/dev/src/lib/workspace-capacity.ts for the ownership-cap semantics this
// route enforces against the new owner.
export const transferBillingOwnershipSchema = z.object({
	new_owner_actor_id: z.string().uuid(),
})
