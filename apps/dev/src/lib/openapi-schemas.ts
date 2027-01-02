import { z } from '@hono/zod-openapi'
import {
	actorListItemSchema,
	agentStateSchema,
	betGoalResponseSchema,
	doneWhenResponseSchema,
	goAheadResponseSchema,
	messagePlanSchema,
	messageProposedEditSchema,
	messageSourcesSchema,
	nextStepContinuationSchema,
	nextStepResponseSchema,
	objectPreviewSchema,
	objectWorkSchema,
	providerMcpInfoSchema,
	startedWorkSchema,
	triggerResponseSchema,
} from '@maskin/shared'
import { apiErrorSchema } from './errors'

// Re-exported so existing route handlers keep their `from '../lib/openapi-schemas'`
// import path; the canonical definitions live in `@maskin/shared` so the MCP
// server and web client consume the same fields without redeclaring them.
export { actorListItemSchema, agentStateSchema, triggerResponseSchema }

/**
 * JSON-compatible schema for JSONB fields in OpenAPI response schemas.
 * Uses z.record() instead of z.unknown() because zod-openapi requires
 * response types to extend JSONValue, and unknown doesn't satisfy that.
 */
export const jsonbField = z
	.record(
		z.string(),
		z.union([
			z.string(),
			z.number(),
			z.boolean(),
			z.null(),
			z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
		]),
	)
	.nullable()

export const errorSchema = apiErrorSchema

export const idParamSchema = z.object({ id: z.string().uuid() })

export const workspaceIdHeader = z.object({
	'x-workspace-id': z.string().uuid(),
})

export const objectResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	type: z.string(),
	title: z.string().nullable(),
	content: z.string().nullable(),
	status: z.string(),
	metadata: jsonbField,
	driver: z.string().uuid().nullable(),
	activeSessionId: z.string().uuid().nullable(),
	activeSessionCurrentActivity: z.string().nullable().optional(),
	// Per-row lifecycle state of the session pointed at by activeSessionId,
	// hydrated by a batch lookup on list/detail so the client can gate the
	// working-ring on 'running' only — activeSessionId itself stays non-null
	// through pending/starting/paused/waiting_for_input, which would flicker
	// the ring on states where the agent isn't actively working. Null when
	// there is no active session, or when the session row has been deleted.
	active_session_state: z.string().nullable().optional(),
	// Status of the newest session started for a claimed (in progress or in review) object with no
	// live session. List and graph connected objects only; one batch lookup, never per row. The
	// work-state roll-up reads a failed one as stalled. Null when none, or the caller may not read it.
	last_session_state: z.string().nullable().optional(),
	// Newest session started for this object (failure, origin and Watch/Stop
	// cards). Detail endpoint only; null when there is no session or the caller
	// may not read it. failure_reason is a short message, never raw log text.
	last_session: z
		.object({
			id: z.string().uuid(),
			status: z.string(),
			agent_id: z.string().uuid(),
			started_at: z.string().nullable(),
			failure_reason: z.string().nullable(),
			chat_id: z.string().uuid().nullable(),
			created_by_actor_id: z.string().uuid(),
		})
		.nullable()
		.optional(),
	createdBy: z.string().uuid(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	// Create endpoints only: up to 5 of the closest existing items of the same type (title and body
	// match), empty when none is close. The item is created either way.
	similar_items: z
		.array(
			z.object({
				id: z.string().uuid(),
				title: z.string().nullable(),
				status: z.string(),
			}),
		)
		.optional(),
	// Per-viewer subscription state. Populated only by detail/graph endpoints
	// (list endpoints omit them to avoid N+1 queries — clients render lists
	// without unread badges).
	is_subscribed: z.boolean().optional(),
	unread_count: z.number().optional(),
	subscriber_count: z.number().optional(),
	// Per-viewer starred state. Populated on the list handler + detail + graph
	// via a single secondary query keyed on the returned page ids (see
	// getStarredObjectIds in services/star-state.ts). Optional so create /
	// update / verify / undo-write endpoints — which return a single object the
	// caller just mutated — can omit it without lying about the schema; the
	// star toggle endpoints carry their own scalar in the response body.
	is_starred_by_me: z.boolean().optional(),
	// Present only on the detail endpoint, and only for an object whose
	// `metadata.kind` an integration declares as deliverable (see lib/object-preview.ts).
	preview: objectPreviewSchema.nullable().optional(),
	// Detail endpoint only (list responses omit it): the object's open or blocked next step,
	// null when it has none. Written through POST/PATCH /objects/{id}/next-step, never a field
	// of the object itself.
	next_step: nextStepResponseSchema.nullable().optional(),
	// Detail endpoint only: the object's attempts. current is the live attempt, last the newest that
	// ended, history_count the others recorded. Read through GET /work/{id}; written by agent starts.
	work: objectWorkSchema.optional(),
	// Detail and graph reads of a task: the runs the platform started on its own today and why it
	// last stopped, null when it never decided anything for the task. Read-only.
	continuation: nextStepContinuationSchema.nullable().optional(),
	// Detail endpoint only: the job's live go-ahead (a person's yes to keep going without asking
	// for each step), null when there is none or the job is closed. Written through
	// POST/DELETE /objects/{id}/go-ahead, never a field of the object itself.
	go_ahead: goAheadResponseSchema.nullable().optional(),
	// Detail endpoint only: the job's done-when list (approved when there is one, else the draft)
	// with each line's state, null when the job has none. Written through a decision card and
	// PATCH /objects/{id}/done-when/lines/{lineId}, never a field of the object itself.
	done_when: doneWhenResponseSchema.nullable().optional(),
	// Detail endpoint only, bets only: the goal fields in one block. deadline and plan are metadata
	// fields written through update_objects; done_when is the same list as above.
	goal: betGoalResponseSchema.optional(),
})

export const actorSkillSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
})

export const actorResponseSchema = z.object({
	id: z.string().uuid(),
	type: z.string(),
	name: z.string(),
	email: z.string().nullable(),
	description: z.string().nullable(),
	system_prompt: z.string().nullable(),
	tools: jsonbField,
	memory: jsonbField,
	llm_provider: z.string().nullable(),
	llm_config: jsonbField,
	isSystem: z.boolean(),
	agentState: agentStateSchema,
	agentStateUpdatedAt: z.string().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	installedLoopId: z.string().uuid().nullable().optional(),
	// Projected from actors.metadata->>'voice_enabled' — read-only surface,
	// writes go through POST /actors/:id/voice-mode. Mirrors installedLoopId
	// above so agents doing read-modify-write via MCP never accidentally
	// overwrite the raw metadata JSONB. Optional at the type level so
	// existing fixtures + callers that pre-date the voice bet don't need to
	// synthesise a value.
	voice_enabled: z.boolean().optional(),
	skills: z.array(actorSkillSchema).optional(),
	// Populated only when X-Workspace-Id is provided — the actor's membership
	// role in that specific workspace (mirrors the `role` field on the
	// workspace-scoped branch of GET /actors). Null if the actor isn't a
	// member of that workspace.
	role: z.string().nullable().optional(),
})

export const actorWithKeySchema = actorResponseSchema.extend({
	api_key: z.string(),
	workspace_id: z.string().uuid().optional(),
	// Set only on the signup path, and only when auto-provisioning was
	// attempted and failed. The actor row is already committed by then, so
	// signup still returns 201 with a usable api_key — but the caller needs to
	// distinguish "no workspace because none was asked for" from "no workspace
	// because provisioning broke", which a bare missing `workspace_id` cannot.
	workspace_provisioning_failed: z.boolean().optional(),
})

export const actorWithRoleSchema = actorListItemSchema.extend({
	role: z.string(),
})

export const workspaceResponseSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	settings: jsonbField.transform((v) => v ?? {}),
	// Whether a BYO key is stored, for every caller. Only a human admin or owner
	// gets custom_llm (without its api_key), claude_oauth and billing inside
	// settings. No caller gets a key back.
	llm_configured: z.object({
		anthropic: z.boolean(),
		openai: z.boolean(),
		custom_llm: z.boolean(),
	}),
	// Last four characters of each stored key, for a human admin or owner only.
	// Null where no key is stored or it is too short to hint at.
	llm_key_hints: z
		.object({
			anthropic: z.string().nullable(),
			openai: z.string().nullable(),
			custom_llm: z.string().nullable(),
		})
		.optional(),
	onboardingEnabled: z.boolean(),
	// Effective enterprise status = `isEnterprise()` (the `enterprise_granted`
	// column), not the raw column. Derived, so it
	// deliberately does not carry the column's name.
	enterprise: z.boolean(),
	// Single accountable human payer for this workspace's plan — read-only,
	// server-set. See apps/dev/src/lib/workspace-capacity.ts. Nullable during
	// the migration window before every row is backfilled.
	billingOwnerId: z.string().uuid().nullable(),
	createdBy: z.string().uuid().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
})

export const relationshipResponseSchema = z.object({
	id: z.string().uuid(),
	sourceType: z.string(),
	sourceId: z.string().uuid(),
	sourceTitle: z.string().nullable().optional(),
	targetType: z.string(),
	targetId: z.string().uuid(),
	targetTitle: z.string().nullable().optional(),
	type: z.string(),
	// S2 · edge-level context the writer hook persists at CREATE time.
	// Currently the spawning `messageId` (as a string, since Postgres
	// bigint round-trips to a JS number would silently lose precision
	// past 2^53) on a `conversation → session` `spawned` edge — powers
	// the object-detail Origin deep-link into a chat at the exact message.
	metadata: jsonbField,
	createdBy: z.string().uuid(),
	createdAt: z.string().nullable(),
	/** End date of a closed link; null or absent while the link is open. */
	endedAt: z.string().nullable().optional(),
})

export const eventResponseSchema = z.object({
	id: z.number(),
	workspaceId: z.string().uuid(),
	actorId: z.string().uuid(),
	action: z.string(),
	entityType: z.string(),
	entityId: z.string().uuid(),
	data: jsonbField,
	createdAt: z.string().nullable(),
	description: z.string().optional(),
})

// The 201 body of POST /api/events. Identical to a plain event, plus a
// best-effort warning when some @mention ids matched no actor — the comment
// still posts, but those people/agents were never notified.
export const createCommentResponseSchema = eventResponseSchema.extend({
	unresolved_mentions: z.array(z.string().uuid()).optional(),
	warning: z.string().optional(),
	/** Set when the reply was a tap on a status button: whether the status changed, and if not why. */
	status_action: z
		.object({
			applied: z.boolean(),
			object_id: z.string().uuid(),
			status: z.string().optional(),
			reason: z.enum(['moved_on', 'not_found', 'invalid_status']).optional(),
			current_status: z.string().nullable().optional(),
		})
		.optional(),
})

export const fileSummarySchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	mimeType: z.string(),
	sizeBytes: z.number().int().nonnegative(),
	url: z.string().url(),
})

export const objectGraphResponseSchema = z.object({
	object: objectResponseSchema,
	relationships: z.array(relationshipResponseSchema),
	connected_objects: z.array(objectResponseSchema),
	events: z.array(eventResponseSchema),
	// Every file referenced by this object: attached directly (via an
	// `attached` relationship to a file) or referenced from a comment's
	// `data.attachmentFileIds`. Lets callers resolve file IDs without a
	// follow-up round-trip to /api/files/:id.
	files: z.array(fileSummarySchema),
})

export const traverseGraphNodeSchema = z.object({
	id: z.string().uuid(),
	type: z.string(),
	title: z.string().nullable(),
})

export const traverseGraphEdgeSchema = z.object({
	source: z.string().uuid(),
	target: z.string().uuid(),
	type: z.string(),
})

export const traverseGraphResponseSchema = z.object({
	nodes: z.array(traverseGraphNodeSchema),
	edges: z.array(traverseGraphEdgeSchema),
	// Traversal stopped early because a bound was hit. Callers can widen
	// `max_depth`/`max_nodes` and re-run, or accept the partial subgraph.
	truncated: z.boolean(),
	// Which bound tripped truncation. `null` when `truncated` is `false`.
	truncated_reason: z.enum(['max_nodes', 'max_depth']).nullable(),
})

export const agentGrantAccessSchema = z.enum(['none', 'read', 'draft', 'read_write'])

/** What an agent with no grant row of its own gets. */
export const defaultAgentAccessSchema = z.enum(['read', 'draft', 'read_write', 'none'])

/** The level of one named group of actions (LinkedIn posts, Slack deletes): never none. */
export const agentGroupLevelSchema = z.enum(['read', 'draft', 'read_write'])

/** Group key to level. A group left out follows the level of the row. */
export const groupLevelsSchema = z.record(z.string(), agentGroupLevelSchema)

/** One named group of actions a provider offers, so a screen can list it without its own copy. */
export const actionGroupSchema = z.object({
	key: z.string(),
	label: z.string(),
	/** Draft is a choice here. Without it the group takes Read or Full only. */
	draft: z.boolean(),
})

export const agentGrantSchema = z.object({
	actorId: z.string().uuid(),
	access: agentGrantAccessSchema,
	/** Levels set for action groups. Left out on a write: the groups already saved stay. null clears them. */
	groupLevels: groupLevelsSchema.nullable().optional(),
})

export const integrationResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	provider: z.string(),
	status: z.string(),
	externalId: z.string().nullable(),
	config: jsonbField,
	// Set only by actor-scoped providers (currently linkedin-unipile), where an
	// install belongs to one workspace member rather than to the workspace. The
	// list route is workspace-scoped for every provider, so this is what lets a
	// client tell "my identity" from "a colleague's" — without it the UI reads
	// any workspace row as the caller's own and offers Disconnect to someone who
	// never connected. Null for workspace-wide providers.
	actorId: z.string().uuid().nullable(),
	createdBy: z.string().uuid(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	// Scopes the provider config now requires that this install's token does not
	// carry. OAuth tokens never gain scopes retroactively, so a non-empty list
	// means the integration works but cannot do everything the product expects,
	// and reconnecting is what fixes it. Scope names only — never the token.
	missingScopes: z.array(z.string()).optional(),
	needsReconnect: z.boolean().optional(),
	// Scopes this install's token response actually carried, so a provider detail
	// page can show per-scope status without ever seeing the token. Names only.
	grantedScopes: z.array(z.string()).optional(),
	// The latest result of a session starting this integration's tool server. Set when
	// a session found it failed, needing sign-in, or never started; cleared when a
	// later session found it connected. Null when nothing is wrong or nothing is known.
	toolServerHealth: z
		.object({
			state: z.enum(['failed', 'needs-auth', 'absent']),
			reason: z.string(),
			at: z.string(),
		})
		.nullable()
		.optional(),
	// Keychain. Where the credential came from, and for source chat_capture the
	// session the key was pasted into. Never the value or the wrapped data key.
	source: z.string().optional(),
	originSessionId: z.string().uuid().nullable().optional(),
	// Keychain. How the credential is held, its display name (null for the
	// registered providers) and who may read it. Never the value.
	providerMode: z.enum(['registered', 'byo_apikey', 'byo_login', 'byo_oauth']).optional(),
	displayName: z.string().nullable().optional(),
	// Agent grants. defaultAgentAccess is what an agent with no row of its own gets;
	// agentGrants are the explicit rows. Keychain credentials are explicit-only.
	defaultAgentAccess: defaultAgentAccessSchema.optional(),
	/** Group levels for agents with no entry of their own. */
	defaultGroupLevels: groupLevelsSchema.nullable().optional(),
	/** The action groups this provider has (LinkedIn posts, Slack deletes). Empty when it has none. */
	actionGroups: z.array(actionGroupSchema).optional(),
	agentGrants: z.array(agentGrantSchema).optional(),
	// The one agent a person picked to own the integration; null until then.
	ownerActorId: z.string().uuid().nullable().optional(),
	// Saved credentials shared with an agent for one chat only ("Allow in this chat").
	chatGrants: z
		.array(
			z.object({
				id: z.string().uuid(),
				actorId: z.string().uuid(),
				conversationId: z.string().uuid(),
				// Null for a saved credential's grant, which lasts until a person removes it.
				expiresAt: z.string().nullable(),
			}),
		)
		.optional(),
})

export const providerEventSchema = z.object({
	entityType: z.string(),
	actions: z.array(z.string()),
	label: z.string(),
})

export const providerInfoSchema = z.object({
	name: z.string(),
	displayName: z.string(),
	// 'manual' is real — providers/skjald mints its own webhook secret locally
	// and has no auth handshake. It was missing here while apps/web's ProviderInfo
	// already listed it; the route casts instead of parsing, so the spec simply
	// under-declared the enum without anything failing.
	authType: z.enum(['oauth2', 'oauth2_custom', 'api_key', 'manual']),
	events: z.array(providerEventSchema),
	externalIdDisplay: z.enum(['email', 'installation']).optional(),
	/** The vendor wants the workspace's own sign-in app: ask for its id and secret before Connect. */
	customerApp: z.boolean().optional(),
	// THIS is the schema the /api/integrations/providers route registers as its
	// response — `providerInfoSchema` in @maskin/shared is a separate, narrower
	// declaration with no route wired to it. A field added only there is absent
	// from /api/openapi.json, so a client generated from the spec cannot see it,
	// even though the handler does return it (the route casts rather than parses,
	// so nothing complains). Keep any new field on both, or delete the duplicate.
	mcp: providerMcpInfoSchema.optional(),
})

export const sessionResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	actorId: z.string().uuid(),
	triggerId: z.string().uuid().nullable(),
	status: z.string(),
	containerId: z.string().nullable(),
	actionPrompt: z.string(),
	config: jsonbField,
	interactive: z.boolean(),
	result: jsonbField,
	snapshotPath: z.string().nullable(),
	currentActivity: z.string().nullable(),
	startedAt: z.string().nullable(),
	completedAt: z.string().nullable(),
	timeoutAt: z.string().nullable(),
	createdBy: z.string().uuid(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	// Short failure line (200 characters at most), set only when status is failed.
	failure_reason: z.string().nullable().optional(),
	// The bet, task, insight or other object this session was started for. Null for cron triggers,
	// direct API starts and notification replies. Optional, so an older client that ignores it keeps
	// working. The object's title and type come from a lookup by this id.
	initiatedFromObjectId: z.string().uuid().nullable().optional(),
})

// POST /sessions answer: the session plus what the start did to the attempt record.
export const sessionCreatedResponseSchema = sessionResponseSchema.extend({
	work: startedWorkSchema.optional(),
})

// A row of the verbose sessions list: the session plus when it last logged a step.
export const sessionListRowSchema = sessionResponseSchema.extend({
	// When the session last logged a step (a tool call, a message or a file), as an ISO time. Set only
	// for a running session whose turn is open, null otherwise or when it cannot be told. Clients
	// count a session as working only if this is within the last 60 seconds. Optional and nullable,
	// so an older client that ignores it keeps working.
	last_step_at: z.string().nullable().optional(),
})

// PATCH /sessions/:id answer when notify_on_complete was requested: what happened
// to the return, not just that the flag was saved.
export const sessionNotifyResponseSchema = sessionResponseSchema.extend({
	notify_on_complete: z.enum(['registered', 'delivered', 'skipped']).optional(),
	notify_skip_reason: z.string().optional(),
})

export const conversationParticipantResponseSchema = z.object({
	actorId: z.string().uuid(),
	actorName: z.string(),
	actorType: z.string(),
	joinedAt: z.string().nullable(),
	addedBy: z.string().uuid().nullable(),
})

export const conversationListItemResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	title: z.string(),
	subjectType: z.enum(['object', 'loop']).nullable(),
	subjectId: z.string().uuid().nullable(),
	// The installed flow this chat belongs to: subjectId when subjectType is 'loop', else null.
	loop_id: z.string().uuid().nullable(),
	createdBy: z.string().uuid(),
	// Labels for grouping chats, for example a team name. Shared by every participant.
	tags: z.array(z.string()),
	// Marks the direct message (DM) of a pair: the two actor ids, lowest first, joined with ':'.
	// Null for every topical chat. The chat list tells a DM from a topical chat by this alone,
	// never by title or participant count.
	directPairKey: z.string().nullable(),
	lastMessageAt: z.string().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	// Per-viewer participant state — resolved from the caller's own
	// conversation_participants row, same "computed, snake_case" convention
	// as objectResponseSchema's is_subscribed/unread_count/subscriber_count.
	pinned: z.boolean(),
	archived: z.boolean(),
	// True while the caller has muted the chat. Only the caller's own mark is ever read.
	muted: z.boolean(),
	unread_count: z.number(),
	// Replies the caller has not seen in this chat's threads (the sum of each thread's own new
	// count). Zero when every thread is read.
	unread_thread_replies: z.number(),
	// The message pinned at the top of the chat for everyone in it, or null.
	pinnedMessageId: z.number().nullable(),
	snippet: z.string().nullable(),
	// Who wrote the snippet. The list row prefixes the preview with the sender
	// ("Forge: …", "You: …") — without it a row of agent chatter reads as if
	// the viewer said it.
	snippet_actor_id: z.string().uuid().nullable(),
	snippet_actor_name: z.string().nullable(),
	// True when the caller wrote the snippet.
	snippet_is_caller: z.boolean(),
	participants: z.array(conversationParticipantResponseSchema),
	// Agents with an open turn in this chat right now (not merely a live session — a chat
	// session stays running between turns). The list row shows them as working.
	working_actor_ids: z.array(z.string().uuid()),
	// The same agents with the session each one is answering in, for the link to that session.
	working: z.array(z.object({ agent_id: z.string().uuid(), session_id: z.string().uuid() })),
	// True when the chat waits on the caller: an agent question or request card nobody answered,
	// or a last turn that failed. Read from this chat's own messages. Never true for a chat the
	// caller marked Done (archived) or Later.
	needs_you: z.boolean(),
	// True while the caller has the chat on Later: set by the caller, ended by the next message.
	// Only the caller's own mark is ever read.
	later: z.boolean(),
	// Set when the chat is one half of a support chat between a customer workspace and ours:
	// 'customer' for the copy in the customer's workspace, 'team' for ours. Both show under the
	// External pill at the top of the chat list. Null for every other chat.
	external: z.enum(['customer', 'team']).nullable(),
	// Set when the chat's last turn failed: why, and the caller's last message in the chat, so
	// Retry can run the retry route on it (null when the caller never wrote one).
	error: z
		.object({
			reason: z.enum(['usage_limit', 'connection', 'other']),
			last_person_message_id: z.number().int().nullable(),
		})
		.nullable(),
})

export const conversationDetailResponseSchema = conversationListItemResponseSchema
	.omit({
		snippet: true,
		snippet_actor_id: true,
		snippet_actor_name: true,
		snippet_is_caller: true,
		working_actor_ids: true,
		working: true,
		needs_you: true,
		later: true,
		error: true,
		directPairKey: true,
		external: true,
	})
	.extend({
		last_read_message_id: z.number().nullable(),
		// Same meaning as on the list item. Read by the chat page for the notice line. Left out of
		// the replies of the create and update routes, so a client treats a missing value as null.
		external: z.enum(['customer', 'team']).nullable().optional(),
	})

export const conversationParticipantStateResponseSchema = z.object({
	pinned: z.boolean(),
	archived: z.boolean(),
	later: z.boolean(),
	muted: z.boolean(),
	last_read_message_id: z.number().nullable(),
})

export const messageResponseSchema = z.object({
	id: z.number(),
	conversationId: z.string().uuid(),
	actorId: z.string().uuid(),
	actorName: z.string(),
	actorType: z.string(),
	kind: z.string(),
	content: z.string(),
	metadata: jsonbField,
	/** The plan the message carries, typed. Absent when it has none or the version is unknown. */
	plan: messagePlanSchema.optional(),
	/** The edit the message proposes, typed. Absent when it has none or the version is unknown. */
	proposed_edit: messageProposedEditSchema.optional(),
	/** The sources and times behind the figures in the message, typed. Absent when it has none. */
	sources: messageSourcesSchema.optional(),
	sessionId: z.string().uuid().nullable(),
	createdAt: z.string().nullable(),
	editedAt: z.string().nullable(),
	/** Set when the author deleted the message; its content is then empty. */
	deletedAt: z.string().nullable(),
	/** Root message id when this is a thread reply; null for top-level messages. */
	threadRootId: z.number().nullable(),
	/** A thread reply also shown in the main timeline. */
	threadAlsoInChannel: z.boolean(),
})

export const threadParticipantSchema = z.object({
	actorId: z.string().uuid(),
	actorName: z.string(),
	actorType: z.string(),
})

export const threadSummarySchema = z.object({
	replyCount: z.number(),
	lastReplyId: z.number(),
	lastReplyAt: z.string().nullable(),
	unreadCount: z.number(),
	participants: z.array(threadParticipantSchema),
})

/**
 * One row of the caller's Threads list: the root, its summary and the newest
 * reply, with the conversation's title so the row can name where it lives.
 */
export const threadListItemSchema = z.object({
	conversationId: z.string().uuid(),
	conversationTitle: z.string(),
	root: messageResponseSchema,
	thread: threadSummarySchema,
	lastReply: messageResponseSchema.nullable(),
})

// POST /conversations/:id/messages only: best-effort warning when some
// `metadata.mentions` ids are neither participants nor workspace members. The
// message still posts, but nobody was pulled in or woken for those ids.
export const postMessageResponseSchema = messageResponseSchema.extend({
	unresolved_mentions: z.array(z.string().uuid()).optional(),
	// A thread reply that reached the sub-chat the thread holds: how it got there.
	delivered_to_session: z
		.discriminatedUnion('mode', [
			z.object({ mode: z.literal('live'), session_id: z.string().uuid() }),
			z.object({
				mode: z.literal('continued'),
				session_id: z.string().uuid(),
				previous_session_id: z.string().uuid(),
			}),
			z.object({ mode: z.literal('held'), session_id: z.string().uuid() }),
			z.object({
				mode: z.literal('not_delivered'),
				session_id: z.string().uuid(),
				reason: z.string(),
			}),
		])
		.optional(),
})

/**
 * Sub-session delegation strip (bet/444b-handed-off-strip). Shape served on the
 * `spawned_sessions` embed of `GET /conversations/:id/messages`. Casing matches
 * the delegation strip contract: camelCase except `depends_on_session_ids`.
 */
export const spawnedSessionResponseSchema = z.object({
	id: z.string().uuid(),
	status: z.string(),
	actorId: z.string().uuid(),
	actorName: z.string(),
	actionPrompt: z.string(),
	createdAt: z.string().nullable(),
	startedAt: z.string().nullable(),
	completedAt: z.string().nullable(),
	durationMs: z.number().nullable(),
	result: jsonbField.nullable(),
	currentActivity: z.string().nullable(),
	depends_on_session_ids: z.array(z.string().uuid()),
	awaiting: z.object({ message_id: z.number(), question: z.unknown() }).nullable(),
})

/**
 * List response only — the POST 201 path keeps `messageResponseSchema` so the
 * two surfaces can evolve independently.
 */
export const messageReactionSchema = z.object({
	emoji: z.string(),
	count: z.number(),
	/** The caller is one of the people who reacted. */
	reactedByMe: z.boolean(),
	actors: z.array(z.object({ actorId: z.string().uuid(), actorName: z.string() })),
})

export const messageWithSpawnedSessionsSchema = messageResponseSchema.extend({
	spawned_sessions: z.array(spawnedSessionResponseSchema),
	/** Reactions grouped by emoji, in the order each emoji was first used. */
	reactions: z.array(messageReactionSchema),
	/** Present on a thread root that has replies. */
	thread: threadSummarySchema.nullable(),
})

export const sessionLogResponseSchema = z.object({
	id: z.number(),
	sessionId: z.string().uuid(),
	stream: z.string(),
	content: z.string(),
	createdAt: z.string().nullable(),
})

export const importResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	status: z.string(),
	fileName: z.string(),
	fileType: z.string(),
	totalRows: z.number().nullable(),
	processedRows: z.number(),
	successCount: z.number(),
	skippedCount: z.number(),
	updatedCount: z.number(),
	errorCount: z.number(),
	mapping: jsonbField,
	preview: jsonbField,
	errors: jsonbField,
	source: z.string(),
	createdBy: z.string().uuid(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	completedAt: z.string().nullable(),
})

export const importListItemSchema = importResponseSchema.omit({
	preview: true,
	errors: true,
	mapping: true,
})

export const notificationResponseSchema = z.object({
	id: z.string().uuid(),
	workspaceId: z.string().uuid(),
	type: z.string(),
	title: z.string(),
	content: z.string().nullable(),
	metadata: jsonbField,
	sourceActorId: z.string().uuid(),
	targetActorId: z.string().uuid().nullable(),
	objectId: z.string().uuid().nullable(),
	sessionId: z.string().uuid().nullable(),
	status: z.string(),
	resolvedAt: z.string().nullable(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
})
