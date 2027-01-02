import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	actors,
	agentFiles,
	conversationParticipants,
	files,
	imports,
	installedLoops,
	integrations,
	marketplaceLoopItems,
	marketplaceLoops,
	messages,
	notifications,
	objects,
	orphanThreadDetections,
	readState,
	relationships,
	sessionLogs,
	sessions,
	subscriptions,
	triggers,
	workspaceSkills,
	workspaces,
} from '@maskin/db/schema'
import { FLOW_CAPS } from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { CLIENT_SOURCE_HEADER } from '../lib/analytics/knowledge-events'
import {
	trackLoopForked,
	trackLoopInstalled,
	trackLoopUninstalled,
} from '../lib/analytics/loop-events'
import { clearRemovedDrivers } from '../lib/clear-removed-drivers'
import { guardInstalledFlow } from '../lib/edit-lock'
import { createApiError, validationFailureHook } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { logger } from '../lib/logger'
import { holdAgentObjectWrite } from '../lib/object-write-check'
import { shouldSkipOnboardingKickoff } from '../lib/onboarding/chief-of-staff-kickoff'
import { errorSchema, idParamSchema, jsonbField } from '../lib/openapi-schemas'
import { resolveClientSourceTag } from '../lib/sentry'
import { serialize } from '../lib/serialize'
import { isWorkspaceMember, isWorkspaceWriter } from '../lib/workspace-auth'
import {
	FlowCapExceededError,
	countFlows,
	flowCapErrorBody,
	resolvePlanTier,
} from '../lib/workspace-capacity'
import { greetInstalledAgent } from '../services/agent-only-install'
import type { AgentStorageManager } from '../services/agent-storage'
import { startLoopChecklistSession } from '../services/loop-checklist-provisioning'
import {
	type AgentOnlyInstall,
	type ChecklistStart,
	type ProvisionedCounts,
	SkillNameConflictError,
	installLoopInTransaction,
} from '../services/loop-install'
import { startLoopPersonalizationChat } from '../services/loop-personalization-chat'
import {
	partitionProvisionedActors,
	partitionProvisionedSkills,
	sourceItemIdOf,
} from '../services/loop-provisioning'
import { LoopVersionPusher } from '../services/loop-version-pusher'
import { deleteViewFileBytes, removeInstalledViewFiles } from '../services/loop-views-provisioning'
import {
	type CapturedLiveSession,
	captureLiveSessions,
	stopCapturedSandboxes,
} from '../services/session-cleanup'
import type { SessionManager } from '../services/session-manager'
import { autoSubscribe } from '../services/subscriptions'
import {
	createWorkspaceDesktopService,
	removeDesktopsForActors,
} from '../services/workspace-desktop'

type Env = {
	Variables: {
		db: Database
		// The system connection, set by the workspace scope middleware on the runtime login.
		systemDb?: Database
		actorId: string
		/** From the auth middleware. Only 'human' is a person (see lib/edit-lock.ts). */
		actorType?: string
		agentStorage: AgentStorageManager
		storageProvider: StorageProvider
		sessionManager: SessionManager
		// The caller's running session, when the install came from one. Read by the
		// agent-only hello so the intro scan is attributed to the same session.
		maskinSessionId?: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const installLoopBodySchema = z.object({
	loopId: z.string().uuid(),
	workspaceId: z.string().uuid(),
	// Which marketplace surface the install was started from. Absent means the
	// catalogue card; the loop detail page sends `'detail'` and the install page
	// reached from a public loop page sends `'public_site'`. Analytics only —
	// it changes nothing about what gets provisioned.
	source: z.enum(['detail', 'public_site']).optional(),
})

const listInstalledLoopsQuerySchema = z.object({
	workspaceId: z.string().uuid(),
})

const installedLoopRowSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	sourceLoopId: z.string().uuid(),
	objectId: z.string().uuid().nullable(),
	installedVersion: z.string(),
	isLocked: z.boolean(),
	forkedAt: z.string().nullable(),
	installedAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	availableVersion: z.string(),
	hasUpdate: z.boolean(),
	loopName: z.string(),
})

const listInstalledLoopsResponseSchema = z.object({
	installs: z.array(installedLoopRowSchema),
})

const installedLoopResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	sourceLoopId: z.string().uuid(),
	objectId: z.string().uuid().nullable(),
	installedVersion: z.string(),
	isLocked: z.boolean(),
	forkedAt: z.string().nullable(),
	installedAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	provisioned: z.object({
		actors: z.number(),
		triggers: z.number(),
		skills: z.number(),
		integrations: z.number(),
	}),
	// Only for an agent-only listing: the direct message with the installed agent, where it says
	// hello. Null when the installer is an agent. Absent for a flow, which has its own page.
	chatId: z.string().uuid().nullable().optional(),
	metadata: jsonbField.optional(),
})

// GET /api/installed-loops?workspaceId=… — list the workspace's installs.
//
// Joins on marketplace_loops so each row carries the current published version
// alongside the installed version, plus a derived `hasUpdate` flag. The
// marketplace UI uses this to render the badge state (managed / forked) and
// the amber update banner on locked rows whose installed_version trails the
// marketplace loop version (the T5 cron normally closes this gap within an
// hour, but the gap is real between cron ticks and we want the user to see it).
const listInstalledLoopsRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['installed-loops'],
	summary: 'List installed loops for a workspace',
	request: {
		query: listInstalledLoopsQuerySchema,
	},
	responses: {
		200: {
			description: 'Installed loops with current marketplace version',
			content: { 'application/json': { schema: listInstalledLoopsResponseSchema } },
		},
		400: {
			description: 'Validation error',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Not a member of the target workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(listInstalledLoopsRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { workspaceId } = c.req.valid('query')

	if (!(await isWorkspaceMember(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'You are not a member of the target workspace'), 403)
	}

	const rows = await db
		.select({
			id: installedLoops.id,
			workspaceId: installedLoops.workspaceId,
			sourceLoopId: installedLoops.sourceLoopId,
			objectId: installedLoops.objectId,
			installedVersion: installedLoops.installedVersion,
			isLocked: installedLoops.isLocked,
			forkedAt: installedLoops.forkedAt,
			installedAt: installedLoops.installedAt,
			updatedAt: installedLoops.updatedAt,
			availableVersion: marketplaceLoops.version,
			loopName: marketplaceLoops.name,
		})
		.from(installedLoops)
		.innerJoin(marketplaceLoops, eq(marketplaceLoops.id, installedLoops.sourceLoopId))
		.where(eq(installedLoops.workspaceId, workspaceId))

	return c.json(
		{
			installs: rows.map((row) => ({
				...serialize(row),
				availableVersion: row.availableVersion,
				hasUpdate: row.installedVersion !== row.availableVersion,
				loopName: row.loopName,
			})),
		},
		200,
	)
})

// POST /api/installed-loops — provision a marketplace loop into a workspace.
//
// Locked install (is_locked = true): Maskin owns the install and the version-push
// cron (T5) keeps it in sync. The caller can fork later via T4 to detach.
//
// Also creates an `objects` row (`type = 'loop'`) representing this install as
// a running loops-first-class Loop — see the comment above `marketplaceLoops`
// in packages/db/src/schema.ts. `metadata.trigger_ids` is seeded with every
// trigger this install provisions so `GET /api/loops` picks up the right
// agents (it derives `agentIds` from each trigger's `targetActorId`).
// The loop object also gets the entry condition, close condition, tags and
// starter targets the marketplace loop ships (`loop_settings`), so the loop page
// matches the publisher's. A loop that ships none leaves them unset.
const installLoopRoute = createRoute({
	method: 'post',
	path: '/',
	'x-viewer-policy': 'writer',
	tags: ['installed-loops'],
	summary: 'Install a marketplace loop into a workspace',
	request: {
		body: {
			content: { 'application/json': { schema: installLoopBodySchema } },
		},
	},
	responses: {
		201: {
			description: 'Loop installed',
			content: { 'application/json': { schema: installedLoopResponseSchema } },
		},
		400: {
			description: 'Validation error',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Not a member of the target workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Marketplace loop not found',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description: 'Loop already installed in this workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Internal server error',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(installLoopRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const agentStorage = c.get('agentStorage')
	const { loopId, workspaceId, source } = c.req.valid('json')

	// 1. Caller must belong to the target workspace. We check resource-scoped
	//    membership here rather than via the workspace-id header because the
	//    workspace is part of the install body, not the request envelope.
	if (!(await isWorkspaceWriter(db, actorId, workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'You are not a member of the target workspace'), 403)
	}

	// 2. Resolve the loop + its frozen items. A loop with zero items is
	//    legal — it installs an empty `installed_loops` row that the cron
	//    will catch up on the next push if the publisher adds items.
	const [loop] = await db
		.select()
		.from(marketplaceLoops)
		.where(eq(marketplaceLoops.id, loopId))
		.limit(1)

	if (!loop) {
		return c.json(createApiError('NOT_FOUND', 'Marketplace flow not found'), 404)
	}

	// A retired loop is no longer offered; existing installs of it keep working.
	if (loop.retiredAt) {
		return c.json(createApiError('NOT_FOUND', 'Marketplace flow is no longer available'), 404)
	}

	const items = await db
		.select()
		.from(marketplaceLoopItems)
		.where(eq(marketplaceLoopItems.loopId, loopId))

	// 3. Pre-flight duplicate check. The (workspace_id, source_loop_id) unique
	//    index would catch this too, but a clean 409 is friendlier than a 500
	//    surfacing a pg error code.
	const existing = await db
		.select({ id: installedLoops.id })
		.from(installedLoops)
		.where(
			and(eq(installedLoops.workspaceId, workspaceId), eq(installedLoops.sourceLoopId, loopId)),
		)
		.limit(1)
	if (existing[0]) {
		return c.json(createApiError('CONFLICT', 'Flow is already installed in this workspace'), 409)
	}

	let installed: typeof installedLoops.$inferSelect
	let provisioned: ProvisionedCounts
	let checklistStart: ChecklistStart | null
	let agentOnly: AgentOnlyInstall | null
	try {
		;({ installed, provisioned, checklistStart, agentOnly } = await db.transaction(async (tx) => {
			// An install that adds a flow counts toward the plan's flow cap. Agent-only listings
			// and adopted hand-made flows add none, so compare the count before and after and
			// let the throw roll the whole install back.
			const [ws] = await tx
				.select({
					id: workspaces.id,
					settings: workspaces.settings,
					enterpriseGranted: workspaces.enterpriseGranted,
				})
				.from(workspaces)
				.where(eq(workspaces.id, workspaceId))
				.limit(1)
			const before = ws ? await countFlows(tx, workspaceId) : 0
			const result = await installLoopInTransaction(tx, {
				workspaceId,
				actorId,
				loop,
				items,
				agentStorage,
				storageProvider: c.get('storageProvider'),
			})
			if (ws && (await countFlows(tx, workspaceId)) > before) {
				// Check as if the flow were not there yet: at the cap already means refuse.
				const plan = resolvePlanTier(ws.settings)
				const cap = ws.enterpriseGranted === true ? null : FLOW_CAPS[plan]
				const after = before + 1
				if (cap !== null && after > cap) {
					throw new FlowCapExceededError({ workspaceId, plan, used: before, cap })
				}
			}
			return result
		}))
	} catch (err) {
		if (err instanceof FlowCapExceededError) return c.json(flowCapErrorBody(err), 403)
		if (err instanceof SkillNameConflictError) {
			return c.json(
				createApiError(
					'CONFLICT',
					`${err.message} and could not be reconciled with the marketplace item automatically`,
				),
				409,
			)
		}
		throw err
	}

	// Auto-subscribe the installer to the new Loop object, same as manually
	// creating an object (see objects.ts's POST route). Outside the transaction
	// (mirrors that route) — a missed subscribe on a rare failure is not worth
	// widening the install transaction's lock footprint.
	if (installed.objectId) {
		await autoSubscribe(db, {
			workspaceId,
			actorId,
			entityType: 'object',
			entityId: installed.objectId,
			source: 'author',
		})
	}

	logger.info('Marketplace loop installed', {
		installedLoopId: installed.id,
		workspaceId,
		sourceLoopId: loopId,
		installedVersion: loop.version,
		objectId: installed.objectId,
		provisioned,
	})

	// Fire-and-forget the ship-metric emit. `trackLoopInstalled` swallows
	// failures internally — analytics gaps must never break the install.
	void trackLoopInstalled({
		loopId,
		loopSlug: loop.slug,
		loopVersion: loop.version,
		workspaceId,
		actorId,
		provisioned,
		source,
	})

	// Ask the Chief of Staff how to tailor the new loop to this workspace. Suggest-only
	// and best effort: the install is done, so a failure here is logged, never returned.
	// Skipped in E2E stacks, which have no LLM credentials for the session to run on.
	// An agent-only listing has no flow to tailor: the agent says hello instead (below).
	if (!agentOnly && !shouldSkipOnboardingKickoff()) {
		startLoopPersonalizationChat({
			db,
			sessionManager: c.get('sessionManager'),
			workspaceId,
			installerId: actorId,
			installedLoopId: installed.id,
			loop: { name: loop.name, description: loop.description },
		}).catch((err: unknown) =>
			logger.error('Failed to start loop personalization chat', {
				installedLoopId: installed.id,
				workspaceId,
				error: String(err),
			}),
		)
	}

	// Start the checklist's driver on the list now, so the installer does not wait for the next
	// owner check. Best effort and awaited, so a failed start is noted on the flow before the reply.
	// Skipped in E2E stacks for the same reason as above.
	if (checklistStart && installed.objectId && !shouldSkipOnboardingKickoff()) {
		await startLoopChecklistSession({
			db,
			workspaceId,
			installerId: actorId,
			installId: installed.id,
			loop: { objectId: installed.objectId, name: loop.name },
			parentTaskId: checklistStart.parentTaskId,
			driverActorId: checklistStart.driverActorId,
		})
	}

	// An agent-only listing: the new agent says hello in a direct message with the installer, and
	// the reply carries that chat so the app can open it. Best effort, like the steps above: a
	// failure to open the chat is logged and the install still succeeds.
	let chatId: string | null | undefined
	if (agentOnly) {
		try {
			;({ chatId } = await greetInstalledAgent({
				db,
				sessionManager: c.get('sessionManager'),
				workspaceId,
				installerId: actorId,
				agentId: agentOnly.actorId,
				firstLook: agentOnly.firstLook,
				claimedSessionId: c.get('maskinSessionId'),
				clientSource: resolveClientSourceTag(c.req.header(CLIENT_SOURCE_HEADER)),
			}))
		} catch (err) {
			chatId = null
			logger.error('Failed to start the hello for an agent-only install', {
				installedLoopId: installed.id,
				workspaceId,
				error: String(err),
			})
		}
	}

	return c.json(
		{
			...serialize(installed),
			provisioned,
			...(chatId !== undefined ? { chatId } : {}),
		},
		201,
	)
})

// ── POST /api/installed-loops/:id/fork ───────────────────────────────────────
//
// Detach a locked install so the workspace owns the provisioned elements. The
// install row is preserved (lineage) but flipped to `is_locked = false` with
// `forked_at = now()`; every actor/trigger/skill/integration row provisioned
// by the install has `metadata.installed_loop_id` removed so the T5 cron
// no longer treats them as managed. `metadata.source_item_id` (and the
// frozen `metadata.snapshot`) stay in place so the lineage from element back
// to marketplace item is still readable. The linked Loop object (and its
// `trigger_ids`) is untouched — forking only changes who owns the underlying
// elements, not the running loop.
//
// Idempotency: a 409 on an already-forked install. We intentionally do not
// silently no-op — the caller asked to fork something that is already forked,
// which usually means a stale UI state.

const forkResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	sourceLoopId: z.string().uuid(),
	objectId: z.string().uuid().nullable(),
	installedVersion: z.string(),
	isLocked: z.boolean(),
	forkedAt: z.string().nullable(),
	installedAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	detached: z.object({
		actors: z.number(),
		triggers: z.number(),
		skills: z.number(),
		integrations: z.number(),
	}),
	metadata: jsonbField.optional(),
})

const forkLoopRoute = createRoute({
	method: 'post',
	path: '/{id}/fork',
	'x-viewer-policy': 'writer',
	tags: ['installed-loops'],
	summary: 'Fork an installed loop so the workspace owns its elements',
	request: {
		params: idParamSchema,
	},
	responses: {
		200: {
			description: 'Loop forked',
			content: { 'application/json': { schema: forkResponseSchema } },
		},
		400: {
			description: 'Validation error',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Not a member of the install workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Installed loop not found',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description: 'Install is already forked',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Internal server error',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(forkLoopRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { id } = c.req.valid('param')

	// 1. Look up the install. By-id route so the workspace comes off the row,
	//    not the header — we check membership against it next.
	const [install] = await db.select().from(installedLoops).where(eq(installedLoops.id, id)).limit(1)

	if (!install) {
		return c.json(createApiError('NOT_FOUND', 'Installed flow not found'), 404)
	}

	if (!(await isWorkspaceWriter(db, actorId, install.workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'You are not a member of the install workspace'), 403)
	}

	// 2. A second fork is a no-op the caller probably didn't intend. Surface
	//    the stale state explicitly rather than silently re-stamping forked_at.
	if (!install.isLocked) {
		return c.json(createApiError('CONFLICT', 'Install is already forked'), 409)
	}

	const detached = { actors: 0, triggers: 0, skills: 0, integrations: 0 }

	const forked = await db.transaction(async (tx) => {
		const now = new Date()

		// 3. Flip the install row. Lineage (source_loop_id, installed_version)
		//    stays on the row — that's how the UI shows "forked from v1.4".
		//    The `is_locked = true` guard in the WHERE makes this the TOCTOU
		//    backstop for the pre-tx 409 check: if a concurrent fork has already
		//    flipped the row in the gap, our UPDATE matches zero rows and we bail
		//    out before writing any element-row detaches or the audit event row.
		const [row] = await tx
			.update(installedLoops)
			.set({ isLocked: false, forkedAt: now, updatedAt: now })
			.where(and(eq(installedLoops.id, install.id), eq(installedLoops.isLocked, true)))
			.returning()

		// Lost the race — another fork transaction committed first. Surface as 409
		// (same shape as the pre-tx isLocked check); the winning tx already wrote
		// the single audit event row.
		if (!row) return null

		// 4. Swap `installed_loop_id` → `forked_from_installed_loop_id` in each
		//    provisioned element's metadata. Removing `installed_loop_id` stops the
		//    T5 cron from treating these rows as managed. Keeping the install ID under
		//    a different key lets the uninstall route find and optionally delete these
		//    elements even after the fork. `source_item_id` and `snapshot` stay as-is.
		const detachClause = sql`(${actors.metadata} - 'installed_loop_id') || jsonb_build_object('forked_from_installed_loop_id', ${install.id}::text)`
		const actorRes = await tx
			.update(actors)
			.set({ metadata: detachClause })
			.where(sql`${actors.metadata}->>'installed_loop_id' = ${install.id}`)
			.returning({ id: actors.id })
		detached.actors = actorRes.length

		const triggerRes = await tx
			.update(triggers)
			.set({
				metadata: sql`(${triggers.metadata} - 'installed_loop_id') || jsonb_build_object('forked_from_installed_loop_id', ${install.id}::text)`,
			})
			.where(sql`${triggers.metadata}->>'installed_loop_id' = ${install.id}`)
			.returning({ id: triggers.id })
		detached.triggers = triggerRes.length

		const skillRes = await tx
			.update(workspaceSkills)
			.set({
				metadata: sql`(${workspaceSkills.metadata} - 'installed_loop_id') || jsonb_build_object('forked_from_installed_loop_id', ${install.id}::text)`,
			})
			.where(sql`${workspaceSkills.metadata}->>'installed_loop_id' = ${install.id}`)
			.returning({ id: workspaceSkills.id })
		detached.skills = skillRes.length

		const integrationRes = await tx
			.update(integrations)
			.set({
				metadata: sql`(${integrations.metadata} - 'installed_loop_id') || jsonb_build_object('forked_from_installed_loop_id', ${install.id}::text)`,
			})
			.where(sql`${integrations.metadata}->>'installed_loop_id' = ${install.id}`)
			.returning({ id: integrations.id })
		detached.integrations = integrationRes.length

		await recordEvent(tx, {
			workspaceId: row.workspaceId,
			actorId,
			action: 'forked',
			entityType: 'installed_loop',
			entityId: row.id,
			data: {
				source_loop_id: row.sourceLoopId,
				installed_version: row.installedVersion,
				detached,
			},
		})

		return row
	})

	if (!forked) {
		return c.json(createApiError('CONFLICT', 'Install is already forked'), 409)
	}

	logger.info('Installed loop forked', {
		installedLoopId: forked.id,
		workspaceId: forked.workspaceId,
		sourceLoopId: forked.sourceLoopId,
		installedVersion: forked.installedVersion,
		detached,
	})

	void trackLoopForked({
		loopId: forked.sourceLoopId,
		installedLoopId: forked.id,
		versionAtFork: forked.installedVersion,
		workspaceId: forked.workspaceId,
		actorId,
	})

	return c.json(
		{
			...serialize(forked),
			detached,
		},
		200,
	)
})

// ── POST /api/installed-loops/:id/update ─────────────────────────────────────
//
// "Update now" for a locked install: runs the same re-provision the hourly
// version pusher runs (LoopVersionPusher.pushLockedInstall) for this one
// install, right away, attributed to the caller. There is no second update
// path here, so the workspace's own credentials (the agents' llm_config keys,
// integration credentials and status) are handled exactly as the cron handles
// them. Forked installs are workspace-owned and refused with a 409. Already at
// the catalog version is a 200 with `updated: false` and nothing written.

const updateInstalledLoopResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	sourceLoopId: z.string().uuid(),
	objectId: z.string().uuid().nullable(),
	installedVersion: z.string(),
	isLocked: z.boolean(),
	updated: z.boolean(),
	fromVersion: z.string(),
	toVersion: z.string(),
	message: z.string(),
	items: z
		.object({
			adds: z.number(),
			updates: z.number(),
			removes: z.number(),
			reuses: z.number(),
		})
		.nullable(),
})

const updateInstalledLoopRoute = createRoute({
	method: 'post',
	path: '/{id}/update',
	'x-viewer-policy': 'writer',
	tags: ['installed-loops'],
	summary: 'Update a locked installed loop to the current catalog version now',
	request: {
		params: idParamSchema,
	},
	responses: {
		200: {
			description: 'Install is at the catalog version (updated: false when it already was)',
			content: { 'application/json': { schema: updateInstalledLoopResponseSchema } },
		},
		400: {
			description: 'Validation error',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Not allowed to edit loops in the install workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Installed loop not found',
			content: { 'application/json': { schema: errorSchema } },
		},
		409: {
			description: 'Install is forked, so the workspace owns it and it cannot be updated',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Update failed',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(updateInstalledLoopRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const agentStorage = c.get('agentStorage')
	const { id } = c.req.valid('param')

	// By-id route: the workspace comes off the row, so check the caller's role
	// against it before running anything. The row is read on the system connection when there
	// is one: for a caller who is not a member the scoped login sees no row, and the answer
	// must be the 403 below, not a 404. The role check itself stays on the scoped connection.
	const [install] = await (c.get('systemDb') ?? db)
		.select({ workspaceId: installedLoops.workspaceId, objectId: installedLoops.objectId })
		.from(installedLoops)
		.where(eq(installedLoops.id, id))
		.limit(1)
	if (!install) {
		return c.json(createApiError('NOT_FOUND', 'Installed flow not found'), 404)
	}
	if (!(await isWorkspaceWriter(db, actorId, install.workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'You are not a member of the install workspace'), 403)
	}

	// An update rewrites the flow's agents, triggers and skills. An agent cannot do that while the
	// flow or any of them is locked: a person must.
	const lock = await guardInstalledFlow(db, {
		install: { id, objectId: install.objectId },
		caller: { actorId, actorType: c.get('actorType'), workspaceId: install.workspaceId },
		operation: 'update',
	})
	if (lock.refusal) return c.json(lock.refusal.body as never, lock.refusal.status as never)

	let result: Awaited<ReturnType<LoopVersionPusher['updateInstallNow']>>
	try {
		result = await new LoopVersionPusher(
			db,
			agentStorage,
			undefined,
			c.get('storageProvider'),
		).updateInstallNow(id, actorId)
	} catch (err) {
		logger.error('Installed loop update now failed', {
			installedLoopId: id,
			workspaceId: install.workspaceId,
			error: err instanceof Error ? err.message : String(err),
		})
		return c.json(
			createApiError('INTERNAL_ERROR', 'The update failed and nothing was changed. Try again.'),
			500,
		)
	}

	if (result.status === 'not_found') {
		return c.json(createApiError('NOT_FOUND', 'Installed flow not found'), 404)
	}
	if (result.status === 'forked') {
		return c.json(
			createApiError(
				'CONFLICT',
				'This flow was forked, so your workspace owns it and it does not follow the catalog. There is nothing to update.',
			),
			409,
		)
	}

	const base = {
		id: result.install.id,
		workspaceId: result.install.workspaceId,
		sourceLoopId: result.install.sourceLoopId,
		objectId: result.install.objectId,
		installedVersion: result.install.installedVersion,
		isLocked: result.install.isLocked,
	}
	if (result.status === 'current') {
		return c.json(
			{
				...base,
				updated: false,
				fromVersion: result.version,
				toVersion: result.version,
				message: `Already up to date at version ${result.version}.`,
				items: null,
			},
			200,
		)
	}

	logger.info('Installed loop updated on request', {
		installedLoopId: result.install.id,
		workspaceId: result.install.workspaceId,
		fromVersion: result.fromVersion,
		toVersion: result.toVersion,
		items: result.items,
	})
	return c.json(
		{
			...base,
			updated: true,
			fromVersion: result.fromVersion,
			toVersion: result.toVersion,
			message: `Updated from version ${result.fromVersion} to ${result.toVersion}.`,
			items: result.items,
		},
		200,
	)
})

// ── DELETE /api/installed-loops/:id ──────────────────────────────────────────
//
// Remove an installed loop from the workspace.
//
// `keepProvisionedItems` (body boolean) controls what happens to the actors,
// triggers, skills, and integrations that were provisioned during install:
//
//   false — cascade-delete all provisioned elements, same as the actor delete
//           route for each provisioned agent plus explicit deletes for the
//           non-actor element types. The linked Loop object is deleted too —
//           its `trigger_ids` would otherwise point at rows that no longer
//           exist.
//
//   true  — for locked (managed) installs: strip `installed_loop_id` from
//            all element metadata so they become workspace-owned (same outcome
//            as a fork, but the installed_loops row is also deleted).
//            For forked installs: elements are already detached; just remove
//            the tracking row. The linked Loop object is kept either way — it's
//            now a plain, user-owned Loop.

const uninstallLoopBodySchema = z.object({
	keepProvisionedItems: z.boolean(),
})

const uninstallResponseSchema = z.object({
	deleted: z.boolean(),
	removedElements: z
		.object({
			actors: z.number(),
			triggers: z.number(),
			skills: z.number(),
			integrations: z.number(),
		})
		.optional(),
	removedLoopObject: z.boolean(),
})

const uninstallLoopRoute = createRoute({
	method: 'delete',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['installed-loops'],
	summary: 'Remove an installed loop from a workspace',
	request: {
		params: idParamSchema,
		body: {
			content: { 'application/json': { schema: uninstallLoopBodySchema } },
		},
	},
	responses: {
		200: {
			description: 'Loop removed',
			content: { 'application/json': { schema: uninstallResponseSchema } },
		},
		400: {
			description: 'Validation error',
			content: { 'application/json': { schema: errorSchema } },
		},
		403: {
			description: 'Not a member of the install workspace',
			content: { 'application/json': { schema: errorSchema } },
		},
		404: {
			description: 'Installed loop not found',
			content: { 'application/json': { schema: errorSchema } },
		},
		500: {
			description: 'Internal server error',
			content: { 'application/json': { schema: errorSchema } },
		},
	},
})

app.openapi(uninstallLoopRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const agentStorage = c.get('agentStorage')
	const { id } = c.req.valid('param')
	const { keepProvisionedItems } = c.req.valid('json')

	const [install] = await db.select().from(installedLoops).where(eq(installedLoops.id, id)).limit(1)

	if (!install) {
		return c.json(createApiError('NOT_FOUND', 'Installed flow not found'), 404)
	}

	if (!(await isWorkspaceWriter(db, actorId, install.workspaceId))) {
		return c.json(createApiError('FORBIDDEN', 'You are not a member of the install workspace'), 403)
	}

	// An uninstall deletes the flow's agents, triggers and skills, or detaches them. An agent cannot
	// do that while the flow or any of them is locked, or it could walk around every lock inside it.
	const lock = await guardInstalledFlow(db, {
		install: { id, objectId: install.objectId },
		caller: { actorId, actorType: c.get('actorType'), workspaceId: install.workspaceId },
		operation: 'delete',
	})
	if (lock.refusal) return c.json(lock.refusal.body as never, lock.refusal.status as never)

	// Removing the install deletes its flow object, so an agent's uninstall is checked like any
	// other delete, before the transaction. Keeping the provisioned items keeps the object.
	if (c.get('actorType') === 'agent' && !keepProvisionedItems && install.objectId) {
		const [flowObject] = await db
			.select({
				id: objects.id,
				workspaceId: objects.workspaceId,
				type: objects.type,
				status: objects.status,
				createdBy: objects.createdBy,
			})
			.from(objects)
			.where(eq(objects.id, install.objectId))
			.limit(1)
		if (flowObject) {
			const writeHold = await holdAgentObjectWrite(db, {
				actorId,
				actorType: 'agent',
				sessionId: c.get('maskinSessionId'),
				existing: flowObject,
				via: 'uninstall_flow',
			})
			if (writeHold.held) {
				return c.json(
					createApiError('FORBIDDEN', writeHold.message, undefined, writeHold.hint),
					403,
				)
			}
		}
	}

	let removedElements:
		| { actors: number; triggers: number; skills: number; integrations: number }
		| undefined
	// Ids of workspace_skills rows deleted below, cleaned up from S3 after the
	// tx commits (DB row is the source of truth; an orphan S3 object left by a
	// failed post-commit delete is inert — see workspace-skills.ts's DELETE route).
	let removedSkillIds: string[] = []
	let removedLoopObject = false
	// Ids of the view files the install created, whose stored bytes are deleted
	// after the tx commits (like the skills above).
	let removedViewFileIds: string[] = []
	// Live sessions belonging to the agents this uninstall deletes. Captured
	// inside the tx (only there is the kept-vs-deleted actor split known) and
	// stopped after it commits — see session-cleanup.ts. Without this their
	// sandboxes keep running as agents the user just uninstalled, holding
	// agent-server capacity until the 2h timeout.
	let strandedSessions: CapturedLiveSession[] = []
	// Ids of the agents this uninstall deleted, for removing their computers after commit.
	let deletedActorIds: string[] = []

	await db.transaction(async (tx) => {
		if (keepProvisionedItems) {
			// Strip both `installed_loop_id` (managed) and `forked_from_installed_loop_id`
			// (forked) from element metadata so elements become plain workspace resources.
			// The WHERE covers both managed installs (which still have `installed_loop_id`)
			// and forked installs (which carry `forked_from_installed_loop_id` instead).
			await tx
				.update(actors)
				.set({
					metadata: sql`${actors.metadata} - 'installed_loop_id' - 'forked_from_installed_loop_id'`,
				})
				.where(
					sql`${actors.metadata}->>'installed_loop_id' = ${install.id} OR ${actors.metadata}->>'forked_from_installed_loop_id' = ${install.id}`,
				)
			await tx
				.update(triggers)
				.set({
					metadata: sql`${triggers.metadata} - 'installed_loop_id' - 'forked_from_installed_loop_id'`,
				})
				.where(
					sql`${triggers.metadata}->>'installed_loop_id' = ${install.id} OR ${triggers.metadata}->>'forked_from_installed_loop_id' = ${install.id}`,
				)
			await tx
				.update(workspaceSkills)
				.set({
					metadata: sql`${workspaceSkills.metadata} - 'installed_loop_id' - 'forked_from_installed_loop_id'`,
				})
				.where(
					sql`${workspaceSkills.metadata}->>'installed_loop_id' = ${install.id} OR ${workspaceSkills.metadata}->>'forked_from_installed_loop_id' = ${install.id}`,
				)
			await tx
				.update(integrations)
				.set({
					metadata: sql`${integrations.metadata} - 'installed_loop_id' - 'forked_from_installed_loop_id'`,
				})
				.where(
					sql`${integrations.metadata}->>'installed_loop_id' = ${install.id} OR ${integrations.metadata}->>'forked_from_installed_loop_id' = ${install.id}`,
				)
		} else {
			// Cascade-delete all provisioned elements.
			// Match by `installed_loop_id` (managed) or `forked_from_installed_loop_id` (forked)
			// so both managed and forked removals work correctly.

			// Delete non-actor elements by metadata first (triggers, skills, integrations).
			const triggerRes = await tx
				.delete(triggers)
				.where(
					sql`${triggers.metadata}->>'installed_loop_id' = ${install.id} OR ${triggers.metadata}->>'forked_from_installed_loop_id' = ${install.id}`,
				)
				.returning({ id: triggers.id })

			// Shared skills (bundled by more than one installed loop, matched by
			// source_item_id or by name) survive this uninstall — rehomed to a live
			// install that still references them — mirroring the actor partition
			// below. Only the unreferenced remainder is deleted.
			const provisionedSkillRows = await tx
				.select({
					id: workspaceSkills.id,
					name: workspaceSkills.name,
					metadata: workspaceSkills.metadata,
				})
				.from(workspaceSkills)
				.where(
					sql`${workspaceSkills.metadata}->>'installed_loop_id' = ${install.id} OR ${workspaceSkills.metadata}->>'forked_from_installed_loop_id' = ${install.id}`,
				)
			const { deleted: deletedSkillIds, kept: keptSkillIds } = await partitionProvisionedSkills(
				tx,
				install.workspaceId,
				install.id,
				provisionedSkillRows.map((r) => ({
					id: r.id,
					sourceItemId: sourceItemIdOf(r.metadata),
					name: r.name,
				})),
			)
			if (keptSkillIds.length > 0) {
				logger.info(
					'Kept shared skills on uninstall — another installed loop still references them',
					{
						installId: install.id,
						workspaceId: install.workspaceId,
						keptSkillIds,
					},
				)
			}
			if (deletedSkillIds.length > 0) {
				await tx.delete(workspaceSkills).where(inArray(workspaceSkills.id, deletedSkillIds))
			}
			removedSkillIds = deletedSkillIds

			const integrationRes = await tx
				.delete(integrations)
				.where(
					sql`${integrations.metadata}->>'installed_loop_id' = ${install.id} OR ${integrations.metadata}->>'forked_from_installed_loop_id' = ${install.id}`,
				)
				.returning({ id: integrations.id })

			// Find provisioned actor IDs. A shared agent — one another installed
			// loop still references — survives this uninstall (see
			// partitionProvisionedActors); only the rows nothing else uses are
			// cascade-deleted below, so a surviving loop's triggers keep firing.
			const provisionedActorRows = await tx
				.select({ id: actors.id, metadata: actors.metadata })
				.from(actors)
				.where(
					sql`${actors.metadata}->>'installed_loop_id' = ${install.id} OR ${actors.metadata}->>'forked_from_installed_loop_id' = ${install.id}`,
				)

			const { deleted: actorIds, kept: keptActorIds } = await partitionProvisionedActors(
				tx,
				install.workspaceId,
				install.id,
				provisionedActorRows.map((r) => ({ id: r.id, sourceItemId: sourceItemIdOf(r.metadata) })),
			)
			if (keptActorIds.length > 0) {
				logger.info(
					'Kept shared agents on uninstall — another installed loop still references them',
					{
						installId: install.id,
						workspaceId: install.workspaceId,
						keptActorIds,
					},
				)
			}

			if (actorIds.length > 0) {
				strandedSessions = await captureLiveSessions(tx, actorIds)
				deletedActorIds = actorIds

				// Delete triggers that target or were created by provisioned actors.
				// The metadata-based delete above only removed marketplace-managed triggers;
				// user-created triggers pointing at the same agents must also go before
				// the actors are deleted or we risk an FK violation.
				await tx
					.delete(triggers)
					.where(
						or(inArray(triggers.targetActorId, actorIds), inArray(triggers.createdBy, actorIds)),
					)

				// Delete session logs for sessions owned by provisioned actors.
				const actorSessions = await tx
					.select({ id: sessions.id })
					.from(sessions)
					.where(inArray(sessions.actorId, actorIds))
				const sessionIds = actorSessions.map((s) => s.id)
				if (sessionIds.length > 0) {
					await tx.delete(sessionLogs).where(inArray(sessionLogs.sessionId, sessionIds))
				}
				await tx.delete(sessions).where(inArray(sessions.actorId, actorIds))
				// Reassign sessions created by provisioned actors.
				await tx
					.update(sessions)
					.set({ createdBy: actorId })
					.where(inArray(sessions.createdBy, actorIds))

				// Cascade-delete remaining actor data.
				await tx.delete(agentFiles).where(inArray(agentFiles.actorId, actorIds))
				await tx
					.delete(notifications)
					.where(
						or(
							inArray(notifications.sourceActorId, actorIds),
							inArray(notifications.targetActorId, actorIds),
						),
					)
				await tx.delete(relationships).where(inArray(relationships.createdBy, actorIds))
				await tx.delete(subscriptions).where(inArray(subscriptions.actorId, actorIds))
				await tx.delete(readState).where(inArray(readState.actorId, actorIds))
				await tx
					.delete(orphanThreadDetections)
					.where(inArray(orphanThreadDetections.expectedReplyActorId, actorIds))

				// conversation_participants.actor_id/added_by are RESTRICT FKs to
				// actors.id with no cascade — null out added_by on surviving rows,
				// then drop the deleted actors' own participant rows.
				await tx
					.update(conversationParticipants)
					.set({ addedBy: null })
					.where(inArray(conversationParticipants.addedBy, actorIds))
				await tx
					.delete(conversationParticipants)
					.where(inArray(conversationParticipants.actorId, actorIds))

				// Reassign objects/files/imports/skills/workspaces/integrations/messages.
				await clearRemovedDrivers(tx, {
					removedActorIds: actorIds,
					byActorId: actorId,
					reason: 'flow_uninstalled',
				})
				await tx
					.update(objects)
					.set({ createdBy: actorId })
					.where(inArray(objects.createdBy, actorIds))
				await tx.update(files).set({ createdBy: actorId }).where(inArray(files.createdBy, actorIds))
				// messages.actor_id is NOT NULL with no cascade — reassign authorship
				// to the uninstaller rather than deleting message history.
				await tx.update(messages).set({ actorId }).where(inArray(messages.actorId, actorIds))
				await tx
					.update(imports)
					.set({ createdBy: actorId })
					.where(inArray(imports.createdBy, actorIds))
				await tx
					.update(workspaceSkills)
					.set({ createdBy: null })
					.where(inArray(workspaceSkills.createdBy, actorIds))
				await tx
					.update(workspaces)
					.set({ createdBy: null })
					.where(inArray(workspaces.createdBy, actorIds))
				await tx
					.update(integrations)
					.set({ createdBy: actorId })
					.where(inArray(integrations.createdBy, actorIds))

				// Null out self-referential createdBy on actors, then delete.
				for (const aid of actorIds) {
					await tx.update(actors).set({ createdBy: null }).where(eq(actors.createdBy, aid))
				}
				// One statement for the memberships and the actors. On the runtime login an actor is
				// visible only while it is a member of the workspace (migration 0208), so deleting the
				// memberships first would hide the actors from their own delete: the request would answer
				// 200 and the agents would stay. Both deletes of one statement see the rows as they were
				// when it started, and the foreign key from the membership is checked at the end of it.
				const idList = sql.join(
					actorIds.map((id) => sql`${id}::uuid`),
					sql`, `,
				)
				await tx.execute(
					sql`with gone as (delete from workspace_members where actor_id in (${idList})) delete from actors where id in (${idList})`,
				)
			}

			removedElements = {
				actors: actorIds.length,
				triggers: triggerRes.length,
				skills: deletedSkillIds.length,
				integrations: integrationRes.length,
			}
		}

		// Delete the installed_loops tracking row. Must come before the linked
		// Loop object is deleted below — `installed_loops.object_id` has an FK to
		// `objects.id`, so deleting the object first fails with a 23503.
		await tx.delete(installedLoops).where(eq(installedLoops.id, install.id))

		// Delete the linked Loop object — its trigger_ids would otherwise
		// dangle. Relationships pointing at it are cleared first to avoid
		// leaving an orphaned edge (comments/events are an audit log and are
		// left in place, same as everywhere else objects are deleted).
		if (!keepProvisionedItems && install.objectId) {
			// The pages the install created for the loop's custom views go with the
			// loop object that carries their tabs. Views a person added themselves
			// are not in the install's record and stay.
			const [loopObject] = await tx
				.select({ metadata: objects.metadata })
				.from(objects)
				.where(eq(objects.id, install.objectId))
				.limit(1)
			removedViewFileIds = await removeInstalledViewFiles({
				db: tx,
				workspaceId: install.workspaceId,
				metadata: loopObject?.metadata,
			})
			await tx
				.delete(relationships)
				.where(
					or(
						eq(relationships.sourceId, install.objectId),
						eq(relationships.targetId, install.objectId),
					),
				)
			await tx
				.delete(subscriptions)
				.where(
					and(eq(subscriptions.entityType, 'object'), eq(subscriptions.entityId, install.objectId)),
				)
			await tx
				.delete(readState)
				.where(and(eq(readState.entityType, 'object'), eq(readState.entityId, install.objectId)))
			await tx.delete(objects).where(eq(objects.id, install.objectId))
			removedLoopObject = true
		}

		await recordEvent(tx, {
			workspaceId: install.workspaceId,
			actorId,
			action: 'deleted',
			entityType: 'installed_loop',
			entityId: install.id,
			data: {
				source_loop_id: install.sourceLoopId,
				installed_version: install.installedVersion,
				kept_items: keepProvisionedItems,
				removed_elements: removedElements ?? null,
				removed_loop_object: removedLoopObject,
			},
		})
	})

	await stopCapturedSandboxes(db, strandedSessions)
	await removeDesktopsForActors(
		install.workspaceId,
		deletedActorIds,
		createWorkspaceDesktopService(db),
	)

	// The tx has committed, so a failure here cannot undo the delete: log it and
	// carry on with the other agents. The actor ids are only known inside the tx,
	// which is why this is not done up front the way DELETE /actors/:id does it.
	for (const deletedActorId of deletedActorIds) {
		try {
			await agentStorage.deleteAllAgentFiles(deletedActorId, install.workspaceId)
		} catch (err) {
			logger.error('Failed to delete agent files from storage (orphan objects left)', {
				workspaceId: install.workspaceId,
				actorId: deletedActorId,
				error: String(err),
			})
		}
	}

	for (const skillId of removedSkillIds) {
		try {
			await agentStorage.deleteWorkspaceSkill(install.workspaceId, skillId)
		} catch (err) {
			logger.error('Failed to delete workspace skill from storage (orphan object left)', {
				workspaceId: install.workspaceId,
				skillId,
				error: String(err),
			})
		}
	}

	await deleteViewFileBytes(c.get('storageProvider'), install.workspaceId, removedViewFileIds)

	logger.info('Installed loop removed', {
		installedLoopId: install.id,
		workspaceId: install.workspaceId,
		sourceLoopId: install.sourceLoopId,
		keepProvisionedItems,
		removedElements,
		removedLoopObject,
	})

	void trackLoopUninstalled({
		loopId: install.sourceLoopId,
		installedLoopId: install.id,
		workspaceId: install.workspaceId,
		actorId,
		keptItems: keepProvisionedItems,
	})

	return c.json({ deleted: true, removedElements, removedLoopObject }, 200)
})

export default app
