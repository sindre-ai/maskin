import { createHash, randomUUID } from 'node:crypto'
import type { Database } from '@maskin/db'
import {
	type AgentGrantAccess,
	type GroupLevels,
	actors,
	agentGrants,
	apiKeys,
	conversations,
	integrations,
	notifications,
	objects,
	relationships,
	sessionLogs,
	sessions,
	triggers,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import { eq, sql } from 'drizzle-orm'

let counter = 0
function next() {
	return ++counter
}

// ── DB Row Builders (for mockResults) ───────────────────────────────────────

export function buildActor(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		id: randomUUID(),
		type: 'human' as const,
		name: `Actor ${n}`,
		email: `actor-${n}@test.com`,
		apiKey: `ank_test${n}`,
		description: null,
		systemPrompt: null,
		tools: null,
		memory: null,
		llmProvider: null,
		llmConfig: null,
		isSystem: false,
		agentState: 'idle' as const,
		agentStateUpdatedAt: null,
		createdBy: null,
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildWorkspace(overrides?: Record<string, unknown>) {
	const n = next()
	const createdBy = randomUUID()
	return {
		id: randomUUID(),
		name: `Workspace ${n}`,
		settings: {
			enabled_modules: ['work'],
			display_names: {
				insight: 'Insight',
				bet: 'Bet',
				task: 'Task',
				loop: 'Loop',
			},
			statuses: {
				insight: ['new', 'processing', 'clustered', 'discarded'],
				bet: ['opportunity', 'proposed', 'active', 'completed', 'succeeded', 'failed', 'paused'],
				task: ['todo', 'in_progress', 'done', 'blocked'],
				loop: ['running', 'waiting', 'paused', 'archived'],
			},
			field_definitions: {},
			relationship_types: ['informs', 'breaks_into', 'blocks', 'relates_to', 'duplicates'],
		},
		onboardingEnabled: true,
		// Defaults to true here (unlike the real DB column default of false) so
		// the many existing BYO-credential route tests that predate the
		// enterpriseGranted gate don't all need an explicit override. Tests for the
		// gate itself pass `{ enterpriseGranted: false }`. See PR #970.
		enterpriseGranted: true,
		// Defaults to the same actor as createdBy (matches the real
		// POST /api/workspaces / POST /api/actors behavior — see
		// insertWorkspace below) so plain buildWorkspace() output satisfies
		// workspaceResponseSchema's required billingOwnerId out of the box.
		billingOwnerId: createdBy,
		createdBy,
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildObject(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		id: randomUUID(),
		workspaceId: randomUUID(),
		type: 'task' as const,
		title: `Object ${n}`,
		content: `Content for object ${n}`,
		status: 'todo',
		metadata: null,
		owner: null,
		createdBy: randomUUID(),
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildRelationship(overrides?: Record<string, unknown>) {
	return {
		id: randomUUID(),
		sourceType: 'insight',
		sourceId: randomUUID(),
		targetType: 'bet',
		targetId: randomUUID(),
		type: 'informs',
		createdBy: randomUUID(),
		createdAt: new Date(),
		...overrides,
	}
}

export function buildEvent(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		id: n,
		workspaceId: randomUUID(),
		actorId: randomUUID(),
		action: 'created',
		entityType: 'task',
		entityId: randomUUID(),
		data: null,
		createdAt: new Date(),
		...overrides,
	}
}

export function buildTrigger(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		id: randomUUID(),
		workspaceId: randomUUID(),
		name: `Trigger ${n}`,
		type: 'event' as const,
		config: { entity_type: 'task', action: 'created' },
		actionPrompt: `Handle trigger ${n}`,
		targetActorId: randomUUID(),
		enabled: true,
		createdBy: randomUUID(),
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildWorkspaceMember(overrides?: Record<string, unknown>) {
	return {
		workspaceId: randomUUID(),
		actorId: randomUUID(),
		role: 'member',
		joinedAt: new Date(),
		...overrides,
	}
}

export function buildSubscription(overrides?: Record<string, unknown>) {
	return {
		id: randomUUID(),
		workspaceId: randomUUID(),
		actorId: randomUUID(),
		entityType: 'object',
		entityId: randomUUID(),
		source: 'manual' as const,
		createdAt: new Date(),
		...overrides,
	}
}

export function buildReadState(overrides?: Record<string, unknown>) {
	return {
		id: randomUUID(),
		workspaceId: randomUUID(),
		actorId: randomUUID(),
		entityType: 'object',
		entityId: randomUUID(),
		lastReadEventId: 1,
		lastReadAt: new Date(),
		...overrides,
	}
}

export function buildUserDisplaySettings(overrides?: Record<string, unknown>) {
	return {
		id: randomUUID(),
		workspaceId: randomUUID(),
		actorId: randomUUID(),
		objectType: 'task',
		name: 'default',
		settings: { sort: 'created', order: 'desc' } as Record<string, unknown>,
		createdAt: new Date(),
		updatedAt: new Date('2026-05-28T10:00:00.000Z'),
		...overrides,
	}
}

// ── API Request Body Builders ───────────────────────────────────────────────

export function buildCreateActorBody(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		type: 'human',
		name: `Actor ${n}`,
		email: `actor-${n}@test.com`,
		password: 'testpassword123',
		...overrides,
	}
}

export function buildCreateObjectBody(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		type: 'task',
		title: `Task ${n}`,
		content: `Content ${n}`,
		status: 'todo',
		...overrides,
	}
}

export function buildUpdateObjectBody(overrides?: Record<string, unknown>) {
	return {
		title: 'Updated title',
		...overrides,
	}
}

export function buildCreateWorkspaceBody(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		name: `Workspace ${n}`,
		...overrides,
	}
}

export function buildCreateRelationshipBody(overrides?: Record<string, unknown>) {
	return {
		source_type: 'insight',
		source_id: randomUUID(),
		target_type: 'bet',
		target_id: randomUUID(),
		type: 'informs',
		...overrides,
	}
}

export function buildCreateTriggerBody(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		name: `Trigger ${n}`,
		type: 'event',
		config: { entity_type: 'task', action: 'created' },
		action_prompt: `Handle trigger ${n}`,
		target_actor_id: randomUUID(),
		...overrides,
	}
}

export function buildSession(overrides?: Record<string, unknown>) {
	const n = next()
	const status = (overrides?.status as string | undefined) ?? 'running'
	// Mirror the migration 0076 back-fill so a test that only sets `status`
	// still lands with a coherent `session_state`; the reaper (Commit 6)
	// reads session_state, and a bare-status seed would silently escape
	// every cutoff it should exercise.
	const sessionStateFromStatus: Record<string, string> = {
		pending: 'queued',
		queued: 'queued',
		starting: 'starting',
		running: 'running',
		snapshotting: 'running',
	}
	const derivedSessionState = sessionStateFromStatus[status] ?? 'done'
	return {
		id: randomUUID(),
		workspaceId: randomUUID(),
		actorId: randomUUID(),
		triggerId: null,
		status,
		sessionState: derivedSessionState,
		stateEnteredAt: new Date(),
		containerId: `container-${n}`,
		actionPrompt: `Do something ${n}`,
		config: {},
		interactive: false,
		result: null,
		snapshotPath: null,
		currentActivity: null,
		startedAt: new Date(),
		completedAt: null,
		timeoutAt: null,
		createdBy: randomUUID(),
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildSessionLog(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		id: n,
		sessionId: randomUUID(),
		stream: 'stdout',
		content: `Log line ${n}`,
		createdAt: new Date(),
		...overrides,
	}
}

export function buildNotification(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		id: randomUUID(),
		workspaceId: randomUUID(),
		type: 'needs_input' as const,
		title: `Notification ${n}`,
		content: `Content for notification ${n}`,
		metadata: null,
		sourceActorId: randomUUID(),
		targetActorId: null,
		objectId: null,
		sessionId: null,
		status: 'pending',
		resolvedAt: null,
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildIntegration(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		id: randomUUID(),
		workspaceId: randomUUID(),
		provider: 'github',
		status: 'active',
		externalId: `ext-${n}`,
		credentials: `encrypted-creds-${n}`,
		config: {},
		createdBy: randomUUID(),
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildCreateSessionBody(overrides?: Record<string, unknown>) {
	return {
		actor_id: randomUUID(),
		action_prompt: 'Run tests and fix issues',
		auto_start: true,
		...overrides,
	}
}

export function buildCreateNotificationBody(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		type: 'needs_input',
		title: `Notification ${n}`,
		content: `Content ${n}`,
		source_actor_id: randomUUID(),
		...overrides,
	}
}

export function buildAgentSkill(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		path: `skills/my-skill-${n}/SKILL.md`,
		sizeBytes: 256,
		updatedAt: new Date(),
		actorId: randomUUID(),
		workspaceId: randomUUID(),
		fileType: 'skills',
		...overrides,
	}
}

export function buildAgentFile(overrides?: Record<string, unknown>) {
	const n = next()
	const actorId = randomUUID()
	const workspaceId = randomUUID()
	return {
		actorId,
		workspaceId,
		fileType: 'memory',
		path: `memory/note-${n}.md`,
		storageKey: `agents/${actorId}/memory/note-${n}.md`,
		sizeBytes: 64,
		sessionId: null,
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildWorkspaceSkill(overrides?: Record<string, unknown>) {
	const n = next()
	const name = `ws-skill-${n}`
	const workspaceId = randomUUID()
	const id = randomUUID()
	return {
		id,
		workspaceId,
		name,
		description: `Workspace skill ${n}`,
		content: `---\nname: ${name}\ndescription: Workspace skill ${n}\n---\n\nDo the thing ${n}`,
		storageKey: `workspaces/${workspaceId}/skills/${id}/SKILL.md`,
		sizeBytes: 128,
		isValid: true,
		isFolder: false,
		fileCount: null,
		createdBy: randomUUID(),
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildFile(overrides?: Record<string, unknown>) {
	const n = next()
	const workspaceId = randomUUID()
	const id = randomUUID()
	return {
		id,
		workspaceId,
		name: `file-${n}.md`,
		description: `Test file ${n}`,
		mimeType: 'text/markdown',
		sizeBytes: 16,
		storageKey: `workspaces/${workspaceId}/files/${id}`,
		annotations: [],
		createdBy: randomUUID(),
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	}
}

export function buildCreateFileBody(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		name: `file-${n}.md`,
		description: `Test file ${n}`,
		mime_type: 'text/markdown',
		content: `# Hello ${n}`,
		...overrides,
	}
}

export function buildCreateWorkspaceSkillBody(overrides?: Record<string, unknown>) {
	const n = next()
	const name = `ws-skill-${n}`
	return {
		name,
		content: `---\nname: ${name}\ndescription: Workspace skill ${n}\n---\n\nDo the thing ${n}`,
		...overrides,
	}
}

export function buildUpdateWorkspaceSkillBody(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		content: `---\nname: skill\ndescription: Updated skill ${n}\n---\n\nNew body ${n}`,
		...overrides,
	}
}

export function buildSaveSkillBody(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		description: `A test skill ${n}`,
		content: `Do the thing ${n}`,
		...overrides,
	}
}

export function buildImport(overrides?: Record<string, unknown>) {
	const n = next()
	return {
		id: randomUUID(),
		workspaceId: randomUUID(),
		status: 'mapping',
		fileName: `import-${n}.csv`,
		fileType: 'csv',
		fileStorageKey: `imports/ws/${randomUUID()}/import-${n}.csv`,
		totalRows: 10,
		processedRows: 0,
		successCount: 0,
		skippedCount: 0,
		updatedCount: 0,
		errorCount: 0,
		mapping: {
			typeMappings: [
				{
					objectType: 'task',
					columns: [{ sourceColumn: 'name', targetField: 'title', transform: 'none', skip: false }],
					defaultStatus: 'todo',
				},
			],
			relationships: [],
		},
		preview: {
			columns: ['name'],
			sampleRows: [{ name: 'Test' }],
			totalRows: 10,
		},
		errors: null,
		source: 'file',
		createdBy: randomUUID(),
		createdAt: new Date(),
		updatedAt: new Date(),
		completedAt: null,
		...overrides,
	}
}

export function buildCreateGraphBody(overrides?: Record<string, unknown>) {
	return {
		nodes: [
			{ $id: 'bet-1', type: 'bet', title: 'Improve onboarding', status: 'active' },
			{ $id: 'task-1', type: 'task', title: 'Add welcome wizard', status: 'todo' },
		],
		edges: [{ source: 'bet-1', target: 'task-1', type: 'breaks_into' }],
		...overrides,
	}
}

// ── Real DB Inserters (for integration tests) ──────────────────────────────

/**
 * Makes a plaintext key authenticate, the way a key minted by the app does: requests look keys up
 * by hash in api_keys, so inserting the actor row alone (legacy actors.api_key) is not enough.
 */
export async function registerTestApiKey(
	db: Database,
	actorId: string,
	apiKey: string | null | undefined,
	kind: 'primary' | 'login' | 'login_ios' | 'session' = 'primary',
) {
	if (!apiKey?.startsWith('ank_')) return
	await db
		.insert(apiKeys)
		.values({
			actorId,
			keyHash: createHash('sha256').update(apiKey).digest('hex'),
			last4: apiKey.slice(-4),
			kind,
		})
		.onConflictDoNothing()
}

export async function insertActor(db: Database, overrides?: Record<string, unknown>) {
	const data = buildActor(overrides)
	const rows = await db.insert(actors).values(data).returning()
	const actor = rows[0]
	await registerTestApiKey(db, actor.id, actor.apiKey)
	// buildActor always sets a key, so fixtures can use it as a Bearer token without a null check.
	return { ...actor, apiKey: actor.apiKey as string }
}

export async function insertWorkspace(
	db: Database,
	actorId: string,
	overrides?: Record<string, unknown>,
) {
	// billingOwnerId defaults to the creating actor (matches the real
	// POST /api/workspaces / POST /api/actors behavior) so every workspace
	// this factory produces is internally consistent for the seat/ownership
	// cap checks in apps/dev/src/lib/workspace-capacity.ts. Pass
	// `billingOwnerId: null` (or another actor id) in overrides to test the
	// unowned/reassigned cases explicitly.
	const data = buildWorkspace({ createdBy: actorId, billingOwnerId: actorId, ...overrides })
	const rows = await db.insert(workspaces).values(data).returning()
	const ws = rows[0]
	await db.insert(workspaceMembers).values({
		workspaceId: ws.id,
		actorId,
		role: 'owner',
	})
	return ws
}

/**
 * Makes an actor a member of a workspace if it is not one already. Starting a
 * session for an actor now requires membership (startSession fails closed), so
 * the factories that name an agent for a workspace (trigger target, session
 * actor, object driver) seed the membership a real workspace would have.
 * Tests of the foreign-actor case insert the foreign actor without these
 * factories, or into a different workspace.
 */
export async function ensureWorkspaceMember(db: Database, workspaceId: string, actorId: string) {
	await db
		.insert(workspaceMembers)
		.values({ workspaceId, actorId, role: 'member' })
		.onConflictDoNothing()
}

export async function insertObject(
	db: Database,
	workspaceId: string,
	actorId: string,
	overrides?: Record<string, unknown>,
) {
	const data = buildObject({ workspaceId, createdBy: actorId, ...overrides })
	const rows = await db.insert(objects).values(data).returning()
	if (typeof data.driver === 'string') await ensureWorkspaceMember(db, workspaceId, data.driver)
	return rows[0]
}

export async function insertRelationship(
	db: Database,
	actorId: string,
	overrides?: Record<string, unknown>,
) {
	const data = buildRelationship({ createdBy: actorId, ...overrides })
	// A fixture may join objects of two workspaces on purpose, to prove a route does not leak
	// the other side. The database refuses that for a new link (trigger on relationships), so the
	// insert runs with triggers off, as the same row would exist from before the column. The
	// workspace is the one of the source end unless the test sets it.
	const rows = await db.transaction(async (tx) => {
		await tx.execute(sql`SET LOCAL session_replication_role = replica`)
		let workspaceId = (data as { workspaceId?: string }).workspaceId
		if (!workspaceId) {
			const found = await tx.execute(
				sql`SELECT coalesce(
					relationship_endpoint_workspace(${data.sourceId}::uuid),
					relationship_endpoint_workspace(${data.targetId}::uuid)
				) AS workspace_id`,
			)
			workspaceId =
				(found[0] as { workspace_id: string | null } | undefined)?.workspace_id ?? undefined
		}
		if (!workspaceId) {
			throw new Error('insertRelationship: neither end exists, so pass workspaceId')
		}
		return tx
			.insert(relationships)
			.values({ ...data, workspaceId })
			.returning()
	})
	return rows[0]
}

export async function insertNotification(
	db: Database,
	workspaceId: string,
	actorId: string,
	overrides?: Record<string, unknown>,
) {
	const data = buildNotification({
		workspaceId,
		sourceActorId: actorId,
		...overrides,
	})
	const rows = await db.insert(notifications).values(data).returning()
	return rows[0]
}

export async function insertConversation(
	db: Database,
	workspaceId: string,
	createdBy: string,
	overrides?: Record<string, unknown>,
) {
	const n = next()
	const data = {
		workspaceId,
		createdBy,
		title: `Conversation ${n}`,
		...overrides,
	}
	const rows = await db.insert(conversations).values(data).returning()
	return rows[0]
}

export async function insertSession(
	db: Database,
	workspaceId: string,
	actorId: string,
	createdBy: string,
	overrides?: Record<string, unknown>,
) {
	const data = buildSession({ workspaceId, actorId, createdBy, ...overrides })
	const rows = await db.insert(sessions).values(data).returning()
	await ensureWorkspaceMember(db, workspaceId, actorId)
	return rows[0]
}

export async function insertSessionLog(
	db: Database,
	sessionId: string,
	overrides?: Record<string, unknown>,
) {
	const { id: _id, ...data } = buildSessionLog({ sessionId, ...overrides })
	const rows = await db.insert(sessionLogs).values(data).returning()
	return rows[0]
}

/** Gives an agent access to an integration (a Keychain credential is read_write: on). */
export async function insertAgentGrant(
	db: Database,
	grant: {
		workspaceId: string
		integrationId: string
		actorId: string
		access?: AgentGrantAccess
		/** A level per action group (posts, messages). Left out, the row's groups are not changed. */
		groupLevels?: GroupLevels
		createdBy?: string
	},
) {
	const rows = await db
		.insert(agentGrants)
		.values({ access: 'read_write', ...grant })
		.onConflictDoUpdate({
			target: [agentGrants.integrationId, agentGrants.actorId],
			set: {
				access: grant.access ?? 'read_write',
				...(grant.groupLevels ? { groupLevels: grant.groupLevels } : {}),
			},
		})
		.returning()
	return rows[0]
}

/**
 * Gives an agent a level on a Resend integration of the workspace and returns the integration id,
 * for a test that sends through the send gate (tool resend_send_email). Call again with another
 * level to change it.
 */
export async function insertResendSendAccess(
	db: Database,
	params: {
		workspaceId: string
		actorId: string
		access: AgentGrantAccess
		createdBy: string
		integrationId?: string
	},
): Promise<string> {
	let integrationId = params.integrationId
	if (!integrationId) {
		const [integration] = await db
			.insert(integrations)
			.values({
				workspaceId: params.workspaceId,
				provider: 'resend',
				status: 'active',
				credentials: 'x',
				defaultAgentAccess: 'read',
				createdBy: params.createdBy,
			})
			.returning()
		if (!integration) throw new Error('integration was not inserted')
		integrationId = integration.id
	}
	await insertAgentGrant(db, {
		workspaceId: params.workspaceId,
		integrationId,
		actorId: params.actorId,
		access: params.access,
		// Full on the integration alone sends from the own address only after approval: sending
		// directly takes a saved Full on the group, so Full here saves it and any other level clears it.
		groupLevels: params.access === 'read_write' ? { own_address_email: 'read_write' } : {},
		createdBy: params.createdBy,
	})
	return integrationId
}

/** The actor ids holding a grant on an integration, sorted. */
export async function grantedActorIds(db: Database, integrationId: string): Promise<string[]> {
	const rows = await db
		.select({ actorId: agentGrants.actorId })
		.from(agentGrants)
		.where(eq(agentGrants.integrationId, integrationId))
	return rows.map((r) => r.actorId).sort()
}

export async function insertTrigger(
	db: Database,
	workspaceId: string,
	actorId: string,
	targetActorId: string,
	overrides?: Record<string, unknown>,
) {
	const data = buildTrigger({
		workspaceId,
		createdBy: actorId,
		targetActorId,
		...overrides,
	})
	const rows = await db.insert(triggers).values(data).returning()
	await ensureWorkspaceMember(db, workspaceId, targetActorId)
	return rows[0]
}

/**
 * Puts an existing workspace on a plan tier by writing the row directly.
 *
 * The API is deliberately NOT the seam for this: `settings.billing` is owned
 * by Stripe, and both POST /api/workspaces and PATCH /api/workspaces/:id
 * reject a request carrying it with a 400 — accepting it would be a
 * self-service entitlement bypass of the seat cap, the ownership cap and
 * `hard_cap_usd_cents`. The seat and ownership checks read the tier back out
 * of this same JSON via `resolvePlanTier`, so seeding it here still exercises
 * the real cap arithmetic. Merges into existing settings rather than
 * replacing them, so a workspace's seeded statuses/display names survive.
 */
export async function setWorkspacePlan(
	db: Database,
	workspaceId: string,
	plan: 'trial' | 'pro' | 'team' | 'enterprise',
): Promise<void> {
	const [row] = await db
		.select({ settings: workspaces.settings })
		.from(workspaces)
		.where(eq(workspaces.id, workspaceId))
	const current = (row?.settings ?? {}) as Record<string, unknown>
	const billing = (current.billing ?? {}) as Record<string, unknown>
	await db
		.update(workspaces)
		.set({ settings: { ...current, billing: { ...billing, plan } } })
		.where(eq(workspaces.id, workspaceId))
}
