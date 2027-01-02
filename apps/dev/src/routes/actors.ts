import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import { evictActor, hashPassword, issueApiKey, revokeActorKeys } from '@maskin/auth'
import type { Database, Transaction } from '@maskin/db'
import {
	actors,
	agentFiles,
	agentSkills,
	checkEvalCases,
	checkResults,
	conversationParticipants,
	conversationPendingTurns,
	conversations,
	extensions,
	fileComments,
	fileProposalChanges,
	fileProposals,
	fileUploads,
	files,
	imports,
	integrations,
	messages,
	notifications,
	objects,
	orphanThreadDetections,
	readState,
	relationships,
	sessionLogs,
	sessions,
	starState,
	subscriptions,
	triggers,
	voiceSessions,
	workspaceInvitations,
	workspaceMembers,
	workspaceSkills,
	workspaces,
} from '@maskin/db/schema'
import {
	type AgentState,
	PLATFORM_MCP_PRESET,
	type StartedWork,
	WORKSPACE_COACH_DEFAULT,
	createActorSchema,
	normalizeActorInitials,
	normalizeStarterPrompts,
	normalizeTags,
	startedWorkSchema,
	updateActorSchema,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, asc, count, countDistinct, desc, eq, inArray, or, sql } from 'drizzle-orm'
import { maskLlmConfigSecrets, restoreMaskedLlmConfig } from '../lib/actor-llm-config-redaction'
import { guardSystemPromptWrite } from '../lib/actor-prompt-guard'
import { toActorWithKeyResponse } from '../lib/actor-response'
import { redactActorToolsForCaller, restoreMaskedToolValues } from '../lib/actor-tools-redaction'
import {
	DELETION_APPROVAL_TTL_MS,
	hasAgentDeletionApproval,
	recordChatAgentDeletionApproval,
} from '../lib/agent-deletion-approval'
import { checkAgentModelForWorkspace } from '../lib/agent-model-check'
import { withHumanPauseMarker, withoutHumanPauseMarker } from '../lib/agent-pause'
import { trackLockSet } from '../lib/analytics/edit-lock-events'
import { CLIENT_SOURCE_HEADER } from '../lib/analytics/knowledge-events'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { resolveBearerCaller } from '../lib/bearer-caller'
import { verifyChatYes } from '../lib/chat-yes'
import { clearRemovedDrivers } from '../lib/clear-removed-drivers'
import {
	buildCreatedAtCursorConditions,
	msCreatedAt,
	useKeysetSeek,
} from '../lib/cursor-pagination'
import { guardEdit } from '../lib/edit-lock'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { describeAgentAccess } from '../lib/integrations/agent-access-view'
import {
	assertIcloudSendRule,
	assertIcloudSendRuleForTools,
} from '../lib/integrations/providers/icloud/send-rule'
import { mailboxTakenBy, normalizeMailbox } from '../lib/integrations/providers/resend/mailbox'
import { PlanCapExceededError } from '../lib/llm-routing'
import { logger } from '../lib/logger'
import { agentLacksMailbox } from '../lib/mailbox-gap'
import { shouldSkipOnboardingKickoff } from '../lib/onboarding/chief-of-staff-kickoff'
import {
	actorListItemSchema,
	actorResponseSchema,
	actorWithKeySchema,
	errorSchema,
	idParamSchema,
	workspaceIdHeader,
} from '../lib/openapi-schemas'
import {
	AGENT_RESET_FIELDS,
	type ApplyResult,
	proposeChange,
	voidPendingIfStale,
} from '../lib/pending-item-changes'
import { ownerDbFor } from '../lib/request-scope'
import { resolveClientSourceTag } from '../lib/sentry'
import { serialize, serializeArray } from '../lib/serialize'
import {
	actorsShareWorkspace,
	assertActorWriterAccess,
	assertWorkspaceWriterRole,
	getWorkspaceRole,
	isAdminOfSharedWorkspace,
	isWorkspaceHumanAdminOrOwner,
	isWorkspaceMember,
} from '../lib/workspace-auth'
import { OwnershipCapExceededError } from '../lib/workspace-capacity'
import { listAgentObjects, loadAgentWorkingNow } from '../services/agent-activity'
import { introduceAgentToRecipient } from '../services/agent-intro'
import { createIntroScanRunner } from '../services/agent-intro-scan'
import type { AgentStorageManager } from '../services/agent-storage'
import { addDefaultHeartbeat } from '../services/default-heartbeat'
import { createEmailOnPreferences } from '../services/email-preferences'
import { stopSessionsForActors } from '../services/session-cleanup'
import { startSession } from '../services/session-lifecycle'
import type { SessionManager } from '../services/session-manager'
import { syncSupportChatMembersQuietly } from '../services/support-relay'
import { describeStartedWork } from '../services/work-read-service'
import { SeedAgentError, provisionWorkspace } from '../services/workspace-bootstrap'
import {
	createWorkspaceDesktopService,
	removeDesktopsForActors,
} from '../services/workspace-desktop'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		sessionManager: SessionManager
		agentStorage: AgentStorageManager
		storageProvider?: StorageProvider
		workspaceRole?: string
		maskinSessionId?: string
	}
}

/** Default prompt used when /run is invoked with no explicit action_prompt. */
const DEFAULT_RUN_ACTION_PROMPT = 'Resume your assigned work.'

const RUNNING_SESSION_STATUSES = ['pending', 'starting', 'queued', 'running', 'snapshotting']

/** Whether two tools.envFrom values are the same list (a missing value counts as empty). */
function sameEnvFrom(next: unknown, stored: unknown): boolean {
	return JSON.stringify(next ?? []) === JSON.stringify(stored ?? [])
}

/**
 * Event data for an actor mutation. Events are readable by every workspace
 * member (history and SSE return the row unfiltered), so this carries identity
 * only. Never pass an actor row here: it holds tools, llm_config and
 * credentials.
 */
function actorEventData(actor: { id: string; type: string; name: string; isSystem: boolean }) {
	return { id: actor.id, type: actor.type, name: actor.name, is_system: actor.isSystem }
}

/** Where the actor's picture is served, or null. `v` changes on every upload so the URL can be cached forever. */
const actorAvatarUrlSql = sql<
	string | null
>`CASE WHEN ${actors.metadata}->>'avatar_version' IS NOT NULL THEN '/api/actors/' || ${actors.id} || '/avatar?v=' || (${actors.metadata}->>'avatar_version') END`

/** The actor's tags off its metadata. Anything that is not an array reads as none. Writes go through PATCH, which stores a clean list. */
const actorTagsSql = sql<
	string[]
>`CASE WHEN jsonb_typeof(${actors.metadata}->'tags') = 'array' THEN ${actors.metadata}->'tags' ELSE '[]'::jsonb END`

/**
 * The agent's starter prompts off its metadata, cleaned on the way out. Writes go through PATCH,
 * which stores a clean list, but the column is free-form JSON: a hand-edited value ([1, null, {}],
 * repeats, a line break, a string instead of a list) must never reach a client, where one bad
 * entry could fail the decode of the whole actors list. The decoder keeps the strings the write
 * rules would accept, drops repeats and caps the list, so the API only ever returns a clean one.
 */
const actorStarterPromptsSql = sql<
	string[]
>`CASE WHEN jsonb_typeof(${actors.metadata}->'starter_prompts') = 'array' THEN ${actors.metadata}->'starter_prompts' ELSE '[]'::jsonb END`.mapWith(
	(value: unknown) => normalizeStarterPrompts(typeof value === 'string' ? parseJson(value) : value),
)

/** The letters the agent chose for its avatar, or null. Cleaned on the way out like the starter prompts. */
const actorInitialsSql = sql<string | null>`${actors.metadata}->>'initials'`.mapWith(
	(value: unknown) => normalizeActorInitials(value),
)

/** Whether a person has Lock on for this agent. Anything but a literal true reads as off. */
const actorEditLockedSql = sql<boolean>`COALESCE((${actors.metadata}->>'edit_locked')::boolean, false)`

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return null
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

// POST / - Create actor (signup)
const createActorRoute = createRoute({
	method: 'post',
	path: '/',
	tags: ['Actors'],
	summary: 'Create actor (human signup, or an agent created by an authenticated caller)',
	request: {
		body: {
			content: {
				'application/json': {
					schema: createActorSchema,
				},
			},
		},
	},
	responses: {
		201: {
			content: { 'application/json': { schema: actorWithKeySchema } },
			description: 'Actor created',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
		401: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Agent creation without a valid API key',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description:
				'Only a human workspace admin or owner can set tools or llm_config on a new agent',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Workspace not found, or the caller is not a member of it',
		},
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor with this ID already exists',
		},
		500: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Internal server error',
		},
	},
})

function isEmailUniqueViolation(err: unknown): boolean {
	for (let cur: unknown = err; cur && typeof cur === 'object'; ) {
		const e = cur as {
			code?: string
			constraint_name?: string
			constraint?: string
			message?: string
			cause?: unknown
		}
		if (e.code === '23505') {
			const name = e.constraint_name ?? e.constraint
			if (name === 'actors_email_unique') return true
			if (typeof e.message === 'string' && e.message.includes('actors_email_unique')) return true
		}
		cur = e.cause
	}
	return false
}

app.openapi(createActorRoute, async (c) => {
	const db = c.get('db')
	const body = c.req.valid('json')

	// Human users must provide email and password
	if (body.type === 'human') {
		if (!body.email) {
			return c.json(
				createApiError('BAD_REQUEST', 'Email is required for human accounts', [
					{ field: 'email', message: 'Required for human accounts' },
				]),
				400,
			)
		}
		if (!body.password) {
			return c.json(
				createApiError('BAD_REQUEST', 'Password is required for human accounts', [
					{ field: 'password', message: 'Required for human accounts' },
				]),
				400,
			)
		}
	}

	if (body.type === 'human' && body.workspace_id) {
		return c.json(
			createApiError('BAD_REQUEST', 'workspace_id is only accepted when creating an agent', [
				{ field: 'workspace_id', message: 'Not accepted for human accounts' },
			]),
			400,
		)
	}

	// Human signup stays open. Creating an agent is done by an authenticated
	// caller, and the new agent is born as a member of a workspace that caller
	// belongs to. This route is on the auth allowlist, so it authenticates the
	// agent branch itself and takes the workspace from the body only (never from
	// X-Workspace-Id): the id is trusted only after it is checked against the key.
	const clientSource = resolveClientSourceTag(c.req.header(CLIENT_SOURCE_HEADER))
	let creatorId: string | undefined
	let creatorType: string | undefined
	let memberWorkspaceId: string | undefined
	if (body.type === 'agent') {
		const refuse = (reason: string, distinctId = 'anonymous', actorType?: string) =>
			void capturePosthogEvent('agent_create_refused', distinctId, {
				reason,
				client_source: clientSource,
				creator_actor_type: actorType,
			})

		const resolved = await resolveBearerCaller(db, c.req.header('Authorization'))
		if (!resolved.ok) {
			refuse('no_key')
			return c.json(
				createApiError(
					'UNAUTHORIZED',
					resolved.reason === 'no_key'
						? 'Creating an agent requires an API key'
						: 'Invalid API key',
					undefined,
					"Send 'Authorization: Bearer ank_…' and the workspace_id the agent should join.",
				),
				401,
			)
		}
		const { actorId: callerId, actorType: callerType } = resolved.caller
		creatorId = callerId
		creatorType = callerType

		const ownWorkspace = body.auto_create_workspace === true
		// Same rule as POST /api/workspaces: only people create workspaces, and this
		// flag runs the same provisioning plus a welcome session.
		if (ownWorkspace && callerType === 'agent') {
			refuse('agent_auto_create_workspace', callerId, callerType)
			return c.json(
				createApiError('BAD_REQUEST', 'Agents cannot create workspaces', [
					{ field: 'auto_create_workspace', message: 'Not accepted from an agent caller' },
				]),
				400,
			)
		}
		if (body.workspace_id && ownWorkspace) {
			return c.json(
				createApiError(
					'BAD_REQUEST',
					'Send either workspace_id or auto_create_workspace, not both',
					[{ field: 'workspace_id', message: 'Conflicts with auto_create_workspace' }],
				),
				400,
			)
		}
		if (!body.workspace_id && !ownWorkspace) {
			refuse('missing_workspace', callerId, callerType)
			return c.json(
				createApiError('BAD_REQUEST', 'workspace_id is required to create an agent', [
					{ field: 'workspace_id', message: 'Required unless auto_create_workspace is true' },
				]),
				400,
			)
		}

		if (body.workspace_id) {
			// Same answer as add-member gives a non-member, so existence does not leak.
			const callerRole = await getWorkspaceRole(db, callerId, body.workspace_id)
			if (callerRole === null) {
				refuse('not_member', callerId, callerType)
				return c.json(createApiError('NOT_FOUND', 'Workspace not found'), 404)
			}
			// A viewer is read-only, and a new agent comes with its own key and the
			// member role, so a viewer must not mint one. The gate sits after the
			// membership check: a viewer already knows the workspace exists.
			if (callerRole === 'viewer') {
				refuse('viewer', callerId, callerType)
				return c.json(
					createApiError('FORBIDDEN', 'Viewers have read-only access to this workspace'),
					403,
				)
			}
			// tools and llm_config decide what runs in the agent's sessions and with
			// which credentials, so they are held to the same floor as PATCH: a human
			// admin or owner. Checked before any insert so a refusal writes nothing.
			if (
				(body.tools !== undefined || body.llm_config !== undefined) &&
				!(await isWorkspaceHumanAdminOrOwner(db, callerId, body.workspace_id))
			) {
				refuse('tools_not_admin', callerId, callerType)
				return c.json(
					createApiError(
						'FORBIDDEN',
						'Only workspace admins can set tools or llm_config on a new agent',
					),
					403,
				)
			}
			// A model the workspace cannot run is refused now, not ignored at launch.
			const modelRefusal = await checkAgentModelForWorkspace(db, {
				workspaceId: body.workspace_id,
				model: body.llm_config?.model,
				storedModel: undefined,
				hasAgentKey: Boolean(body.llm_config?.api_key),
			})
			if (modelRefusal) {
				return c.json(
					createApiError('BAD_REQUEST', modelRefusal, [
						{ field: 'llm_config.model', message: modelRefusal },
					]),
					400,
				)
			}
			memberWorkspaceId = body.workspace_id
		}
	}

	// Hash password if provided
	const passwordHash = body.password ? await hashPassword(body.password) : undefined

	// Agents get the Maskin MCP by default — caller-provided servers win on conflict.
	const tools =
		body.type === 'agent'
			? {
					mcpServers: {
						maskin: PLATFORM_MCP_PRESET,
						...(body.tools?.mcpServers ?? {}),
					},
				}
			: body.tools

	const insertActor = (writer: Database | Transaction) =>
		writer
			.insert(actors)
			.values({
				...(body.id && { id: body.id }),
				type: body.type,
				name: body.name,
				email: body.email,
				passwordHash,
				description: body.description,
				systemPrompt: body.system_prompt,
				tools,
				llmProvider: body.llm_provider,
				llmConfig: body.llm_config,
				createdBy: creatorId,
			})
			.onConflictDoNothing({ target: actors.id })
			.returning()

	// The key is shown once, in this response; only its hash is stored. Minted in the same
	// transaction as the actor so a signup never leaves an account that has no key.
	let key = ''
	const insertActorWithKey = async (tx: Transaction) => {
		const [inserted] = await insertActor(tx)
		if (!inserted) return undefined
		key = (await issueApiKey(tx, { actorId: inserted.id, kind: 'primary' })).key
		if (inserted.type === 'human') await createEmailOnPreferences(tx, inserted.id)
		return inserted
	}

	let actor: typeof actors.$inferSelect | undefined
	try {
		if (memberWorkspaceId && creatorId) {
			const workspaceId = memberWorkspaceId
			const callerId = creatorId
			// Actor row, membership row and the audit event commit together or not
			// at all, so a failure never leaves an agent outside the workspace.
			actor = await db.transaction(async (tx) => {
				const inserted = await insertActorWithKey(tx)
				if (!inserted) return undefined
				await tx
					.insert(workspaceMembers)
					.values({ workspaceId, actorId: inserted.id, role: 'member' })
				await recordEvent(tx, {
					workspaceId,
					actorId: callerId,
					action: 'created',
					entityType: 'workspace_member',
					entityId: inserted.id,
					data: { role: 'member', added_actor_id: inserted.id },
				})
				if (inserted.type === 'agent') {
					await addDefaultHeartbeat(tx, { workspaceId, actorId: inserted.id })
					// An iCloud default of Read reaches a new agent, and it must not arrive with a way to send.
					await assertIcloudSendRule(tx, workspaceId, [inserted.id])
				}
				return inserted
			})
			// A new person (or Customer Success) in a workspace with a support chat joins its copy.
			if (actor) await syncSupportChatMembersQuietly(db, memberWorkspaceId)
		} else {
			actor = await db.transaction((tx) => insertActorWithKey(tx))
		}
	} catch (err) {
		if (isEmailUniqueViolation(err)) {
			return c.json(
				createApiError('CONFLICT', 'Email already exists', [
					{ field: 'email', message: 'An account with this email already exists' },
				]),
				409,
			)
		}
		throw err
	}

	if (!actor) {
		if (body.id) {
			return c.json(createApiError('CONFLICT', 'An actor with this ID already exists'), 409)
		}
		return c.json(createApiError('INTERNAL_ERROR', 'Failed to create actor'), 500)
	}

	if (creatorId) {
		void capturePosthogEvent('agent_created', creatorId, {
			agent_id: actor.id,
			workspace_id: memberWorkspaceId,
			creator_actor_type: creatorType,
			source: creatorType === 'human' ? 'person' : 'agent',
			client_source: clientSource,
			membership_added: !!memberWorkspaceId,
		})
		if (memberWorkspaceId) {
			void capturePosthogEvent('agent_membership_added', creatorId, {
				agent_id: actor.id,
				workspace_id: memberWorkspaceId,
				role: 'member',
				creator_actor_type: creatorType,
			})
		}
	}

	// The new agent says hello to the person it was made for. Fire and forget,
	// after the commit: the service never throws, so creation is unaffected.
	if (body.type === 'agent' && creatorId && memberWorkspaceId && creatorType) {
		const sessionManager = c.get('sessionManager')
		void introduceAgentToRecipient({
			db,
			actor,
			workspaceId: memberWorkspaceId,
			creator: { id: creatorId, type: creatorType },
			claimedSessionId: c.get('maskinSessionId'),
			clientSource,
			hints: { firstSteps: body.first_steps, neededIntegrations: body.needed_integrations },
			// The agent looks around the workspace before suggesting first steps. Not in an
			// E2E stack, where every workspace lacks credentials and the session would only churn.
			scan:
				sessionManager && !shouldSkipOnboardingKickoff()
					? createIntroScanRunner({ db, sessionManager })
					: undefined,
		})
	}

	// Auto-create personal workspace (default true for humans, false for agents)
	const shouldCreateWorkspace = body.auto_create_workspace ?? body.type === 'human'
	let workspaceId: string | undefined = memberWorkspaceId
	let workspaceProvisioningFailed = false

	if (shouldCreateWorkspace) {
		// Same provisioning path as POST /api/workspaces and the dev bootstrap:
		// full default agent roster, skills, triggers, default loops, pinned chat
		// agent, and the Chief of Staff welcome session.
		//
		// Unlike POST /api/workspaces (which 500s naming the failed agent), signup
		// cannot fail the request: the actor row is already committed above and
		// unretryable — a second attempt with the same email 409s. So it returns
		// 201 with a usable api_key and reports the failure via
		// `workspace_provisioning_failed` instead of leaving the caller to infer
		// it from an absent `workspace_id`.
		let created: Awaited<ReturnType<typeof provisionWorkspace>> = null
		let atOwnershipCap = false
		try {
			created = await provisionWorkspace({
				db,
				agentStorage: c.get('agentStorage'),
				storageProvider: c.get('storageProvider'),
				sessionManager: c.get('sessionManager'),
				name: `${body.name}'s Workspace`,
				ownerActorId: actor.id,
				settings: { enabled_modules: ['work', 'crm', 'knowledge', 'decisions'] },
				// Only a client that shows the card step asks for it. Any other client (the iPhone
				// app before it has the card step): sign-up works exactly as before.
				awaitingCard: body.type === 'human' && body.card_step === true,
			})
			if (!created) {
				logger.error('signup workspace provisioning returned no workspace row', {
					actorId: actor.id,
				})
			}
		} catch (err) {
			// An actor at their ownership cap is not a provisioning failure — the
			// signup itself succeeded, and the response is shaped exactly like an
			// explicit `auto_create_workspace: false`.
			if (err instanceof OwnershipCapExceededError) {
				atOwnershipCap = true
				logger.warn('Skipping auto-workspace creation: actor at ownership cap', {
					actorId: actor.id,
					effectiveTier: err.effectiveTier,
					used: err.used,
					cap: err.cap,
				})
			} else if (err instanceof SeedAgentError) {
				// Log the seeded-agent detail when we have it, so this failure is as
				// diagnosable as the 500 the workspaces route returns for the same bug.
				logger.error('signup workspace provisioning failed — default agent seed failed', {
					actorId: actor.id,
					agentId: err.agentId,
					errorClass: err.errorClass,
					cause: err.cause instanceof Error ? err.cause.message : String(err.cause),
				})
			} else {
				logger.error('signup workspace provisioning failed', { actorId: actor.id, err })
			}
		}

		if (created) workspaceId = created.id
		else if (!atOwnershipCap) workspaceProvisioningFailed = true
	}

	// Baseline for the invite conversion metric: a human who signs up and lands
	// in their own workspace is a workspace_member_joined with from_invite:false.
	if (workspaceId && actor.type === 'human') {
		void capturePosthogEvent('workspace_member_joined', actor.id, {
			from_invite: false,
			workspace_id: workspaceId,
		})
	}

	// Allowlisted via actorWithKeySchema (see toActorWithKeyResponse) — never
	// spread the raw row here: it carries password_hash.
	return c.json(
		toActorWithKeyResponse(actor, key, {
			...(workspaceId && { workspace_id: workspaceId }),
			...(workspaceProvisioningFailed && { workspace_provisioning_failed: true as const }),
		}),
		201,
	)
})

// Pagination is opt-in: when `limit`/`offset` are absent, the endpoint returns
// every actor (preserving the historical frontend behaviour). When `limit`
// is present, the result is capped at min(limit, 100) and `X-Total-Count`
// surfaces the real total so MCP/widget callers can render an accurate
// `+N more` footer without changing the array body shape.
// Cap the `ids=` filter at 200 entries per request. Sized for the hero-card
// owner-resolution caller (one ID per object in a tool response) plus headroom.
const MAX_IDS_FILTER = 200
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseIdsParam(
	raw: string | undefined,
): { ok: true; ids: string[] | null } | { ok: false } {
	if (raw === undefined || raw === '') return { ok: true, ids: null }
	const seen = new Set<string>()
	for (const part of raw.split(',')) {
		const trimmed = part.trim()
		if (!trimmed) continue
		if (!UUID_RE.test(trimmed)) return { ok: false }
		seen.add(trimmed.toLowerCase())
		if (seen.size > MAX_IDS_FILTER) return { ok: false }
	}
	return { ok: true, ids: [...seen] }
}

const LIST_INCLUDE_VALUES = ['skills'] as const
const MAX_NAME_FILTER = 128
const MAX_NAME_PREFIX_FILTER = 64

function parseIncludeParam(raw: string | undefined): { skills: boolean } | null {
	const wanted = new Set<string>()
	for (const part of (raw ?? '').split(',')) {
		const trimmed = part.trim()
		if (!trimmed) continue
		if (!(LIST_INCLUDE_VALUES as readonly string[]).includes(trimmed)) return null
		wanted.add(trimmed)
	}
	return { skills: wanted.has('skills') }
}

/** Escape LIKE wildcards (percent, underscore) and the escape character itself. */
function escapeLike(value: string): string {
	return value.replace(/[%_\\]/g, '\\$&')
}

/**
 * Skill names for the given agents: valid skills of this workspace, sorted by
 * name, names only. One query for the whole page. Humans and agents with no
 * skills get no entry.
 */
async function loadSkillNames(
	db: Database,
	workspaceId: string,
	actorIds: string[],
): Promise<Map<string, string[]>> {
	const byActor = new Map<string, string[]>()
	if (actorIds.length === 0) return byActor
	const rows = await db
		.select({ actorId: agentSkills.actorId, name: workspaceSkills.name })
		.from(agentSkills)
		.innerJoin(workspaceSkills, eq(agentSkills.workspaceSkillId, workspaceSkills.id))
		.where(
			and(
				inArray(agentSkills.actorId, actorIds),
				eq(workspaceSkills.workspaceId, workspaceId),
				eq(workspaceSkills.isValid, true),
			),
		)
		.orderBy(asc(workspaceSkills.name))
	for (const r of rows) {
		const list = byActor.get(r.actorId)
		if (list) list.push(r.name)
		else byActor.set(r.actorId, [r.name])
	}
	return byActor
}

/** Adds a skills array to agent rows that have skills; a no-op unless asked for. */
async function withSkillNames<T extends { id: string; type: string }>(
	db: Database,
	workspaceId: string,
	rows: T[],
	wanted: boolean,
): Promise<Array<T & { skills?: string[] }>> {
	if (!wanted) return rows
	const skillsByActor = await loadSkillNames(
		db,
		workspaceId,
		rows.filter((r) => r.type === 'agent').map((r) => r.id),
	)
	return rows.map((r) => {
		const skills = skillsByActor.get(r.id)
		return skills ? { ...r, skills } : r
	})
}

const listActorsQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).optional(),
	offset: z.coerce.number().int().min(0).optional(),
	ids: z
		.string()
		.optional()
		.openapi({
			description: `Comma-separated list of actor UUIDs to filter by. Max ${MAX_IDS_FILTER} entries.`,
			example: '00000000-0000-0000-0000-000000000001,00000000-0000-0000-0000-000000000002',
		}),
	order: z.enum(['asc', 'desc']).optional(),
	include: z
		.string()
		.optional()
		.openapi({
			description: `Comma-separated extras for a workspace-scoped list. Allowed: ${LIST_INCLUDE_VALUES.join(', ')}. Requires X-Workspace-Id.`,
			example: 'skills',
		}),
	name: z.string().min(1).max(MAX_NAME_FILTER).optional().openapi({
		description:
			'Exact actor name, case-insensitive. Requires X-Workspace-Id. Not combinable with name_prefix.',
	}),
	name_prefix: z.string().min(1).max(MAX_NAME_PREFIX_FILTER).optional().openapi({
		description:
			'Actor name prefix, case-insensitive. Requires X-Workspace-Id. Not combinable with name.',
	}),
	// Snapshot-consistent cursor pagination — mirrors `objectQuerySchema`.
	// Only the workspace-scoped branch honours these; the cross-workspace
	// branch uses a two-phase distinct query on `(name, id)` that is
	// intentionally out of scope for keyset pagination.
	snapshot_at: z.string().datetime().optional(),
	cursor_created_at: z.string().datetime().optional(),
	cursor_id: z.string().uuid().optional(),
})

// GET / - List actors
const listActorsRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['Actors'],
	summary: 'List actors',
	request: {
		headers: z.object({
			'x-workspace-id': z.string().uuid().optional(),
		}),
		query: listActorsQuerySchema,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.array(actorListItemSchema) } },
			description: 'List of actors',
			headers: z.object({
				'x-total-count': z
					.string()
					.describe('Total actor count for the scope, ignoring limit/offset'),
			}),
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
	},
})

app.openapi(listActorsRoute, (async (c) => {
	const db = c.get('db')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')
	const { limit, offset, ids: idsParam } = query

	const include = parseIncludeParam(query.include)
	if (!include) {
		return c.json(
			createApiError('BAD_REQUEST', `include must be one of: ${LIST_INCLUDE_VALUES.join(', ')}`),
			400,
		)
	}
	if (query.name !== undefined && query.name_prefix !== undefined) {
		return c.json(createApiError('BAD_REQUEST', 'Pass name or name_prefix, not both'), 400)
	}
	const wantsDirectoryParams =
		include.skills || query.name !== undefined || query.name_prefix !== undefined
	if (wantsDirectoryParams && !workspaceId) {
		return c.json(
			createApiError('BAD_REQUEST', 'include, name and name_prefix need the X-Workspace-Id header'),
			400,
		)
	}

	const parsed = parseIdsParam(idsParam)
	if (!parsed.ok) {
		return c.json(
			createApiError('BAD_REQUEST', `ids must be comma-separated UUIDs (max ${MAX_IDS_FILTER})`),
			400,
		)
	}
	const idsFilter = parsed.ids

	if (idsFilter !== null && idsFilter.length === 0) {
		c.header('X-Total-Count', '0')
		return c.json([] as z.infer<typeof actorListItemSchema>[])
	}

	if (workspaceId) {
		// Workspace-scoped listing
		const idsCondition = idsFilter ? [inArray(actors.id, idsFilter)] : []
		const cursorConditions = buildCreatedAtCursorConditions(
			{ createdAt: actors.createdAt, id: actors.id },
			query,
		)
		// The name filter goes into both the page query and the total query, so
		// X-Total-Count is the filtered total.
		const nameConditions =
			query.name !== undefined
				? [sql`lower(${actors.name}) = lower(${query.name})`]
				: query.name_prefix !== undefined
					? [
							sql`lower(${actors.name}) LIKE lower(${`${escapeLike(query.name_prefix)}%`}) ESCAPE '\\'`,
						]
					: []
		const wsWhereParts = [
			eq(workspaceMembers.workspaceId, workspaceId),
			...idsCondition,
			...nameConditions,
			...cursorConditions,
		]
		const wsWhere = wsWhereParts.length > 1 ? and(...wsWhereParts) : wsWhereParts[0]

		if (limit === undefined) {
			const members = await db
				.select({
					id: actors.id,
					type: actors.type,
					name: actors.name,
					email: actors.email,
					description: actors.description,
					isSystem: actors.isSystem,
					agentState: actors.agentState,
					createdAt: actors.createdAt,
					role: workspaceMembers.role,
					voice_enabled: sql<boolean>`COALESCE((${actors.metadata}->>'voice_enabled')::boolean, false)`,
					avatar_url: actorAvatarUrlSql,
					tags: actorTagsSql,
					starter_prompts: actorStarterPromptsSql,
					initials: actorInitialsSql,
				})
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(wsWhere)

			c.header('X-Total-Count', String(members.length))
			return c.json(
				serializeArray(await withSkillNames(db, workspaceId, members, include.skills)) as z.infer<
					typeof actorListItemSchema
				>[],
			)
		}

		// Under the cursor path the sort switches to (createdAt, id) so the
		// keyset seek predicate agrees with the walk direction. Flag-off
		// callers preserve the historical (name, id) sort.
		const cursorOn = Boolean(query.snapshot_at)
		const orderBy = cursorOn
			? query.order === 'asc'
				? [asc(msCreatedAt(actors.createdAt)), asc(actors.id)]
				: [desc(msCreatedAt(actors.createdAt)), asc(actors.id)]
			: [asc(actors.name), asc(actors.id)]

		// X-Total-Count reflects the workspace's total under the snapshot upper
		// bound so a caller walking pages sees a stable count. The keyset seek
		// is intentionally left out — the header should not shrink as the
		// cursor advances.
		const totalWhereParts = [
			eq(workspaceMembers.workspaceId, workspaceId),
			...idsCondition,
			...nameConditions,
			...(query.snapshot_at
				? buildCreatedAtCursorConditions(
						{ createdAt: actors.createdAt, id: actors.id },
						{ snapshot_at: query.snapshot_at },
					)
				: []),
		]
		const totalWhere = totalWhereParts.length > 1 ? and(...totalWhereParts) : totalWhereParts[0]

		const skipOffset = useKeysetSeek(query)
		const [members, totalRow] = await Promise.all([
			db
				.select({
					id: actors.id,
					type: actors.type,
					name: actors.name,
					email: actors.email,
					description: actors.description,
					isSystem: actors.isSystem,
					agentState: actors.agentState,
					createdAt: actors.createdAt,
					role: workspaceMembers.role,
					voice_enabled: sql<boolean>`COALESCE((${actors.metadata}->>'voice_enabled')::boolean, false)`,
					avatar_url: actorAvatarUrlSql,
					tags: actorTagsSql,
					starter_prompts: actorStarterPromptsSql,
					initials: actorInitialsSql,
				})
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(wsWhere)
				.orderBy(...orderBy)
				.limit(limit)
				.offset(skipOffset ? 0 : (offset ?? 0)),
			db
				.select({ value: count() })
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(totalWhere),
		])

		c.header('X-Total-Count', String(totalRow[0]?.value ?? 0))
		return c.json(
			serializeArray(await withSkillNames(db, workspaceId, members, include.skills)) as z.infer<
				typeof actorListItemSchema
			>[],
		)
	}

	// List actors across all workspaces the authenticated actor belongs to
	const actorId = c.get('actorId')

	const myWorkspaces = await db
		.select({ workspaceId: workspaceMembers.workspaceId })
		.from(workspaceMembers)
		.where(eq(workspaceMembers.actorId, actorId))

	const workspaceIds = myWorkspaces.map((w) => w.workspaceId)
	if (workspaceIds.length === 0) {
		c.header('X-Total-Count', '0')
		return c.json([] as z.infer<typeof actorListItemSchema>[])
	}

	const baseQuery = () =>
		db
			.select({
				id: actors.id,
				type: actors.type,
				name: actors.name,
				email: actors.email,
				description: actors.description,
				isSystem: actors.isSystem,
				agentState: actors.agentState,
				createdAt: actors.createdAt,
				workspaceId: workspaces.id,
				workspaceName: workspaces.name,
				role: workspaceMembers.role,
				voice_enabled: sql<boolean>`COALESCE((${actors.metadata}->>'voice_enabled')::boolean, false)`,
			})
			.from(workspaceMembers)
			.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
			.innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))

	const crossWhere = idsFilter
		? and(inArray(workspaceMembers.workspaceId, workspaceIds), inArray(actors.id, idsFilter))
		: inArray(workspaceMembers.workspaceId, workspaceIds)

	if (limit === undefined) {
		const rows = await baseQuery()
			.where(crossWhere)
			.orderBy(asc(actors.name), asc(actors.id), asc(workspaces.name), asc(workspaces.id))
		const grouped = groupActorMemberships(rows)
		c.header('X-Total-Count', String(grouped.length))
		return c.json(serializeArray(grouped) as z.infer<typeof actorListItemSchema>[])
	}

	// Two phases: (1) count + pick paginated set of distinct actor IDs ordered
	// by name, then (2) fetch all membership rows for that set and group in
	// JS. This keeps a hard cap on rows transferred even when an actor sits in
	// many workspaces, and keeps `X-Total-Count` exact regardless of fan-out.
	const [totalRow, pageActorRows] = await Promise.all([
		db
			.select({ value: countDistinct(actors.id) })
			.from(workspaceMembers)
			.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
			.where(crossWhere),
		db
			.selectDistinct({ id: actors.id, name: actors.name })
			.from(workspaceMembers)
			.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
			.where(crossWhere)
			.orderBy(asc(actors.name), asc(actors.id))
			.limit(limit)
			.offset(offset ?? 0),
	])

	const pageActorIds = pageActorRows.map((r) => r.id)
	if (pageActorIds.length === 0) {
		c.header('X-Total-Count', String(totalRow[0]?.value ?? 0))
		return c.json([] as z.infer<typeof actorListItemSchema>[])
	}

	const rows = await baseQuery()
		.where(
			and(inArray(workspaceMembers.workspaceId, workspaceIds), inArray(actors.id, pageActorIds)),
		)
		.orderBy(asc(actors.name), asc(actors.id), asc(workspaces.name), asc(workspaces.id))

	c.header('X-Total-Count', String(totalRow[0]?.value ?? 0))
	return c.json(
		serializeArray(groupActorMemberships(rows)) as z.infer<typeof actorListItemSchema>[],
	)
}) as RouteHandler<typeof listActorsRoute, Env>)

interface ActorMembershipRow {
	id: string
	type: string
	name: string
	email: string | null
	description: string | null
	isSystem: boolean
	agentState: AgentState
	createdAt: Date | null
	workspaceId: string
	workspaceName: string
	role: string
	voice_enabled: boolean
}

function groupActorMemberships(rows: ActorMembershipRow[]): Array<{
	id: string
	type: string
	name: string
	email: string | null
	description: string | null
	isSystem: boolean
	agentState: AgentState
	createdAt: Date | null
	voice_enabled: boolean
	workspaces: { id: string; name: string; role: string }[]
}> {
	const byActor = new Map<
		string,
		{
			id: string
			type: string
			name: string
			email: string | null
			description: string | null
			isSystem: boolean
			agentState: AgentState
			createdAt: Date | null
			voice_enabled: boolean
			workspaces: { id: string; name: string; role: string }[]
		}
	>()
	for (const r of rows) {
		const membership = { id: r.workspaceId, name: r.workspaceName, role: r.role }
		const existing = byActor.get(r.id)
		if (existing) {
			existing.workspaces.push(membership)
		} else {
			byActor.set(r.id, {
				id: r.id,
				type: r.type,
				name: r.name,
				email: r.email,
				description: r.description,
				isSystem: r.isSystem,
				agentState: r.agentState,
				createdAt: r.createdAt,
				voice_enabled: r.voice_enabled,
				workspaces: [membership],
			})
		}
	}
	return [...byActor.values()]
}

// GET /:id - Get actor by ID
const getActorRoute = createRoute({
	method: 'get',
	path: '/{id}',
	tags: ['Actors'],
	summary: 'Get actor by ID',
	request: {
		params: idParamSchema,
		headers: z.object({
			'x-workspace-id': z
				.string()
				.uuid()
				.optional()
				.describe("When provided, the response includes the actor's `role` in this workspace."),
		}),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: actorResponseSchema } },
			description: 'Actor found',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found',
		},
	},
})

app.openapi(getActorRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	if (!(await actorsShareWorkspace(db, actorId, id, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', `Actor not found: ${id}`), 404)
	}

	const [[actor], skills, [membership]] = await Promise.all([
		db
			.select({
				id: actors.id,
				type: actors.type,
				name: actors.name,
				email: actors.email,
				description: actors.description,
				system_prompt: actors.systemPrompt,
				tools: actors.tools,
				memory: actors.memory,
				llm_provider: actors.llmProvider,
				llm_config: actors.llmConfig,
				isSystem: actors.isSystem,
				agentState: actors.agentState,
				agentStateUpdatedAt: actors.agentStateUpdatedAt,
				createdAt: actors.createdAt,
				updatedAt: actors.updatedAt,
				installedLoopId: sql<string | null>`${actors.metadata}->>'installed_loop_id'`,
				voice_enabled: sql<boolean>`COALESCE((${actors.metadata}->>'voice_enabled')::boolean, false)`,
				avatar_url: actorAvatarUrlSql,
				tags: actorTagsSql,
				starter_prompts: actorStarterPromptsSql,
				initials: actorInitialsSql,
				edit_locked: actorEditLockedSql,
			})
			.from(actors)
			.where(eq(actors.id, id))
			.limit(1),
		db
			.select({ id: workspaceSkills.id, name: workspaceSkills.name })
			.from(agentSkills)
			.innerJoin(workspaceSkills, eq(agentSkills.workspaceSkillId, workspaceSkills.id))
			.where(eq(agentSkills.actorId, id)),
		workspaceId
			? db
					.select({ role: workspaceMembers.role })
					.from(workspaceMembers)
					.where(
						and(eq(workspaceMembers.actorId, id), eq(workspaceMembers.workspaceId, workspaceId)),
					)
					.limit(1)
			: Promise.resolve([]),
	])

	if (!actor) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	const role = workspaceId ? (membership?.role ?? null) : undefined
	const tools = await redactActorToolsForCaller(db, c.get('actorId'), id, actor.tools)
	return c.json(
		serialize({
			...actor,
			tools,
			llm_config: maskLlmConfigSecrets(actor.llm_config),
			skills,
			role,
		}) as z.infer<typeof actorResponseSchema>,
	)
}) as RouteHandler<typeof getActorRoute, Env>)

// GET /:id/access - What this actor can use: integrations and saved credentials
//
// The same description the launch prompt is built from, so the agent page, get_actor and a
// running session never disagree. Read-only; changes go through the integration grants routes.
const actorAccessRoute = createRoute({
	method: 'get',
	path: '/{id}/access',
	tags: ['Actors'],
	summary: 'What an actor can use: integrations (level, server attached) and saved credentials',
	request: {
		params: idParamSchema,
		headers: z.object({ 'x-workspace-id': z.string().uuid() }),
	},
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						integrations: z.array(
							z.object({
								integration_id: z.string().uuid(),
								provider: z.string(),
								name: z.string(),
								access: z.enum(['none', 'read', 'draft', 'read_write']),
								source: z.enum(['grant', 'default']),
								default_access: z.enum(['read', 'draft', 'read_write', 'none']),
								server_attached: z.boolean(),
								created_by: z.string().uuid(),
								// The named groups of actions this integration has, each with the agent's level
								// for it. Empty when the integration has none.
								groups: z.array(
									z.object({
										key: z.string(),
										label: z.string(),
										draft: z.boolean(),
										level: z.enum(['none', 'read', 'draft', 'read_write']),
										source: z.enum(['group', 'integration']),
									}),
								),
							}),
						),
						credentials: z.array(
							z.object({
								integration_id: z.string().uuid(),
								name: z.string(),
								kind: z.enum(['api_key', 'login']),
								has_access: z.boolean(),
								default_access: z.enum(['read', 'none']),
								scope: z.enum(['always', 'this_chat']).nullable(),
								chat_count: z.number().int(),
								created_by: z.string().uuid(),
							}),
						),
					}),
				},
			},
			description: 'Access by integration and credential',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found',
		},
	},
})

app.openapi(actorAccessRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	if (!(await actorsShareWorkspace(db, callerId, id, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}
	const view = await describeAgentAccess(db, workspaceId, id)
	// True when the agent may send from its own address but has no mailbox, so the page can say so
	// before an approved email fails to send. Only the answer is exposed, not the address.
	const [target] = await db
		.select({ type: actors.type })
		.from(actors)
		.where(eq(actors.id, id))
		.limit(1)
	const mailboxMissing =
		target?.type === 'agent' && (await agentLacksMailbox(db, { workspaceId, actorId: id }))
	return c.json({ ...view, mailbox_missing: mailboxMissing }, 200)
}) as RouteHandler<typeof actorAccessRoute, Env>)

// GET /:id/objects - Objects an actor created, changed or drives (agent page, Objects tab)
const actorObjectsQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(25),
	offset: z.coerce.number().int().min(0).default(0),
})

const actorObjectsRoute = createRoute({
	method: 'get',
	path: '/{id}/objects',
	tags: ['Actors'],
	summary: 'Objects an actor has created, changed or drives in the workspace, newest first',
	request: {
		params: idParamSchema,
		query: actorObjectsQuerySchema,
		headers: z.object({ 'x-workspace-id': z.string().uuid() }),
	},
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						items: z.array(
							z.object({
								id: z.string().uuid(),
								type: z.string(),
								title: z.string().nullable(),
								status: z.string(),
								updatedAt: z.string().nullable(),
							}),
						),
						hasMore: z.boolean(),
					}),
				},
			},
			description: 'One page of objects',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found in this workspace',
		},
	},
})

app.openapi(actorObjectsRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { limit, offset } = c.req.valid('query')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	if (!(await actorsShareWorkspace(db, callerId, id, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}
	const page = await listAgentObjects(db, { workspaceId, actorId: id, limit, offset })
	return c.json({ items: serializeArray(page.items), hasMore: page.hasMore }, 200)
}) as RouteHandler<typeof actorObjectsRoute, Env>)

// GET /:id/working-now - The one-line "working now" for an agent, from its live session
const actorWorkingNowRoute = createRoute({
	method: 'get',
	path: '/{id}/working-now',
	tags: ['Actors'],
	summary: 'What an agent is doing right now, or null when it is not working',
	request: {
		params: idParamSchema,
		headers: z.object({ 'x-workspace-id': z.string().uuid() }),
	},
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						workingNow: z
							.object({
								sessionId: z.string().uuid(),
								doing: z.string(),
								startedAt: z.string(),
								conversationId: z.string().uuid().nullable(),
							})
							.nullable(),
					}),
				},
			},
			description: 'The live line, or null',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found in this workspace',
		},
	},
})

app.openapi(actorWorkingNowRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	if (!(await actorsShareWorkspace(db, callerId, id, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}
	const workingNow = await loadAgentWorkingNow(db, { workspaceId, actorId: id, nowMs: Date.now() })
	return c.json({ workingNow: workingNow ? serialize(workingNow) : null }, 200)
}) as RouteHandler<typeof actorWorkingNowRoute, Env>)

// PATCH /:id - Update actor
const updateActorRoute = createRoute({
	method: 'patch',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['Actors'],
	summary: 'Update actor',
	request: {
		params: idParamSchema,
		headers: z.object({
			'x-workspace-id': z.string().uuid().optional(),
		}),
		body: {
			content: {
				'application/json': {
					schema: updateActorSchema,
				},
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: actorResponseSchema } },
			description: 'Actor updated',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Masked tool config value with no stored value to keep',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Caller may not update this actor',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found',
		},
		422: {
			content: { 'application/json': { schema: errorSchema } },
			description:
				'SYSTEM_PROMPT_WOULD_EMPTY: the body would replace a saved system prompt with an empty one; nothing was changed',
		},
	},
})

export interface ActorUpdateContext {
	/** The caller. For an approval, the person who tapped Approve. */
	actorId: string
	actorType: string | undefined
	workspaceRole: string | undefined
	id: string
	workspaceId: string | undefined
	body: z.infer<typeof updateActorSchema>
	/** True when a person's approval is applying a stored proposal: it must not void itself. */
	approval?: boolean
}

/**
 * The whole of PATCH /api/actors/:id, authorisation included, as a function. The route calls it for
 * the caller; an approval calls it for the approver with the stored proposal as the body, so the
 * same per-field checks run for the person who approves (only an admin may change tools,
 * llm_config, envFrom, a mailbox and so on) and a plain member's tap cannot let one through.
 */
export async function applyActorUpdate(
	db: Database,
	ctx: ActorUpdateContext,
): Promise<ApplyResult> {
	const { actorId, id, workspaceId, body } = ctx
	const reply = (payload: unknown, status = 200): ApplyResult => ({ status, body: payload })
	let lockChangedTo: boolean | null = null
	let proposeInstead = false

	const [existing] = await db
		.select({
			type: actors.type,
			tools: actors.tools,
			llmProvider: actors.llmProvider,
			llmConfig: actors.llmConfig,
			metadata: actors.metadata,
			systemPrompt: actors.systemPrompt,
		})
		.from(actors)
		.where(eq(actors.id, id))
		.limit(1)

	if (!existing) {
		return reply(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	if (existing.type === 'agent' && !(await actorsShareWorkspace(db, actorId, id, workspaceId))) {
		return reply(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	if (existing.type === 'human' && id !== actorId) {
		if (!workspaceId) {
			return reply(createApiError('FORBIDDEN', 'Workspace context is required'), 403)
		}

		const [callerMembership] = await db
			.select({ role: workspaceMembers.role })
			.from(workspaceMembers)
			.where(
				and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.actorId, actorId)),
			)
			.limit(1)

		if (!callerMembership || !['owner', 'admin'].includes(callerMembership.role)) {
			return reply(createApiError('FORBIDDEN', 'Only workspace admins can update humans'), 403)
		}

		if (!(await isWorkspaceMember(db, id, workspaceId))) {
			return reply(createApiError('NOT_FOUND', 'Actor not found'), 404)
		}
	}

	// A saved system prompt is never replaced by an empty one. Refused, not skipped, so the caller
	// sees why nothing changed.
	if (body.system_prompt !== undefined) {
		const promptGuard = guardSystemPromptWrite(existing.systemPrompt, body.system_prompt, {
			writePath: 'patch_actor',
			writerActorId: actorId,
			actorId: id,
			workspaceId: workspaceId ?? '',
		})
		if (!promptGuard.ok) {
			return reply(
				createApiError(
					'SYSTEM_PROMPT_WOULD_EMPTY',
					'This would replace the saved system prompt with an empty one. Send the new prompt text, or leave system_prompt out to keep the current one.',
					[
						{
							field: 'system_prompt',
							message: `Would empty a saved prompt of ${promptGuard.previousLength} characters`,
						},
					],
				),
				422,
			)
		}
	}

	// tools and llm_config decide what runs in the agent's sessions and with
	// which credentials, so changing another actor's needs owner/admin.
	// Prompt, description, name and memory stay open to workspace members.
	if (
		(body.tools !== undefined || body.llm_config !== undefined) &&
		id !== actorId &&
		!(await isAdminOfSharedWorkspace(db, actorId, id, workspaceId))
	) {
		return reply(
			createApiError(
				'FORBIDDEN',
				"Only workspace admins can change another actor's tools or llm_config",
			),
			403,
		)
	}

	// Starter prompts land in a person's message box, so changing another actor's needs owner/admin,
	// the same floor as its tools. An agent may still set its own.
	if (
		body.starter_prompts !== undefined &&
		id !== actorId &&
		!(await isAdminOfSharedWorkspace(db, actorId, id, workspaceId))
	) {
		return reply(
			createApiError(
				'FORBIDDEN',
				"Only workspace admins can change another actor's starter prompts",
			),
			403,
		)
	}

	// Initials are the letters on an agent's avatar, shown to everyone, so changing another actor's
	// needs owner/admin, the same floor as its starter prompts. An agent may still set its own.
	if (
		body.initials !== undefined &&
		id !== actorId &&
		!(await isAdminOfSharedWorkspace(db, actorId, id, workspaceId))
	) {
		return reply(
			createApiError('FORBIDDEN', "Only workspace admins can change another actor's initials"),
			403,
		)
	}

	// envFrom names which API-service variables get copied into the agent's
	// sessions, so only a human admin or owner may change it, even on the actor's
	// own record. Sending the stored list back unchanged stays open.
	if (
		body.tools !== undefined &&
		!sameEnvFrom(body.tools.envFrom, (existing.tools as { envFrom?: unknown } | null)?.envFrom) &&
		!(await isAdminOfSharedWorkspace(db, actorId, id, workspaceId, { humanOnly: true }))
	) {
		return reply(
			createApiError('FORBIDDEN', 'Only a human workspace admin can change tools.envFrom'),
			403,
		)
	}

	// The mailbox is the sender address of every email the agent sends, so an agent must not be
	// able to set its own or another's: only a human admin or owner, on an agent, and never an
	// address another actor already holds.
	let mailbox: string | null | undefined
	if (body.mailbox !== undefined) {
		if (existing.type !== 'agent') {
			return reply(createApiError('BAD_REQUEST', 'Only an agent has a mailbox'), 400)
		}
		if (!(await isAdminOfSharedWorkspace(db, actorId, id, workspaceId, { humanOnly: true }))) {
			return reply(
				createApiError('FORBIDDEN', 'Only a human workspace admin can set an agent mailbox'),
				403,
			)
		}
		if (body.mailbox === null) {
			mailbox = null
		} else {
			mailbox = normalizeMailbox(body.mailbox)
			if (!mailbox) {
				return reply(
					createApiError('BAD_REQUEST', 'The mailbox must be one plain email address', [
						{ field: 'mailbox', message: 'Use an address like name@example.com' },
					]),
					400,
				)
			}
			if (await mailboxTakenBy(db, mailbox, id)) {
				return reply(
					createApiError('CONFLICT', 'Another agent already uses that mailbox', [
						{ field: 'mailbox', message: 'Already in use' },
					]),
					409,
				)
			}
		}
	}

	// A default workspace is a personal preference: only the actor itself may set
	// it, and only to a workspace it belongs to (null clears it).
	if (body.default_workspace_id !== undefined) {
		if (id !== actorId) {
			return reply(
				createApiError('FORBIDDEN', 'Only an actor can change its own default workspace'),
				403,
			)
		}
		if (
			body.default_workspace_id !== null &&
			!(await isWorkspaceMember(db, id, body.default_workspace_id))
		) {
			return reply(
				createApiError('BAD_REQUEST', 'You are not a member of that workspace', [
					{ field: 'default_workspace_id', message: 'Not a member of this workspace' },
				]),
				400,
			)
		}
	}

	// A viewer is read-only, but the default workspace is the caller's own preference
	// (the settings toggle), not workspace data, so a body of only that key stays open.
	if (Object.keys(body).some((key) => key !== 'default_workspace_id')) {
		await assertActorWriterAccess(db, actorId, id, workspaceId, ctx.workspaceRole)
	}

	// The lock. Only an agent can be locked. An agent that would change the lock is refused here,
	// on a locked or an unlocked agent, and any other agent change on a locked agent is refused.
	if (existing.type === 'agent') {
		const guard = await guardEdit(db, {
			kind: 'agent',
			id,
			caller: { actorId, actorType: ctx.actorType, workspaceId },
			operation: 'update',
			payload: body,
			entity: { workspaceId: null, metadata: existing.metadata },
			deferProposal: true,
		})
		if (guard.refusal) return reply(guard.refusal.body, guard.refusal.status)
		lockChangedTo = guard.lockChangedTo
		proposeInstead = guard.propose === true
	} else if (body.edit_locked !== undefined) {
		return reply(createApiError('BAD_REQUEST', 'Only an agent can be locked'), 400)
	}
	if (body.edit_locked !== undefined && !workspaceId) {
		return reply(createApiError('BAD_REQUEST', 'Lock needs the X-Workspace-Id header'), 400)
	}

	// Tags group agents, for example by team. Only agents carry them. They live on the actor's
	// metadata, the same place a flow keeps its tags, and the whole list is replaced.
	let tags: string[] | undefined
	if (body.tags !== undefined) {
		if (existing.type !== 'agent') {
			return reply(createApiError('BAD_REQUEST', 'Only an agent carries tags'), 400)
		}
		if (!workspaceId) {
			return reply(createApiError('BAD_REQUEST', 'Tags need the X-Workspace-Id header'), 400)
		}
		tags = normalizeTags(body.tags)
	}

	// Starter prompts are one-tap openers an agent offers in a new chat. Only agents carry them.
	// Same home as the tags (the actor's metadata), and the whole list is replaced.
	let starterPrompts: string[] | undefined
	if (body.starter_prompts !== undefined) {
		if (existing.type !== 'agent') {
			return reply(createApiError('BAD_REQUEST', 'Only an agent carries starter prompts'), 400)
		}
		// No workspace header is fine: the write is the agent's own metadata, like the mailbox. Only
		// the audit event below is per workspace, so it is recorded when the header is there.
		starterPrompts = normalizeStarterPrompts(body.starter_prompts)
	}

	// Initials are the letters on an agent's avatar. Only agents carry them. They live on the actor's
	// metadata; an empty value clears them, which removes the key so the automatic letters come back.
	let initials: string | null | undefined
	if (body.initials !== undefined) {
		if (existing.type !== 'agent') {
			return reply(createApiError('BAD_REQUEST', 'Only an agent carries initials'), 400)
		}
		initials = body.initials === null ? null : normalizeActorInitials(body.initials)
		if (body.initials !== null && body.initials.trim() !== '' && initials === null) {
			return reply(
				createApiError('BAD_REQUEST', 'Initials must be 1 to 3 letters or digits', [
					{ field: 'initials', message: 'Use 1 to 3 letters or digits' },
				]),
				400,
			)
		}
	}

	// A config read back masked must not overwrite the stored secrets with the mask.
	let tools = body.tools
	if (tools !== undefined) {
		const restored = restoreMaskedToolValues(tools, existing.tools)
		if (restored.unresolved.length > 0) {
			return reply(
				createApiError(
					'BAD_REQUEST',
					'Masked tool config values have no stored value to keep; send the real value or leave the entry unchanged',
					restored.unresolved.map((field) => ({
						field: `tools.mcpServers.${field}`,
						message: 'Masked value cannot be saved',
					})),
				),
				400,
			)
		}
		tools = restored.tools as typeof tools
		// An agent that holds iCloud Read cannot be given a tool server of its own to send through.
		await assertIcloudSendRuleForTools(db, id, tools)
	}

	// Same for llm_config: its api key is read back masked. The stored key belongs
	// to the stored provider, so it is only restored while the provider is unchanged;
	// otherwise it would be sent to the wrong vendor.
	let llmConfig = body.llm_config
	if (llmConfig !== undefined) {
		const providerChanged =
			body.llm_provider !== undefined && body.llm_provider !== existing.llmProvider
		const restored = restoreMaskedLlmConfig(llmConfig, providerChanged ? null : existing.llmConfig)
		if (restored.unresolved.length > 0) {
			return reply(
				createApiError(
					'BAD_REQUEST',
					providerChanged
						? 'The llm_provider is changing, so the stored api key cannot be kept; send a new api key for the new provider'
						: 'Masked llm_config values have no stored value to keep; send the real value or leave the entry unchanged',
					restored.unresolved.map((field) => ({
						field,
						message: 'Masked value cannot be saved',
					})),
				),
				400,
			)
		}
		llmConfig = restored.llmConfig as typeof llmConfig
	}

	// A model the agent's workspace cannot run is refused here rather than saved
	// and then ignored when a session starts. Only a changed model is checked.
	if (llmConfig !== undefined) {
		const refusal = await checkAgentModelForWorkspace(db, {
			workspaceId,
			model: llmConfig?.model,
			storedModel: (existing.llmConfig as { model?: unknown } | null)?.model,
			hasAgentKey: Boolean(llmConfig?.api_key),
		})
		if (refusal) {
			return reply(
				createApiError('BAD_REQUEST', refusal, [{ field: 'llm_config.model', message: refusal }]),
				400,
			)
		}
	}

	// A locked agent and an agent caller: everything above passed, so keep the change as a pending
	// change a person can approve instead of writing it.
	if (proposeInstead) {
		const refusal = await proposeChange(db, {
			kind: 'agent',
			id,
			workspaceId,
			proposedBy: actorId,
			operation: 'update',
			payload: body,
		})
		return reply(refusal.body, refusal.status)
	}

	const clearedMetadataKeys = [
		...(mailbox === null ? ['mailbox'] : []),
		...(initials === null ? ['initials'] : []),
	]

	const [updated] = await db
		.update(actors)
		.set({
			...(body.name && { name: body.name }),
			...(body.email && { email: body.email }),
			...(body.description !== undefined && { description: body.description }),
			...(body.system_prompt !== undefined && { systemPrompt: body.system_prompt }),
			...(tools !== undefined && { tools }),
			...(body.memory !== undefined && { memory: body.memory }),
			...(body.llm_provider !== undefined && { llmProvider: body.llm_provider }),
			...(llmConfig !== undefined && { llmConfig }),
			...(body.default_workspace_id !== undefined && {
				defaultWorkspaceId: body.default_workspace_id,
			}),
			...((mailbox !== undefined ||
				tags !== undefined ||
				starterPrompts !== undefined ||
				initials !== undefined ||
				body.edit_locked !== undefined) && {
				// One metadata write for every key, so sending a mailbox, tags, starters and initials together keeps all.
				// Clearing a key removes it: the merge below can not remove one, so it is taken out first.
				metadata: sql`${clearedMetadataKeys.reduce((metadata, key) => sql`${metadata} - ${sql.raw(`'${key}'`)}`, sql`coalesce(${actors.metadata}, '{}'::jsonb)`)} || ${JSON.stringify(
					{
						...(mailbox ? { mailbox } : {}),
						...(tags !== undefined ? { tags } : {}),
						...(starterPrompts !== undefined ? { starter_prompts: starterPrompts } : {}),
						...(initials ? { initials } : {}),
						...(body.edit_locked !== undefined ? { edit_locked: body.edit_locked } : {}),
					},
				)}::jsonb`,
			}),
			updatedAt: new Date(),
		})
		.where(eq(actors.id, id))
		.returning({
			id: actors.id,
			type: actors.type,
			name: actors.name,
			email: actors.email,
			description: actors.description,
			system_prompt: actors.systemPrompt,
			tools: actors.tools,
			memory: actors.memory,
			llm_provider: actors.llmProvider,
			llm_config: actors.llmConfig,
			isSystem: actors.isSystem,
			agentState: actors.agentState,
			agentStateUpdatedAt: actors.agentStateUpdatedAt,
			createdAt: actors.createdAt,
			updatedAt: actors.updatedAt,
			voice_enabled: sql<boolean>`COALESCE((${actors.metadata}->>'voice_enabled')::boolean, false)`,
			avatar_url: actorAvatarUrlSql,
			tags: actorTagsSql,
			starter_prompts: actorStarterPromptsSql,
			initials: actorInitialsSql,
			edit_locked: actorEditLockedSql,
			default_workspace_id: actors.defaultWorkspaceId,
		})

	if (!updated) {
		return reply(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	// A person's own write that makes a waiting proposal stale (the lock turned off, or a field it
	// changes edited) voids it. The write an approval makes is not that.
	if (!ctx.approval) {
		await voidPendingIfStale(db, {
			kind: 'agent',
			id,
			actorId,
			writtenFields: Object.keys(body).filter(
				(key) => body[key as keyof typeof body] !== undefined,
			),
			lockTurnedOff: lockChangedTo === false,
		})
	}

	if (tags !== undefined && workspaceId) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'actor_tags_updated',
			entityType: 'actor',
			entityId: id,
			data: { ...actorEventData(updated), tags },
		})
	}

	if (lockChangedTo !== null && workspaceId) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'actor_lock_updated',
			entityType: 'actor',
			entityId: id,
			data: { ...actorEventData(updated), edit_locked: lockChangedTo },
		})
		void trackLockSet({
			workspaceId,
			actorId,
			kind: 'agent',
			entityId: id,
			locked: lockChangedTo,
		})
	}

	if (starterPrompts !== undefined && workspaceId) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'actor_starter_prompts_updated',
			entityType: 'actor',
			entityId: id,
			data: { ...actorEventData(updated), starter_prompts: starterPrompts },
		})
	}

	updated.tools = await redactActorToolsForCaller(db, actorId, id, updated.tools)
	updated.llm_config = maskLlmConfigSecrets(updated.llm_config)
	return reply(serialize(updated) as z.infer<typeof actorResponseSchema>)
}

app.openapi(updateActorRoute, (async (c) => {
	const result = await applyActorUpdate(c.get('db'), {
		actorId: c.get('actorId'),
		actorType: c.get('actorType'),
		workspaceRole: c.get('workspaceRole'),
		id: c.req.valid('param').id,
		workspaceId: c.req.valid('header')['x-workspace-id'],
		body: c.req.valid('json'),
	})
	return c.json(result.body as never, result.status as never)
}) as RouteHandler<typeof updateActorRoute, Env>)

// POST /:id/api-keys - Regenerate API key
const regenerateApiKeyRoute = createRoute({
	method: 'post',
	path: '/{id}/api-keys',
	'x-viewer-policy': 'writer',
	tags: ['Actors'],
	summary: 'Regenerate API key',
	request: {
		params: idParamSchema,
		headers: z.object({
			'x-workspace-id': z.string().uuid().optional(),
		}),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ api_key: z.string() }) } },
			description: 'API key regenerated',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Caller is not this actor',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found',
		},
	},
})

app.openapi(regenerateApiKeyRoute, (async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	if (id !== actorId) {
		return c.json(createApiError('FORBIDDEN', 'Not allowed'), 403)
	}

	await assertActorWriterAccess(db, actorId, id, workspaceId, c.get('workspaceRole'))

	// Every live key of the actor stops working, as when there was one shared key; the new
	// primary key is returned once. Session keys are left alone: an agent rotating its own key
	// should not be cut off from the container it is running in.
	const key = await db.transaction(async (tx) => {
		const [updated] = await tx
			.update(actors)
			.set({ updatedAt: new Date() })
			.where(eq(actors.id, id))
			.returning({ id: actors.id })
		if (!updated) return null
		await revokeActorKeys(tx, id, ['primary', 'login', 'login_ios'])
		return (await issueApiKey(tx, { actorId: id, kind: 'primary' })).key
	})

	if (key === null) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	// The old key must stop authenticating now, not when its cached lookup expires.
	evictActor(id)

	return c.json({ api_key: key })
}) as RouteHandler<typeof regenerateApiKeyRoute, Env>)

// POST /:id/reset - Reset system actor to factory defaults (Workspace Coach)
const resetActorRoute = createRoute({
	method: 'post',
	path: '/{id}/reset',
	'x-viewer-policy': 'writer',
	tags: ['Actors'],
	summary: 'Reset system actor to factory defaults',
	request: {
		params: idParamSchema,
		headers: workspaceIdHeader,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: actorResponseSchema } },
			description: 'Actor reset to defaults',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor is not a system actor',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found',
		},
	},
})

export interface ActorResetContext {
	/** The caller. For an approval, the person who tapped Approve. */
	actorId: string
	actorType: string | undefined
	workspaceRole: string | undefined
	id: string
	workspaceId: string
	/** True when a person's approval is applying a stored reset: it must not void itself. */
	approval?: boolean
}

/** POST /api/actors/:id/reset as a function, shared with an approval of a stored reset. */
export async function applyActorReset(db: Database, ctx: ActorResetContext): Promise<ApplyResult> {
	assertWorkspaceWriterRole(ctx.workspaceRole)
	const { actorId, id, workspaceId } = ctx
	const reply = (payload: unknown, status = 200): ApplyResult => ({ status, body: payload })

	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return reply(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	const [existing] = await db.select().from(actors).where(eq(actors.id, id)).limit(1)

	if (!existing) {
		return reply(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	if (!(await isWorkspaceMember(db, id, workspaceId))) {
		return reply(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	if (!existing.isSystem) {
		return reply(createApiError('FORBIDDEN', 'Only system actors can be reset to defaults'), 403)
	}

	const lock = await guardEdit(db, {
		kind: 'agent',
		id,
		caller: { actorId, actorType: ctx.actorType, workspaceId },
		operation: 'reset',
		entity: { workspaceId: null, metadata: existing.metadata },
		deferProposal: true,
	})
	if (lock.refusal) return reply(lock.refusal.body, lock.refusal.status)
	// A locked agent and an agent caller: keep the reset as a pending change a person can approve.
	if (lock.propose) {
		const refusal = await proposeChange(db, {
			kind: 'agent',
			id,
			workspaceId,
			proposedBy: actorId,
			operation: 'reset',
			payload: {},
		})
		return reply(refusal.body, refusal.status)
	}

	// Whether the reset is about to clear starters someone could see, so it can be audited like the
	// PATCH that set them. Read before the update, from the row as it was.
	const hadStarters =
		normalizeStarterPrompts((existing.metadata as Record<string, unknown> | null)?.starter_prompts)
			.length > 0

	const [updated] = await db
		.update(actors)
		.set({
			name: WORKSPACE_COACH_DEFAULT.name,
			description: null,
			systemPrompt: WORKSPACE_COACH_DEFAULT.systemPrompt,
			llmProvider: WORKSPACE_COACH_DEFAULT.llmProvider,
			llmConfig: WORKSPACE_COACH_DEFAULT.llmConfig,
			tools: WORKSPACE_COACH_DEFAULT.tools,
			memory: null,
			// Starter prompts are part of how the agent presents itself, like its description, so
			// "factory defaults" has none. Tags are grouping labels the workspace put on it, not
			// behaviour, so they stay. Every other metadata key (picture, voice, mailbox) stays too.
			metadata: sql`coalesce(${actors.metadata}, '{}'::jsonb) - 'starter_prompts'`,
			updatedAt: new Date(),
		})
		.where(eq(actors.id, id))
		.returning({
			id: actors.id,
			type: actors.type,
			name: actors.name,
			email: actors.email,
			description: actors.description,
			system_prompt: actors.systemPrompt,
			tools: actors.tools,
			memory: actors.memory,
			llm_provider: actors.llmProvider,
			llm_config: actors.llmConfig,
			isSystem: actors.isSystem,
			agentState: actors.agentState,
			agentStateUpdatedAt: actors.agentStateUpdatedAt,
			createdAt: actors.createdAt,
			updatedAt: actors.updatedAt,
			voice_enabled: sql<boolean>`COALESCE((${actors.metadata}->>'voice_enabled')::boolean, false)`,
			avatar_url: actorAvatarUrlSql,
			tags: actorTagsSql,
			starter_prompts: actorStarterPromptsSql,
			initials: actorInitialsSql,
			edit_locked: actorEditLockedSql,
		})

	if (!updated) {
		return reply(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	// A person's own reset changes the fields a waiting proposal may change, so it voids it.
	if (!ctx.approval) {
		await voidPendingIfStale(db, {
			kind: 'agent',
			id,
			actorId,
			writtenFields: [...AGENT_RESET_FIELDS],
			lockTurnedOff: false,
		})
	}

	await recordEvent(db, {
		workspaceId,
		actorId,
		action: 'reset',
		entityType: 'actor',
		entityId: id,
		data: actorEventData(updated),
	})

	// Only when the reset actually cleared starters; a reset of an agent with none changed nothing
	// here. The workspace is always known on this route (the header is required).
	if (hadStarters) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'actor_starter_prompts_updated',
			entityType: 'actor',
			entityId: id,
			data: { ...actorEventData(updated), starter_prompts: [] },
		})
	}

	updated.llm_config = maskLlmConfigSecrets(updated.llm_config)
	return reply(serialize(updated) as z.infer<typeof actorResponseSchema>)
}

app.openapi(resetActorRoute, (async (c) => {
	const result = await applyActorReset(c.get('db'), {
		actorId: c.get('actorId'),
		actorType: c.get('actorType'),
		workspaceRole: c.get('workspaceRole'),
		id: c.req.valid('param').id,
		workspaceId: c.req.valid('header')['x-workspace-id'],
	})
	return c.json(result.body as never, result.status as never)
}) as RouteHandler<typeof resetActorRoute, Env>)

// DELETE /:id - Delete actor (agents only)
const deleteActorRoute = createRoute({
	method: 'delete',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['Actors'],
	summary: 'Delete actor (agents only)',
	request: {
		params: idParamSchema,
		headers: workspaceIdHeader,
		query: z.object({
			chat_message_id: z.coerce
				.number()
				.int()
				.positive()
				.optional()
				.describe(
					'Agent callers only: the id of a person’s chat message that says yes to deleting this agent, instead of a decision card.',
				),
		}),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ deleted: z.boolean() }) } },
			description: 'Actor deleted',
		},
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description:
				'Cannot delete human actors or system agents, and an agent caller needs a person’s approval (a delete_agent option tapped on a decision card, or a yes in a chat the agent is in)',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found',
		},
		500: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Agent files could not be removed from storage; the agent was not deleted',
		},
	},
})

app.openapi(deleteActorRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { chat_message_id: chatMessageId } = c.req.valid('query')

	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	const [existing] = await db.select().from(actors).where(eq(actors.id, id)).limit(1)

	if (!existing) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	if (!(await isWorkspaceMember(db, id, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	if (existing.isSystem) {
		return c.json(createApiError('FORBIDDEN', 'System agents cannot be deleted'), 403)
	}

	if (existing.type !== 'agent') {
		return c.json(createApiError('FORBIDDEN', 'Only agent actors can be deleted'), 403)
	}

	const lock = await guardEdit(db, {
		kind: 'agent',
		id,
		caller: { actorId, actorType: c.get('actorType'), workspaceId },
		operation: 'delete',
		entity: { workspaceId: null, metadata: existing.metadata },
	})
	if (lock.refusal) return c.json(lock.refusal.body, lock.refusal.status)

	// An agent may delete another agent only after a person said yes, on a decision card (a
	// `delete_agent` option) or in a chat the agent is in (the agent names that message). Either
	// way it is for this agent and this target. People need no approval.
	if (c.get('actorType') === 'agent') {
		if (id === actorId) {
			return c.json(createApiError('FORBIDDEN', 'An agent cannot delete itself'), 403)
		}
		let approved = await hasAgentDeletionApproval(db, {
			workspaceId,
			agentId: id,
			requestedBy: actorId,
		})
		if (!approved && chatMessageId !== undefined) {
			const yes = await verifyChatYes(db, {
				workspaceId,
				callerId: actorId,
				messageId: chatMessageId,
				targetId: id,
				maxAgeMs: DELETION_APPROVAL_TTL_MS,
			})
			if (!yes.ok) {
				const { status, code, message, suggestion } = yes.failure
				return c.json(createApiError(code, message, undefined, suggestion), status)
			}
			await recordChatAgentDeletionApproval(db, {
				workspaceId,
				approverId: yes.personId,
				agentId: id,
				requestedBy: actorId,
				messageId: yes.messageId,
				conversationId: yes.conversationId,
			})
			approved = true
		}
		if (!approved) {
			return c.json(
				createApiError(
					'FORBIDDEN',
					'A person has not approved deleting this agent.',
					undefined,
					'Either post a create_comment decision whose option carries delete_agent: { actor_id }, mention a person, and call delete_agent again after they choose it; or link the agent in a chat you are in, ask the person there, and call delete_agent with chat_message_id set to their yes message.',
				),
				403,
			)
		}
	}

	// Stop before delete. The cascade below removes this actor's session rows,
	// but a sandbox already running on an agent-server keeps executing as an
	// agent the user believes they just deleted, keeps holding its capacity
	// slot until the 2h timeout, and keeps POSTing logs against a session_id
	// that no longer exists. Best-effort and outside the transaction — see
	// stopSessionsForActors.
	await stopSessionsForActors(db, c.get('sessionManager'), [id], c.get('actorId'))

	// Remove the agent's S3 folder before the DB rows. POST /actors accepts a
	// caller-supplied id, so objects left behind would be pulled into a later
	// agent created with the same id. Doing it first means a storage failure
	// returns an error while the actor still exists and the delete can be retried;
	// after the actor row is gone a retry would 404 and strand the objects.
	try {
		await c.get('agentStorage').deleteAllAgentFiles(id, workspaceId)
	} catch (err) {
		logger.error('Agent delete aborted: could not remove agent files from storage', {
			actorId: id,
			workspaceId,
			error: String(err),
		})
		return c.json(
			createApiError(
				'INTERNAL_ERROR',
				'Could not delete agent files from storage; agent not deleted',
			),
			500,
		)
	}

	// System-level cleanup across workspaces: an agent can be a member of several, and on the
	// runtime login row security shows this transaction only the current workspace's membership
	// rows, so the other memberships would stay and block the actor delete. Run it on the owner
	// connection (docs/runbooks/tenant-isolation.md). The caller's workspace role and the agent's
	// membership in this workspace were checked above. With no runtime login this is `db`.
	await ownerDbFor(db).transaction(async (tx) => {
		// Delete session logs for sessions owned by this actor
		const actorSessions = await tx
			.select({ id: sessions.id })
			.from(sessions)
			.where(eq(sessions.actorId, id))
		const sessionIds = actorSessions.map((s) => s.id)
		if (sessionIds.length > 0) {
			await tx.delete(sessionLogs).where(inArray(sessionLogs.sessionId, sessionIds))
		}
		await tx.delete(sessions).where(eq(sessions.actorId, id))
		// Sessions this agent kicked off for other actors still exist; reassign
		// the creator so the sessions.created_by FK doesn't block the delete.
		await tx.update(sessions).set({ createdBy: actorId }).where(eq(sessions.createdBy, id))

		// Delete triggers targeting or created by this actor
		await tx.delete(triggers).where(or(eq(triggers.targetActorId, id), eq(triggers.createdBy, id)))

		// Delete agent files
		await tx.delete(agentFiles).where(eq(agentFiles.actorId, id))

		// Delete notifications
		await tx
			.delete(notifications)
			.where(or(eq(notifications.sourceActorId, id), eq(notifications.targetActorId, id)))

		// History (events) stays: it is append-only, and its rows keep this agent's id. The deleted
		// event written below keeps the name, so past actions still show who did them.

		// Delete relationships
		await tx.delete(relationships).where(eq(relationships.createdBy, id))

		// Triggers that survive (created by someone else, aimed at someone else) may name
		// this agent as a hand-off or escalation target.
		await tx
			.update(triggers)
			.set({ handsOffToActorId: null })
			.where(eq(triggers.handsOffToActorId, id))
		await tx
			.update(triggers)
			.set({ escalatesToActorId: null })
			.where(eq(triggers.escalatesToActorId, id))

		// Delete per-actor feed bookkeeping
		await tx.delete(subscriptions).where(eq(subscriptions.actorId, id))
		await tx.delete(readState).where(eq(readState.actorId, id))
		await tx.delete(starState).where(eq(starState.actorId, id))

		// Chat turns buffered for this agent, and the voice calls it took part in.
		await tx.delete(conversationPendingTurns).where(eq(conversationPendingTurns.actorId, id))
		await tx
			.delete(voiceSessions)
			.where(or(eq(voiceSessions.agentActorId, id), eq(voiceSessions.humanActorId, id)))

		// Check-before-release rows. A result this agent wrote as checker goes with it (a send then
		// has no passing result and asks, the safe direction). Where it was only the draft's author,
		// or the person who answered a stored case, the column is cleared and the row stays.
		await tx.delete(checkResults).where(eq(checkResults.checkerActorId, id))
		await tx
			.update(checkResults)
			.set({ authorActorId: null })
			.where(eq(checkResults.authorActorId, id))
		await tx
			.update(checkEvalCases)
			.set({ answeredBy: null })
			.where(eq(checkEvalCases.answeredBy, id))

		// Delete orphan-thread-detection ledger rows expecting a reply from this actor
		await tx
			.delete(orphanThreadDetections)
			.where(eq(orphanThreadDetections.expectedReplyActorId, id))

		// conversation_participants.actor_id/added_by are RESTRICT FKs to
		// actors.id with no cascade — null out added_by on surviving rows,
		// then drop this actor's own participant rows.
		await tx
			.update(conversationParticipants)
			.set({ addedBy: null })
			.where(eq(conversationParticipants.addedBy, id))
		await tx.delete(conversationParticipants).where(eq(conversationParticipants.actorId, id))

		// Reassign objects
		await clearRemovedDrivers(tx, {
			removedActorIds: [id],
			byActorId: actorId,
			reason: 'agent_deleted',
		})
		await tx.update(objects).set({ createdBy: actorId }).where(eq(objects.createdBy, id))

		// Reassign workspace artifacts authored by this agent
		await tx.update(files).set({ createdBy: actorId }).where(eq(files.createdBy, id))
		await tx.update(imports).set({ createdBy: actorId }).where(eq(imports.createdBy, id))
		// messages.actor_id is NOT NULL with no cascade — reassign authorship
		// to the deleting actor rather than deleting message history.
		await tx.update(messages).set({ actorId }).where(eq(messages.actorId, id))
		await tx
			.update(workspaceSkills)
			.set({ createdBy: null })
			.where(eq(workspaceSkills.createdBy, id))
		// Same for the rest of what an agent can author: chats it started, invitations it
		// sent, comments it wrote, file changes it proposed, uploads it began. Fields that
		// are optional (who resolved a comment, who decided a change, who created an
		// extension) are cleared instead.
		await tx
			.update(conversations)
			.set({ createdBy: actorId })
			.where(eq(conversations.createdBy, id))
		await tx
			.update(workspaceInvitations)
			.set({ invitedByActorId: actorId })
			.where(eq(workspaceInvitations.invitedByActorId, id))
		await tx.update(fileComments).set({ authorId: actorId }).where(eq(fileComments.authorId, id))
		await tx.update(fileComments).set({ resolvedBy: null }).where(eq(fileComments.resolvedBy, id))
		await tx.update(fileProposals).set({ authorId: actorId }).where(eq(fileProposals.authorId, id))
		await tx
			.update(fileProposalChanges)
			.set({ decidedBy: null })
			.where(eq(fileProposalChanges.decidedBy, id))
		await tx.update(fileUploads).set({ createdBy: actorId }).where(eq(fileUploads.createdBy, id))
		await tx.update(extensions).set({ createdBy: null }).where(eq(extensions.createdBy, id))

		// A connection that belongs to this agent alone (its own LinkedIn account) goes with
		// it: handing it to another actor would give that actor the agent's credentials.
		await tx.delete(integrations).where(eq(integrations.actorId, id))

		// Clean up workspace references
		await tx.update(workspaces).set({ createdBy: null }).where(eq(workspaces.createdBy, id))
		await tx
			.update(workspaces)
			.set({ billingOwnerId: null })
			.where(eq(workspaces.billingOwnerId, id))
		await tx.update(integrations).set({ createdBy: actorId }).where(eq(integrations.createdBy, id))

		// Clean up self-references and delete
		await tx.update(actors).set({ createdBy: null }).where(eq(actors.createdBy, id))
		// One statement for the membership and the actor, kept from when this ran on the runtime
		// login (an actor was visible only while it was a member). Memberships in every workspace
		// go with the actor.
		await tx.execute(
			sql`with gone as (delete from workspace_members where actor_id = ${id}) delete from actors where id = ${id}`,
		)
	})
	evictActor(id)

	// The agent's computer lives on an agent-server, outside the DB. Best-effort.
	await removeDesktopsForActors(workspaceId, [id], createWorkspaceDesktopService(db))

	await recordEvent(db, {
		workspaceId,
		actorId,
		action: 'deleted',
		entityType: 'agent',
		entityId: id,
		data: actorEventData(existing),
	})

	return c.json({ deleted: true })
}) as RouteHandler<typeof deleteActorRoute, Env>)

// Returning shape used by /pause, /run, /enable, and /voice-mode handlers — full actor
// row. voice_enabled is projected off the metadata JSONB so the wire shape
// stays flat and callers never reach into raw metadata.
const actorReturningCols = {
	id: actors.id,
	type: actors.type,
	name: actors.name,
	email: actors.email,
	description: actors.description,
	system_prompt: actors.systemPrompt,
	tools: actors.tools,
	memory: actors.memory,
	llm_provider: actors.llmProvider,
	llm_config: actors.llmConfig,
	isSystem: actors.isSystem,
	agentState: actors.agentState,
	agentStateUpdatedAt: actors.agentStateUpdatedAt,
	createdAt: actors.createdAt,
	updatedAt: actors.updatedAt,
	voice_enabled: sql<boolean>`COALESCE((${actors.metadata}->>'voice_enabled')::boolean, false)`,
} as const

// POST /:id/pause - Pause an agent (and any in-flight session for it)
const pauseAgentRoute = createRoute({
	method: 'post',
	path: '/{id}/pause',
	'x-viewer-policy': 'writer',
	tags: ['Actors'],
	summary: 'Pause an agent and any in-flight session',
	description:
		'Sets the agent to a paused state. If the agent has a session in `running` state, that session is paused (snapshotted) too.',
	request: {
		params: idParamSchema,
		headers: workspaceIdHeader,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: actorResponseSchema } },
			description: 'Agent paused',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Cannot pause agent',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found in workspace',
		},
	},
})

app.openapi(pauseAgentRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	const [existing] = await db.select().from(actors).where(eq(actors.id, id)).limit(1)
	if (!existing) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	// Verify workspace membership before leaking anything about the actor (e.g.
	// its type), so a member of one workspace can't probe actors in another.
	if (!(await isWorkspaceMember(db, id, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	if (existing.type !== 'agent') {
		return c.json(createApiError('BAD_REQUEST', 'Actor is not an agent'), 400)
	}

	const lock = await guardEdit(db, {
		kind: 'agent',
		id,
		caller: { actorId, actorType: c.get('actorType'), workspaceId },
		operation: 'pause',
		entity: { workspaceId: null, metadata: existing.metadata },
	})
	if (lock.refusal) return c.json(lock.refusal.body, lock.refusal.status)

	// Pause any currently-running session for this agent. Only `running`
	// sessions can be snapshotted — sessions in pending/starting/queued are
	// stopped instead so we don't leave orphaned containers behind.
	const liveSessions = await db
		.select()
		.from(sessions)
		.where(
			and(
				eq(sessions.actorId, id),
				eq(sessions.workspaceId, workspaceId),
				inArray(sessions.status, RUNNING_SESSION_STATUSES),
			),
		)
		.orderBy(desc(sessions.createdAt))

	const failedSessionIds: string[] = []
	for (const s of liveSessions) {
		try {
			if (s.status === 'running') {
				await sessionManager.pauseSession(s.id)
			} else {
				await sessionManager.stopSession(s.id)
			}
		} catch (err) {
			failedSessionIds.push(s.id)
			logger.warn('Failed to pause/stop session during agent pause', {
				sessionId: s.id,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}

	const [updated] = await db
		.update(actors)
		.set({
			agentState: 'paused',
			agentStateUpdatedAt: new Date(),
			metadata: withHumanPauseMarker,
			updatedAt: new Date(),
		})
		.where(eq(actors.id, id))
		.returning(actorReturningCols)

	if (!updated) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	await recordEvent(db, {
		workspaceId,
		actorId,
		action: 'agent_paused',
		entityType: 'actor',
		entityId: id,
		data: {
			paused_session_ids: liveSessions.map((s) => s.id),
			failed_session_ids: failedSessionIds,
		},
	})

	const tools = await redactActorToolsForCaller(db, actorId, id, updated.tools)
	return c.json(
		serialize({
			...updated,
			tools,
			llm_config: maskLlmConfigSecrets(updated.llm_config),
		}) as z.infer<typeof actorResponseSchema>,
	)
}) as RouteHandler<typeof pauseAgentRoute, Env>)

// POST /:id/run - Resume a paused agent OR start a fresh session
const runAgentBodySchema = z
	.object({
		action_prompt: z.string().min(1).optional(),
	})
	.optional()

const runAgentResponseSchema = actorResponseSchema.extend({ work: startedWorkSchema.optional() })

const runAgentRoute = createRoute({
	method: 'post',
	path: '/{id}/run',
	'x-viewer-policy': 'writer',
	tags: ['Actors'],
	summary: 'Run an agent — resume paused session or start a fresh one',
	description:
		'If the agent has a paused session, it is resumed. Otherwise a fresh session is started using the provided action_prompt (or a default).',
	request: {
		params: idParamSchema,
		headers: workspaceIdHeader,
		body: {
			content: { 'application/json': { schema: runAgentBodySchema } },
			required: false,
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: runAgentResponseSchema } },
			description:
				'Agent running. work says what this call did to the attempt record: its id and state, the session it runs in and the attempt it was queued behind. All null when the agent was already running.',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Cannot run agent',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found in workspace',
		},
	},
})

app.openapi(runAgentRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const body = c.req.valid('json') ?? {}

	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	const [existing] = await db.select().from(actors).where(eq(actors.id, id)).limit(1)
	if (!existing) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	// Verify workspace membership before leaking anything about the actor (e.g.
	// its type), so a member of one workspace can't probe actors in another.
	if (!(await isWorkspaceMember(db, id, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	if (existing.type !== 'agent') {
		return c.json(createApiError('BAD_REQUEST', 'Actor is not an agent'), 400)
	}

	// If there's already a live session, the agent is effectively running —
	// no-op the start logic and just sync the state field.
	const [liveSession] = await db
		.select()
		.from(sessions)
		.where(
			and(
				eq(sessions.actorId, id),
				eq(sessions.workspaceId, workspaceId),
				inArray(sessions.status, RUNNING_SESSION_STATUSES),
			),
		)
		.orderBy(desc(sessions.createdAt))
		.limit(1)

	// What this call did to the attempt record. A live session already runs: nothing was started,
	// the call sits behind that session's attempt.
	let work: StartedWork | undefined = liveSession
		? {
				work_item_id: null,
				status: null,
				session_id: liveSession.id,
				coalesced_into: liveSession.workItemId ?? null,
			}
		: undefined

	if (!liveSession) {
		// Prefer resuming the most recent paused session over creating a new one,
		// so users don't lose context that was snapshotted on Pause.
		const [pausedSession] = await db
			.select()
			.from(sessions)
			.where(
				and(
					eq(sessions.actorId, id),
					eq(sessions.workspaceId, workspaceId),
					eq(sessions.status, 'paused'),
				),
			)
			.orderBy(desc(sessions.createdAt))
			.limit(1)

		try {
			if (pausedSession) {
				await sessionManager.resumeSession(pausedSession.id)
				work = await describeStartedWork(db, {
					sessionId: pausedSession.id,
					workItemId: pausedSession.workItemId ?? null,
				}).catch(() => undefined)
			} else {
				const started = await startSession({
					workspaceId,
					actorId: id,
					callerKind: 'rest',
					actionPrompt: body.action_prompt ?? DEFAULT_RUN_ACTION_PROMPT,
					createdBy: actorId,
					// Ad-hoc actor run: no originating object.
					initiatedFromObjectId: null,
					await: 'none',
				})
				work = started?.work
			}
		} catch (err) {
			// A plan-cap rejection is not a bad request — flattening it to a 400
			// with a bare message string dropped the `PLAN_CAP_EXCEEDED` code and
			// the plan/used/cap context, so the client could only show the raw
			// text instead of a typed upgrade CTA. Re-throw and let app-factory's
			// onError emit the same structured 402 that POST /api/sessions does.
			if (err instanceof PlanCapExceededError) throw err
			const message = err instanceof Error ? err.message : String(err)
			return c.json(createApiError('BAD_REQUEST', message), 400)
		}
	}

	const [updated] = await db
		.update(actors)
		.set({
			agentState: 'running',
			agentStateUpdatedAt: new Date(),
			metadata: withoutHumanPauseMarker,
			updatedAt: new Date(),
		})
		.where(eq(actors.id, id))
		.returning(actorReturningCols)

	if (!updated) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	await recordEvent(db, {
		workspaceId,
		actorId,
		action: 'agent_run',
		entityType: 'actor',
		entityId: id,
		data: {},
	})

	const tools = await redactActorToolsForCaller(db, actorId, id, updated.tools)
	return c.json(
		serialize({
			...updated,
			tools,
			llm_config: maskLlmConfigSecrets(updated.llm_config),
			...(work ? { work } : {}),
		}) as z.infer<typeof runAgentResponseSchema>,
	)
}) as RouteHandler<typeof runAgentRoute, Env>)

// POST /:id/enable - Lift a person's pause without starting anything
const enableAgentRoute = createRoute({
	method: 'post',
	path: '/{id}/enable',
	'x-viewer-policy': 'writer',
	tags: ['Actors'],
	summary: 'Enable a paused agent without starting a session',
	description:
		'Clears the pause so chat messages, @mentions and triggers reach the agent again. Unlike /run it never starts or resumes a session: a paused session stays paused. An agent that is not paused is returned unchanged.',
	request: {
		params: idParamSchema,
		headers: workspaceIdHeader,
	},
	responses: {
		200: {
			content: { 'application/json': { schema: actorResponseSchema } },
			description: 'Agent enabled',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Cannot enable agent',
		},
		404: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Actor not found in workspace',
		},
	},
})

app.openapi(enableAgentRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	const [existing] = await db.select().from(actors).where(eq(actors.id, id)).limit(1)
	if (!existing) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	// Same membership-before-type order as /pause and /run, so a member of one
	// workspace can't probe actors in another.
	if (!(await isWorkspaceMember(db, id, workspaceId))) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	if (existing.type !== 'agent') {
		return c.json(createApiError('BAD_REQUEST', 'Actor is not an agent'), 400)
	}

	const lock = await guardEdit(db, {
		kind: 'agent',
		id,
		caller: { actorId, actorType: c.get('actorType'), workspaceId },
		operation: 'enable',
		entity: { workspaceId: null, metadata: existing.metadata },
	})
	if (lock.refusal) return c.json(lock.refusal.body, lock.refusal.status)

	// Only a paused agent changes. Compare-and-set on the state so a session that
	// finished and wrote its own state meanwhile is not overwritten.
	const [liveSession] = await db
		.select({ id: sessions.id })
		.from(sessions)
		.where(
			and(
				eq(sessions.actorId, id),
				eq(sessions.workspaceId, workspaceId),
				inArray(sessions.status, RUNNING_SESSION_STATUSES),
			),
		)
		.limit(1)

	const [updated] = await db
		.update(actors)
		.set({
			agentState: liveSession ? 'running' : 'idle',
			agentStateUpdatedAt: new Date(),
			metadata: withoutHumanPauseMarker,
			updatedAt: new Date(),
		})
		.where(and(eq(actors.id, id), eq(actors.agentState, 'paused')))
		.returning(actorReturningCols)

	if (updated) {
		await recordEvent(db, {
			workspaceId,
			actorId,
			action: 'agent_enabled',
			entityType: 'actor',
			entityId: id,
			data: {},
		})
	}

	const row =
		updated ??
		(await db.select(actorReturningCols).from(actors).where(eq(actors.id, id)).limit(1))[0]
	if (!row) {
		return c.json(createApiError('NOT_FOUND', 'Actor not found'), 404)
	}

	const tools = await redactActorToolsForCaller(db, actorId, id, row.tools)
	return c.json(
		serialize({
			...row,
			tools,
			llm_config: maskLlmConfigSecrets(row.llm_config),
		}) as z.infer<typeof actorResponseSchema>,
	)
}) as RouteHandler<typeof enableAgentRoute, Env>)

export default app
