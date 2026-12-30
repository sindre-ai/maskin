import type { Database, Transaction } from '@maskin/db'
import {
	actors,
	installedLoops,
	type integrations,
	marketplaceLoopItems,
	triggers,
	workspaceMembers,
	workspaceSkills,
} from '@maskin/db/schema'
import {
	CHIEF_OF_STAFF_DEFAULT,
	ROLE_ACTOR_PREFIX,
	WORKSPACE_COACH_DEFAULT,
	WORKSPACE_IMPROVEMENTS_ROLE_CHIEF_OF_STAFF,
	WORKSPACE_IMPROVEMENTS_ROLE_COACH,
} from '@maskin/shared'
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import { logger } from '../lib/logger'
import { LLM_CONFIG_ALLOWLIST, dropLegacyBrowserFlag } from '../lib/marketplace-loops/loop-snapshot'

/**
 * Shared provisioning helpers for the marketplace. Both the install endpoint
 * (`POST /api/installed-loops`) and the version-push cron (`LoopVersionPusher`)
 * build element rows from `marketplace_loop_items` snapshots — they must
 * produce identical rows or the cron will overwrite installs with subtly
 * different shapes on the next tick.
 */

export type MarketplaceItemType = 'actor' | 'trigger' | 'skill' | 'integration'

type DbHandle = Database | Transaction

/**
 * Find an actor the workspace already has that was provisioned from the same
 * marketplace source item (`metadata.source_item_id` keyed on the publisher's
 * actor id, the same identity the single-item install route uses). Reusing it
 * instead of inserting a clone is the dedup guard for loop installs: repeat or
 * overlapping loops that bundle the same agent must leave exactly one copy per
 * workspace. The workspace-membership join scopes the match — actors are global
 * identities, so a copy provisioned into another workspace must not be reused
 * here.
 */
export async function findProvisionedActorBySourceItem(
	db: DbHandle,
	workspaceId: string,
	sourceItemId: string,
): Promise<{ id: string; systemPrompt: string | null } | undefined> {
	// systemPrompt is selected so the version pusher's reuse path can check it before overwriting.
	const [row] = await db
		.select({ id: actors.id, systemPrompt: actors.systemPrompt })
		.from(actors)
		.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				sql`${actors.metadata}->>'source_item_id' = ${sourceItemId}`,
			),
		)
		.limit(1)
	return row
}

// Role ids a bundle may use in place of an agent it does not ship, and the name of the system agent
// every workspace seeds for each. Install and the version push bind triggers and skills that name a
// role to that agent; the bundle never carries its prompt, so a push cannot overwrite it.
const ROLE_AGENT_NAMES: Record<string, string> = {
	[WORKSPACE_IMPROVEMENTS_ROLE_COACH]: WORKSPACE_COACH_DEFAULT.name,
	[WORKSPACE_IMPROVEMENTS_ROLE_CHIEF_OF_STAFF]: CHIEF_OF_STAFF_DEFAULT.name,
}

/** True for an id that stands for a workspace agent by role, not for a bundled item. */
export function isRoleActorId(id: unknown): id is string {
	return typeof id === 'string' && id.startsWith(ROLE_ACTOR_PREFIX)
}

/**
 * Resolves each role id to the workspace's own system agent of that name, as a role id to local
 * actor id map. A role is bound only when exactly one agent matches. With none or several it is
 * left out (and logged), so its triggers are skipped by the caller, its skills bind to nobody, and
 * an agent is never picked from several.
 */
export async function resolveRoleActors(
	db: DbHandle,
	workspaceId: string,
	roleIds: Iterable<string>,
): Promise<Map<string, string>> {
	const resolved = new Map<string, string>()
	for (const roleId of new Set(roleIds)) {
		const name = ROLE_AGENT_NAMES[roleId]
		if (!name) continue
		const rows = await db
			.select({ id: actors.id })
			.from(actors)
			.innerJoin(workspaceMembers, eq(workspaceMembers.actorId, actors.id))
			.where(
				and(
					eq(workspaceMembers.workspaceId, workspaceId),
					eq(actors.name, name),
					eq(actors.isSystem, true),
				),
			)
			.limit(2)
		const [row] = rows
		if (rows.length === 1 && row) {
			resolved.set(roleId, row.id)
		} else {
			logger.warn('Marketplace role not bound: expected exactly one matching agent', {
				workspaceId,
				roleId,
				matches: rows.length,
			})
		}
	}
	return resolved
}

/** The role ids named by a bundle's trigger targets and skill attachments. */
export function roleIdsOfItems(
	items: Array<{ itemType: string; itemSnapshot: unknown }>,
): Set<string> {
	const roles = new Set<string>()
	for (const item of items) {
		const snapshot = (item.itemSnapshot as Record<string, unknown> | null) ?? {}
		if (item.itemType === 'trigger') {
			const target = snapshot.targetActorId ?? snapshot.target_actor_id
			if (isRoleActorId(target)) roles.add(target)
		}
		if (item.itemType === 'skill' && Array.isArray(snapshot.attachedActorIds)) {
			for (const id of snapshot.attachedActorIds) if (isRoleActorId(id)) roles.add(id)
		}
	}
	return roles
}

export function sourceItemIdOf(metadata: unknown): string | null {
	const meta = (metadata as Record<string, unknown> | null) ?? {}
	return typeof meta.source_item_id === 'string' ? meta.source_item_id : null
}

/**
 * Find a skill the workspace already has that was provisioned from the same
 * marketplace source item. Mirrors `findProvisionedActorBySourceItem` — two
 * loops can legitimately bundle the same shared skill (e.g. a common
 * "consult-knowledge" skill), and `workspace_skills` has a `(workspace_id,
 * name)` unique index, so a bare insert on the second install would collide.
 * Reusing the existing row instead of cloning is the dedup guard.
 */
export async function findProvisionedSkillBySourceItem(
	db: DbHandle,
	workspaceId: string,
	sourceItemId: string,
): Promise<{ id: string } | undefined> {
	const [row] = await db
		.select({ id: workspaceSkills.id })
		.from(workspaceSkills)
		.where(
			and(
				eq(workspaceSkills.workspaceId, workspaceId),
				sql`${workspaceSkills.metadata}->>'source_item_id' = ${sourceItemId}`,
			),
		)
		.limit(1)
	return row
}

/**
 * Find a skill the workspace already has by name, regardless of provenance.
 * Two loops published independently (different `source_item_id`s) can still
 * bundle a skill with the same name — not "the same" shared item by identity,
 * but the `(workspace_id, name)` unique index treats them as one anyway. This
 * is the fallback dedup guard for that case: reuse the existing row instead of
 * refusing the install. Matches on name alone (not scoped to
 * marketplace-provisioned rows) because the constraint itself isn't scoped —
 * a manually-created skill with the same name blocks a bare insert too.
 */
export async function findWorkspaceSkillByName(
	db: DbHandle,
	workspaceId: string,
	name: string,
): Promise<{ id: string } | undefined> {
	const [row] = await db
		.select({ id: workspaceSkills.id })
		.from(workspaceSkills)
		.where(and(eq(workspaceSkills.workspaceId, workspaceId), eq(workspaceSkills.name, name)))
		.limit(1)
	return row
}

export type ProvisionedActorRef = {
	id: string
	sourceItemId: string | null
}

/**
 * Ownership-aware partitioning of an install's provisioned actors, shared by
 * the full-uninstall route and the version-push cron's removes pass.
 *
 * The dedup guard makes one actor row shareable by several installed loops,
 * but the actor's `metadata.installed_loop_id` only names the loop that first
 * provisioned it — so removing that loop (uninstall or publisher dropping the
 * agent from the next version) must not cascade-delete a row another live loop
 * still references. An actor is KEPT when any other currently-installed loop in
 * the workspace references it: by bundling the same `source_item_id` (the
 * dedup identity) or by running a provisioned trigger whose `targetActorId` is
 * the local row. Kept actors are rehomed to one of those referencing installs
 * (`installed_loop_id` transferred, `forked_from_installed_loop_id` cleared) so
 * a later removal of *that* install can still retire the actor once no
 * references remain. The caller cascade-deletes `deleted` only; the rehome
 * update is applied here inside `tx` before this returns.
 */
export async function partitionProvisionedActors(
	tx: DbHandle,
	workspaceId: string,
	installId: string,
	actorsToPartition: ProvisionedActorRef[],
): Promise<{ deleted: string[]; kept: Array<{ id: string; rehomedTo: string }> }> {
	const deleted: string[] = []
	const kept: Array<{ id: string; rehomedTo: string }> = []

	if (actorsToPartition.length === 0) return { deleted, kept }

	const sourceItemIds = actorsToPartition
		.map((a) => a.sourceItemId)
		.filter((s): s is string => s !== null)
	const bundleRefs = await findReferencingInstalls(tx, workspaceId, installId, sourceItemIds)
	const triggerRefs = await findTriggerReferencingInstalls(
		tx,
		workspaceId,
		installId,
		actorsToPartition.map((a) => a.id),
	)

	for (const actor of actorsToPartition) {
		const liveInstallIds = new Set([
			...(actor.sourceItemId ? (bundleRefs.get(actor.sourceItemId) ?? []) : []),
			...(triggerRefs.get(actor.id) ?? []),
		])
		const [rehomeTo] = [...liveInstallIds]
		if (!rehomeTo) {
			deleted.push(actor.id)
			continue
		}
		await rehomeActorOwnership(tx, actor.id, rehomeTo)
		kept.push({ id: actor.id, rehomedTo: rehomeTo })
	}

	return { deleted, kept }
}

export type ProvisionedSkillRef = {
	id: string
	sourceItemId: string | null
	name: string
}

/**
 * Ownership-aware partitioning of an install's provisioned skills, mirroring
 * `partitionProvisionedActors` for the skill dedup guard above. A skill is
 * KEPT when another currently-installed loop in the workspace still bundles
 * the same `source_item_id` (the "genuinely the same shared item" case) OR
 * bundles a *different* skill item with the same `name` (the name-collision
 * reuse case handled by `findWorkspaceSkillByName` at provisioning time) —
 * either loop would reach for this same row on its next install/push. Skills
 * have no trigger-style dependency (unlike actors, which can be kept alive by
 * a live trigger's `targetActorId` even without a bundle match), so the
 * bundle checks alone are sufficient. Kept skills are rehomed to one of the
 * referencing installs so a later removal of *that* install can still retire
 * the skill once no references remain.
 */
export async function partitionProvisionedSkills(
	tx: DbHandle,
	workspaceId: string,
	installId: string,
	skillsToPartition: ProvisionedSkillRef[],
): Promise<{ deleted: string[]; kept: Array<{ id: string; rehomedTo: string }> }> {
	const deleted: string[] = []
	const kept: Array<{ id: string; rehomedTo: string }> = []

	if (skillsToPartition.length === 0) return { deleted, kept }

	const sourceItemIds = skillsToPartition
		.map((s) => s.sourceItemId)
		.filter((s): s is string => s !== null)
	const [bundleRefs, nameRefs] = await Promise.all([
		findReferencingInstalls(tx, workspaceId, installId, sourceItemIds),
		findReferencingInstallsBySkillName(
			tx,
			workspaceId,
			installId,
			skillsToPartition.map((s) => s.name),
		),
	])

	for (const skill of skillsToPartition) {
		const liveInstallIds = new Set([
			...(skill.sourceItemId ? (bundleRefs.get(skill.sourceItemId) ?? []) : []),
			...(nameRefs.get(skill.name) ?? []),
		])
		const [rehomeTo] = [...liveInstallIds]
		if (!rehomeTo) {
			deleted.push(skill.id)
			continue
		}
		await rehomeSkillOwnership(tx, skill.id, rehomeTo)
		kept.push({ id: skill.id, rehomedTo: rehomeTo })
	}

	return { deleted, kept }
}

/**
 * Installed loops (other than `installId`) in `workspaceId` whose source loop
 * bundles any of `sourceItemIds` — the marketplace side of the dedup identity.
 * A loop that still bundles the item would reach for the same actor row on its
 * next install/push, so the row must survive this install's removal.
 */
async function findReferencingInstalls(
	db: DbHandle,
	workspaceId: string,
	installId: string,
	sourceItemIds: string[],
): Promise<Map<string, string[]>> {
	const refs = new Map<string, string[]>()
	if (sourceItemIds.length === 0) return refs
	const rows = await db
		.select({
			sourceItemId: marketplaceLoopItems.sourceItemId,
			installId: installedLoops.id,
		})
		.from(installedLoops)
		.innerJoin(marketplaceLoopItems, eq(marketplaceLoopItems.loopId, installedLoops.sourceLoopId))
		.where(
			and(
				eq(installedLoops.workspaceId, workspaceId),
				ne(installedLoops.id, installId),
				inArray(marketplaceLoopItems.sourceItemId, sourceItemIds),
			),
		)
	for (const row of rows) {
		const list = refs.get(row.sourceItemId) ?? []
		list.push(row.installId)
		refs.set(row.sourceItemId, list)
	}
	return refs
}

/**
 * Installed loops (other than `installId`) in `workspaceId` whose source loop
 * bundles a skill item with any of `names` — the name-collision counterpart
 * to `findReferencingInstalls`. Two loops can each define their own,
 * independently-sourced skill that happens to share a name; the
 * `(workspace_id, name)` unique index means only one row can exist for that
 * name, so a loop that references it by name only (not by `source_item_id`)
 * still needs to keep the row alive when its original provisioner is removed.
 */
async function findReferencingInstallsBySkillName(
	db: DbHandle,
	workspaceId: string,
	installId: string,
	names: string[],
): Promise<Map<string, string[]>> {
	const refs = new Map<string, string[]>()
	if (names.length === 0) return refs
	const rows = await db
		.select({
			name: sql<string>`${marketplaceLoopItems.itemSnapshot}->>'name'`,
			installId: installedLoops.id,
		})
		.from(installedLoops)
		.innerJoin(marketplaceLoopItems, eq(marketplaceLoopItems.loopId, installedLoops.sourceLoopId))
		.where(
			and(
				eq(installedLoops.workspaceId, workspaceId),
				ne(installedLoops.id, installId),
				eq(marketplaceLoopItems.itemType, 'skill'),
				inArray(sql`${marketplaceLoopItems.itemSnapshot}->>'name'`, names),
			),
		)
	for (const row of rows) {
		const list = refs.get(row.name) ?? []
		list.push(row.installId)
		refs.set(row.name, list)
	}
	return refs
}

/**
 * Installed loops (other than `installId`) in `workspaceId` that run a
 * provisioned trigger targeting any of `actorIds` — a live dependency on the
 * local rows even when the referencing loop does not re-bundle the same source
 * item (e.g. a fork kept its trigger, or a loop whose agent list changed).
 */
async function findTriggerReferencingInstalls(
	db: DbHandle,
	workspaceId: string,
	installId: string,
	actorIds: string[],
): Promise<Map<string, string[]>> {
	const refs = new Map<string, string[]>()
	if (actorIds.length === 0) return refs
	const rows = await db
		.select({
			actorId: triggers.targetActorId,
			installId: sql<string>`${triggers.metadata}->>'installed_loop_id'`,
		})
		.from(triggers)
		.where(
			and(
				inArray(triggers.targetActorId, actorIds),
				isNotNull(sql`${triggers.metadata}->>'installed_loop_id'`),
			),
		)
	const installIds = [...new Set(rows.map((r) => r.installId))]
	if (installIds.length === 0) return refs
	const live = await db
		.select({ id: installedLoops.id })
		.from(installedLoops)
		.where(
			and(
				eq(installedLoops.workspaceId, workspaceId),
				ne(installedLoops.id, installId),
				inArray(installedLoops.id, installIds),
			),
		)
	const liveSet = new Set(live.map((r) => r.id))
	for (const row of rows) {
		if (!liveSet.has(row.installId)) continue
		const list = refs.get(row.actorId) ?? []
		list.push(row.installId)
		refs.set(row.actorId, list)
	}
	return refs
}

/** Transfer an actor's managed-install ownership to `newInstallId`. */
async function rehomeActorOwnership(
	db: DbHandle,
	actorId: string,
	newInstallId: string,
): Promise<void> {
	await db
		.update(actors)
		.set({
			metadata: sql`(${actors.metadata} - 'forked_from_installed_loop_id') || jsonb_build_object('installed_loop_id', ${newInstallId}::text)`,
		})
		.where(eq(actors.id, actorId))
}

/** Transfer a skill's managed-install ownership to `newInstallId`. */
async function rehomeSkillOwnership(
	db: DbHandle,
	skillId: string,
	newInstallId: string,
): Promise<void> {
	await db
		.update(workspaceSkills)
		.set({
			metadata: sql`(${workspaceSkills.metadata} - 'forked_from_installed_loop_id') || jsonb_build_object('installed_loop_id', ${newInstallId}::text)`,
		})
		.where(eq(workspaceSkills.id, skillId))
}

/**
 * Build the per-row metadata for an install-provisioned element. Carries the
 * install id + source item id (so the cron finds the row again next push) plus
 * the snapshot itself (so we can diff against the marketplace loop without
 * scraping the row's structured columns — which differ per element type).
 */
export function installMetadata(
	installId: string,
	sourceItemId: string,
	snapshot: Record<string, unknown>,
): Record<string, unknown> {
	return {
		installed_loop_id: installId,
		source_item_id: sourceItemId,
		snapshot: sanitizeSnapshotLlmConfig(snapshot),
	}
}

/**
 * Rewrite intra-loop wiring in a snapshot. Any string value in the snapshot
 * that matches a known `source_item_id` is replaced with the local id it was
 * provisioned into. Used so a trigger's `target_actor_id` (which points at the
 * publisher's actor id) becomes the installed actor's id.
 */
export function rewriteWiring(
	snapshot: Record<string, unknown>,
	sourceToLocal: Map<string, string>,
): Record<string, unknown> {
	if (sourceToLocal.size === 0) return snapshot
	return walk(snapshot, sourceToLocal) as Record<string, unknown>
}

// Only UUID-format strings (and role ids, which stand for a workspace agent) are candidates for
// intra-loop ID rewriting.
// This prevents systemPrompt / actionPrompt / config text from being silently
// rewritten if it happens to contain a string that coincides with a source ID.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function walk(value: unknown, sourceToLocal: Map<string, string>): unknown {
	if (typeof value === 'string') {
		if (UUID_RE.test(value) || value.startsWith(ROLE_ACTOR_PREFIX)) {
			const local = sourceToLocal.get(value)
			return local ?? value
		}
		return value
	}
	if (Array.isArray(value)) {
		return value.map((v) => walk(v, sourceToLocal))
	}
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {}
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = walk(v, sourceToLocal)
		}
		return out
	}
	return value
}

// Snapshots published before the llmConfig allowlist may still hold the
// publisher's apiKey or endpoint overrides. Keep only the allowlisted keys, so
// an install never copies them into the installer's workspace.
function pickLlmConfig(llmConfig: unknown): Record<string, unknown> | null {
	if (llmConfig === null || typeof llmConfig !== 'object' || Array.isArray(llmConfig)) return null
	const source = llmConfig as Record<string, unknown>
	const picked: Record<string, unknown> = {}
	for (const key of LLM_CONFIG_ALLOWLIST) {
		if (key in source) picked[key] = source[key]
	}
	return picked
}

/**
 * Copy of a snapshot with its llmConfig (either spelling) cut down to the
 * allowlisted keys, so the snapshot stored on an installed row never holds a
 * publisher's key either. Returns the snapshot itself when it has no llmConfig.
 */
export function sanitizeSnapshotLlmConfig(
	snapshot: Record<string, unknown>,
): Record<string, unknown> {
	const out = { ...snapshot }
	let changed = false
	for (const key of ['llmConfig', 'llm_config']) {
		if (key in out) {
			out[key] = pickLlmConfig(out[key])
			changed = true
		}
	}
	return changed ? out : snapshot
}

/**
 * Inserts (used by the install endpoint and the cron's "add" branch when
 * re-provisioning a locked install picks up a marketplace item that isn't yet
 * installed). Defaults are conservative — the snapshot may have been taken
 * from a workspace with a different column shape, so each accessor tolerates
 * both camelCase and snake_case keys.
 */
export function buildActorInsert(
	snapshot: Record<string, unknown>,
	metadata: Record<string, unknown>,
	createdBy: string | null,
): typeof actors.$inferInsert {
	// Never carry an apiKey over. The snapshot is untrusted input from the
	// publishing workspace — honoring `snapshot.apiKey` would copy the
	// publisher's bearer token into the installer's workspace (auth leak). The
	// installed agent gets no stored key at all: every session launch mints its
	// own (see SessionManager.buildLaunchSpec).
	return {
		type: (snapshot.type as string) ?? 'agent',
		name: (snapshot.name as string) ?? 'Untitled agent',
		description: (snapshot.description as string) ?? null,
		systemPrompt: (snapshot.systemPrompt as string) ?? (snapshot.system_prompt as string) ?? null,
		llmProvider: (snapshot.llmProvider as string) ?? (snapshot.llm_provider as string) ?? null,
		llmConfig: pickLlmConfig(snapshot.llmConfig ?? snapshot.llm_config),
		// Old snapshots may carry a `tools.browser` flag from the browser-sidecar
		// era; it is meaningless now, so it does not reach the installed actor.
		tools: (dropLegacyBrowserFlag(snapshot.tools) as Record<string, unknown>) ?? null,
		metadata,
		createdBy,
	}
}

export function buildTriggerInsert(
	workspaceId: string,
	snapshot: Record<string, unknown>,
	metadata: Record<string, unknown>,
	createdBy: string,
): typeof triggers.$inferInsert {
	return {
		workspaceId,
		name: (snapshot.name as string) ?? 'Untitled trigger',
		type: (snapshot.type as string) ?? 'cron',
		config: (snapshot.config as Record<string, unknown>) ?? {},
		actionPrompt: (snapshot.actionPrompt as string) ?? (snapshot.action_prompt as string) ?? '',
		targetActorId: (snapshot.targetActorId as string) ?? (snapshot.target_actor_id as string) ?? '',
		enabled: typeof snapshot.enabled === 'boolean' ? snapshot.enabled : true,
		createdBy,
		metadata,
	}
}

// skillId/storageKey are caller-provided (minted via randomUUID() +
// workspaceSkillKey()) rather than derived from the snapshot — every
// provisioned skill gets its own fresh, workspace-scoped S3 object instead of
// pointing at the publisher's copy. The caller is responsible for writing the
// content to that storageKey (see workspace-skills.ts's POST route for the
// atomic DB-insert-then-S3-put pattern this mirrors).
export function buildSkillInsert(
	workspaceId: string,
	skillId: string,
	storageKey: string,
	snapshot: Record<string, unknown>,
	metadata: Record<string, unknown>,
	createdBy: string | null,
): typeof workspaceSkills.$inferInsert {
	const content = (snapshot.content as string) ?? ''
	return {
		id: skillId,
		workspaceId,
		name: (snapshot.name as string) ?? 'untitled-skill',
		description: (snapshot.description as string) ?? null,
		content,
		storageKey,
		sizeBytes: Buffer.byteLength(content, 'utf-8'),
		isValid: typeof snapshot.isValid === 'boolean' ? snapshot.isValid : true,
		metadata,
		createdBy,
	}
}

export function buildIntegrationInsert(
	workspaceId: string,
	snapshot: Record<string, unknown>,
	metadata: Record<string, unknown>,
	createdBy: string,
): typeof integrations.$inferInsert {
	// Always force status='inactive' on install. Snapshots cannot carry real
	// credentials (those are workspace-scoped encrypted tokens), so the only
	// usable post-install state is "needs reconnect" — the user re-runs OAuth
	// from the installer workspace. Honoring snapshot.status could leave a
	// fresh install marked 'active' with an empty credentials string, which
	// would 500 the first decrypt() the moment anything reads it.
	return {
		workspaceId,
		provider: (snapshot.provider as string) ?? 'unknown',
		status: 'inactive',
		externalId: (snapshot.externalId as string) ?? (snapshot.external_id as string) ?? null,
		credentials: '',
		config: (snapshot.config as Record<string, unknown>) ?? {},
		createdBy,
		metadata,
	}
}
