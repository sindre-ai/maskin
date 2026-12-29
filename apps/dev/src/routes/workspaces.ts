import { isDeepStrictEqual } from 'node:util'
import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import { evictMembership, evictOAuthTokens, getOAuthPin } from '@maskin/auth'
import type { Database, Transaction } from '@maskin/db'
import { actors, workspaceMembers, workspaceOnboardingPrompts, workspaces } from '@maskin/db/schema'
import { getAllModules } from '@maskin/module-sdk'
import {
	type ItemTypeSettings,
	type TypeRules,
	WORKSPACE_ADMIN_DIFF_FIELDS,
	WORKSPACE_COACH_DEFAULT,
	WORKSPACE_UPDATE_DIFF_FIELDS,
	applyItemType,
	checkFieldCaps,
	checkParentTypes,
	computeChanges,
	createWorkspaceSchema,
	deleteWorkspaceSchema,
	itemTypeProposalSchema,
	planItemType,
	transferBillingOwnershipSchema,
	updateWorkspaceAdminSchema,
	updateWorkspaceSchema,
	workspaceDeletionPreviewSchema,
	workspaceSettingsSchema,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, count, eq, inArray } from 'drizzle-orm'
import { isPayingWorkspace } from '../lib/analytics/paying-workspace'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { isInternalWorkspace, isTeamActor } from '../lib/analytics/team-member'
import {
	resolveTypeRuleCreatedVia,
	trackCustomTypeCreated,
} from '../lib/analytics/type-rule-events'
import { isEnterprise, isEnterpriseActor } from '../lib/enterprise'
import { createApiError, validationFailureHook } from '../lib/errors'
import { euOnlyConfigProblem, isEuOnlyLlm } from '../lib/eu-only-llm'
import { recordEvent } from '../lib/events/record-event'
import {
	billingAfterByoTransition,
	cancelActivePaidSubscription,
	hasActivePaidPlan,
	patchAddsAnyByoCredential,
	patchAddsByoSource,
} from '../lib/llm-source-mutex'
import { logger } from '../lib/logger'
import { loadMembersLastActive } from '../lib/member-last-active'
import { loadMembershipFacts } from '../lib/membership-facts'
import { revokeMemberGrants } from '../lib/oauth-server/grants'
import { shouldSkipOnboardingKickoff } from '../lib/onboarding/chief-of-staff-kickoff'
import { errorSchema, idParamSchema, workspaceResponseSchema } from '../lib/openapi-schemas'
import { serialize, serializeArray } from '../lib/serialize'
import { getStripeClient, readStripeEnv } from '../lib/stripe'
import { newWorkspaceNeedsCard } from '../lib/trial-card'
import { reportTypeRuleRefusals, typeRuleRefusalBody } from '../lib/type-rule-refusal'
import type { WorkspaceSettings } from '../lib/types'
import {
	isWorkspaceHumanAdminOrOwner,
	isWorkspaceMember,
	isWorkspaceOwner,
	isWorkspaceWriter,
} from '../lib/workspace-auth'
import {
	OwnershipCapExceededError,
	computeEffectiveTier,
	lockActorForOwnershipClaim,
	ownedWorkspacePlans,
	ownershipCapErrorBody,
	ownershipCapForTier,
	resolvePlanTier,
} from '../lib/workspace-capacity'
import { loadForYouCounts, loadUnreadChatCounts } from '../lib/workspace-counts'
import { workspaceDeletionPreview } from '../lib/workspace-deletion'
import {
	type WorkspacePurgeResult,
	describePurgeFailure,
	evictPurgedWorkspace,
	purgeWorkspace,
	purgeWorkspaceComputers,
	purgeWorkspaceInBatches,
	purgeWorkspaceStorage,
	stopPurgedSessions,
} from '../lib/workspace-purge'
import { workspaceForCaller } from '../lib/workspace-redaction'
import { openWorkspaceLlmSecrets, sealWorkspaceLlmSecrets } from '../lib/workspace-secrets'
import type { AgentStorageManager } from '../services/agent-storage'
import { startSession } from '../services/session-lifecycle'
import type { SessionManager } from '../services/session-manager'
import { leaveSupportChatsQuietly, syncSupportChatMembersQuietly } from '../services/support-relay'
import { backfillLiveSessions, readWorkItemsMode } from '../services/work-service'
import { buildShadowReport } from '../services/work-shadow-report'
import { SeedAgentError, provisionWorkspace } from '../services/workspace-bootstrap'
import {
	type WorkspaceDesktopService,
	createWorkspaceDesktopService,
} from '../services/workspace-desktop'

type WorkspaceBilling = WorkspaceSettings['billing']

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		agentStorage: AgentStorageManager
		sessionManager: SessionManager
		storageProvider?: StorageProvider
		// Set by tests to point the delete at a stand-in agent host; otherwise built from the database.
		workspaceDesktops?: Pick<WorkspaceDesktopService, 'list' | 'remove'>
	}
}

const memberResponseSchema = z.object({
	actorId: z.string().uuid(),
	role: z.string(),
	joinedAt: z.string().nullable(),
	name: z.string(),
	type: z.string(),
	// Only in the list, and only for an owner or admin: it can show activity in other workspaces.
	lastActiveAt: z.string().nullable().optional(),
})

const addMemberBodySchema = z.object({
	actor_id: z.string().uuid(),
	// 'owner' is never grantable here; ownership moves through the dedicated
	// transfer flow, not through add-member.
	role: z.enum(['admin', 'member']).optional(),
})

const workspaceWithRoleSchema = workspaceResponseSchema.extend({
	role: z.string(),
	// The v2 workspace menu labels each row with how many people are in it
	// ("9 members" / "just you") rather than the caller's own role. Humans only:
	// workspace creation seeds agent actors as `workspace_members` rows, so a
	// raw COUNT(*) would report a brand-new solo workspace as seven people.
	memberCount: z.number().int().nonnegative(),
	// True for the one workspace the caller chose as their default (actors.default_workspace_id).
	isDefault: z.boolean(),
	// Whether the caller is on our own team, for marking browser analytics events.
	// A fact about the caller, so every row carries the same value.
	isTeam: z.boolean(),
	// Whether this workspace is one of ours, and whether it has an active paid
	// plan, for marking browser analytics events. Derived here because the billing
	// settings are hidden from plain members.
	internal: z.boolean(),
	paying: z.boolean(),
})

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

/**
 * Shape a workspace row for a response: swap the raw `enterprise_granted`
 * column for the derived `enterprise` status callers actually care about (today
 * the same value, kept behind `isEnterprise()` so it has one definition). Every single-row workspace response
 * goes through this, so a route can't leak the raw grant flag or disagree with
 * the list route about who is enterprise.
 *
 * The admin-only settings keys (llm_keys, custom_llm, claude_oauth, billing) are only
 * included when `callerIsHumanAdminOrOwner` is true; see workspace-redaction.ts.
 */
function serializeWorkspace<
	T extends {
		enterpriseGranted: boolean | null
		billingOwnerId: string | null
		settings: unknown
	},
>(row: T, callerIsHumanAdminOrOwner: boolean) {
	const { enterpriseGranted, ...rest } = workspaceForCaller(row, callerIsHumanAdminOrOwner)
	return serialize({ ...rest, enterprise: isEnterprise(row) })
}

// POST /api/workspaces
const createWorkspaceRoute = createRoute({
	method: 'post',
	path: '/',
	tags: ['workspaces'],
	summary: 'Create workspace',
	request: {
		body: {
			content: {
				'application/json': {
					schema: createWorkspaceSchema,
				},
			},
		},
	},
	responses: {
		201: {
			description: 'Workspace created',
			content: { 'application/json': { schema: workspaceResponseSchema } },
		},
		400: {
			description: 'Request set `settings.billing`, which is owned by Stripe',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description:
				'Caller is an agent (workspaces are created by people), or the actor has reached their workspace-ownership cap for their plan tier',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Internal server error',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(createWorkspaceRoute, async (c) => {
	// Workspaces are created by people. Every create seeds a default roster and a
	// welcome session at Maskin's cost, so an agent key never gets that far.
	if (c.get('actorType') === 'agent') {
		return c.json(createApiError('FORBIDDEN', 'Only people can create workspaces'), 403)
	}

	const db = c.get('db')
	const actorId = c.get('actorId')
	const body = c.req.valid('json')

	// Same rule as PATCH below: `billing` is owned by Stripe and /api/billing/*.
	// Every workspace starts on trial; accepting it here would let any actor —
	// or any agent via MCP `create_workspace`, which shares this schema —
	// self-grant `plan: 'team', status: 'active'` at creation time and take the
	// seat cap, the ownership cap and an arbitrary `hard_cap_usd_cents` of
	// Maskin-funded spend without paying. The ownership-cap check inside
	// provisionWorkspace() derives the candidate tier from these same settings,
	// so an unguarded create also validates the claim against itself.
	if (body.settings && 'billing' in body.settings) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'billing cannot be set via POST /api/workspaces — it is owned by Stripe and /api/billing/*',
			),
			400,
		)
	}

	// All workspace provisioning — default agents, skills, triggers, default
	// loops, the pinned chat agent, and Chief of Staff's welcome session — lives
	// in provisionWorkspace() so this route, signup, and the dev auto-bootstrap
	// all produce identically furnished workspaces.
	let workspace: typeof workspaces.$inferSelect | null
	try {
		workspace = await provisionWorkspace({
			db,
			agentStorage: c.get('agentStorage'),
			storageProvider: c.get('storageProvider'),
			sessionManager: c.get('sessionManager'),
			name: body.name,
			ownerActorId: actorId,
			settings: body.settings,
			// Same card step as sign-up (bet "A card to start a 7-day trial"), so a second workspace
			// is not a way round it.
			awaitingCard: await newWorkspaceNeedsCard(db, actorId, c.get('actorType')),
		})
	} catch (err) {
		// Returned here rather than thrown to `createApp`'s `onError`: this
		// router is mounted with `app.route()`, which does not carry a parent
		// error handler, so a throw is a 500 under any other mount. See
		// `seatCapErrorBody`.
		if (err instanceof OwnershipCapExceededError) {
			logger.warn('Workspace create blocked — actor at ownership cap', {
				actorId,
				effectiveTier: err.effectiveTier,
				used: err.used,
				cap: err.cap,
			})
			return c.json(ownershipCapErrorBody(err), 403)
		}
		if (err instanceof SeedAgentError) {
			logger.error('Workspace create rolled back — default agent seed failed', {
				agentId: err.agentId,
				errorClass: err.errorClass,
				cause: err.cause instanceof Error ? err.cause.message : String(err.cause),
			})
			return c.json(
				createApiError(
					'INTERNAL_ERROR',
					`Failed to seed default agent "${err.agentId}": ${err.errorClass}`,
					[
						{ field: 'agent_id', message: err.agentId },
						{ field: 'error_class', message: err.errorClass },
					],
				),
				500,
			)
		}
		throw err
	}

	if (!workspace) {
		return c.json(createApiError('INTERNAL_ERROR', 'Failed to create workspace'), 500)
	}

	// The creator is the owner of the new workspace; an agent creating one (MCP
	// create_workspace) still gets the redacted view.
	return c.json(
		serializeWorkspace(workspace, c.get('actorType') !== 'agent') as z.infer<
			typeof workspaceResponseSchema
		>,
		201,
	)
})

// GET /api/workspaces
const listWorkspacesRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['workspaces'],
	summary: 'List workspaces for current actor',
	responses: {
		200: {
			description: 'List of workspaces',
			content: { 'application/json': { schema: z.array(workspaceWithRoleSchema) } },
		},
	},
})

app.openapi(listWorkspacesRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const pin = getOAuthPin()

	const results = await db
		.select({
			id: workspaces.id,
			name: workspaces.name,
			settings: workspaces.settings,
			// The BYO-LLM entitlement flag drives whether the settings UI renders
			// the Claude subscription / API-key controls at all. Omitting it here
			// made every workspace look non-entitled in the frontend even after an
			// ops grant, because the sidebar workspace list is the only source the
			// UI reads it from. See PR #970.
			onboardingEnabled: workspaces.onboardingEnabled,
			enterpriseGranted: workspaces.enterpriseGranted,
			billingOwnerId: workspaces.billingOwnerId,
			createdBy: workspaces.createdBy,
			role: workspaceMembers.role,
			createdAt: workspaces.createdAt,
			updatedAt: workspaces.updatedAt,
		})
		.from(workspaceMembers)
		.innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
		.where(
			and(
				eq(workspaceMembers.actorId, actorId),
				// A Claude connector token sees only the workspace it was approved for.
				...(pin ? [eq(workspaceMembers.workspaceId, pin.workspaceId)] : []),
			),
		)

	// Report the derived `enterprise` status via `isEnterprise()`, not the raw
	// column. This list is the only place the frontend reads the flag from, so
	// it gates the whole settings UI.
	const callerIsHuman = c.get('actorType') !== 'agent'
	const withEntitlement = results.map(({ enterpriseGranted, ...row }) => ({
		...workspaceForCaller(row, callerIsHuman && (row.role === 'owner' || row.role === 'admin')),
		enterprise: isEnterprise({ ...row, enterpriseGranted }),
		// Read from the raw row: the billing settings are hidden from plain members.
		internal: isInternalWorkspace(row.id),
		paying: isPayingWorkspace(row.settings),
	}))

	// Member counts come from a second grouped query, not a correlated subquery:
	// Drizzle column objects inside a raw `sql` template render unqualified and
	// silently bind to the inner table (see .claude/rules/known-pitfalls.md).
	//
	// Humans only. Agents are members of `workspace_members` too, so counting
	// the raw rows would report a brand-new solo workspace as seven people —
	// the label is about who else is in the room, not how big the crew is.
	const ids = withEntitlement.map((w) => w.id)
	const counts = ids.length
		? await db
				.select({ workspaceId: workspaceMembers.workspaceId, total: count() })
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(and(inArray(workspaceMembers.workspaceId, ids), eq(actors.type, 'human')))
				.groupBy(workspaceMembers.workspaceId)
		: []
	const countByWorkspace = new Map<string, number>()
	for (const row of counts) {
		const total = Number(row.total)
		if (Number.isFinite(total)) countByWorkspace.set(row.workspaceId, total)
	}

	// Matched against the memberships above, so a stale default (the caller was
	// removed from that workspace since) simply marks nothing.
	const [{ defaultWorkspaceId = null } = {}] = await db
		.select({ defaultWorkspaceId: actors.defaultWorkspaceId })
		.from(actors)
		.where(eq(actors.id, actorId))
		.limit(1)

	// The caller is a member of every row here, so 1 is the floor, never 0.
	const isTeam = await isTeamActor(actorId, callerIsHuman ? 'human' : 'agent')
	const withCounts = withEntitlement.map((w) => ({
		...w,
		memberCount: countByWorkspace.get(w.id) ?? 1,
		isDefault: w.id === defaultWorkspaceId,
		isTeam,
	}))

	return c.json(serializeArray(withCounts) as z.infer<typeof workspaceWithRoleSchema>[])
})

// GET /api/workspaces/counts
const workspaceCountsSchema = z.object({
	workspaceId: z.string().uuid(),
	// Chats with a message from someone else the caller has not read (archived chats left out).
	unreadChats: z.number().int().nonnegative(),
	// Items waiting on the caller on that workspace's For You page.
	forYou: z.number().int().nonnegative(),
	// unreadChats + forYou: the "N need you" number the iPhone workspace switcher shows.
	needYou: z.number().int().nonnegative(),
})

const workspaceCountsRoute = createRoute({
	method: 'get',
	path: '/counts',
	tags: ['workspaces'],
	summary:
		"What waits on the caller in each of their workspaces (the iPhone workspace switcher's counts)",
	description:
		'One row per workspace the caller belongs to. Kept off the workspace list so that hot read stays cheap.',
	responses: {
		200: {
			description: 'Per-workspace counts for the caller',
			content: { 'application/json': { schema: z.array(workspaceCountsSchema) } },
		},
	},
})

app.openapi(workspaceCountsRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const pin = getOAuthPin()

	const memberships = await db
		.select({ workspaceId: workspaceMembers.workspaceId })
		.from(workspaceMembers)
		.where(
			and(
				eq(workspaceMembers.actorId, actorId),
				// A Claude connector token sees only the workspace it was approved for.
				...(pin ? [eq(workspaceMembers.workspaceId, pin.workspaceId)] : []),
			),
		)
	const ids = memberships.map((m) => m.workspaceId)

	const [unreadByWorkspace, forYouByWorkspace] = await Promise.all([
		loadUnreadChatCounts(db, actorId, ids),
		loadForYouCounts(db, actorId, ids),
	])

	return c.json(
		ids.map((workspaceId) => {
			const unreadChats = unreadByWorkspace.get(workspaceId) ?? 0
			const forYou = forYouByWorkspace.get(workspaceId) ?? 0
			return { workspaceId, unreadChats, forYou, needYou: unreadChats + forYou }
		}),
	)
})

/** Top-level keys whose value differs between two settings objects. Names only, never values. */
function changedKeys(before: Record<string, unknown>, after: unknown): string[] {
	const next = (after ?? {}) as Record<string, unknown>
	return [...new Set([...Object.keys(before), ...Object.keys(next)])].filter(
		(key) => !isDeepStrictEqual(before[key], next[key]),
	)
}

type SettingsPatch = NonNullable<z.infer<typeof updateWorkspaceSchema>['settings']>

/**
 * Reduces the admin-only settings keys of a PATCH body (llm_keys per provider,
 * custom_llm) to the parts that differ from the stored settings. A submitted
 * value equal to the stored one is not a change, and neither is a null for a
 * provider that is not stored. Returns the patch without the unchanged parts,
 * and whether anything admin-only is left.
 *
 * The submitted values are plain text and the stored ones are sealed, so the
 * comparison is against the stored values opened. A stored value that cannot be
 * opened counts as different from anything submitted.
 */
function pickChangedAdminSettings(
	patch: SettingsPatch,
	storedSealed: Record<string, unknown>,
): { settings: SettingsPatch; changed: boolean } {
	const stored = openWorkspaceLlmSecrets(storedSealed, { omitUnreadable: true })
	const { llm_keys, custom_llm, ...rest } = patch
	const settings: SettingsPatch = { ...rest }
	let changed = false

	if (llm_keys) {
		const storedKeys = (stored.llm_keys ?? {}) as Record<string, string | null | undefined>
		const changedKeys: Record<string, string | null> = {}
		for (const [provider, value] of Object.entries(llm_keys)) {
			if (value === undefined) continue
			if ((value ?? undefined) === (storedKeys[provider] ?? undefined)) continue
			changedKeys[provider] = value
		}
		if (Object.keys(changedKeys).length > 0) {
			settings.llm_keys = changedKeys
			changed = true
		}
	}

	if (custom_llm !== undefined) {
		// A body spread back from GET has no api_key (the key is write-only), so
		// without one the comparison leaves the stored key out too.
		const storedCustom = stored.custom_llm as Record<string, unknown> | undefined
		const { api_key: _storedKey, ...storedWithoutKey } = storedCustom ?? {}
		const comparable = 'api_key' in custom_llm || !storedCustom ? storedCustom : storedWithoutKey
		if (!isDeepStrictEqual(custom_llm, comparable)) {
			settings.custom_llm = custom_llm
			changed = true
		}
	}

	return { settings, changed }
}

// PATCH /api/workspaces/:id
const updateWorkspaceRoute = createRoute({
	method: 'patch',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['workspaces'],
	summary: 'Update workspace',
	request: {
		params: idParamSchema,
		body: {
			content: {
				'application/json': {
					schema: updateWorkspaceSchema,
				},
			},
		},
	},
	responses: {
		200: {
			description: 'Workspace updated',
			content: { 'application/json': { schema: workspaceResponseSchema } },
		},
		400: {
			description: 'Invalid request',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description:
				'Caller is not a human workspace admin or owner (for name, llm_keys, custom_llm or agent_daily_budget), or the workspace is not entitled to BYO LLM credentials',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Workspace not found, or the caller is not a member of it',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description:
				'work_items_mode enforce was refused: the shadow report shows a cron that would lose fires or a job that would be dropped',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(updateWorkspaceRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	if (!(await isWorkspaceWriter(db, actorId, id))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	const [existing] = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1)
	if (!existing) return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	const existingSettings = (existing.settings ?? {}) as Record<string, unknown>

	// Renaming and the LLM credential keys are admin surfaces; every other
	// settings key (pinned_files, display names, extensions, ...) stays
	// member-level. Gate on a changed value, not a present key: the web app
	// PATCHes with the whole settings object spread back in, so a member's
	// ordinary edit carries llm_keys/custom_llm exactly as stored. A null that
	// deletes a stored key is a change and is gated.
	const { settings: pickedSettings, changed: changesLlm } = body.settings
		? pickChangedAdminSettings(body.settings, existingSettings)
		: { settings: undefined, changed: false }
	let patchSettings = pickedSettings
	const changesName = body.name !== undefined && body.name !== existing.name
	// The per-agent daily budget caps what agents may spend, so an agent or a member must not be able
	// to raise its own limit. Same rule as above: a value equal to the stored one is not a change.
	const changesAgentBudget =
		body.settings !== undefined &&
		'agent_daily_budget' in body.settings &&
		!isDeepStrictEqual(body.settings.agent_daily_budget, existingSettings.agent_daily_budget)
	// The work items switch decides whether every agent start is recorded, so it is an admin call.
	const changesWorkItemsMode =
		body.settings !== undefined &&
		'work_items_mode' in body.settings &&
		body.settings.work_items_mode !== existingSettings.work_items_mode
	// The work judge decides whether ended runs are judged, and later whether they continue by
	// themselves and spend money, so it is an admin call too.
	const changesWorkJudge =
		body.settings !== undefined &&
		'work_judge' in body.settings &&
		body.settings.work_judge !== existingSettings.work_judge
	// A type's description, agent rule, field limit and allowed links change what every agent and
	// member can do, so they are an admin surface too. A value equal to the stored one is not a change.
	const storedTypeRules = (existingSettings.type_rules ?? {}) as TypeRules
	const changesTypeRules =
		body.settings?.type_rules !== undefined &&
		!isDeepStrictEqual(body.settings.type_rules, storedTypeRules)
	const callerIsHumanAdminOrOwner = await isWorkspaceHumanAdminOrOwner(db, actorId, id)
	if (
		(changesName ||
			changesLlm ||
			changesAgentBudget ||
			changesTypeRules ||
			changesWorkItemsMode ||
			changesWorkJudge) &&
		!callerIsHumanAdminOrOwner
	) {
		return c.json(
			createApiError(
				'FORBIDDEN',
				"Only a workspace admin or owner can change the workspace name, LLM credentials, the agent daily budget, a type's rules, the work items mode or the work judge",
			),
			403,
		)
	}

	// Enforce starts coalescing real starts, so it stays off while the shadow report shows a cron that
	// would lose fires or a job that would be dropped (docs/reference/work.md).
	if (changesWorkItemsMode && body.settings?.work_items_mode === 'enforce') {
		const report = await buildShadowReport(db, id)
		if (report.enforceBlockers.length > 0) {
			return c.json(
				createApiError(
					'CONFLICT',
					`Enforce is refused: ${report.enforceBlockers.join('; ')}. Run work-shadow-report.ts to read the full report.`,
				),
				409,
			)
		}
	}

	// claude_oauth has its own locked, slot-aware, audited read-modify-write
	// routes (POST /api/claude-oauth/import, DELETE /api/claude-oauth,
	// POST /api/claude-oauth/swap) built to prevent concurrent writers from
	// clobbering the other slot or failover state. This route does a shallow,
	// unlocked settings merge, so it must not be allowed to touch claude_oauth
	// at all — otherwise any PATCH body containing `settings.claude_oauth`
	// (including `{}`) would silently overwrite both slots.
	if (body.settings && 'claude_oauth' in body.settings) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'claude_oauth cannot be updated via PATCH /api/workspaces/:id — use /api/claude-oauth instead',
			),
			400,
		)
	}

	// `billing` is owned by Stripe (the webhook in routes/stripe-webhook.ts) and
	// the dedicated /api/billing/* routes; the balance is owned by
	// lib/credit-billing.ts. Accepting it here would let any workspace owner —
	// or any agent holding a workspace API key, since MCP exposes
	// `update_workspace` with this same schema — self-grant `plan: 'team',
	// status: 'active'` and take unlimited seats, unlimited owned workspaces and
	// a paid spend cap without paying. Nobody hand-writes billing, not even ops:
	// Stripe is authoritative and the next webhook would overwrite it anyway, so
	// this is rejected outright rather than permissioned. The BYO-transition
	// downgrade below still works — it derives `merged.billing` itself, after
	// this merge, and never reads it from the request body.
	if (body.settings && 'billing' in body.settings) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'billing cannot be updated via PATCH /api/workspaces/:id — it is owned by Stripe and /api/billing/*',
			),
			400,
		)
	}

	// `daily_budget` is written only by PUT /api/billing/daily-budget, which holds
	// the admin/owner check, the dollar-unit gate and the audit event; the shallow
	// merge below would skip all three. The web app spreads the whole stored
	// settings object back on unrelated edits, so a value equal to the stored one
	// is dropped quietly and only a changed or newly set one is rejected.
	if (body.settings && 'daily_budget' in body.settings) {
		if (!isDeepStrictEqual(body.settings.daily_budget, existingSettings.daily_budget)) {
			return c.json(
				createApiError(
					'BAD_REQUEST',
					'daily_budget cannot be updated via PATCH /api/workspaces/:id — use PUT /api/billing/daily-budget instead',
				),
				400,
			)
		}
		if (patchSettings) {
			const { daily_budget: _storedUnchanged, ...withoutDailyBudget } = patchSettings
			patchSettings = withoutDailyBudget
		}
	}

	// A type cannot get more fields than its limit, and the parent rules hold. Types already over
	// their limit keep every field and only cannot add. The limits that count are the ones after this
	// save, so a limit can be raised and a field added together. A field a type inherits counts too.
	if (body.settings?.field_definitions || body.settings?.type_rules) {
		const afterFieldDefs = (body.settings.field_definitions ??
			existingSettings.field_definitions) as Record<string, unknown[]> | undefined
		const afterRules = (body.settings.type_rules ?? storedTypeRules) as TypeRules
		const refusals = [
			...checkFieldCaps(
				existingSettings.field_definitions as Record<string, unknown[]> | undefined,
				afterFieldDefs,
				afterRules,
				storedTypeRules,
			),
			...checkParentTypes(
				{
					field_definitions: existingSettings.field_definitions as
						| Record<string, unknown[]>
						| undefined,
					type_rules: storedTypeRules,
				},
				{ field_definitions: afterFieldDefs, type_rules: afterRules },
			),
		]
		if (refusals.length > 0) {
			reportTypeRuleRefusals(refusals, {
				workspaceId: id,
				actorId,
				actorType: c.get('actorType'),
				header: (name) => c.req.header(name),
			})
			return c.json(typeRuleRefusalBody(refusals), 400)
		}
	}

	const updateData: Record<string, unknown> = { updatedAt: new Date() }
	if (body.name) updateData.name = body.name
	if (patchSettings) {
		// Merge settings with existing. Top-level keys are shallow-merged, but
		// `llm_keys` is deep-merged so concurrent single-provider updates (UI +
		// MCP) don't clobber sibling providers. `null` values inside `llm_keys`
		// are treated as deletions. patchSettings only carries the admin keys
		// that differ from the stored value, so an unchanged key re-sent by a
		// member neither trips the entitlement gate nor the BYO-LLM mutex below.

		// Entitlement gate: every workspace defaults to the Maskin-provided LLM
		// plan; only ops-flagged exception workspaces may add a BYO Anthropic/
		// OpenAI key or enable custom_llm. See PR #970.
		if (!isEnterprise(existing) && patchAddsAnyByoCredential(patchSettings)) {
			return c.json(
				createApiError(
					'FORBIDDEN',
					'This workspace is on the Maskin-provided LLM plan and cannot add BYO LLM credentials',
				),
				403,
			)
		}

		// The patch carries plain text; the row only ever holds sealed values.
		const sealedPatch = sealWorkspaceLlmSecrets(patchSettings)
		const merged: Record<string, unknown> = { ...existingSettings, ...sealedPatch }
		if (sealedPatch.llm_keys) {
			const existingLlm = (existingSettings.llm_keys ?? {}) as Record<string, string>
			const mergedLlm: Record<string, string> = { ...existingLlm }
			for (const [k, v] of Object.entries(sealedPatch.llm_keys)) {
				if (v === null || v === undefined) delete mergedLlm[k]
				else mergedLlm[k] = v
			}
			merged.llm_keys = mergedLlm
		}

		// custom_llm is replaced as a whole object, and its api_key is write-only:
		// a patch without one keeps the stored (sealed) key, null clears it.
		const storedCustomKey = (existingSettings.custom_llm as { api_key?: unknown } | undefined)
			?.api_key
		const keptCustomKey =
			sealedPatch.custom_llm && !('api_key' in sealedPatch.custom_llm) && storedCustomKey
		if (keptCustomKey) {
			merged.custom_llm = { ...sealedPatch.custom_llm, api_key: storedCustomKey }
		}

		// EU-only model calls: saved only complete (a half-filled setting would stop every session
		// of the workspace), and only by a workspace that brings its own credentials.
		const mergedCustom = merged.custom_llm as SettingsPatch['custom_llm']
		if (sealedPatch.custom_llm && isEuOnlyLlm({ custom_llm: mergedCustom })) {
			if (!isEnterprise(existing)) {
				return c.json(
					createApiError(
						'FORBIDDEN',
						'This workspace is on the Maskin-provided LLM plan and cannot turn on EU-only model calls',
					),
					403,
				)
			}
			const problem = euOnlyConfigProblem(mergedCustom)
			if (problem) {
				return c.json(
					createApiError('BAD_REQUEST', `EU-only model calls cannot be saved: ${problem}`),
					400,
				)
			}
		}

		// BYO-LLM ↔ paid plan mutex: if the PATCH is adding a BYO Anthropic
		// key or enabling custom_llm AND a live Stripe subscription exists,
		// cancel the subscription via API first and roll the billing slot
		// into the same merged write. The .deleted webhook will arrive
		// shortly after and is idempotent against this exact terminal state.
		// The kept key counts: enabling a stored endpoint is adding a BYO source.
		const effectivePatch = keptCustomKey
			? { ...patchSettings, custom_llm: merged.custom_llm as SettingsPatch['custom_llm'] }
			: patchSettings
		if (patchAddsByoSource(effectivePatch)) {
			const errorRes = await cancelPaidPlanForByoTransition(existingSettings, merged, id)
			if (errorRes) return c.json(...errorRes)
		}

		updateData.settings = merged
	}

	const [updated] = await db
		.update(workspaces)
		.set(updateData)
		.where(eq(workspaces.id, id))
		.returning()

	if (!updated) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	await recordEvent(db, {
		workspaceId: id,
		actorId,
		action: 'updated',
		entityType: 'workspace',
		entityId: id,
		// Field names only: the row holds credentials in settings, and agents can
		// read this event through get_events.
		data: {
			changes: computeChanges(
				existing as unknown as Record<string, unknown>,
				updated as unknown as Record<string, unknown>,
				WORKSPACE_UPDATE_DIFF_FIELDS,
			),
			changed_settings_keys: changedKeys(existingSettings, updated.settings),
		},
	})

	// Switching work items on: sessions already live get a record each, so the claim holds from
	// the first minute. Not awaited long: it reads at most a few hundred rows.
	if (changesWorkItemsMode) {
		const newMode = readWorkItemsMode(updated.settings)
		if (newMode !== 'off') await backfillLiveSessions(db, id, newMode)
	}

	return c.json(
		serializeWorkspace(updated, callerIsHumanAdminOrOwner) as z.infer<
			typeof workspaceResponseSchema
		>,
	)
}) as RouteHandler<typeof updateWorkspaceRoute, Env>)

// POST /api/workspaces/:id/item-types
const itemTypeResponseSchema = z.object({
	id: z.string(),
	display_name: z.string(),
	statuses: z.array(z.string()),
	properties: z.array(
		z.object({
			name: z.string(),
			type: z.enum(['text', 'number', 'date', 'enum', 'boolean']),
			required: z.boolean(),
			values: z.array(z.string()).optional(),
		}),
	),
})

const createItemTypeRoute = createRoute({
	method: 'post',
	path: '/{id}/item-types',
	'x-viewer-policy': 'writer',
	tags: ['workspaces'],
	summary: 'Add an item type',
	description:
		'Adds a custom item type (statuses, display name, properties) so it shows in the create menu and the Items list. People who own or administer the workspace only. Re-reads the stored settings under a lock and writes only the type entries, so a concurrent settings edit is not lost.',
	request: {
		params: idParamSchema,
		body: { content: { 'application/json': { schema: itemTypeProposalSchema } } },
	},
	responses: {
		201: {
			description: 'Item type added',
			content: { 'application/json': { schema: itemTypeResponseSchema } },
		},
		400: {
			description: 'Invalid name, statuses or properties',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Caller is not a person who owns or administers the workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Workspace not found, or the caller is not a member of it',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description: 'An item type with that name already exists',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(createItemTypeRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	if (!(await isWorkspaceMember(db, actorId, id))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, id))) {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'Only a person who is an owner or admin of this workspace can add item types. Ask an owner or admin to add it, or to change your role.',
			),
			403,
		)
	}

	const moduleTypeIds = getAllModules().flatMap((m) => m.objectTypes.map((t) => t.type))
	const defaults = workspaceSettingsSchema.parse({})

	const outcome = await db.transaction(async (tx) => {
		const [row] = await tx
			.select({ settings: workspaces.settings })
			.from(workspaces)
			.where(eq(workspaces.id, id))
			.for('update')
			.limit(1)
		if (!row) return { kind: 'missing' as const }
		const stored = (row.settings ?? {}) as Record<string, unknown>
		// A row written before a key existed has no entry for it. Start from the default, so adding
		// a type never leaves the built-in types without statuses.
		const current: ItemTypeSettings = {
			statuses: (stored.statuses as ItemTypeSettings['statuses']) ?? defaults.statuses,
			display_names:
				(stored.display_names as ItemTypeSettings['display_names']) ?? defaults.display_names,
			field_definitions:
				(stored.field_definitions as ItemTypeSettings['field_definitions']) ??
				defaults.field_definitions,
			custom_extensions: stored.custom_extensions as ItemTypeSettings['custom_extensions'],
		}
		const planned = planItemType(body, current, moduleTypeIds)
		if (!planned.ok) return { kind: 'refused' as const, error: planned.error }
		const patch = applyItemType(current, planned.plan)
		// A new type's properties count against the field limit like any other field.
		const capRefusals = checkFieldCaps(
			current.field_definitions,
			patch.field_definitions,
			stored.type_rules as TypeRules | undefined,
		)
		if (capRefusals.length > 0) return { kind: 'capped' as const, refusals: capRefusals }

		await tx
			.update(workspaces)
			.set({
				settings: { ...stored, ...patch },
				updatedAt: new Date(),
			})
			.where(eq(workspaces.id, id))
		await recordEvent(tx, {
			workspaceId: id,
			actorId,
			action: 'updated',
			entityType: 'workspace',
			entityId: id,
			data: {
				item_type_added: planned.plan.id,
				changed_settings_keys: [
					'statuses',
					'display_names',
					'field_definitions',
					'custom_extensions',
				],
			},
		})
		return { kind: 'created' as const, plan: planned.plan }
	})

	if (outcome.kind === 'missing') {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	if (outcome.kind === 'capped') {
		reportTypeRuleRefusals(outcome.refusals, {
			workspaceId: id,
			actorId,
			actorType: c.get('actorType'),
			header: (name) => c.req.header(name),
		})
		return c.json(typeRuleRefusalBody(outcome.refusals), 400)
	}
	if (outcome.kind === 'refused') {
		const status = outcome.error.code === 'clash' ? 409 : 400
		return c.json(
			createApiError(
				outcome.error.code === 'clash' ? 'CONFLICT' : 'VALIDATION_ERROR',
				outcome.error.message,
			),
			status,
		)
	}
	const { plan } = outcome
	void trackCustomTypeCreated({
		workspaceId: id,
		actorId,
		actorType: c.get('actorType'),
		createdVia: resolveTypeRuleCreatedVia(c.req.header('x-client-source')),
	})
	return c.json(
		{
			id: plan.id,
			display_name: plan.displayName,
			statuses: plan.statuses,
			properties: plan.properties.map((p) => ({
				name: p.name,
				type: p.type,
				required: p.required ?? false,
				...(p.type === 'enum' ? { values: p.values } : {}),
			})),
		},
		201,
	)
}) as RouteHandler<typeof createItemTypeRoute, Env>)

/**
 * Shared by PATCH /api/workspaces/:id when the body adds a BYO-LLM source.
 * Mutates `merged.billing` in place once the Stripe cancel succeeds.
 * Returns a `[body, status]` tuple for the route to surface on failure, or
 * `null` to proceed with the existing settings merge.
 */
async function cancelPaidPlanForByoTransition(
	existingSettings: Record<string, unknown>,
	merged: Record<string, unknown>,
	workspaceId: string,
): Promise<[ReturnType<typeof createApiError>, 500] | null> {
	const existingBilling = (existingSettings.billing as WorkspaceBilling) ?? undefined
	if (!hasActivePaidPlan({ billing: existingBilling })) {
		// Either no plan, or already canceled — still write the enterprise
		// downgrade so the local row reflects the user's intent.
		const downgrade = billingAfterByoTransition(existingBilling)
		if (downgrade) merged.billing = downgrade
		return null
	}

	let stripeEnv: ReturnType<typeof readStripeEnv>
	try {
		stripeEnv = readStripeEnv()
	} catch (err) {
		logger.error('Cannot cancel paid plan for BYO-LLM transition: Stripe is not configured', {
			workspaceId,
			error: err instanceof Error ? err.message : String(err),
		})
		return [createApiError('INTERNAL_ERROR', 'Stripe is not configured'), 500]
	}

	try {
		await cancelActivePaidSubscription(
			getStripeClient(stripeEnv),
			// biome-ignore lint/style/noNonNullAssertion: hasActivePaidPlan guarantees this
			existingBilling!.stripe_subscription_id!,
		)
	} catch (err) {
		logger.error('Stripe subscription cancel failed during BYO-LLM transition', {
			workspaceId,
			subscriptionId: existingBilling?.stripe_subscription_id,
			error: err instanceof Error ? err.message : String(err),
		})
		return [createApiError('INTERNAL_ERROR', 'Failed to cancel paid subscription'), 500]
	}

	const downgrade = billingAfterByoTransition(existingBilling)
	if (downgrade) merged.billing = downgrade
	logger.info('Paid plan canceled during BYO-LLM transition', {
		workspaceId,
		subscriptionId: existingBilling?.stripe_subscription_id,
	})
	return null
}

// PATCH /api/workspaces/admin/:id — flip onboarding_enabled without a code deploy.
// `onboarding_enabled` is owner-settable; `enterprise_granted` additionally requires
// an ops actor (MASKIN_ENTERPRISE_ACTOR_IDS) — see the handler.
const updateWorkspaceOnboardingRoute = createRoute({
	method: 'patch',
	path: '/admin/{id}',
	'x-viewer-policy': 'writer',
	tags: ['workspaces'],
	summary: 'Set onboarding_enabled (owner) / enterprise_granted (ops only)',
	request: {
		params: idParamSchema,
		body: {
			content: {
				'application/json': {
					schema: updateWorkspaceAdminSchema,
				},
			},
		},
	},
	responses: {
		200: {
			description: 'Workspace updated',
			content: { 'application/json': { schema: workspaceResponseSchema } },
		},
		403: {
			description:
				'Caller is a member but not the workspace owner, or set enterprise_granted without ops rights',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Workspace not found, or the caller is not a member of it',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

const ONBOARDING_PROMPT_TYPES = [
	'product_vision',
	'icp',
	'first_bet_hypothesis',
	'north_star_metric',
	'customer_evidence',
] as const

app.openapi(updateWorkspaceOnboardingRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	// A caller outside the workspace gets 404 exactly like for one that does not exist, so
	// this route cannot be used to probe which workspace ids exist. A member who is not the
	// owner already knows the workspace exists, so they keep the 403.
	const [existing] = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1)
	if (!existing) return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	if (!(await isWorkspaceOwner(db, actorId, id))) {
		if (!(await isWorkspaceMember(db, actorId, id))) {
			return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
		}
		return c.json(createApiError('FORBIDDEN', 'Not a workspace owner'), 403)
	}

	// `enterprise_granted` is an ops grant, NOT an owner-settable preference: it is
	// the only thing standing between a workspace and bypassing the plan cap,
	// the paid-plan mutex, and credit debiting entirely. Every self-signed-up
	// user is the `owner` of their own workspace, so the owner check above is
	// not a gate for this field — without the allowlist check, `PATCH
	// {"enterprise_granted": true}` would be free self-service entitlement. See the
	// same reasoning in `isEnterprise` (lib/enterprise-allowlist.ts).
	if (body.enterprise_granted !== undefined && !isEnterpriseActor(actorId)) {
		return c.json(
			createApiError('FORBIDDEN', 'enterprise_granted can only be set by an ops actor'),
			403,
		)
	}

	const adminUpdate: Record<string, unknown> = { updatedAt: new Date() }
	if (body.onboarding_enabled !== undefined) adminUpdate.onboardingEnabled = body.onboarding_enabled
	if (body.enterprise_granted !== undefined) adminUpdate.enterpriseGranted = body.enterprise_granted

	const [updated] = await db
		.update(workspaces)
		.set(adminUpdate)
		.where(eq(workspaces.id, id))
		.returning()

	if (!updated) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	if (body.onboarding_enabled) {
		await db
			.insert(workspaceOnboardingPrompts)
			.values(ONBOARDING_PROMPT_TYPES.map((promptType) => ({ workspaceId: id, promptType })))
			.onConflictDoNothing()

		const [coach] = await db
			.select({ id: actors.id })
			.from(actors)
			.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
			.where(
				and(eq(workspaceMembers.workspaceId, id), eq(actors.name, WORKSPACE_COACH_DEFAULT.name)),
			)
			.limit(1)

		if (coach && !shouldSkipOnboardingKickoff()) {
			startSession({
				workspaceId: id,
				actorId: coach.id,
				// Platform-made, so the admission gate can neither hold nor refuse it: onboarding
				// never waits on a daily budget.
				callerKind: 'internal',
				actionPrompt:
					'A workspace has been enabled for onboarding (onboarding_enabled flipped to true). Run the workspace-observer-onboarding skill.\n\nBefore starting: check whether this workspace already has an onboarding_session object. If one exists, exit silently.\n\nIf none exists, follow the workspace-observer-onboarding skill to:\n1. Create the onboarding_session object.\n2. Subscribe the workspace owner.\n3. Post the five context prompts in sequence, waiting for each reply before the next.\n4. For each reply, call create_objects ONCE with both the knowledge node and the `about` edge in the same batch — owner-targeted prompts (product_vision, icp, first_bet_hypothesis, customer_evidence) edge to the workspace owner\'s actor id; the north_star_metric prompt edges to the workspace id. Populate metadata.source = "workspace_onboarding", subject_kind, subject_id, claim, confidence, valid_from, valid_to per the skill. Do NOT write to the actor\'s memory field.\n5. Close the session when all prompts are answered (or after 24h).',
				createdBy: actorId,
				// Onboarding kickoff — spawned on workspace flip, not on
				// any originating object. Explicit null/null.
				initiatedFromObjectId: null,
			}).catch((err) =>
				logger.error('Failed to create onboarding session', { workspaceId: id, err }),
			)
		}
	}

	const changes = computeChanges(
		existing as unknown as Record<string, unknown>,
		updated as unknown as Record<string, unknown>,
		WORKSPACE_ADMIN_DIFF_FIELDS,
	)
	await recordEvent(db, {
		workspaceId: id,
		actorId,
		action: 'updated',
		entityType: 'workspace',
		entityId: id,
		data: { changes },
	})

	// Owner by the check above; an agent holding the owner role still gets the redacted view.
	return c.json(
		serializeWorkspace(updated, c.get('actorType') !== 'agent') as z.infer<
			typeof workspaceResponseSchema
		>,
	)
}) as RouteHandler<typeof updateWorkspaceOnboardingRoute, Env>)

// POST /api/workspaces/:id/members
const addMemberRoute = createRoute({
	method: 'post',
	path: '/{id}/members',
	'x-viewer-policy': 'writer',
	tags: ['workspaces'],
	summary: 'Add member to workspace',
	request: {
		params: idParamSchema,
		body: {
			content: {
				'application/json': {
					schema: addMemberBodySchema,
				},
			},
		},
	},
	responses: {
		201: {
			description: 'Member added (or already a member — idempotent)',
			content: { 'application/json': { schema: z.object({ added: z.boolean() }) } },
		},
		400: {
			description: 'Invalid body (role must be admin or member)',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description:
				'Caller is a member but not a human admin or owner, or the actor is missing or is not an agent created in this workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Workspace not found, or the caller is not a member of it',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(addMemberRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { id: workspaceId } = c.req.valid('param')
	const { actor_id, role } = c.req.valid('json')

	// Non-members get the same 404 as a missing workspace, so the response does
	// not confirm the id exists. Members who are not human admins/owners get 403.
	if (!(await isWorkspaceMember(db, callerId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}
	if (!(await isWorkspaceHumanAdminOrOwner(db, callerId, workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only a human admin or owner can add workspace members'),
			403,
		)
	}

	const [targetActor] = await db
		.select({ type: actors.type, createdBy: actors.createdBy })
		.from(actors)
		.where(eq(actors.id, actor_id))
		.limit(1)

	// An admin may attach an actor without its consent only when this workspace
	// already owns it: an agent made by the caller or by a current member. A
	// person, or an agent made elsewhere, has to accept an invitation instead.
	// A missing id gets the same 403, so the answer never confirms an id exists.
	const isOwnedAgent =
		targetActor?.type === 'agent' &&
		targetActor.createdBy !== null &&
		(targetActor.createdBy === callerId ||
			(await isWorkspaceMember(db, targetActor.createdBy, workspaceId)))
	if (!isOwnedAgent) {
		return c.json(
			createApiError(
				'FORBIDDEN',
				'Only agents created in this workspace can be added by id. Invite people by email instead.',
			),
			403,
		)
	}

	const outcome = await db.transaction(async (tx) => {
		// Lock the workspace row so a workspace deleted mid-request is reported
		// as missing instead of failing the insert on its foreign key.
		const [locked] = await tx
			.select({ id: workspaces.id })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.for('update')
			.limit(1)
		if (!locked) return { kind: 'ws_not_found' as const }

		// onConflictDoNothing turns a re-invite of an already-a-member actor into
		// a safe idempotent no-op instead of an uncaught PK-violation crash.
		const inserted = await tx
			.insert(workspaceMembers)
			.values({ workspaceId, actorId: actor_id, role: role || 'member' })
			.onConflictDoNothing({ target: [workspaceMembers.workspaceId, workspaceMembers.actorId] })
			.returning()

		if (!inserted.length) return { kind: 'already_member' as const }

		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'created',
			entityType: 'workspace_member',
			entityId: actor_id,
			data: { role: role || 'member', added_actor_id: actor_id },
		})

		return { kind: 'added' as const }
	})

	if (outcome.kind === 'ws_not_found') {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	// Telemetry for the retirement-observation window: counts residual actor-ID
	// adds so we can see whether this endpoint's usage goes to zero. Only a real
	// insert counts; the idempotent already-a-member no-op is not an invite.
	if (outcome.kind === 'added') {
		// Someone who joins a workspace with a support chat is added to its copy.
		await syncSupportChatMembersQuietly(db, workspaceId)
		void capturePosthogEvent('workspace_member_invited', callerId, {
			invite_method: 'actor_id',
			workspace_id: workspaceId,
			role: role || 'member',
		})
	}

	return c.json({ added: outcome.kind === 'added' }, 201)
}) as RouteHandler<typeof addMemberRoute, Env>)

// GET /api/workspaces/:id/members
const listMembersRoute = createRoute({
	method: 'get',
	path: '/{id}/members',
	tags: ['workspaces'],
	summary: 'List workspace members',
	request: {
		params: idParamSchema,
	},
	responses: {
		200: {
			description: 'List of members',
			content: { 'application/json': { schema: z.array(memberResponseSchema) } },
		},
		404: {
			description: 'Workspace not found, or the caller is not a member of it',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(listMembersRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id: workspaceId } = c.req.valid('param')

	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	const members = await db
		.select({
			actorId: workspaceMembers.actorId,
			role: workspaceMembers.role,
			joinedAt: workspaceMembers.joinedAt,
			name: actors.name,
			type: actors.type,
		})
		.from(workspaceMembers)
		.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
		.where(eq(workspaceMembers.workspaceId, workspaceId))

	// A person's last-active time is account-wide (it also reflects other workspaces), so only a
	// human owner or admin gets it; everyone else gets the list as before.
	if (!(await isWorkspaceHumanAdminOrOwner(db, actorId, workspaceId))) {
		return c.json(serializeArray(members) as z.infer<typeof memberResponseSchema>[])
	}
	const lastActive = await loadMembersLastActive(db, workspaceId, members)
	return c.json(
		serializeArray(
			members.map((m) => ({ ...m, lastActiveAt: lastActive.get(m.actorId) ?? null })),
		) as z.infer<typeof memberResponseSchema>[],
	)
}) as RouteHandler<typeof listMembersRoute, Env>)

// POST /api/workspaces/:id/transfer-ownership
const transferOwnershipRoute = createRoute({
	method: 'post',
	path: '/{id}/transfer-ownership',
	'x-viewer-policy': 'writer',
	tags: ['workspaces'],
	summary: 'Transfer billing ownership to another existing human member',
	request: {
		params: idParamSchema,
		body: {
			content: {
				'application/json': {
					schema: transferBillingOwnershipSchema,
				},
			},
		},
	},
	responses: {
		200: {
			description: 'Ownership transferred',
			content: { 'application/json': { schema: workspaceResponseSchema } },
		},
		400: {
			description: 'Cannot transfer to self',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Caller is not the current billing owner, or the new owner is over their cap',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Workspace not found, or new owner is not an existing member',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description: 'New owner is not a human actor',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(transferOwnershipRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { id: workspaceId } = c.req.valid('param')
	const { new_owner_actor_id: newOwnerActorId } = c.req.valid('json')

	// The billing owner check below ignores the role, so a viewer who holds billing ownership
	// would pass it. A non-member falls through to the existing 403/404 answers.
	await isWorkspaceWriter(db, callerId, workspaceId)

	if (newOwnerActorId === callerId) {
		return c.json(createApiError('BAD_REQUEST', 'Already the billing owner'), 400)
	}

	const outcome = await db.transaction(async (tx) => {
		// Lock BOTH actors' ownership-claim serialization points, in a fixed
		// (sorted) order to prevent a lock-ordering deadlock against a
		// concurrent transfer running the reverse direction (A transferring to
		// B while B transfers a DIFFERENT workspace to A at the same time).
		const [first, second] = [callerId, newOwnerActorId].sort() as [string, string]
		await lockActorForOwnershipClaim(tx, first)
		await lockActorForOwnershipClaim(tx, second)

		const [ws] = await tx
			.select()
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.for('update')
			.limit(1)
		if (!ws) return { kind: 'ws_not_found' as const }
		if (ws.billingOwnerId !== callerId) return { kind: 'not_owner' as const }

		const [targetMember] = await tx
			.select({ type: actors.type })
			.from(workspaceMembers)
			.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
			.where(
				and(
					eq(workspaceMembers.workspaceId, workspaceId),
					eq(workspaceMembers.actorId, newOwnerActorId),
				),
			)
			.limit(1)
		if (!targetMember) return { kind: 'not_member' as const }
		if (targetMember.type !== 'human') return { kind: 'not_human' as const }

		const wsPlan = resolvePlanTier(ws.settings)
		const newOwnerPlans = await ownedWorkspacePlans(tx, newOwnerActorId)
		const effectiveTier = computeEffectiveTier(newOwnerPlans, wsPlan)
		const cap = ownershipCapForTier(effectiveTier)
		if (cap !== null && newOwnerPlans.length >= cap) {
			return { kind: 'cap_exceeded' as const, effectiveTier, used: newOwnerPlans.length, cap }
		}

		const [updated] = await tx
			.update(workspaces)
			.set({ billingOwnerId: newOwnerActorId, updatedAt: new Date() })
			.where(eq(workspaces.id, workspaceId))
			.returning()
		if (!updated) return { kind: 'ws_not_found' as const }

		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'workspace',
			entityId: workspaceId,
			data: {
				billing_owner_transferred_from: callerId,
				billing_owner_transferred_to: newOwnerActorId,
			},
		})

		return { kind: 'transferred' as const, workspace: updated }
	})

	switch (outcome.kind) {
		case 'ws_not_found':
			return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
		case 'not_owner':
			return c.json(
				createApiError('FORBIDDEN', 'Only the current billing owner can transfer ownership'),
				403,
			)
		case 'not_member':
			return c.json(createApiError('NOT_FOUND', 'New owner must be an existing member'), 404)
		case 'not_human':
			return c.json(createApiError('CONFLICT', 'Billing owner must be a human actor'), 409)
		case 'cap_exceeded': {
			const err = new OwnershipCapExceededError({
				actorId: newOwnerActorId,
				effectiveTier: outcome.effectiveTier,
				used: outcome.used,
				cap: outcome.cap,
			})
			logger.warn('Workspace ownership cap exceeded', {
				actorId: newOwnerActorId,
				effectiveTier: outcome.effectiveTier,
				used: outcome.used,
				cap: outcome.cap,
			})
			return c.json(ownershipCapErrorBody(err), 403)
		}
		case 'transferred':
			return c.json(
				serializeWorkspace(outcome.workspace, c.get('actorType') !== 'agent') as z.infer<
					typeof workspaceResponseSchema
				>,
				200,
			)
	}
}) as RouteHandler<typeof transferOwnershipRoute, Env>)

// PATCH /api/workspaces/:id/members/:actorId — change a member's role
const updateMemberParamsSchema = idParamSchema.extend({ actorId: z.string().uuid() })

// Deliberately excludes 'owner'. Billing ownership is claimed through
// POST /{id}/transfer-ownership, which locks the actor row and enforces the
// plan's ownership cap; accepting 'owner' here would be a second, unguarded
// path to the same state and would let a workspace exceed that cap.
// 'viewer' makes the member read-only: authMiddleware reads the role on every request.
const updateMemberBodySchema = z.object({
	role: z.enum(['admin', 'member', 'viewer']),
})

const updateMemberRoute = createRoute({
	method: 'patch',
	path: '/{id}/members/{actorId}',
	'x-viewer-policy': 'writer',
	tags: ['workspaces'],
	summary: "Change a workspace member's role (admin/member/viewer; owner via transfer-ownership)",
	request: {
		params: updateMemberParamsSchema,
		body: {
			content: {
				'application/json': {
					schema: updateMemberBodySchema,
				},
			},
		},
	},
	responses: {
		200: {
			description: 'Member role updated',
			content: { 'application/json': { schema: memberResponseSchema } },
		},
		400: {
			description: 'Would leave the workspace without an owner, or targets the caller',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Caller is not a human admin or owner of this workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Member not found in this workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(updateMemberRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { id: workspaceId, actorId } = c.req.valid('param')
	const { role } = c.req.valid('json')

	// Role management is an admin/owner action — a plain member changing other
	// people's roles would be a privilege-escalation path.
	if (!(await isWorkspaceHumanAdminOrOwner(db, callerId, workspaceId))) {
		return c.json(
			createApiError('FORBIDDEN', 'Only a workspace admin or owner can change member roles'),
			403,
		)
	}

	if (callerId === actorId) {
		return c.json(
			createApiError('BAD_REQUEST', 'Use account settings to manage your own membership'),
			400,
		)
	}

	const result = await db.transaction(async (tx) => {
		// Lock the workspace row first, before anything else in this transaction.
		// It is the single serialization point for every membership change in this
		// workspace, which buys two things:
		//
		//  1. The billing-owner check below is evaluated under the same lock that
		//     transfer-ownership takes, so a concurrent transfer cannot commit
		//     between the check and the UPDATE and leave `billing_owner_id`
		//     pointing at a member we just demoted.
		//  2. Two concurrent demotions can no longer deadlock. They previously
		//     locked the target member row first and the owner set second, so a
		//     pair demoting each other's target acquired the same two locks in
		//     opposite orders; Postgres broke the cycle with a 40P01, surfacing as
		//     a 500. Taking the workspace row first gives every writer one
		//     well-known first lock, so they queue instead of deadlocking.
		const [ws] = await tx
			.select({ billingOwnerId: workspaces.billingOwnerId })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.for('update')
			.limit(1)
		if (!ws) return { kind: 'not_found' } as const

		// The billing owner's role is Stripe's business: demoting them here would
		// leave `workspaces.billing_owner_id` pointing at a non-owner. Ownership
		// moves through transfer-ownership, which relocates both together.
		if (ws.billingOwnerId === actorId) return { kind: 'billing_owner' } as const

		// Read the target's role under a row lock, inside the same transaction that
		// performs the UPDATE, so it cannot be stale by the time we write.
		const [locked] = await tx
			.select({ role: workspaceMembers.role })
			.from(workspaceMembers)
			.where(
				and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.actorId, actorId)),
			)
			.for('update')
			.limit(1)
		if (!locked) return { kind: 'not_found' } as const

		// `role` is never owner here, so reaching this branch is always a demotion.
		// The workspace-row lock above already serializes concurrent demotions, so
		// this count is evaluated after any competing demotion has committed and
		// reflects the reduced owner set rather than a stale one.
		if (locked.role === 'owner') {
			const owners = await tx
				.select({ actorId: workspaceMembers.actorId })
				.from(workspaceMembers)
				.where(
					and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, 'owner')),
				)
			if (owners.length <= 1) {
				return { kind: 'last_owner_error' } as const
			}
		}

		const [u] = await tx
			.update(workspaceMembers)
			.set({ role })
			.where(
				and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.actorId, actorId)),
			)
			.returning({
				actorId: workspaceMembers.actorId,
				role: workspaceMembers.role,
				joinedAt: workspaceMembers.joinedAt,
			})

		if (!u) return { kind: 'not_found' } as const

		const [a] = await tx
			.select({ name: actors.name, type: actors.type })
			.from(actors)
			.where(eq(actors.id, actorId))
			.limit(1)

		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'updated',
			entityType: 'workspace_member',
			entityId: actorId,
			data: { role: { from: locked.role, to: role } },
		})

		return { kind: 'success', updated: u, actor: a } as const
	})

	if (result.kind === 'billing_owner') {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				"Transfer billing ownership before changing this member's role",
			),
			400,
		)
	}
	if (result.kind === 'last_owner_error') {
		return c.json(createApiError('BAD_REQUEST', 'Cannot demote the last owner of a workspace'), 400)
	}
	if (result.kind === 'not_found') {
		return c.json(createApiError('NOT_FOUND', 'Member not found in this workspace'), 404)
	}

	// The cached auth lookup carries the role, so a role change must not wait out its TTL.
	evictMembership(actorId, workspaceId)

	return c.json(
		serialize({
			actorId: result.updated.actorId,
			role: result.updated.role,
			joinedAt: result.updated.joinedAt,
			name: result.actor?.name ?? '',
			type: result.actor?.type ?? '',
		}) as z.infer<typeof memberResponseSchema>,
	)
}) as RouteHandler<typeof updateMemberRoute, Env>)

// DELETE /api/workspaces/:id/members/:actorId
const removeMemberParamsSchema = idParamSchema.extend({ actorId: z.string().uuid() })

const removeMemberRoute = createRoute({
	method: 'delete',
	path: '/{id}/members/{actorId}',
	tags: ['workspaces'],
	summary: 'Remove a member from a workspace (or leave, if removing yourself)',
	request: {
		params: removeMemberParamsSchema,
	},
	responses: {
		200: {
			description: 'Member removed',
			content: { 'application/json': { schema: z.object({ removed: z.literal(true) }) } },
		},
		403: {
			description: 'Only owners/admins can remove other members',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Workspace or membership not found',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description: 'Cannot remove the current billing owner — transfer ownership first',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(removeMemberRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { id: workspaceId, actorId: targetActorId } = c.req.valid('param')
	const isSelfRemoval = targetActorId === callerId

	if (!isSelfRemoval && !(await isWorkspaceHumanAdminOrOwner(db, callerId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'Only owners/admins can remove other members'), 403)
	}

	const outcome = await db.transaction(async (tx) => {
		const [ws] = await tx
			.select({ billingOwnerId: workspaces.billingOwnerId })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.for('update')
			.limit(1)
		if (!ws) return { kind: 'ws_not_found' as const }

		// Checked inside the same lock as the delete so a concurrent transfer
		// can't race past this guard.
		if (ws.billingOwnerId === targetActorId) return { kind: 'is_billing_owner' as const }

		const deleted = await tx
			.delete(workspaceMembers)
			.where(
				and(
					eq(workspaceMembers.workspaceId, workspaceId),
					eq(workspaceMembers.actorId, targetActorId),
				),
			)
			.returning()
		if (!deleted.length) return { kind: 'not_member' as const }

		await recordEvent(tx, {
			workspaceId,
			actorId: callerId,
			action: 'deleted',
			entityType: 'workspace_member',
			entityId: targetActorId,
			data: { removed_actor_id: targetActorId, self_removal: isSelfRemoval },
		})

		// Their Claude connections to this workspace end with their membership.
		const revokedGrants = await revokeMemberGrants(tx, targetActorId, workspaceId)

		return { kind: 'removed' as const, revokedGrants }
	})

	switch (outcome.kind) {
		case 'ws_not_found':
			return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
		case 'not_member':
			return c.json(createApiError('NOT_FOUND', 'Not a member of this workspace'), 404)
		case 'is_billing_owner':
			return c.json(
				createApiError(
					'CONFLICT',
					'Cannot remove the billing owner — transfer ownership to another member first',
				),
				409,
			)
		case 'removed':
			// Takes effect on the member's next request, not when its cached auth
			// lookup expires.
			evictMembership(targetActorId, workspaceId)
			if (outcome.revokedGrants > 0) evictOAuthTokens()
			// Someone who leaves the workspace leaves its copy of the support chat.
			await leaveSupportChatsQuietly(db, workspaceId, targetActorId)
			return c.json({ removed: true as const }, 200)
	}
}) as RouteHandler<typeof removeMemberRoute, Env>)

// GET /api/workspaces/:id/deletion-preview
const workspaceDeletionPreviewRoute = createRoute({
	method: 'get',
	path: '/{id}/deletion-preview',
	tags: ['workspaces'],
	summary: 'What deleting this workspace would do, and what stops it',
	request: { params: idParamSchema },
	responses: {
		200: {
			description: 'Whether the caller can delete the workspace, and what blocks them',
			content: { 'application/json': { schema: workspaceDeletionPreviewSchema } },
		},
		404: {
			description: 'Workspace not found, or the caller is not a member',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(workspaceDeletionPreviewRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id: workspaceId } = c.req.valid('param')

	// By-ID route: the workspace comes from the path, so membership is checked here.
	const [facts] = await loadMembershipFacts(db, actorId, workspaceId)
	if (!facts) return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	return c.json(workspaceDeletionPreview(actorId, c.get('actorType'), facts), 200)
}) as RouteHandler<typeof workspaceDeletionPreviewRoute, Env>)

// POST /api/workspaces/:id/delete
const deleteWorkspaceRoute = createRoute({
	method: 'post',
	path: '/{id}/delete',
	'x-viewer-policy': 'writer',
	tags: ['workspaces'],
	summary: 'Permanently delete a workspace and everything in it',
	description:
		'Hard-deletes the workspace: objects, sessions, conversations, files, triggers, integrations, events and memberships, plus its stored files. Cannot be undone. Only the billing owner (a person) may; the workspace name must be typed back; refused while a paid plan is live.',
	request: {
		params: idParamSchema,
		body: { content: { 'application/json': { schema: deleteWorkspaceSchema } } },
	},
	responses: {
		200: {
			description: 'Workspace deleted',
			content: { 'application/json': { schema: z.object({ deleted: z.literal(true) }) } },
		},
		400: {
			description: 'confirm_name does not match the workspace name',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Caller is not the billing owner, or is not a person',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Workspace not found, or the caller is not a member',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description: 'A paid plan is still live; cancel it first',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Removing the workspace failed; nothing was deleted',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(deleteWorkspaceRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const actorType = c.get('actorType')
	const { id: workspaceId } = c.req.valid('param')
	const { confirm_name: confirmName } = c.req.valid('json')

	// isWorkspaceWriter throws a 403 for a viewer: the billing-owner check below ignores the role,
	// so a viewer who holds billing ownership would otherwise pass it (same as transfer-ownership).
	if (!(await isWorkspaceWriter(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
	}

	// The checks run twice: first on their own, so a refusal costs nothing, and again in the
	// transaction that finishes the purge, in case a plan or the name changed in between.
	const guard = async (tx: Transaction) => {
		// Lock first: the checks below and the purge must see one consistent workspace, and a
		// concurrent transfer, plan change or member add waits for this to finish.
		const [locked] = await tx
			.select({ id: workspaces.id })
			.from(workspaces)
			.where(eq(workspaces.id, workspaceId))
			.for('update')
			.limit(1)
		if (!locked) return { kind: 'not_found' as const }

		const [facts] = await loadMembershipFacts(tx as unknown as Database, actorId, workspaceId)
		if (!facts) return { kind: 'not_found' as const }

		const preview = workspaceDeletionPreview(actorId, actorType, facts)
		const blocker = preview.blockers[0]
		if (blocker?.code === 'not_billing_owner') return { kind: 'forbidden' as const }
		if (confirmName !== facts.workspaceName) return { kind: 'name_mismatch' as const }
		if (blocker) return { kind: 'blocked' as const, message: blocker.message }
		return { kind: 'ok' as const, name: facts.workspaceName }
	}

	type Outcome =
		| Exclude<Awaited<ReturnType<typeof guard>>, { kind: 'ok' }>
		| { kind: 'deleted'; result: WorkspacePurgeResult; name: string }

	let outcome: Outcome
	let partial = false
	try {
		const first = await db.transaction(guard)
		if (first.kind !== 'ok') {
			outcome = first
		} else {
			// The bulky rows go in small statements first, so the transaction below stays short. A
			// workspace with 100k+ events ran past the query timeout as one transaction.
			partial = true
			const bulk = await purgeWorkspaceInBatches(db, workspaceId)
			outcome = await db.transaction(async (tx): Promise<Outcome> => {
				const again = await guard(tx)
				if (again.kind !== 'ok') return again
				const result = await purgeWorkspace(tx, workspaceId)
				result.storageKeys.push(...bulk.storageKeys)
				return { kind: 'deleted', result, name: again.name }
			})
		}
	} catch (err) {
		const failure = describePurgeFailure(err, { partial })
		logger.error('workspace: delete failed', { workspaceId, actorId, partial, ...failure.log })
		return c.json(createApiError('INTERNAL_ERROR', failure.message), 500)
	}

	switch (outcome.kind) {
		case 'not_found':
			return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
		case 'forbidden':
			return c.json(
				createApiError('FORBIDDEN', 'Only the billing owner can delete this workspace'),
				403,
			)
		case 'name_mismatch':
			return c.json(
				createApiError('BAD_REQUEST', 'confirm_name must match the workspace name exactly'),
				400,
			)
		case 'blocked':
			return c.json(createApiError('CONFLICT', outcome.message), 409)
		case 'deleted':
			// The events table went with the workspace, so the audit record is the log line.
			logger.info('workspace: deleted', {
				workspaceId,
				actorId,
				name: outcome.name,
				members: outcome.result.memberActorIds.length,
			})
			evictPurgedWorkspace(workspaceId, outcome.result)
			await stopPurgedSessions(c.get('sessionManager'), outcome.result)
			await purgeWorkspaceStorage(c.get('storageProvider'), workspaceId, outcome.result)
			await purgeWorkspaceComputers(
				c.get('workspaceDesktops') ?? createWorkspaceDesktopService(db),
				workspaceId,
			)
			return c.json({ deleted: true as const }, 200)
	}
}) as RouteHandler<typeof deleteWorkspaceRoute, Env>)

export default app
