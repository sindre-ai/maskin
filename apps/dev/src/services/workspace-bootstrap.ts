import { randomUUID } from 'node:crypto'
import type { Database } from '@maskin/db'
import {
	actors,
	agentSkills,
	installedLoops,
	marketplaceLoopItems,
	marketplaceLoops,
	objects,
	triggers,
	workspaceMembers,
	workspaceSkills,
	workspaces,
} from '@maskin/db/schema'
import { applyModuleDefaults } from '@maskin/module-sdk'
import {
	CHIEF_OF_STAFF_DEFAULT,
	DEFAULT_WORKSPACE_AGENTS,
	DEFAULT_WORKSPACE_KNOWLEDGE,
	DEFAULT_WORKSPACE_LOOPS,
	DEFAULT_WORKSPACE_TRIGGERS,
	INTEGRATION_SKILLS,
	KNOWLEDGE_WIKI_LOOP_SLUG,
	type SeedSkill,
	WORKSPACE_COACH_DEFAULT,
	WORKSPACE_IMPROVEMENTS_LOOP_SLUG,
	parseSkillMd,
	skillNameSchema,
	workspaceSettingsSchema,
} from '@maskin/shared'
import type { StorageProvider } from '@maskin/storage'
import { and, eq, sql } from 'drizzle-orm'
import { trackOnboardingStep } from '../lib/analytics/onboarding-funnel'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { recordEvent } from '../lib/events/record-event'
import { logger } from '../lib/logger'
import {
	buildChiefOfStaffKickoffPrompt,
	shouldSkipOnboardingKickoff,
} from '../lib/onboarding/chief-of-staff-kickoff'
import { SEEDED_SKILL_HASH_KEY, seededSkillHash } from '../lib/seeded-skill-hash'
import {
	OwnershipCapExceededError,
	computeEffectiveTier,
	lockActorForOwnershipClaim,
	ownedWorkspacePlans,
	ownershipCapForTier,
	resolvePlanTier,
} from '../lib/workspace-capacity'
import { sealWorkspaceLlmSecrets } from '../lib/workspace-secrets'
import { type AgentStorageManager, workspaceSkillKey } from './agent-storage'
import { startLoopChecklistSession } from './loop-checklist-provisioning'
import { installLoopInTransaction } from './loop-install'
import { startSession } from './session-lifecycle'
import type { SessionManager } from './session-manager'
import { autoSubscribe } from './subscriptions'
import { ensureSupportChatPairQuietly } from './support-relay'

export const DEFAULT_AGENT_IDS = [
	'workspace_coach',
	'chief_of_staff',
	'signal_analyst',
	'researcher',
] as const

type DefaultAgentId = (typeof DEFAULT_AGENT_IDS)[number]

// A caller can pass either the top-level Database or a Drizzle tx handle —
// both expose the query-builder surface this file uses.
type Tx = Pick<Database, 'select' | 'insert' | 'update'>

/**
 * Thrown when a per-agent actor/member insert fails inside the workspace
 * transaction. The route inspects `agentId` and the wrapped `cause` to shape a
 * 5xx that names what actually broke, rather than a generic 500.
 */
export class SeedAgentError extends Error {
	readonly agentId: string
	readonly cause: unknown

	constructor(agentId: string, cause: unknown) {
		const causeMsg = cause instanceof Error ? cause.message : String(cause)
		super(`Failed to seed default agent "${agentId}": ${causeMsg}`)
		this.name = 'SeedAgentError'
		this.agentId = agentId
		this.cause = cause
	}

	get errorClass(): string {
		if (this.cause instanceof Error) return this.cause.name
		return typeof this.cause
	}
}

type ActorSpec = {
	type: string
	name: string
	description: string | null
	isSystem: boolean
	systemPrompt: string
	llmProvider: string | null
	llmConfig: Record<string, unknown> | null
	tools: Record<string, unknown> | null
	// Passed through to `actors.metadata` on insert. Currently only carries
	// `voice_enabled` for Chief of Staff (Voice v1 bet 16bd0042); left as an
	// open record so future default-agent metadata (e.g. per-agent voice
	// picker in v2) can land here without another schema change.
	metadata: Record<string, unknown> | null
}

function resolveActorSpec(agentId: DefaultAgentId): ActorSpec {
	if (agentId === 'workspace_coach') {
		return {
			type: WORKSPACE_COACH_DEFAULT.type,
			name: WORKSPACE_COACH_DEFAULT.name,
			description: WORKSPACE_COACH_DEFAULT.description ?? null,
			isSystem: WORKSPACE_COACH_DEFAULT.isSystem,
			systemPrompt: WORKSPACE_COACH_DEFAULT.systemPrompt,
			llmProvider: WORKSPACE_COACH_DEFAULT.llmProvider,
			llmConfig: WORKSPACE_COACH_DEFAULT.llmConfig as Record<string, unknown> | null,
			tools: WORKSPACE_COACH_DEFAULT.tools as Record<string, unknown>,
			metadata: null,
		}
	}
	if (agentId === 'chief_of_staff') {
		return {
			type: CHIEF_OF_STAFF_DEFAULT.type,
			name: CHIEF_OF_STAFF_DEFAULT.name,
			description: CHIEF_OF_STAFF_DEFAULT.description ?? null,
			isSystem: CHIEF_OF_STAFF_DEFAULT.isSystem,
			systemPrompt: CHIEF_OF_STAFF_DEFAULT.systemPrompt,
			llmProvider: CHIEF_OF_STAFF_DEFAULT.llmProvider,
			llmConfig: CHIEF_OF_STAFF_DEFAULT.llmConfig as Record<string, unknown> | null,
			tools: CHIEF_OF_STAFF_DEFAULT.tools as Record<string, unknown>,
			// Voice v1: not read by POST /api/voice-sessions, which only checks that
			// the target is an agent. Chief of Staff is the only default-on candidate.
			metadata: { ...(CHIEF_OF_STAFF_DEFAULT.metadata ?? {}) },
		}
	}
	const agent = DEFAULT_WORKSPACE_AGENTS.find((a) => a.$id === agentId)
	if (!agent) throw new Error(`agent "${agentId}" missing from DEFAULT_WORKSPACE_AGENTS`)
	return {
		type: 'agent',
		name: agent.name,
		description: agent.description ?? null,
		isSystem: false,
		systemPrompt: agent.systemPrompt,
		llmProvider: null,
		llmConfig: (agent.llmConfig ?? null) as Record<string, unknown> | null,
		tools: (agent.tools ?? null) as Record<string, unknown> | null,
		metadata: null,
	}
}

/**
 * Seed the default agent actor rows + workspace_members inside the
 * caller's transaction. Skills, workspace_skill files, and triggers are NOT
 * seeded here — those hit S3 and must live post-commit (see
 * bootstrapDefaultAgents).
 *
 * Idempotent per workspace: an agent whose `name` already has a
 * workspace_members row is skipped. On any per-agent failure throws
 * SeedAgentError so the caller's tx rolls back cleanly.
 *
 * Returns a map of agent id → actor id (whether newly created or
 * pre-existing) so callers can pin one of them as the workspace's default
 * chat agent without an extra lookup query.
 */
export async function seedDefaultAgentActors(
	tx: Tx,
	workspaceId: string,
	createdBy: string,
): Promise<Record<DefaultAgentId, string>> {
	const actorIds = {} as Record<DefaultAgentId, string>

	for (const agentId of DEFAULT_AGENT_IDS) {
		try {
			const spec = resolveActorSpec(agentId)

			const [existing] = await tx
				.select({ actorId: workspaceMembers.actorId })
				.from(workspaceMembers)
				.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
				.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.name, spec.name)))
				.limit(1)

			if (existing) {
				actorIds[agentId] = existing.actorId
				continue
			}

			const [created] = await tx
				.insert(actors)
				.values({
					type: spec.type,
					name: spec.name,
					description: spec.description,
					isSystem: spec.isSystem,
					systemPrompt: spec.systemPrompt.replaceAll('{{self_id}}', ''),
					llmProvider: spec.llmProvider,
					llmConfig: spec.llmConfig,
					tools: spec.tools,
					metadata: spec.metadata,
					createdBy,
				})
				.returning()

			if (!created) throw new Error('insert into actors returned no row')

			if (spec.systemPrompt.includes('{{self_id}}')) {
				await tx
					.update(actors)
					.set({ systemPrompt: spec.systemPrompt.replaceAll('{{self_id}}', created.id) })
					.where(eq(actors.id, created.id))
			}

			await tx.insert(workspaceMembers).values({
				workspaceId,
				actorId: created.id,
				role: 'member',
			})

			actorIds[agentId] = created.id
		} catch (err) {
			if (err instanceof SeedAgentError) throw err
			throw new SeedAgentError(agentId, err)
		}
	}

	return actorIds
}

/**
 * Idempotently ensures a Chief of Staff actor exists in the workspace,
 * creating it if missing. Returns its actor id either way, plus whether this
 * call was the one that created it (used to gate the one-time welcome
 * session kickoff in bootstrapDefaultAgents — must only fire once per
 * workspace, not on every idempotent re-run).
 */
export async function ensureChiefOfStaffActor(
	db: Tx,
	workspaceId: string,
	createdBy: string,
): Promise<{ actorId: string; isNew: boolean }> {
	const chiefSpec = resolveActorSpec('chief_of_staff')
	const [existing] = await db
		.select({ actorId: workspaceMembers.actorId })
		.from(workspaceMembers)
		.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
		.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.name, chiefSpec.name)))
		.limit(1)

	if (existing) return { actorId: existing.actorId, isNew: false }

	const [created] = await db
		.insert(actors)
		.values({
			type: chiefSpec.type,
			name: chiefSpec.name,
			description: chiefSpec.description,
			isSystem: chiefSpec.isSystem,
			systemPrompt: chiefSpec.systemPrompt.replaceAll('{{self_id}}', ''),
			llmProvider: chiefSpec.llmProvider,
			llmConfig: chiefSpec.llmConfig,
			tools: chiefSpec.tools,
			metadata: chiefSpec.metadata,
			createdBy,
		})
		.returning()

	if (!created) throw new Error('Failed to create Chief of Staff actor')

	await db.insert(workspaceMembers).values({
		workspaceId,
		actorId: created.id,
		role: 'member',
	})

	return { actorId: created.id, isNew: true }
}

/**
 * Pins `agentActorId` as the workspace's default chat agent, but only if
 * `settings.default_agent_id` isn't already set — never clobbers an
 * explicit choice (owner pick, or a prior run of this same function).
 * Returns whether it made a change.
 */
export async function pinDefaultAgentIfUnset(
	db: Tx,
	workspaceId: string,
	agentActorId: string,
): Promise<boolean> {
	const [ws] = await db
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
		.limit(1)

	const currentSettings = (ws?.settings ?? {}) as Record<string, unknown>
	if (currentSettings.default_agent_id != null) return false

	await db
		.update(workspaces)
		.set({ settings: { ...currentSettings, default_agent_id: agentActorId } })
		.where(eq(workspaces.id, workspaceId))

	return true
}

/**
 * Creates the workspace_skill row (+ S3 object) for `skill` if it doesn't
 * already exist in this workspace, and attaches it to `actorId`. Both
 * inserts use onConflictDoNothing so this is safe to call repeatedly for the
 * same actor/skill pair (e.g. Chief of Staff re-resolved via
 * ensureChiefOfStaffActor on every bootstrap run).
 */
export async function attachSkill(
	db: Database,
	agentStorage: AgentStorageManager,
	workspaceId: string,
	createdBy: string,
	actorId: string,
	skill: SeedSkill,
): Promise<void> {
	const skillId = await ensureWorkspaceSkill(db, agentStorage, workspaceId, createdBy, skill)
	if (!skillId) return
	try {
		await db
			.insert(agentSkills)
			.values({ actorId, workspaceSkillId: skillId })
			.onConflictDoNothing()
	} catch (err) {
		logger.error('Failed to create/attach skill during workspace bootstrap', {
			workspaceId,
			skill: skill.name,
			err,
		})
	}
}

/**
 * Creates the integration skills in a new workspace without attaching them to any agent: a
 * session stages them for agents that have access to the integration (see
 * lib/integrations/integration-skills.ts). Idempotent, and a skill the workspace already has
 * by that name is left as it is.
 */
export async function seedIntegrationSkills(
	db: Database,
	agentStorage: AgentStorageManager,
	workspaceId: string,
	createdBy: string,
): Promise<void> {
	for (const skill of INTEGRATION_SKILLS) {
		await ensureWorkspaceSkill(db, agentStorage, workspaceId, createdBy, skill)
	}
}

/** Returns the id of the workspace skill with this name, creating it from the seed if missing. */
export async function ensureWorkspaceSkill(
	db: Database,
	agentStorage: AgentStorageManager,
	workspaceId: string,
	createdBy: string | null,
	skill: SeedSkill,
): Promise<string | undefined> {
	try {
		let parsed: ReturnType<typeof parseSkillMd> | null = null
		try {
			parsed = parseSkillMd(skill.content)
		} catch {
			parsed = null
		}
		const description = parsed?.description ?? null
		const isValid = parsed !== null && skillNameSchema.safeParse(parsed.name).success

		const [existingSkill] = await db
			.select({ id: workspaceSkills.id })
			.from(workspaceSkills)
			.where(
				and(eq(workspaceSkills.workspaceId, workspaceId), eq(workspaceSkills.name, skill.name)),
			)
			.limit(1)

		let skillId = existingSkill?.id
		if (!skillId) {
			const newSkillId = randomUUID()
			const storageKey = workspaceSkillKey(workspaceId, newSkillId)
			const sizeBytes = Buffer.byteLength(skill.content, 'utf-8')

			const createdSkill = await db.transaction(async (tx) => {
				const [row] = await tx
					.insert(workspaceSkills)
					.values({
						id: newSkillId,
						workspaceId,
						name: skill.name,
						description,
						content: skill.content,
						storageKey,
						sizeBytes,
						isValid,
						// Lets the boot sync tell this copy is still the seeded text if the seed changes later.
						metadata: { [SEEDED_SKILL_HASH_KEY]: seededSkillHash(skill.content) },
						createdBy,
					})
					.onConflictDoNothing()
					.returning()

				if (!row) return null
				await agentStorage.putWorkspaceSkill(workspaceId, newSkillId, skill.content)
				return row
			})

			skillId = createdSkill?.id ?? existingSkill?.id
		}

		return skillId
	} catch (err) {
		logger.error('Failed to create/attach skill during workspace bootstrap', {
			workspaceId,
			skill: skill.name,
			err,
		})
		return undefined
	}
}

export async function bootstrapDefaultAgents(
	db: Database,
	agentStorage: AgentStorageManager,
	workspaceId: string,
	createdBy: string,
	sessionManager?: SessionManager,
): Promise<void> {
	// Map from $id → created actor UUID — used to wire triggers after all agents are seeded.
	const actorIdMap: Record<string, string> = {}

	// Seed system agents that live outside DEFAULT_WORKSPACE_AGENTS (Chief of
	// Staff). Workspace Coach is seeded synchronously by the workspace-create
	// paths, so its name-check below would only ever hit "existing" — Chief of
	// Staff is the one that actually needs post-commit seeding via this
	// function. Idempotent per workspace via the actors.name check.
	let chiefId: string | null = null
	let chiefIsNew = false
	try {
		const result = await ensureChiefOfStaffActor(db, workspaceId, createdBy)
		chiefId = result.actorId
		chiefIsNew = result.isNew
	} catch (err) {
		logger.error('Failed to create Chief of Staff during workspace bootstrap', {
			workspaceId,
			err,
		})
	}

	// Pin Chief of Staff as the workspace's default chat agent if nothing has
	// claimed that slot yet. No-op for workspaces that already have a
	// default_agent_id (e.g. dev-bootstrap already set it synchronously, or an
	// owner picked a different default).
	if (chiefId) {
		actorIdMap.chief_of_staff = chiefId
		await pinDefaultAgentIfUnset(db, workspaceId, chiefId)
		for (const skill of CHIEF_OF_STAFF_DEFAULT.skills ?? []) {
			await attachSkill(db, agentStorage, workspaceId, createdBy, chiefId, skill)
		}
	}

	// Workspace Coach was already seeded synchronously by the caller (see
	// workspaces.ts / actors.ts / dev-bootstrap.ts) — resolve its actor id here
	// so triggers targeting it can be wired below.
	const [coachRow] = await db
		.select({ actorId: workspaceMembers.actorId })
		.from(workspaceMembers)
		.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				eq(actors.name, WORKSPACE_COACH_DEFAULT.name),
			),
		)
		.limit(1)
	if (coachRow) {
		actorIdMap.workspace_coach = coachRow.actorId
		for (const skill of WORKSPACE_COACH_DEFAULT.skills ?? []) {
			await attachSkill(db, agentStorage, workspaceId, createdBy, coachRow.actorId, skill)
		}
	}

	for (const agent of DEFAULT_WORKSPACE_AGENTS) {
		// Idempotent: check if an actor with this name already exists in the workspace.
		const [existing] = await db
			.select({ actorId: workspaceMembers.actorId })
			.from(workspaceMembers)
			.innerJoin(actors, eq(workspaceMembers.actorId, actors.id))
			.where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(actors.name, agent.name)))
			.limit(1)

		let actorId: string

		if (existing) {
			actorId = existing.actorId
			actorIdMap[agent.$id] = actorId
		} else {
			const systemPrompt = agent.systemPrompt.replaceAll('{{self_id}}', '')

			const [created] = await db
				.insert(actors)
				.values({
					type: 'agent',
					name: agent.name,
					description: agent.description ?? null,
					systemPrompt,
					tools: (agent.tools ?? null) as Record<string, unknown> | null,
					llmConfig: (agent.llmConfig ?? null) as Record<string, unknown> | null,
					createdBy,
				})
				.returning()

			if (!created) {
				logger.error('Failed to create agent during workspace bootstrap', {
					workspaceId,
					agentName: agent.name,
				})
				continue
			}

			actorId = created.id
			actorIdMap[agent.$id] = actorId

			// Patch own ID into the system prompt now that we have it.
			if (agent.systemPrompt.includes('{{self_id}}')) {
				await db
					.update(actors)
					.set({ systemPrompt: agent.systemPrompt.replaceAll('{{self_id}}', created.id) })
					.where(eq(actors.id, created.id))
			}

			await db.insert(workspaceMembers).values({ workspaceId, actorId, role: 'member' })
		}

		// Seed skills for this agent. Both inserts use onConflictDoNothing so
		// this is idempotent across repeated bootstrap runs.
		for (const skill of agent.skills ?? []) {
			await attachSkill(db, agentStorage, workspaceId, createdBy, actorId, skill)
		}
	}

	// Skills that belong to an integration: no agent carries them, sessions stage them on access.
	await seedIntegrationSkills(db, agentStorage, workspaceId, createdBy)

	// Create triggers for all seeded agents. Track each trigger's id by name so
	// the default loops below (whose steps reference triggers by name) can wire
	// metadata.trigger_ids without a second lookup pass.
	const triggerIdByName: Record<string, string> = {}
	for (const trigger of DEFAULT_WORKSPACE_TRIGGERS) {
		const targetActorId = actorIdMap[trigger.targetActor$id]
		if (!targetActorId) continue

		// Idempotent: skip if a trigger with this name already exists in the workspace.
		const [existingTrigger] = await db
			.select({ id: triggers.id })
			.from(triggers)
			.where(and(eq(triggers.workspaceId, workspaceId), eq(triggers.name, trigger.name)))
			.limit(1)

		if (existingTrigger) {
			triggerIdByName[trigger.name] = existingTrigger.id
			continue
		}

		// If the seed prompt references its own trigger id via {{trigger_id}},
		// pre-generate the UUID and interpolate before insert so the agent has
		// a literal id to pass to update_trigger for self-disable. Used by the
		// onboarding-only Chief of Staff triggers that must fire once per
		// workspace and disable themselves afterwards.
		const referencesTriggerId = trigger.actionPrompt.includes('{{trigger_id}}')
		const preGeneratedId = referencesTriggerId ? randomUUID() : undefined
		const actionPrompt = preGeneratedId
			? trigger.actionPrompt.replaceAll('{{trigger_id}}', preGeneratedId)
			: trigger.actionPrompt

		try {
			const [created] = await db
				.insert(triggers)
				.values({
					...(preGeneratedId ? { id: preGeneratedId } : {}),
					workspaceId,
					name: trigger.name,
					type: trigger.type,
					config: trigger.config as Record<string, unknown>,
					actionPrompt,
					targetActorId,
					enabled: trigger.enabled,
					createdBy,
				})
				.returning({ id: triggers.id })

			if (created) triggerIdByName[trigger.name] = created.id
		} catch (err) {
			logger.error('Failed to create trigger during workspace bootstrap', {
				workspaceId,
				triggerName: trigger.name,
				err,
			})
		}
	}

	// Create the default Loop objects (Workspace improvements),
	// wiring metadata.trigger_ids to the triggers seeded above. Idempotent per
	// workspace via the objects.title check, mirroring the agent/trigger checks
	// above.
	for (const loop of DEFAULT_WORKSPACE_LOOPS) {
		const [existingLoop] = await db
			.select({ id: objects.id })
			.from(objects)
			.where(
				and(
					eq(objects.workspaceId, workspaceId),
					eq(objects.type, 'loop'),
					eq(objects.title, loop.name),
				),
			)
			.limit(1)

		if (existingLoop) continue

		const triggerIds = loop.triggerNames
			.map((name) => triggerIdByName[name])
			.filter((id): id is string => Boolean(id))

		if (triggerIds.length === 0) {
			logger.error('Skipped seeding default loop — none of its triggers were created', {
				workspaceId,
				loopName: loop.name,
			})
			continue
		}

		try {
			const [created] = await db
				.insert(objects)
				.values({
					workspaceId,
					type: 'loop',
					title: loop.name,
					content: loop.content,
					status: 'pilot',
					createdBy,
					metadata: {
						entry_condition: loop.entryCondition,
						close_condition: loop.closeCondition,
						trigger_ids: triggerIds,
					},
				})
				.returning()

			if (!created) {
				logger.error('Failed to create default loop object during workspace bootstrap', {
					workspaceId,
					loopName: loop.name,
				})
				continue
			}

			await recordEvent(db, {
				workspaceId,
				actorId: createdBy,
				action: 'created',
				entityType: 'loop',
				entityId: created.id,
				data: created,
			})
		} catch (err) {
			logger.error('Failed to create default loop during workspace bootstrap', {
				workspaceId,
				loopName: loop.name,
				err,
			})
		}
	}

	// Seed default knowledge objects — the onboarding checklist and any future
	// template-provisioned knowledge. Idempotent per workspace via
	// `metadata.seed_slug`, NOT title: a user who renames the checklist in the
	// UI keeps the same slug and therefore the same row on re-bootstrap, so a
	// title match would let a rename mint a duplicate that poisons the workspace.
	// createdBy is chiefId when Chief of Staff exists; the top-level bootstrap
	// createdBy (the workspace owner) is only used if CoS seeding failed above.
	for (const seed of DEFAULT_WORKSPACE_KNOWLEDGE) {
		const [existing] = await db
			.select({ id: objects.id })
			.from(objects)
			.where(
				and(
					eq(objects.workspaceId, workspaceId),
					eq(objects.type, 'knowledge'),
					sql`${objects.metadata}->>'seed_slug' = ${seed.seedSlug}`,
				),
			)
			.limit(1)

		if (existing) continue

		try {
			const [created] = await db
				.insert(objects)
				.values({
					workspaceId,
					type: 'knowledge',
					title: seed.title,
					content: seed.body,
					status: 'draft',
					createdBy: chiefId ?? createdBy,
					metadata: { seed_slug: seed.seedSlug },
				})
				.returning()

			if (!created) {
				logger.error('Failed to create default knowledge object during workspace bootstrap', {
					workspaceId,
					seedSlug: seed.seedSlug,
				})
				continue
			}

			await recordEvent(db, {
				workspaceId,
				actorId: chiefId ?? createdBy,
				action: 'created',
				entityType: 'knowledge',
				entityId: created.id,
				data: created,
			})
		} catch (err) {
			logger.error('Failed to seed default knowledge during workspace bootstrap', {
				workspaceId,
				seedSlug: seed.seedSlug,
				err,
			})
		}
	}

	// Kick off Chief of Staff's welcome + first-pass-research session directly —
	// do NOT rely on an `actor.created` event trigger for this. The owner's
	// actor row is inserted (and this function is invoked) before any of the
	// triggers above exist, and actor creation doesn't emit an audit event at
	// all today, so the "New workspace — welcome & first-pass research" event
	// trigger can never actually catch this moment live. Only fires the first
	// time Chief of Staff is created for this workspace (chiefIsNew), so
	// idempotent re-runs of this function (e.g. a template backfill on an
	// existing workspace) never re-kick the welcome session.
	if (chiefIsNew && chiefId && sessionManager && !shouldSkipOnboardingKickoff()) {
		const [owner] = await db
			.select({ name: actors.name, email: actors.email })
			.from(actors)
			.where(eq(actors.id, createdBy))
			.limit(1)

		startSession({
			workspaceId,
			actorId: chiefId,
			callerKind: 'internal',
			actionPrompt: buildChiefOfStaffKickoffPrompt(owner ?? {}),
			createdBy,
			// Welcome kickoff has no originating object.
			initiatedFromObjectId: null,
			await: 'none',
		}).catch((err) =>
			logger.error('Failed to kick off Chief of Staff welcome session during workspace bootstrap', {
				workspaceId,
				err,
			}),
		)
	}
}

/**
 * Marketplace flows every new workspace starts with. Each is installed the way a
 * person installing it from the marketplace gets it (an `installed_loops` row, the
 * bundle's agents, triggers, skills and tabs), so the marketplace shows it as
 * installed and pushes later versions to it, rather than a hand-made copy.
 */
const DEFAULT_MARKETPLACE_LOOP_SLUGS = [
	KNOWLEDGE_WIKI_LOOP_SLUG,
	WORKSPACE_IMPROVEMENTS_LOOP_SLUG,
] as const

/**
 * Installs the default marketplace flows into a workspace. Runs post-commit and
 * never throws: a flow that fails to install is logged and skipped, so signup and
 * workspace creation are never failed by it. Safe to run twice — a flow the
 * workspace already has installed is left alone.
 *
 * A slug missing from `marketplace_loops` (the marketplace seed has not run) is
 * logged and skipped as well.
 *
 * With `startChecklist`, a flow that ships a checklist gets its driver started on it right after
 * the install commits (best effort, never throws). Off by default: the caller turns it on only
 * when the workspace may run sessions yet, so a workspace waiting for its card starts nothing.
 */
export async function installDefaultMarketplaceLoops(
	db: Database,
	agentStorage: AgentStorageManager,
	storageProvider: StorageProvider,
	workspaceId: string,
	actorId: string,
	options: { startChecklist?: boolean } = {},
): Promise<void> {
	for (const slug of DEFAULT_MARKETPLACE_LOOP_SLUGS) {
		try {
			const [loop] = await db
				.select()
				.from(marketplaceLoops)
				.where(eq(marketplaceLoops.slug, slug))
				.limit(1)

			if (!loop || loop.retiredAt) {
				logger.error('Skipped default marketplace flow — not in the marketplace', {
					workspaceId,
					slug,
				})
				continue
			}

			const [existing] = await db
				.select({ id: installedLoops.id })
				.from(installedLoops)
				.where(
					and(
						eq(installedLoops.workspaceId, workspaceId),
						eq(installedLoops.sourceLoopId, loop.id),
					),
				)
				.limit(1)
			if (existing) continue

			const items = await db
				.select()
				.from(marketplaceLoopItems)
				.where(eq(marketplaceLoopItems.loopId, loop.id))

			const { installed, provisioned, checklistStart } = await db.transaction((tx) =>
				installLoopInTransaction(tx, {
					workspaceId,
					actorId,
					loop,
					items,
					agentStorage,
					storageProvider,
				}),
			)

			if (installed.objectId) {
				await autoSubscribe(db, {
					workspaceId,
					actorId,
					entityType: 'object',
					entityId: installed.objectId,
					source: 'author',
				})
			}

			logger.info('Default marketplace flow installed', {
				workspaceId,
				slug,
				installedLoopId: installed.id,
				provisioned,
			})

			if (
				options.startChecklist &&
				checklistStart &&
				installed.objectId &&
				!shouldSkipOnboardingKickoff()
			) {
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
		} catch (err) {
			logger.error('Failed to install default marketplace flow during workspace bootstrap', {
				workspaceId,
				slug,
				err,
			})
		}
	}
}

/** Lowercased part after the last "@", or undefined if there is no usable domain. */
function emailDomain(email: string | null | undefined): string | undefined {
	if (!email?.includes('@')) return undefined
	const domain = email
		.slice(email.lastIndexOf('@') + 1)
		.trim()
		.toLowerCase()
	return domain || undefined
}

/** provisionWorkspace was asked for onlyIfNoMembership and the owner already has a workspace. */
export class AlreadyMemberError extends Error {
	constructor() {
		super('The owner already belongs to a workspace')
		this.name = 'AlreadyMemberError'
	}
}

/**
 * The single, canonical "make a fully-provisioned workspace" path.
 *
 * Every caller that mints a workspace — signup (`POST /api/actors`), explicit
 * creation (`POST /api/workspaces`), and the dev auto-bootstrap — goes through
 * this so a workspace is never half-furnished depending on which door it came
 * in by. Previously each path hand-rolled its own subset: signup seeded only
 * Workspace Coach in-transaction and left the rest to a post-commit call,
 * dev-bootstrap seeded Coach + Chief of Staff, and only the workspaces route
 * seeded the full roster in-transaction or emitted `workspace_created`.
 *
 * In-transaction (rolled back as a unit on failure):
 *   - the `workspaces` row + the owner's `workspace_members` row
 *   - all five default agent actors and their membership rows
 *   - pinning Chief of Staff as `settings.default_agent_id`
 *
 * Post-commit (each step non-fatal — these hit S3 / PostHog / the container
 * runtime, none of which can participate in a DB transaction):
 *   - the `workspace_created` analytics event
 *   - skills, workspace_skill files, triggers, the default Loop objects, and the
 *     default marketplace flow installs (Knowledge Wiki)
 *   - Chief of Staff's welcome + first-pass-research session
 *
 * `bootstrapDefaultAgents` is awaited rather than fired-and-forgotten: callers
 * hand the workspace straight to a user (or to an agent that immediately lists
 * its triggers), and racing that against skill/trigger/loop seeding is what
 * made freshly-created workspaces look emptier than freshly-signed-up ones.
 *
 * Throws SeedAgentError if a default agent fails to seed, so the caller can
 * surface which agent broke instead of a generic 500.
 */
export async function provisionWorkspace(params: {
	db: Database
	agentStorage: AgentStorageManager | undefined
	/** Needed to write the pages of marketplace flows the workspace starts with; without it those flows are skipped. */
	storageProvider?: StorageProvider
	sessionManager: SessionManager | undefined
	name: string
	ownerActorId: string
	/** Raw settings from the request body, if any — parsed and merged here. */
	settings?: unknown
	/**
	 * The sign-up that made this workspace goes through the card step (bet "A card to start a
	 * 7-day trial"): the workspace starts waiting for a card, so no session starts, and the Chief
	 * of Staff welcome is held back until the trial starts (`startChiefOfStaffWelcome`).
	 */
	awaitingCard?: boolean
	/**
	 * Make the workspace only if the owner has none yet, decided inside the transaction that
	 * holds the owner's lock, so two parallel calls make one. When the owner already belongs to a
	 * workspace nothing is written and AlreadyMemberError is thrown. Used by the outsider sign-in.
	 */
	onlyIfNoMembership?: boolean
}): Promise<typeof workspaces.$inferSelect | null> {
	const { db, agentStorage, storageProvider, sessionManager, name, ownerActorId, awaitingCard } =
		params

	// Every workspace is provisioned on the trial tier — `billing` is written
	// only by the Stripe webhook and /api/billing/*. POST /api/workspaces
	// rejects a caller-supplied `billing` outright; this strip is the
	// chokepoint that also covers signup and the dev bootstrap, and keeps a
	// future caller from reopening the hole. It matters doubly because
	// `candidatePlan` below is derived from these settings, so an unstripped
	// `billing.plan` would let the request validate its own ownership cap.
	const requestedSettings =
		params.settings && typeof params.settings === 'object' && !Array.isArray(params.settings)
			? (({ billing: _ignored, ...rest }) => rest)(params.settings as Record<string, unknown>)
			: params.settings

	const parsedSettings = workspaceSettingsSchema.parse(requestedSettings ?? {})
	// The request may carry LLM keys in plain text; the row only ever holds sealed ones.
	const settings = sealWorkspaceLlmSecrets(
		applyModuleDefaults(parsedSettings, parsedSettings.enabled_modules),
	)
	// Written here, after the strip above, never taken from the request.
	if (awaitingCard) settings.billing = { plan: 'trial', trial_state: 'awaiting_card' }

	let chiefOfStaffId: string | undefined

	const candidatePlan = resolvePlanTier(settings)

	const workspace = await db.transaction(async (tx) => {
		// Serializes ownership-cap claims for this actor against any concurrent
		// workspace creation / transfer-ownership acceptance racing the same
		// actor's cap. See lockActorForOwnershipClaim's docstring.
		await lockActorForOwnershipClaim(tx, ownerActorId)

		if (params.onlyIfNoMembership) {
			const [already] = await tx
				.select({ workspaceId: workspaceMembers.workspaceId })
				.from(workspaceMembers)
				.where(eq(workspaceMembers.actorId, ownerActorId))
				.limit(1)
			if (already) throw new AlreadyMemberError()
		}

		const ownedPlans = await ownedWorkspacePlans(tx, ownerActorId)
		const effectiveTier = computeEffectiveTier(ownedPlans, candidatePlan)
		const cap = ownershipCapForTier(effectiveTier)
		if (cap !== null && ownedPlans.length >= cap) {
			throw new OwnershipCapExceededError({
				actorId: ownerActorId,
				effectiveTier,
				used: ownedPlans.length,
				cap,
			})
		}

		const [ws] = await tx
			.insert(workspaces)
			.values({ name, settings, createdBy: ownerActorId, billingOwnerId: ownerActorId })
			.returning()

		if (!ws) {
			// An insert...returning() that yields no row is an anomaly, not an
			// expected branch. Log it here so the generic 500 the callers turn
			// this into is traceable to a cause.
			logger.error('provisionWorkspace: workspaces insert returned no row', {
				name,
				ownerActorId,
			})
			return null
		}

		await tx.insert(workspaceMembers).values({
			workspaceId: ws.id,
			actorId: ownerActorId,
			role: 'owner',
		})

		const agentIds = await seedDefaultAgentActors(tx, ws.id, ownerActorId)
		chiefOfStaffId = agentIds.chief_of_staff

		// Pin Chief of Staff as the default chat agent unless the caller
		// explicitly requested a different (or no) default in the create body.
		if (parsedSettings.default_agent_id === undefined && agentIds.chief_of_staff) {
			const nextSettings = { ...settings, default_agent_id: agentIds.chief_of_staff }
			await tx.update(workspaces).set({ settings: nextSettings }).where(eq(workspaces.id, ws.id))
			ws.settings = nextSettings
		}

		return ws
	})

	if (!workspace) return null

	// The workspace is already committed, so a failed owner lookup must never
	// fail provisioning — the event just goes out without owner_email_domain.
	// Read here, once, rather than reusing the welcome-session read below: that
	// one is gated on sessionManager and may not run.
	let ownerEmailDomain: string | undefined
	try {
		const [ownerRow] = await db
			.select({ email: actors.email })
			.from(actors)
			.where(eq(actors.id, ownerActorId))
			.limit(1)
		ownerEmailDomain = emailDomain(ownerRow?.email)
	} catch (err) {
		logger.warn(
			'provisionWorkspace: owner email lookup failed — sending workspace_created without owner_email_domain',
			{ workspaceId: workspace.id, err },
		)
	}

	// Fire-and-forget by design — the analytics client never throws (see posthog.ts).
	// Only the domain is sent; the full address is PII and stays out of PostHog.
	void capturePosthogEvent('workspace_created', workspace.id, {
		workspace_id: workspace.id,
		workspace_name: workspace.name,
		created_by: ownerActorId,
		...(ownerEmailDomain ? { owner_email_domain: ownerEmailDomain } : {}),
	})

	// The default agents are the workspace's first agents, made by onboarding.
	// Agents a person adds later are counted by `agent_created` (source person).
	void capturePosthogEvent('first_agent_created', ownerActorId, {
		workspace_id: workspace.id,
		actor_id: ownerActorId,
		agent_id: chiefOfStaffId,
		source: 'onboarding',
	})
	void trackOnboardingStep({
		workspaceId: workspace.id,
		humanId: ownerActorId,
		step: 'first_agent',
	})

	// The actor + member rows are already committed above, so this call is a
	// no-op for actors (its name check hits every one) and only writes
	// workspace_skills + agent_skills + triggers + the default loop objects.
	if (agentStorage) {
		await bootstrapDefaultAgents(
			db,
			agentStorage,
			workspace.id,
			ownerActorId,
			sessionManager,
		).catch((err) => logger.error('workspace bootstrap failed', { workspaceId: workspace.id, err }))

		// Marketplace flows a new workspace starts with (Knowledge Wiki). After the bootstrap
		// above so its skills exist first; never fails provisioning.
		if (storageProvider) {
			await installDefaultMarketplaceLoops(
				db,
				agentStorage,
				storageProvider,
				workspace.id,
				ownerActorId,
				// Same gate as the Chief of Staff welcome below: no sessions without a session
				// manager, and none while the workspace waits for its card.
				{ startChecklist: Boolean(sessionManager) && !awaitingCard },
			)
		} else {
			logger.warn('provisionWorkspace: no storageProvider — skipped default marketplace flows', {
				workspaceId: workspace.id,
			})
		}
	} else {
		// Not a silent branch: without agentStorage the workspace ships with its
		// agents but no skills, no triggers and no default Loop objects. That is
		// a wiring bug everywhere except tests that deliberately opt out.
		logger.warn('provisionWorkspace: no agentStorage — skipped skills, triggers and loops', {
			workspaceId: workspace.id,
		})
	}

	// The workspace's pair of support chats (its copy and ours). Quiet: never fails provisioning, and
	// nothing happens when the relay is not configured. Our copy stays out of the list until written to.
	await ensureSupportChatPairQuietly(db, workspace.id)

	// Skills, triggers and the default loops are in place: the workspace is ready to use.
	void trackOnboardingStep({
		workspaceId: workspace.id,
		humanId: ownerActorId,
		step: 'workspace_ready',
	})

	// Chief of Staff was seeded synchronously above, so bootstrapDefaultAgents
	// only ever sees it as pre-existing (chiefIsNew === false) and skips its own
	// kickoff — fire the welcome session here instead. It can't be driven by an
	// `actor.created` event trigger either: the owner's actor row predates every
	// trigger in this workspace.
	// A workspace waiting for its card starts no session: the welcome runs once the trial starts.
	if (chiefOfStaffId && sessionManager && !shouldSkipOnboardingKickoff() && !awaitingCard) {
		await startChiefOfStaffWelcome(db, workspace.id, ownerActorId, chiefOfStaffId)
	}

	return workspace
}

/**
 * Starts Chief of Staff's welcome session for a new workspace. Fire-and-forget: a failure is
 * logged, never thrown, because the workspace is already usable without the welcome.
 */
export async function startChiefOfStaffWelcome(
	db: Database,
	workspaceId: string,
	ownerActorId: string,
	chiefOfStaffId: string,
): Promise<void> {
	const [owner] = await db
		.select({ name: actors.name, email: actors.email })
		.from(actors)
		.where(eq(actors.id, ownerActorId))
		.limit(1)

	startSession({
		workspaceId,
		actorId: chiefOfStaffId,
		callerKind: 'internal',
		actionPrompt: buildChiefOfStaffKickoffPrompt(owner ?? {}),
		createdBy: ownerActorId,
		// Welcome kickoff has no originating object.
		initiatedFromObjectId: null,
		await: 'none',
	}).catch((err) => logger.error('Chief of Staff welcome session failed', { workspaceId, err }))
}
