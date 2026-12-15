import { OpenAPIHono, type RouteHandler, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import {
	actors,
	conversationParticipants,
	conversations,
	installedLoops,
	messageReactions,
	messageThreadReads,
	messages,
	objects,
	sessions,
	workspaceMembers,
} from '@maskin/db/schema'
import {
	addConversationParticipantsSchema,
	addReactionSchema,
	conversationListQuerySchema,
	conversationUnreadCountResponseSchema,
	createConversationSchema,
	editMessageSchema,
	markThreadReadSchema,
	messageQuerySchema,
	normalizeTags,
	postMessageSchema,
	removeReactionQuerySchema,
	stripServerOwnedMetadata,
	threadListQuerySchema,
	updateConversationParticipantStateSchema,
	updateConversationSchema,
} from '@maskin/shared'
import {
	type SQL,
	and,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	not,
	or,
	sql,
} from 'drizzle-orm'
import {
	resolveChatTagClient,
	trackMessageEditedWithTags,
	trackMessageSentTagged,
} from '../lib/analytics/chat-tag-events'
import { CLIENT_SOURCE_HEADER } from '../lib/analytics/knowledge-events'
import { maybeTrackOnboardingSecondMessage } from '../lib/analytics/onboarding-events'
import { trackIntroReply, trackWelcomeReply } from '../lib/analytics/onboarding-funnel'
import { linkFilesToConversation } from '../lib/conversation-file-links'
import { createApiError, formatZodError } from '../lib/errors'
import { recordEvent } from '../lib/events/record-event'
import { refuseRawSecret } from '../lib/integrations/raw-secret-backstop'
import { evictListReadsFor } from '../lib/list-read-cache'
import { logger } from '../lib/logger'
import {
	conversationDetailResponseSchema,
	conversationListItemResponseSchema,
	conversationParticipantResponseSchema,
	conversationParticipantStateResponseSchema,
	errorSchema,
	idParamSchema,
	messageResponseSchema,
	messageWithSpawnedSessionsSchema,
	postMessageResponseSchema,
	spawnedSessionResponseSchema,
	threadListItemSchema,
	workspaceIdHeader,
} from '../lib/openapi-schemas'
import { serialize } from '../lib/serialize'
import { serializeMessage } from '../lib/serialize-message'
import { forgetConversationParticipants } from '../lib/session-frame-cache'
import { assertSessionModelAllowed } from '../lib/session-model'
import { findUnknownActorIds } from '../lib/unknown-actor-ids'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'
import {
	type ChatErrorReason,
	loadChatsWithOpenAsk,
	loadLastPersonMessageIds,
	readFailedTurn,
} from '../services/chat-attention'
import { loadLatestSnippets, loadWorkingByConversation } from '../services/chat-list-rows'
import { visibleInDefaultListCondition } from '../services/chat-list-visibility'
import { reportChatReply } from '../services/chat-reply-tracking'
import { shareEditNote, shareReplyDigest } from '../services/chat-session-context'
import {
	attachedFileIds,
	insertConversationMessage,
	mirrorAsObjectComment,
} from '../services/conversation-messages'
import { evaluateAndRespond } from '../services/conversation-responder'
import { maybeGenerateConversationTitle } from '../services/conversation-titler'
import {
	directChatTitleForViewer,
	ensureHumanDirectChats,
	findOrCreateDirectChat,
} from '../services/direct-chat'
import { loadReactionsByMessage } from '../services/message-reactions'
import { listCallerThreadRootIds, loadThreadSummaries } from '../services/message-threads'
import { importObjectComments } from '../services/object-chat-sync'
import type { SessionManager } from '../services/session-manager'
import {
	anchorSpawnedSessionsToMessage,
	loadPendingSpawnedSessions,
	loadSpawnedSessionsByMessage,
} from '../services/spawned-sessions'
import { wakeCustomerSuccessHook } from '../services/support-chat-wake'
import {
	isSupportRelayActor,
	loadSupportChatSides,
	supportChatSide,
} from '../services/support-relay'
import {
	type ThreadReplyDelivery,
	routeThreadReplyToSubSession,
} from '../services/thread-reply-routing'
import { resolveReplyThreadRootId, resolveTurnMessageId } from '../services/turn-origin'

type Env = {
	Variables: {
		db: Database
		actorId: string
		actorType: string
		sessionManager: SessionManager
		maskinSessionId?: string
		workspaceRole?: string
	}
}

const app = new OpenAPIHono<Env>({
	defaultHook: (result, c) => {
		if (!result.success) {
			return c.json(
				createApiError(
					'VALIDATION_ERROR',
					'Request validation failed',
					formatZodError(result.error),
				),
				400,
			)
		}
		return undefined
	},
})

type ParticipantRow = {
	conversationId: string
	actorId: string
	actorName: string
	actorType: string
	joinedAt: Date | null
	addedBy: string | null
}

/**
 * True while the caller has the chat on Later: they set it, and no message has arrived since.
 * Reads the caller's own participant row (the joined one), so another person's mark is never seen.
 */
const laterActive = sql`(${conversationParticipants.laterAt} IS NOT NULL AND ${conversationParticipants.laterAt} >= ${conversations.lastMessageAt})`

async function loadParticipantsByConversation(
	db: Database,
	conversationIds: string[],
): Promise<Map<string, ParticipantRow[]>> {
	if (conversationIds.length === 0) return new Map()
	const rows = await db
		.select({
			conversationId: conversationParticipants.conversationId,
			actorId: actors.id,
			actorName: actors.name,
			actorType: actors.type,
			joinedAt: conversationParticipants.joinedAt,
			addedBy: conversationParticipants.addedBy,
		})
		.from(conversationParticipants)
		.innerJoin(actors, eq(actors.id, conversationParticipants.actorId))
		.where(
			and(
				inArray(conversationParticipants.conversationId, conversationIds),
				isNull(conversationParticipants.leftAt),
			),
		)

	const byConversation = new Map<string, ParticipantRow[]>()
	for (const row of rows) {
		const list = byConversation.get(row.conversationId) ?? []
		list.push(row)
		byConversation.set(row.conversationId, list)
	}
	return byConversation
}

/** Batch version of isWorkspaceMember (workspace-auth.ts) for validating many actor ids at once. */
async function loadWorkspaceMemberIds(
	db: Database,
	workspaceId: string,
	actorIds: string[],
): Promise<Set<string>> {
	if (actorIds.length === 0) return new Set()
	const rows = await db
		.select({ actorId: workspaceMembers.actorId })
		.from(workspaceMembers)
		.where(
			and(
				eq(workspaceMembers.workspaceId, workspaceId),
				inArray(workspaceMembers.actorId, actorIds),
			),
		)
	return new Set(rows.map((r) => r.actorId))
}

/**
 * Error body for actor ids that are not workspace members. An id that matches
 * no actor is named as unknown (a typo), apart from a real actor outside the
 * workspace, so a bad id is not mistaken for a broken account.
 */
async function notMemberError(
	db: Database,
	invalid: string[],
	field: string,
	notMemberMessage: string,
) {
	const unknown = await findUnknownActorIds(db, invalid)
	const unknownIds = invalid.filter((id) => unknown.has(id))
	return createApiError(
		'BAD_REQUEST',
		unknownIds.length > 0 ? `Unknown actor id: ${unknownIds.join(', ')}` : notMemberMessage,
		invalid.map((id) => ({
			field,
			message: unknown.has(id) ? `Unknown actor id: ${id}` : `Not a member: ${id}`,
		})),
	)
}

async function loadUnreadCounts(
	db: Database,
	callerId: string,
	conversationIds: string[],
): Promise<Map<string, number>> {
	if (conversationIds.length === 0) return new Map()
	const rows = await db
		.select({
			conversationId: messages.conversationId,
			unreadCount: sql<number>`count(*)::int`,
		})
		.from(messages)
		.innerJoin(
			conversationParticipants,
			and(
				eq(conversationParticipants.conversationId, messages.conversationId),
				eq(conversationParticipants.actorId, callerId),
			),
		)
		.where(
			and(
				inArray(messages.conversationId, conversationIds),
				ne(messages.actorId, callerId),
				sql`${messages.id} > COALESCE(${conversationParticipants.lastReadMessageId}, 0)`,
			),
		)
		.groupBy(messages.conversationId)
	return new Map(rows.map((r) => [r.conversationId, r.unreadCount]))
}

/**
 * Inserts (or re-activates, via onConflictDoUpdate) active participant rows.
 * Re-adding a previously-removed participant clears leftAt but deliberately
 * keeps their prior pinned/archived/lastReadMessageId — see schema comment on
 * conversation_participants. Shared by the explicit add-participants route and
 * the @mention auto-join path in postMessageRoute.
 */
async function addParticipantsToConversation(
	db: Database,
	conversationId: string,
	actorIds: string[],
	addedBy: string,
): Promise<void> {
	// A DM that gains a third person is a group chat from then on. Dropping the
	// marker frees the pair to get a fresh DM instead of messages landing in the group.
	const [marked] = await db
		.select({ key: conversations.directPairKey })
		.from(conversations)
		.where(eq(conversations.id, conversationId))
		.limit(1)
	if (marked?.key && actorIds.some((id) => !marked.key?.includes(id))) {
		await db
			.update(conversations)
			.set({ directPairKey: null, updatedAt: new Date() })
			.where(eq(conversations.id, conversationId))
	}
	for (const actorId of actorIds) {
		await db
			.insert(conversationParticipants)
			.values({ conversationId, actorId, addedBy })
			.onConflictDoUpdate({
				target: [conversationParticipants.conversationId, conversationParticipants.actorId],
				set: { leftAt: null, addedBy, updatedAt: new Date() },
			})
	}
}

/**
 * Splits tagged actor ids into those who still need to join the conversation and those that
 * are neither in it nor workspace members. The unresolved ones wake nobody and are reported
 * back, so a mistyped UUID does not fail silently.
 */
async function resolveMentionedActors(
	db: Database,
	workspaceId: string,
	conversationId: string,
	mentionedIds: string[],
): Promise<{ toAdd: string[]; unresolved: string[] }> {
	if (mentionedIds.length === 0) return { toAdd: [], unresolved: [] }
	const activeParticipants = await loadParticipantsByConversation(db, [conversationId])
	const activeIds = new Set((activeParticipants.get(conversationId) ?? []).map((p) => p.actorId))
	const notYetJoined = mentionedIds.filter((actorId) => !activeIds.has(actorId))
	if (notYetJoined.length === 0) return { toAdd: [], unresolved: [] }
	const memberIds = await loadWorkspaceMemberIds(db, workspaceId, notYetJoined)
	return {
		toAdd: notYetJoined.filter((actorId) => memberIds.has(actorId)),
		unresolved: Array.from(new Set(notYetJoined.filter((actorId) => !memberIds.has(actorId)))),
	}
}

/**
 * Refuses a model named on a message when this workspace cannot run it for an agent the message
 * would wake: the agents it tags, or every agent in the chat when it tags nobody. Throws a 400
 * with the reason in plain words, so the message is never posted and nothing starts.
 */
async function assertModelForWokenAgents(
	db: Database,
	ctx: { workspaceId: string; conversationId: string; mentions?: string[]; model: string },
): Promise<void> {
	const participants = (await loadParticipantsByConversation(db, [ctx.conversationId])).get(
		ctx.conversationId,
	)
	const agentIds = new Set(
		(participants ?? []).filter((p) => p.actorType === 'agent').map((p) => p.actorId),
	)
	const targets = ctx.mentions?.length ? Array.from(new Set(ctx.mentions)) : Array.from(agentIds)
	for (const agentId of targets) {
		await assertSessionModelAllowed(db, {
			workspaceId: ctx.workspaceId,
			agentId,
			model: ctx.model,
		})
	}
}

/** Pulls tagged workspace members into the conversation so they are candidates for the very message that tagged them. */
async function joinMentionedActors(
	db: Database,
	ctx: { workspaceId: string; conversationId: string; callerId: string; toAdd: string[] },
): Promise<void> {
	if (ctx.toAdd.length === 0) return
	await addParticipantsToConversation(db, ctx.conversationId, ctx.toAdd, ctx.callerId)
	await recordEvent(db, {
		workspaceId: ctx.workspaceId,
		actorId: ctx.callerId,
		action: 'conversation_participant_added',
		entityType: 'conversation',
		entityId: ctx.conversationId,
		data: { added_actor_ids: ctx.toAdd, via: 'mention' },
	})
}

/**
 * The customer's copy of a support chat holds only people (and the one relay actor): no agent can
 * be added to it, by hand or by an @mention. Splits the ids into those that may join and the
 * agents that may not. Any other chat, and our own copy, allow everyone.
 */
async function splitAgentsOutOfCustomerCopy(
	db: Database,
	conversationId: string,
	actorIds: string[],
): Promise<{ allowed: string[]; refused: string[] }> {
	if (actorIds.length === 0) return { allowed: [], refused: [] }
	if ((await supportChatSide(db, conversationId)) !== 'customer') {
		return { allowed: actorIds, refused: [] }
	}
	const agents = await db
		.select({ id: actors.id })
		.from(actors)
		.where(and(inArray(actors.id, actorIds), ne(actors.type, 'human')))
	const refused = new Set(agents.map((a) => a.id))
	return {
		allowed: actorIds.filter((id) => !refused.has(id)),
		refused: actorIds.filter((id) => refused.has(id)),
	}
}

/** Load a conversation and verify the caller is an active (non-left) participant. */
async function loadConversationWithAuth(db: Database, conversationId: string, callerId: string) {
	const [row] = await db
		.select({
			conversation: conversations,
			participant: conversationParticipants,
		})
		.from(conversations)
		.innerJoin(
			conversationParticipants,
			and(
				eq(conversationParticipants.conversationId, conversations.id),
				eq(conversationParticipants.actorId, callerId),
				isNull(conversationParticipants.leftAt),
			),
		)
		.where(eq(conversations.id, conversationId))
		.limit(1)
	return row ?? null
}

/** Column set behind every message response, joined to its author's name and type. */
const messageColumns = {
	id: messages.id,
	conversationId: messages.conversationId,
	actorId: messages.actorId,
	actorName: actors.name,
	actorType: actors.type,
	kind: messages.kind,
	content: messages.content,
	metadata: messages.metadata,
	sessionId: messages.sessionId,
	createdAt: messages.createdAt,
	editedAt: messages.editedAt,
	deletedAt: messages.deletedAt,
	threadRootId: messages.threadRootId,
	threadAlsoInChannel: messages.threadAlsoInChannel,
}

// The chat that already exists for a subject, if any.
async function findSubjectConversation(
	db: Database,
	workspaceId: string,
	subject: { type: 'object' | 'loop'; id: string },
) {
	const [row] = await db
		.select()
		.from(conversations)
		.where(
			and(
				eq(conversations.workspaceId, workspaceId),
				eq(conversations.subjectType, subject.type),
				eq(conversations.subjectId, subject.id),
			),
		)
		.limit(1)
	return row
}

// Asking for a subject's chat again puts the asker (and anyone they named) in
// it: new people are added, people who left come back.
async function joinSubjectConversation(
	db: Database,
	conversation: typeof conversations.$inferSelect,
	participantIds: string[],
	callerId: string,
) {
	await db
		.insert(conversationParticipants)
		.values(
			participantIds.map((actorId) => ({
				conversationId: conversation.id,
				actorId,
				addedBy: callerId,
			})),
		)
		.onConflictDoUpdate({
			target: [conversationParticipants.conversationId, conversationParticipants.actorId],
			set: { leftAt: null, updatedAt: new Date() },
		})
	await recordEvent(db, {
		workspaceId: conversation.workspaceId,
		actorId: callerId,
		action: 'conversation_participant_added',
		entityType: 'conversation',
		entityId: conversation.id,
		data: { added_actor_ids: participantIds },
	})
	return conversationDetailForCaller(db, conversation, callerId)
}

// The installed flow a chat belongs to, or null. The web chat header reads this to show the Flow chip.
function loopIdFor(conversation: { subjectType: string | null; subjectId: string | null }) {
	return conversation.subjectType === 'loop' ? conversation.subjectId : null
}

// The conversation as the caller sees it: their own pin, archive and read state.
async function conversationDetailForCaller(
	db: Database,
	conversation: typeof conversations.$inferSelect,
	callerId: string,
) {
	const [mine] = await db
		.select()
		.from(conversationParticipants)
		.where(
			and(
				eq(conversationParticipants.conversationId, conversation.id),
				eq(conversationParticipants.actorId, callerId),
			),
		)
	const participants = (await loadParticipantsByConversation(db, [conversation.id])).get(
		conversation.id,
	)
	return {
		...serialize(conversation),
		loop_id: loopIdFor(conversation),
		title: directChatTitleForViewer(conversation, participants ?? [], callerId),
		pinned: mine?.pinned ?? false,
		archived: mine?.archived ?? false,
		unread_count: 0,
		last_read_message_id: mine?.lastReadMessageId ?? null,
		participants: participants ?? [],
	} as z.infer<typeof conversationDetailResponseSchema>
}

// POST / - Create conversation
const createConversationRoute = createRoute({
	method: 'post',
	path: '/',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Create a conversation with one or more human/agent participants',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: createConversationSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: conversationDetailResponseSchema } },
			description:
				'The existing chat: the chat for this subject (new participants were added to it), or the existing direct message when direct is set',
		},
		201: {
			content: { 'application/json': { schema: conversationDetailResponseSchema } },
			description: 'Conversation created',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Invalid request',
		},
	},
})

app.openapi(createConversationRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const body = c.req.valid('json')

	// A model named on the first message: refused here for every agent it would wake, so the chat
	// is never created with a message that cannot start.
	if (body.initial_message_metadata?.model) {
		const woken = body.initial_message_metadata.mentions?.length
			? body.initial_message_metadata.mentions
			: body.participant_actor_ids
		for (const agentId of new Set(woken)) {
			await assertSessionModelAllowed(db, {
				workspaceId,
				agentId,
				model: body.initial_message_metadata.model,
			})
		}
	}

	if (body.initial_message) {
		const secretRefusal = await refuseRawSecret(db, {
			content: body.initial_message,
			workspaceId,
			actorId: callerId,
			actorType: c.get('actorType'),
			entityType: 'workspace',
			entityId: workspaceId,
		})
		if (secretRefusal) return c.json(secretRefusal, 400)
	}

	// Every participant (including the creator, deduped) must already be a
	// workspace member — conversations don't extend membership, they're
	// scoped within it. isWorkspaceMember (workspace-auth.ts) checks one
	// actor at a time; batch it here since we may be validating dozens.
	const participantIds = Array.from(new Set([...body.participant_actor_ids, callerId]))
	const memberIds = await loadWorkspaceMemberIds(db, workspaceId, participantIds)
	const invalid = participantIds.filter((id) => !memberIds.has(id))
	if (invalid.length > 0) {
		return c.json(
			await notMemberError(
				db,
				invalid,
				'participant_actor_ids',
				'One or more participants are not members of this workspace',
			),
			400,
		)
	}

	// The other side of a direct message: exactly one person or agent besides the caller.
	const directOtherId = body.direct ? participantIds.find((id) => id !== callerId) : undefined
	if (body.direct && (body.subject || participantIds.length !== 2 || !directOtherId)) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				'A direct message is with exactly one other participant and has no subject',
				[
					{
						field: 'direct',
						message: 'Name one participant besides yourself and leave out subject',
					},
				],
			),
			400,
		)
	}

	if (body.subject) {
		const { type, id } = body.subject
		const [target] =
			type === 'object'
				? await db
						.select({ id: objects.id })
						.from(objects)
						.where(and(eq(objects.id, id), eq(objects.workspaceId, workspaceId)))
						.limit(1)
				: await db
						.select({ id: installedLoops.id })
						.from(installedLoops)
						.where(and(eq(installedLoops.id, id), eq(installedLoops.workspaceId, workspaceId)))
						.limit(1)
		if (!target) {
			return c.json(
				createApiError('BAD_REQUEST', 'The subject was not found in this workspace', [
					{ field: 'subject', message: `No ${type} with id ${id}` },
				]),
				400,
			)
		}

		const existing = await findSubjectConversation(db, workspaceId, body.subject)
		if (existing)
			return c.json(await joinSubjectConversation(db, existing, participantIds, callerId), 200)
	}

	let txResult: Awaited<ReturnType<typeof createInTransaction>>
	try {
		txResult = await createInTransaction()
	} catch (err) {
		// Two people opened the same subject at once; the unique index let one
		// win. Join the winner's chat instead of failing.
		const existing = body.subject
			? await findSubjectConversation(db, workspaceId, body.subject)
			: undefined
		if (!existing) throw err
		return c.json(await joinSubjectConversation(db, existing, participantIds, callerId), 200)
	}
	const { conversation, initialMessage, reused } = txResult
	if (body.subject?.type === 'object') {
		await importObjectComments(db, {
			conversationId: conversation.id,
			workspaceId,
			objectId: body.subject.id,
			actorId: callerId,
		})
	}

	async function createInTransaction() {
		return db.transaction(async (tx) => {
			let created: typeof conversations.$inferSelect | undefined
			let reused = false
			if (directOtherId) {
				// The pair's DM: found, or created once under the pair's lock. The lock is
				// held to the end of this transaction, so the first message below lands
				// before a concurrent caller looks for the chat.
				const direct = await findOrCreateDirectChat(tx, {
					workspaceId,
					humanId: callerId,
					agentId: directOtherId,
					title: body.title,
					createdBy: callerId,
				})
				reused = !direct.created
				;[created] = await tx
					.select()
					.from(conversations)
					.where(eq(conversations.id, direct.id))
					.limit(1)
			} else {
				;[created] = await tx
					.insert(conversations)
					.values({
						workspaceId,
						title: body.title,
						createdBy: callerId,
						subjectType: body.subject?.type ?? null,
						subjectId: body.subject?.id ?? null,
					})
					.returning()
			}
			if (!created) throw new Error('Failed to create conversation')

			// findOrCreateDirectChat added the participants and recorded the event itself.
			if (!directOtherId) {
				await tx.insert(conversationParticipants).values(
					participantIds.map((actorId) => ({
						conversationId: created.id,
						actorId,
						addedBy: callerId,
					})),
				)
			}

			let initialMessage: typeof messages.$inferSelect | undefined
			if (body.initial_message !== undefined) {
				const [msg] = await tx
					.insert(messages)
					.values({
						conversationId: created.id,
						actorId: callerId,
						content: body.initial_message,
						metadata: stripServerOwnedMetadata(body.initial_message_metadata) ?? null,
					})
					.returning()
				initialMessage = msg
				await tx
					.update(conversations)
					.set({ lastMessageAt: msg?.createdAt ?? new Date(), updatedAt: new Date() })
					.where(eq(conversations.id, created.id))
			}

			if (!directOtherId) {
				await recordEvent(tx, {
					workspaceId,
					actorId: callerId,
					action: 'conversation_created',
					entityType: 'conversation',
					entityId: created.id,
					data: {
						participant_actor_ids: participantIds,
						...(body.subject ? { subject: body.subject } : {}),
					},
				})
			}

			return { conversation: created, initialMessage, reused }
		})
	}

	if (initialMessage) {
		// The first message can carry files too: link them to the new chat like any later message.
		await linkFilesToConversation(db, {
			workspaceId,
			conversationId: conversation.id,
			fileIds: attachedFileIds(initialMessage.metadata),
			createdBy: callerId,
			metadata: { messageId: initialMessage.id },
		})
		await mirrorAsObjectComment(db, {
			conversationId: conversation.id,
			workspaceId,
			actorId: callerId,
			content: initialMessage.content,
			mentions: body.initial_message_metadata?.mentions,
			messageId: initialMessage.id,
		})
		evaluateAndRespond({
			db,
			sessionManager,
			workspaceId,
			conversationId: conversation.id,
			messageId: initialMessage.id,
		}).catch((err: unknown) =>
			logger.error('Conversation responder failed', {
				conversationId: conversation.id,
				messageId: initialMessage?.id,
				error: String(err),
			}),
		)
		// Independent of the responder, not chained to it: a slow or failing
		// agent reply must not delay the title replacing its placeholder.
		maybeGenerateConversationTitle({ db, workspaceId, conversationId: conversation.id }).catch(
			(err: unknown) =>
				logger.error('Conversation auto-title failed', {
					conversationId: conversation.id,
					error: String(err),
				}),
		)
	}

	if (reused) return c.json(await conversationDetailForCaller(db, conversation, callerId), 200)

	const participantsByConversation = await loadParticipantsByConversation(db, [conversation.id])
	const createdParticipants = participantsByConversation.get(conversation.id) ?? []
	return c.json(
		{
			...serialize(conversation),
			loop_id: loopIdFor(conversation),
			title: directChatTitleForViewer(conversation, createdParticipants, callerId),
			pinned: false,
			archived: false,
			unread_count: 0,
			last_read_message_id: null,
			participants: createdParticipants,
		} as z.infer<typeof conversationDetailResponseSchema>,
		201,
	)
}) as RouteHandler<typeof createConversationRoute, Env>)

// GET / - List caller's active conversations
const listConversationsRoute = createRoute({
	method: 'get',
	path: '/',
	tags: ['Conversations'],
	summary: "List the caller's conversations",
	request: { headers: workspaceIdHeader, query: conversationListQuerySchema },
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						conversations: z.array(conversationListItemResponseSchema),
						has_more: z.boolean(),
					}),
				},
			},
			description: 'List of conversations',
		},
	},
})

app.openapi(listConversationsRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	// Every pair of people has a direct message, like an agent has with each person.
	// They are made here, on the plain first page of the list, so they appear for
	// both people without a hook on every way a member can join a workspace.
	if (query.offset === 0 && !query.archived && !query.subject_type && !query.subject_id) {
		await ensureHumanDirectChats(db, { workspaceId, actorId: callerId })
	}

	const conditions = [
		eq(conversations.workspaceId, workspaceId),
		eq(conversationParticipants.actorId, callerId),
		isNull(conversationParticipants.leftAt),
		eq(conversationParticipants.archived, query.archived),
	]
	if (query.pinned !== undefined) conditions.push(eq(conversationParticipants.pinned, query.pinned))
	if (query.subject_type) conditions.push(eq(conversations.subjectType, query.subject_type))
	if (query.subject_id) conditions.push(eq(conversations.subjectId, query.subject_id))
	if (query.updated_after) {
		conditions.push(gt(conversations.lastMessageAt, new Date(query.updated_after)))
	}
	if (query.has_human) {
		// Literal, table-qualified SQL for the same reason as the unread_only subquery below.
		conditions.push(
			sql`EXISTS (
				SELECT 1 FROM conversation_participants cp
				INNER JOIN actors a ON a.id = cp.actor_id
				WHERE cp.conversation_id = conversations.id
					AND cp.left_at IS NULL
					AND a.type = 'human'
			)`,
		)
	}
	// Table names (not Drizzle column refs) inside the correlated subquery —
	// interpolating column objects here renders unqualified and silently
	// binds to the inner `messages` alias for names both tables share (see
	// known-pitfalls.md's correlated-subquery entry).
	const hasUnread = sql`EXISTS (
		SELECT 1 FROM messages m
		WHERE m.conversation_id = conversations.id
			AND m.actor_id != ${callerId}
			AND m.id > COALESCE(conversation_participants.last_read_message_id, 0)
	)`
	// Later: ended by the next message, which moves last_message_at past the mark. Compared in SQL so
	// the filter and the flag on each row can never disagree. Only the caller's own row is read.
	if (query.later) {
		conditions.push(laterActive)
	} else if (!query.archived && !query.subject_type && !query.subject_id) {
		conditions.push(not(laterActive))
	}
	// Our copy of a customer's support chat shows only once it holds a message, so a customer who
	// never writes adds nothing to the list. Literal, table-qualified SQL like the subqueries above.
	conditions.push(
		sql`NOT EXISTS (
			SELECT 1 FROM support_relay_pairs srp
			WHERE srp.internal_conversation_id = conversations.id
				AND NOT EXISTS (
					SELECT 1 FROM messages sm
					WHERE sm.conversation_id = conversations.id AND sm.kind = 'message'
				)
		)`,
	)
	if (query.external) {
		conditions.push(
			sql`EXISTS (
				SELECT 1 FROM support_relay_pairs srx
				WHERE srx.customer_conversation_id = conversations.id
					OR srx.internal_conversation_id = conversations.id
			)`,
		)
	}
	if (query.unread_only) conditions.push(hasUnread)
	if (query.hide_quiet) conditions.push(visibleInDefaultListCondition(hasUnread))
	if (query.scope) {
		const isPriority = or(
			isNotNull(conversations.directPairKey),
			eq(conversationParticipants.pinned, true),
			hasUnread,
		) as SQL
		conditions.push(query.scope === 'priority' ? isPriority : not(isPriority))
	}

	const rows = await db
		.select({
			conversation: conversations,
			participant: conversationParticipants,
			onLater: sql<boolean>`${laterActive}`.mapWith(Boolean),
		})
		.from(conversations)
		.innerJoin(
			conversationParticipants,
			eq(conversationParticipants.conversationId, conversations.id),
		)
		.where(and(...conditions))
		.orderBy(
			...(query.sort === 'activity'
				? [desc(conversations.lastMessageAt), desc(conversations.id)]
				: [desc(conversationParticipants.pinned), desc(conversations.lastMessageAt)]),
		)
		.limit(query.limit + 1)
		.offset(query.offset)

	const hasMore = rows.length > query.limit
	const page = rows.slice(0, query.limit)
	const conversationIds = page.map((r) => r.conversation.id)

	// Done (archived) and Later chats never need the caller, so their messages are not read for it.
	const attentionIds = page
		.filter((r) => !r.participant.archived && !r.onLater)
		.map((r) => r.conversation.id)

	const [
		participantsByConversation,
		unreadRows,
		snippetByConversation,
		workingByConversation,
		openAskChats,
		externalByConversation,
	] = await Promise.all([
		loadParticipantsByConversation(db, conversationIds),
		conversationIds.length === 0
			? Promise.resolve([])
			: db
					.select({
						conversationId: messages.conversationId,
						unreadCount: sql<number>`count(*)::int`,
					})
					.from(messages)
					.innerJoin(
						conversationParticipants,
						and(
							eq(conversationParticipants.conversationId, messages.conversationId),
							eq(conversationParticipants.actorId, callerId),
						),
					)
					.where(
						and(
							inArray(messages.conversationId, conversationIds),
							ne(messages.actorId, callerId),
							sql`${messages.id} > COALESCE(${conversationParticipants.lastReadMessageId}, 0)`,
						),
					)
					.groupBy(messages.conversationId),
		loadLatestSnippets(db, conversationIds),
		loadWorkingByConversation(db, conversationIds),
		loadChatsWithOpenAsk(db, callerId, attentionIds),
		loadSupportChatSides(db, conversationIds),
	])

	// A last turn that failed: the reason from the notice itself, and the caller's last message so
	// Retry can run the retry route on it. Only chats whose newest message is such a notice.
	const failedByConversation = new Map<string, { reason: ChatErrorReason }>()
	for (const id of conversationIds) {
		const failed = readFailedTurn(snippetByConversation.get(id))
		if (failed) failedByConversation.set(id, failed)
	}
	const lastPersonMessageIds = await loadLastPersonMessageIds(db, [...failedByConversation.keys()])

	const unreadByConversation = new Map(unreadRows.map((r) => [r.conversationId, r.unreadCount]))

	return c.json({
		conversations: page.map((r) => ({
			...serialize(r.conversation),
			loop_id: loopIdFor(r.conversation),
			title: directChatTitleForViewer(
				r.conversation,
				participantsByConversation.get(r.conversation.id) ?? [],
				callerId,
			),
			pinned: r.participant.pinned,
			archived: r.participant.archived,
			unread_count: unreadByConversation.get(r.conversation.id) ?? 0,
			snippet: snippetByConversation.get(r.conversation.id)?.snippet ?? null,
			snippet_actor_id: snippetByConversation.get(r.conversation.id)?.snippetActorId ?? null,
			snippet_actor_name: snippetByConversation.get(r.conversation.id)?.snippetActorName ?? null,
			snippet_is_caller: snippetByConversation.get(r.conversation.id)?.snippetActorId === callerId,
			participants: participantsByConversation.get(r.conversation.id) ?? [],
			working_actor_ids: (workingByConversation.get(r.conversation.id) ?? []).map(
				(w) => w.agent_id,
			),
			working: workingByConversation.get(r.conversation.id) ?? [],
			needs_you:
				!r.participant.archived &&
				!r.onLater &&
				(openAskChats.has(r.conversation.id) || failedByConversation.has(r.conversation.id)),
			later: r.onLater,
			external: externalByConversation.get(r.conversation.id) ?? null,
			error: failedByConversation.has(r.conversation.id)
				? {
						reason: failedByConversation.get(r.conversation.id)?.reason ?? 'other',
						last_person_message_id: lastPersonMessageIds.get(r.conversation.id) ?? null,
					}
				: null,
		})) as z.infer<typeof conversationListItemResponseSchema>[],
		has_more: hasMore,
	})
}) as RouteHandler<typeof listConversationsRoute, Env>)

// GET /unread-count - How many of the caller's chats are unread. Registered before
// every `/{id}` route so the literal path is never read as a conversation id.
const unreadCountRoute = createRoute({
	method: 'get',
	path: '/unread-count',
	tags: ['Conversations'],
	summary: "Count the caller's unread chats",
	description:
		"Same visibility rules as `GET /` with `unread_only=true` (active, non-archived chats with a message from someone else past the caller's read cursor), but one count query and no hydration. Used for the sidebar badge.",
	request: { headers: workspaceIdHeader },
	responses: {
		200: {
			content: { 'application/json': { schema: conversationUnreadCountResponseSchema } },
			description: 'Unread chat count',
		},
	},
})

app.openapi(unreadCountRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')

	// Literal, table-qualified SQL inside the correlated subquery, identical to the
	// list's `unread_only` filter (see known-pitfalls.md's correlated-subquery entry).
	const [row] = await db
		.select({ count: sql<number>`count(*)::int` })
		.from(conversations)
		.innerJoin(
			conversationParticipants,
			eq(conversationParticipants.conversationId, conversations.id),
		)
		.where(
			and(
				eq(conversations.workspaceId, workspaceId),
				eq(conversationParticipants.actorId, callerId),
				isNull(conversationParticipants.leftAt),
				eq(conversationParticipants.archived, false),
				sql`EXISTS (
					SELECT 1 FROM messages m
					WHERE m.conversation_id = conversations.id
						AND m.actor_id != ${callerId}
						AND m.id > COALESCE(conversation_participants.last_read_message_id, 0)
				)`,
			),
		)

	return c.json({ count: row?.count ?? 0 })
}) as RouteHandler<typeof unreadCountRoute, Env>)

// GET /threads - Threads the caller is in, across their conversations
const listThreadsRoute = createRoute({
	method: 'get',
	path: '/threads',
	tags: ['Conversations'],
	summary: 'List threads the caller started or replied in, most recently active first',
	request: { headers: workspaceIdHeader, query: threadListQuerySchema },
	responses: {
		200: {
			content: {
				'application/json': { schema: z.object({ threads: z.array(threadListItemSchema) }) },
			},
			description: 'Threads',
		},
	},
})

app.openapi(listThreadsRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { limit } = c.req.valid('query')

	const rootIds = await listCallerThreadRootIds(db, { callerId, workspaceId, limit })
	if (rootIds.length === 0) return c.json({ threads: [] })

	const roots = await db
		.select({ ...messageColumns, conversationTitle: conversations.title })
		.from(messages)
		.innerJoin(actors, eq(actors.id, messages.actorId))
		.innerJoin(conversations, eq(conversations.id, messages.conversationId))
		.where(inArray(messages.id, rootIds))
	const summaries = await loadThreadSummaries(db, callerId, roots)

	const lastReplyIds = [...summaries.values()].map((s) => s.lastReplyId)
	const lastReplies =
		lastReplyIds.length === 0
			? []
			: await db
					.select(messageColumns)
					.from(messages)
					.innerJoin(actors, eq(actors.id, messages.actorId))
					.where(inArray(messages.id, lastReplyIds))
	const replyById = new Map(lastReplies.map((m) => [m.id, m]))
	const rootById = new Map(roots.map((r) => [r.id, r]))

	return c.json({
		threads: rootIds.flatMap((id) => {
			const root = rootById.get(id)
			const thread = summaries.get(id)
			if (!root || !thread) return []
			const { conversationTitle, ...rootMessage } = root
			const reply = replyById.get(thread.lastReplyId)
			return [
				{
					conversationId: root.conversationId,
					conversationTitle,
					root: serializeMessage(rootMessage),
					thread,
					lastReply: reply ? serializeMessage(reply) : null,
				},
			]
		}),
	}) as never
}) as RouteHandler<typeof listThreadsRoute, Env>)

// PUT /:id/messages/:messageId/thread/read - Advance the caller's thread read cursor
const markThreadReadRoute = createRoute({
	method: 'put',
	path: '/{id}/messages/{messageId}/thread/read',
	tags: ['Conversations'],
	summary: 'Mark a thread read up to a reply (advance-only)',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		body: { content: { 'application/json': { schema: markThreadReadSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ last_read_message_id: z.number() }) } },
			description: 'Cursor after the update',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(markThreadReadRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { last_read_message_id: lastRead } = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}
	const [root] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(
			and(
				eq(messages.id, messageId),
				eq(messages.conversationId, id),
				isNull(messages.threadRootId),
			),
		)
		.limit(1)
	if (!root) return c.json(createApiError('NOT_FOUND', 'Thread not found'), 404)

	const [cursor] = await db
		.insert(messageThreadReads)
		.values({ actorId: callerId, rootMessageId: messageId, lastReadMessageId: lastRead })
		.onConflictDoUpdate({
			target: [messageThreadReads.actorId, messageThreadReads.rootMessageId],
			set: {
				lastReadMessageId: sql`GREATEST(${messageThreadReads.lastReadMessageId}, ${lastRead})`,
				updatedAt: new Date(),
			},
		})
		.returning({ lastReadMessageId: messageThreadReads.lastReadMessageId })
	return c.json({ last_read_message_id: cursor?.lastReadMessageId ?? lastRead }, 200)
}) as RouteHandler<typeof markThreadReadRoute, Env>)

// GET /:id - Conversation detail
const getConversationRoute = createRoute({
	method: 'get',
	path: '/{id}',
	tags: ['Conversations'],
	summary: 'Get a conversation (participants-only)',
	request: { headers: workspaceIdHeader, params: idParamSchema },
	responses: {
		200: {
			content: { 'application/json': { schema: conversationDetailResponseSchema } },
			description: 'Conversation detail',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(getConversationRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [participantsByConversation, unreadByConversation, externalByConversation] =
		await Promise.all([
			loadParticipantsByConversation(db, [id]),
			loadUnreadCounts(db, callerId, [id]),
			loadSupportChatSides(db, [id]),
		])
	return c.json({
		...serialize(row.conversation),
		loop_id: loopIdFor(row.conversation),
		title: directChatTitleForViewer(
			row.conversation,
			participantsByConversation.get(id) ?? [],
			callerId,
		),
		pinned: row.participant.pinned,
		archived: row.participant.archived,
		unread_count: unreadByConversation.get(id) ?? 0,
		last_read_message_id: row.participant.lastReadMessageId ?? null,
		participants: participantsByConversation.get(id) ?? [],
		external: externalByConversation.get(id) ?? null,
	} as z.infer<typeof conversationDetailResponseSchema>)
}) as RouteHandler<typeof getConversationRoute, Env>)

// GET /:id/files - Files attached to the chat's messages
const CHAT_FILES_CAP = 50

const chatFilesQuerySchema = z.object({
	// Mime type or a prefix of one, e.g. "video" or "video/mp4".
	type: z.string().trim().min(1).max(255).optional(),
	// Only files attached by this actor's messages.
	uploaded_by: z.string().uuid().optional(),
})

const chatFilesResponseSchema = z.object({
	files: z.array(
		z.object({
			id: z.string().uuid(),
			name: z.string(),
			mime_type: z.string(),
			size_bytes: z.number().int().nonnegative(),
			uploaded_by: z.string().uuid(),
			uploaded_by_name: z.string(),
			message_id: z.number().int(),
			uploaded_at: z.string(),
		}),
	),
	total: z.number().int().nonnegative(),
	omitted: z.number().int().nonnegative(),
})

const listChatFilesRoute = createRoute({
	method: 'get',
	path: '/{id}/files',
	tags: ['Conversations'],
	summary: 'List the files attached to messages in a conversation (participants-only)',
	request: { headers: workspaceIdHeader, params: idParamSchema, query: chatFilesQuerySchema },
	responses: {
		200: {
			content: { 'application/json': { schema: chatFilesResponseSchema } },
			description: 'The 50 newest files, with the count of the rest',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(listChatFilesRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const query = c.req.valid('query')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	// Reads the attachments straight from the message data, so it covers every old chat with no
	// backfill. A file attached twice is listed once, at its first message. A file that no longer
	// exists has no row to join and is left out: nobody can fetch it.
	const typeFilter = query.type
		? sql`AND f.mime_type ILIKE ${`${query.type.replace(/[\\%_]/g, '\\$&')}%`}`
		: sql``
	const uploaderFilter = query.uploaded_by ? sql`AND m.actor_id = ${query.uploaded_by}` : sql``
	const rows = await db.execute<{
		id: string
		name: string
		mime_type: string
		size_bytes: string | number
		uploaded_by: string
		uploaded_by_name: string
		message_id: string | number
		uploaded_at: Date | string
		total: string | number
	}>(sql`
		SELECT *, count(*) OVER () AS total FROM (
			SELECT DISTINCT ON (f.id)
				f.id,
				f.name,
				f.mime_type,
				f.size_bytes,
				m.actor_id AS uploaded_by,
				a.name AS uploaded_by_name,
				m.id AS message_id,
				m.created_at AS uploaded_at
			FROM messages m
			CROSS JOIN LATERAL jsonb_array_elements(
				CASE WHEN jsonb_typeof(m.metadata -> 'attachments') = 'array'
					THEN m.metadata -> 'attachments' ELSE '[]'::jsonb END
			) AS att
			JOIN files f ON f.id::text = att ->> 'file_id' AND f.workspace_id = ${workspaceId}
			JOIN actors a ON a.id = m.actor_id
			WHERE m.conversation_id = ${id}
				AND m.deleted_at IS NULL
				${typeFilter}
				${uploaderFilter}
			ORDER BY f.id, m.id
		) uploads
		ORDER BY uploaded_at DESC, id
		LIMIT ${CHAT_FILES_CAP}
	`)

	const list = Array.from(rows)
	const total = list.length > 0 ? Number(list[0]?.total) : 0
	return c.json(
		{
			files: list.map((r) => ({
				id: r.id,
				name: r.name,
				mime_type: r.mime_type,
				size_bytes: Number(r.size_bytes),
				uploaded_by: r.uploaded_by,
				uploaded_by_name: r.uploaded_by_name,
				message_id: Number(r.message_id),
				uploaded_at: new Date(r.uploaded_at).toISOString(),
			})),
			total,
			omitted: Math.max(0, total - list.length),
		},
		200,
	)
}) as RouteHandler<typeof listChatFilesRoute, Env>)

// PATCH /:id - Rename
const updateConversationRoute = createRoute({
	method: 'patch',
	path: '/{id}',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Rename a conversation or change its tags',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: updateConversationSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: conversationDetailResponseSchema } },
			description: 'Conversation updated',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(updateConversationRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const tags = body.tags === undefined ? undefined : normalizeTags(body.tags)
	const [updated] = await db
		.update(conversations)
		.set({
			// A human rename permanently opts the conversation out of auto-titling
			// (conversation-titler.ts) — otherwise the refinement pass would
			// overwrite whatever they just typed. A tags-only change leaves the title alone.
			...(body.title !== undefined && { title: body.title, titleAutoState: 'manual' }),
			...(tags !== undefined && { tags }),
			updatedAt: new Date(),
		})
		.where(eq(conversations.id, id))
		.returning()
	if (!updated) return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_updated',
		entityType: 'conversation',
		entityId: id,
		data: {
			...(body.title !== undefined && { title: body.title }),
			...(tags !== undefined && { tags }),
		},
	})

	const [participantsByConversation, unreadByConversation] = await Promise.all([
		loadParticipantsByConversation(db, [id]),
		loadUnreadCounts(db, callerId, [id]),
	])
	return c.json({
		...serialize(updated),
		loop_id: loopIdFor(updated),
		pinned: row.participant.pinned,
		archived: row.participant.archived,
		unread_count: unreadByConversation.get(id) ?? 0,
		last_read_message_id: row.participant.lastReadMessageId ?? null,
		participants: participantsByConversation.get(id) ?? [],
	} as z.infer<typeof conversationDetailResponseSchema>)
}) as RouteHandler<typeof updateConversationRoute, Env>)

// POST /:id/participants - Add participant(s)
const addParticipantsRoute = createRoute({
	method: 'post',
	path: '/{id}/participants',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Add participants to a conversation',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: addConversationParticipantsSchema } } },
	},
	responses: {
		200: {
			content: {
				'application/json': { schema: z.array(conversationParticipantResponseSchema) },
			},
			description: 'Updated participant list (state omitted — see GET /:id)',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(addParticipantsRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const memberIds = await loadWorkspaceMemberIds(db, workspaceId, body.actor_ids)
	const invalid = body.actor_ids.filter((actorId) => !memberIds.has(actorId))
	if (invalid.length > 0) {
		return c.json(
			await notMemberError(
				db,
				invalid,
				'actor_ids',
				'One or more actors are not members of this workspace',
			),
			400,
		)
	}

	const { refused } = await splitAgentsOutOfCustomerCopy(db, id, body.actor_ids)
	if (refused.length > 0) {
		return c.json(
			createApiError('BAD_REQUEST', 'Agents cannot be added to a chat with an outside workspace'),
			400,
		)
	}

	await addParticipantsToConversation(db, id, body.actor_ids, callerId)

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_participant_added',
		entityType: 'conversation',
		entityId: id,
		data: { added_actor_ids: body.actor_ids },
	})

	const participantsByConversation = await loadParticipantsByConversation(db, [id])
	return c.json(participantsByConversation.get(id) ?? [])
}) as RouteHandler<typeof addParticipantsRoute, Env>)

// DELETE /:id/participants/:actorId - Remove / leave
const removeParticipantRoute = createRoute({
	method: 'delete',
	path: '/{id}/participants/{actorId}',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Remove a participant from a conversation (or leave, if self)',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), actorId: z.string().uuid() }),
	},
	responses: {
		204: { description: 'Removed' },
		403: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Not permitted to remove this participant',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(removeParticipantRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, actorId } = c.req.valid('param')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	// Only self-removal (leaving) or the conversation creator removing someone
	// else is allowed — a regular participant may not evict another.
	if (callerId !== actorId && row.conversation.createdBy !== callerId) {
		return c.json(
			createApiError('FORBIDDEN', 'Only the conversation creator can remove other participants'),
			403,
		)
	}

	// The relay actor of a support chat carries the other side's text and never leaves.
	if (await isSupportRelayActor(db, actorId)) {
		return c.json(createApiError('FORBIDDEN', 'This participant cannot be removed'), 403)
	}

	const removed = await db
		.update(conversationParticipants)
		.set({ leftAt: new Date(), updatedAt: new Date() })
		.where(
			and(
				eq(conversationParticipants.conversationId, id),
				eq(conversationParticipants.actorId, actorId),
				isNull(conversationParticipants.leftAt),
			),
		)
		.returning({ actorId: conversationParticipants.actorId })

	if (removed.length > 0) {
		// The removed member's cached chat lists still show this chat; the cache clears the caller's own.
		evictListReadsFor(actorId)
		forgetConversationParticipants(id)
		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'conversation_participant_removed',
			entityType: 'conversation',
			entityId: id,
			data: { removed_actor_id: actorId },
		})
	}

	return c.body(null, 204)
}) as RouteHandler<typeof removeParticipantRoute, Env>)

// GET /:id/messages - Paginated history
const listMessagesRoute = createRoute({
	method: 'get',
	path: '/{id}/messages',
	tags: ['Conversations'],
	summary: 'List messages in a conversation, newest-first',
	request: { headers: workspaceIdHeader, params: idParamSchema, query: messageQuerySchema },
	responses: {
		200: {
			content: {
				'application/json': {
					schema: z.object({
						messages: z.array(messageWithSpawnedSessionsSchema),
						has_more: z.boolean(),
						pending_handoffs: z.array(spawnedSessionResponseSchema).optional(),
					}),
				},
			},
			description: 'Messages',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(listMessagesRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const query = c.req.valid('query')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const conditions = [eq(messages.conversationId, id)]
	if (query.before_id) conditions.push(lt(messages.id, query.before_id))
	if (query.after_id) conditions.push(gt(messages.id, query.after_id))
	if (query.thread_root_id) conditions.push(eq(messages.threadRootId, query.thread_root_id))

	const rows = await db
		.select(messageColumns)
		.from(messages)
		.innerJoin(actors, eq(actors.id, messages.actorId))
		.where(and(...conditions))
		.orderBy(desc(messages.id))
		.limit(query.limit + 1)

	const hasMore = rows.length > query.limit
	const page = rows.slice(0, query.limit)

	// `loadConversationWithAuth` already proved the caller is an active participant,
	// so the participant-scoped loaders skip their own check. The four loaders are
	// independent of each other and run together (at most four queries in flight).
	const [spawned, reactions, summaries, pendingHandoffs] = await Promise.all([
		loadSpawnedSessionsByMessage(db, {
			conversationId: id,
			workspaceId,
			messageIds: page.map((m) => m.id),
			actorId: callerId,
			participantVerified: true,
		}),
		loadReactionsByMessage(
			db,
			callerId,
			page.map((m) => m.id),
		),
		loadThreadSummaries(
			db,
			callerId,
			page.filter((m) => m.threadRootId === null),
		),
		// Handoffs no message carries yet ride on the newest page only.
		query.before_id
			? Promise.resolve(undefined)
			: loadPendingSpawnedSessions(db, {
					conversationId: id,
					workspaceId,
					actorId: callerId,
					participantVerified: true,
				}),
	])

	return c.json({
		messages: page.map(
			(m) =>
				({
					...serializeMessage(m),
					spawned_sessions: spawned.get(m.id) ?? [],
					reactions: reactions.get(m.id) ?? [],
					thread: summaries.get(m.id) ?? null,
				}) as z.infer<typeof messageWithSpawnedSessionsSchema>,
		),
		has_more: hasMore,
		...(pendingHandoffs ? { pending_handoffs: pendingHandoffs } : {}),
	})
}) as RouteHandler<typeof listMessagesRoute, Env>)

// POST /:id/messages - Post a message
const postMessageRoute = createRoute({
	method: 'post',
	path: '/{id}/messages',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Post a message to a conversation',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: postMessageSchema } } },
	},
	responses: {
		201: {
			content: { 'application/json': { schema: postMessageResponseSchema } },
			description: 'Message posted',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Body contains a raw secret (RAW_SECRET_DETECTED)',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(postMessageRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const callerId = c.get('actorId')
	const callerType = c.get('actorType')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	// Keychain backstop; see refuseRawSecret.
	const secretRefusal = await refuseRawSecret(db, {
		content: body.content,
		workspaceId,
		actorId: callerId,
		actorType: callerType,
		entityType: 'conversation',
		entityId: id,
	})
	if (secretRefusal) return c.json(secretRefusal, 400)

	// Stamp session_id only when the caller is the agent that ran that
	// session, for this same conversation — otherwise silently drop it
	// rather than 400, since a stray/mismatched id here is almost always a
	// stale client, not a hostile one.
	let sessionId: string | null = null
	if (body.session_id && callerType === 'agent') {
		const [ownSession] = await db
			.select({ id: sessions.id })
			.from(sessions)
			.where(
				and(
					eq(sessions.id, body.session_id),
					eq(sessions.actorId, callerId),
					eq(sessions.workspaceId, workspaceId),
					eq(sessions.conversationId, id),
				),
			)
			.limit(1)
		if (ownSession) {
			sessionId = body.session_id
		}
	}

	const [caller] = await db
		.select({ name: actors.name, type: actors.type })
		.from(actors)
		.where(eq(actors.id, callerId))
		.limit(1)

	// An agent posting mid-turn answers where the human is talking: in the thread the turn's message
	// sits in, if any, as the end-of-turn reply does. Only for the agent's own session in
	// this chat (a verified sessionId), so humans and other callers post exactly as before.
	// An explicit thread_root_id wins, top_level opts out.
	// A thread session answers in its own thread; any other session follows the message that
	// started the turn.
	let turnThreadRootId: number | null = null
	let sessionThreadRootId: number | null = null
	let turnMessageId: number | null = null
	if (sessionId && callerType === 'agent') {
		turnMessageId = await resolveTurnMessageId(db, sessionId)
		const placed = await resolveReplyThreadRootId(db, {
			sessionId,
			turnMessageId,
			conversationId: id,
		})
		sessionThreadRootId = placed.sessionThreadRootId
		if (body.thread_root_id === undefined && body.top_level !== true) {
			// Only a thread a person already started is continued. A turn started by a top-level
			// message posts to the main timeline: agents do not start threads on their own.
			turnThreadRootId = placed.threadRootId
		}
	}

	// A thread reply must hang off a top-level message of this same conversation:
	// threads are one level deep, so a reply to a reply is rejected rather than
	// silently re-rooted.
	if (body.thread_root_id !== undefined) {
		const [root] = await db
			.select({ id: messages.id })
			.from(messages)
			.where(
				and(
					eq(messages.id, body.thread_root_id),
					eq(messages.conversationId, id),
					isNull(messages.threadRootId),
				),
			)
			.limit(1)
		if (!root) {
			return c.json(createApiError('NOT_FOUND', 'Thread root message not found'), 404)
		}
	}

	// `source` / `final_output` are backend-owned markers for auto-posted
	// end-of-turn output. A client (or an agent via the MCP tool) must not be
	// able to claim them — the frontend reconciles its optimistic bubble
	// against `source`, so a forged one would strand that bubble forever.
	const metadata = stripServerOwnedMetadata(body.metadata, { callerType }) ?? null

	// A model named for the session this message starts: refused here, in plain words, for every
	// agent it would wake, before the message exists.
	if (metadata?.model) {
		await assertModelForWokenAgents(db, {
			workspaceId,
			conversationId: id,
			mentions: metadata.mentions,
			model: metadata.model,
		})
	}

	const created = await insertConversationMessage(db, {
		conversationId: id,
		workspaceId,
		actorId: callerId,
		content: body.content,
		metadata,
		sessionId,
		threadRootId: body.thread_root_id ?? turnThreadRootId,
		threadAlsoInChannel: body.thread_root_id !== undefined && body.also_in_channel === true,
		// A customer's message copied into our support chat wakes Customer Success (insert alone never wakes).
		onCopiedToTeam: wakeCustomerSuccessHook({ db, sessionManager }),
	})
	if (!created) throw new Error('Failed to create message')

	if (sessionId && callerType === 'agent') {
		reportChatReply(db, {
			workspaceId,
			conversationId: id,
			agentId: callerId,
			sessionThreadRootId,
			replyThreadRootId: body.thread_root_id ?? turnThreadRootId,
			originMessageId: turnMessageId,
			source: 'post',
			contentLength: body.content.length,
		})
		shareReplyDigest(db, {
			conversationId: id,
			agentId: callerId,
			sessionId,
			sessionThreadRootId,
			content: body.content,
		})
	}

	// Replying means the human has read everything before their message, so their read cursor
	// moves to it: otherwise the thread keeps a NEW divider (and the list an unread badge) over
	// messages they just answered, on every surface that replied from somewhere the cursor
	// was never reported. Advance-only, like PATCH /:id/me. Humans only: an agent posting
	// mid-turn may not have seen what landed since, and moving its cursor would hide that
	// from its unread list.
	if (callerType === 'human') {
		void trackIntroReply(db, {
			workspaceId,
			conversationId: id,
			humanId: callerId,
			messageId: created.id,
			tappedStepIndex: metadata?.from_suggested_step?.index ?? null,
		})
		await db
			.update(conversationParticipants)
			.set({
				lastReadMessageId: sql`GREATEST(COALESCE(${conversationParticipants.lastReadMessageId}, 0), ${created.id})`,
			})
			.where(
				and(
					eq(conversationParticipants.conversationId, id),
					eq(conversationParticipants.actorId, callerId),
				),
			)
		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'conversation_participant_state_updated',
			entityType: 'conversation',
			entityId: id,
			data: { last_read_message_id: created.id, via: 'post_message' },
		})
	}

	// An agent narrating a handoff mid-turn: hang the sub-sessions it has started
	// since its last message under this one, so the card shows while they run.
	// The spawner is the agent's own live session, taken from the body or, since
	// the MCP post tool does not send it, the X-Maskin-Session-Id header.
	if (callerType === 'agent') {
		const claimed = sessionId ?? c.get('maskinSessionId')
		if (claimed) {
			const [own] = await db
				.select({ id: sessions.id })
				.from(sessions)
				.where(
					and(
						eq(sessions.id, claimed),
						eq(sessions.actorId, callerId),
						eq(sessions.workspaceId, workspaceId),
					),
				)
				.limit(1)
			if (own) {
				await anchorSpawnedSessionsToMessage(db, {
					spawnerSessionId: own.id,
					conversationId: id,
					actorId: callerId,
					messageId: created.id,
				})
			}
		}
	}

	// @mentioning an agent who isn't yet an active participant should actually
	// pull them into the conversation — otherwise evaluateAndRespond's
	// candidate query (scoped to active conversationParticipants) never sees
	// them and the mention silently does nothing. Auto-join here, before
	// evaluateAndRespond runs, so the freshly-mentioned agent is already a
	// candidate for this very message.
	const mentionedIds = metadata?.mentions ?? []
	// Ids that are neither already in the conversation nor workspace members:
	// nothing joins them and nothing wakes them. Reported back so a mistyped
	// UUID doesn't fail silently (same contract as POST /events comments).
	const { toAdd: mentionedToAdd, unresolved: unresolvedMentions } = await resolveMentionedActors(
		db,
		workspaceId,
		id,
		mentionedIds,
	)
	// In the customer's copy of a support chat an @mention never pulls an agent in.
	const { allowed: mentionedAllowed } = await splitAgentsOutOfCustomerCopy(db, id, mentionedToAdd)
	await joinMentionedActors(db, {
		workspaceId,
		conversationId: id,
		callerId,
		toAdd: mentionedAllowed,
	})
	if (mentionedIds.length > 0) {
		void trackMessageSentTagged(db, {
			workspaceId,
			actorId: callerId,
			conversationId: id,
			client: resolveChatTagClient(c.req.header(CLIENT_SOURCE_HEADER)),
			content: body.content,
			taggedIds: mentionedIds,
		})
	}

	if (callerType === 'human') {
		void trackWelcomeReply(db, { workspaceId, conversationId: id, humanId: callerId })
		void maybeTrackOnboardingSecondMessage(db, {
			workspaceId,
			conversationId: id,
			actorId: callerId,
		})
	}

	// A reply under a message that a sub-chat hangs from goes to that sub-chat's agent too,
	// as the thread's own composer would send it. Best effort: the reply is already posted.
	let delivery: ThreadReplyDelivery | null = null
	if (body.thread_root_id !== undefined) {
		delivery = await routeThreadReplyToSubSession(
			{ db, sessionManager },
			{
				workspaceId,
				rootMessageId: body.thread_root_id,
				actorId: callerId,
				content: body.content,
			},
		).catch((err: unknown) => {
			logger.error('Thread reply routing failed', {
				conversationId: id,
				messageId: created.id,
				error: String(err),
			})
			return null
		})
	}

	evaluateAndRespond({
		db,
		sessionManager,
		workspaceId,
		conversationId: id,
		messageId: created.id,
	}).catch((err: unknown) =>
		logger.error('Conversation responder failed', {
			conversationId: id,
			messageId: created.id,
			error: String(err),
		}),
	)

	// Independent of the responder, not chained to it: a slow or failing agent
	// reply must not delay the title. No-ops unless this conversation is due
	// for its initial or refined title (see conversation-titler.ts).
	maybeGenerateConversationTitle({ db, workspaceId, conversationId: id }).catch((err: unknown) =>
		logger.error('Conversation auto-title failed', { conversationId: id, error: String(err) }),
	)

	return c.json(
		serializeMessage({
			...created,
			actorName: caller?.name ?? 'Unknown',
			actorType: caller?.type ?? 'human',
			...(unresolvedMentions.length > 0 ? { unresolved_mentions: unresolvedMentions } : {}),
			...(delivery ? { delivered_to_session: delivery } : {}),
		}) as z.infer<typeof postMessageResponseSchema>,
		201,
	)
}) as RouteHandler<typeof postMessageRoute, Env>)

// PATCH /:id/messages/:messageId - Edit an own message
const editMessageRoute = createRoute({
	method: 'patch',
	path: '/{id}/messages/{messageId}',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Edit a message you authored',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		body: { content: { 'application/json': { schema: editMessageSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: messageResponseSchema } },
			description: 'Message updated',
		},
		400: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'Edit looks like it contains a secret',
		},
		403: { content: { 'application/json': { schema: errorSchema } }, description: 'Not author' },
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(editMessageRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [message] = await db
		.select()
		.from(messages)
		.where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
		.limit(1)
	if (!message || message.kind !== 'message' || message.deletedAt) {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}
	if (message.actorId !== callerId) {
		return c.json(createApiError('FORBIDDEN', 'Only the author can edit a message'), 403)
	}
	// An agent's auto-posted end-of-turn reply is a session artifact, not an
	// editable authored message.
	if ((message.metadata as { source?: string } | null)?.source === 'final_output') {
		return c.json(createApiError('FORBIDDEN', 'Auto-posted agent output cannot be edited'), 403)
	}

	const secretRefusal = await refuseRawSecret(db, {
		content: body.content,
		workspaceId,
		actorId: callerId,
		actorType: c.get('actorType'),
		entityType: 'conversation',
		entityId: id,
	})
	if (secretRefusal) return c.json(secretRefusal, 400)

	// Tagged ids sent with the edit replace the stored ones; none sent keeps them. Only ids the
	// message did not carry before are new: they are checked and joined like a new message's tags,
	// and they are the only ones that wake anyone.
	const sentMentions = body.metadata?.mentions
	const nextMentions = sentMentions ? Array.from(new Set(sentMentions)) : undefined
	const storedMetadata = (message.metadata ?? {}) as { mentions?: string[] }
	const storedMentions = new Set(storedMetadata.mentions ?? [])
	const addedMentions = nextMentions?.filter((mentionId) => !storedMentions.has(mentionId)) ?? []
	const { toAdd: mentionedToAdd, unresolved: unresolvedMentions } = await resolveMentionedActors(
		db,
		workspaceId,
		id,
		addedMentions,
	)
	if (unresolvedMentions.length > 0) {
		return c.json(
			createApiError(
				'BAD_REQUEST',
				`Tagged id not found in this workspace: ${unresolvedMentions.join(', ')}`,
			),
			400,
		)
	}

	let nextMetadata: Record<string, unknown> | undefined
	if (nextMentions) {
		nextMetadata = { ...storedMetadata, mentions: nextMentions }
	}

	const editedAt = new Date()
	const [updated] = await db
		.update(messages)
		.set({
			content: body.content,
			editedAt,
			...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
		})
		.where(eq(messages.id, messageId))
		.returning()
	if (!updated) throw new Error('Failed to update message')

	const { allowed: editMentionedAllowed } = await splitAgentsOutOfCustomerCopy(
		db,
		id,
		mentionedToAdd,
	)
	await joinMentionedActors(db, {
		workspaceId,
		conversationId: id,
		callerId,
		toAdd: editMentionedAllowed,
	})
	if (addedMentions.length > 0) {
		void trackMessageEditedWithTags({
			workspaceId,
			actorId: callerId,
			conversationId: id,
			client: resolveChatTagClient(c.req.header(CLIENT_SOURCE_HEADER)),
			addedCount: addedMentions.length,
		})
	}

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'message_updated',
		entityType: 'conversation',
		entityId: id,
		data: { message_id: messageId },
	})

	// Newly tagged agents are woken whatever the message's position: the tag is a fresh ask. With
	// no new tag, agents are re-notified only when the edited message is still the newest real
	// message in the conversation — a correction of the message they are (or should be)
	// responding to. Editing something further up is a silent fix; re-running the responder for
	// it would produce a confusing out-of-order agent turn.
	const [newest] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(and(eq(messages.conversationId, id), eq(messages.kind, 'message')))
		.orderBy(desc(messages.id))
		.limit(1)
	if (addedMentions.length > 0 || newest?.id === messageId) {
		evaluateAndRespond({
			db,
			sessionManager,
			workspaceId,
			conversationId: id,
			messageId,
			// Ids sent with the edit: a group chat wakes only the new ones.
			options: { isEdit: true, ...(nextMentions ? { wakeOnlyIds: addedMentions } : {}) },
		}).catch((err: unknown) =>
			logger.error('Conversation responder failed after edit', {
				conversationId: id,
				messageId,
				error: String(err),
			}),
		)
	} else {
		// Nobody is woken, but a session that already read the old text is told on its next turn.
		const [editor] = await db
			.select({ name: actors.name })
			.from(actors)
			.where(eq(actors.id, callerId))
			.limit(1)
		shareEditNote(db, {
			conversationId: id,
			authorName: editor?.name ?? 'Someone',
			content: body.content,
		})
	}

	const [caller] = await db
		.select({ name: actors.name, type: actors.type })
		.from(actors)
		.where(eq(actors.id, callerId))
		.limit(1)

	return c.json(
		serializeMessage({
			...updated,
			actorName: caller?.name ?? 'Unknown',
			actorType: caller?.type ?? 'human',
		}) as z.infer<typeof messageResponseSchema>,
		200,
	)
}) as RouteHandler<typeof editMessageRoute, Env>)

// DELETE /:id/messages/:messageId - Delete an own message (soft: the row stays, emptied)
const deleteMessageRoute = createRoute({
	method: 'delete',
	path: '/{id}/messages/{messageId}',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Delete a message you authored',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
	},
	responses: {
		200: {
			content: { 'application/json': { schema: messageResponseSchema } },
			description: 'Message deleted; content is empty and deletedAt is set',
		},
		403: { content: { 'application/json': { schema: errorSchema } }, description: 'Not author' },
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(deleteMessageRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [message] = await db
		.select()
		.from(messages)
		.where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
		.limit(1)
	if (!message || message.kind !== 'message') {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}
	if (message.actorId !== callerId) {
		return c.json(createApiError('FORBIDDEN', 'Only the author can delete a message'), 403)
	}
	// Same rule as edit: an agent's auto-posted end-of-turn reply is a session artifact.
	if ((message.metadata as { source?: string } | null)?.source === 'final_output') {
		return c.json(createApiError('FORBIDDEN', 'Auto-posted agent output cannot be deleted'), 403)
	}

	// Deleting twice is a no-op: the first deletedAt and its audit event stand.
	let deleted = message
	if (!message.deletedAt) {
		const [updated] = await db
			.update(messages)
			.set({ content: '', metadata: null, deletedAt: new Date() })
			.where(eq(messages.id, messageId))
			.returning()
		if (!updated) throw new Error('Failed to delete message')
		deleted = updated

		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'message_deleted',
			entityType: 'conversation',
			entityId: id,
			data: { message_id: messageId },
		})
	}

	const [caller] = await db
		.select({ name: actors.name, type: actors.type })
		.from(actors)
		.where(eq(actors.id, callerId))
		.limit(1)

	return c.json(
		serialize({
			...deleted,
			actorName: caller?.name ?? 'Unknown',
			actorType: caller?.type ?? 'human',
		}) as z.infer<typeof messageResponseSchema>,
		200,
	)
}) as RouteHandler<typeof deleteMessageRoute, Env>)

// PUT /:id/messages/:messageId/reactions - React with an emoji (idempotent)
const addReactionRoute = createRoute({
	method: 'put',
	path: '/{id}/messages/{messageId}/reactions',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'React to a message with an emoji',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		body: { content: { 'application/json': { schema: addReactionSchema } } },
	},
	responses: {
		204: { description: 'Reaction recorded' },
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

// DELETE /:id/messages/:messageId/reactions?emoji= - Take your reaction back
const removeReactionRoute = createRoute({
	method: 'delete',
	path: '/{id}/messages/{messageId}/reactions',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Remove your emoji reaction from a message',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		query: removeReactionQuerySchema,
	},
	responses: {
		204: { description: 'Reaction removed (or was not there)' },
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

/** The message must be a real (non-system), not deleted message of a conversation the caller is in. */
async function findReactableMessage(
	db: Database,
	args: { conversationId: string; messageId: number; callerId: string; workspaceId: string },
): Promise<boolean> {
	const row = await loadConversationWithAuth(db, args.conversationId, args.callerId)
	if (!row || row.conversation.workspaceId !== args.workspaceId) return false
	const [message] = await db
		.select({ id: messages.id })
		.from(messages)
		.where(
			and(
				eq(messages.id, args.messageId),
				eq(messages.conversationId, args.conversationId),
				eq(messages.kind, 'message'),
				isNull(messages.deletedAt),
			),
		)
		.limit(1)
	return Boolean(message)
}

app.openapi(addReactionRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { emoji } = c.req.valid('json')

	if (!(await findReactableMessage(db, { conversationId: id, messageId, callerId, workspaceId }))) {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}
	const inserted = await db
		.insert(messageReactions)
		.values({ messageId, actorId: callerId, emoji })
		.onConflictDoNothing()
		.returning({ messageId: messageReactions.messageId })
	// Only a change is an event: repeating a reaction must not wake every open chat.
	if (inserted.length > 0) {
		// `message_updated` makes open clients re-read the page, which carries the reactions.
		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'message_updated',
			entityType: 'conversation',
			entityId: id,
			data: { message_id: messageId, reaction: { emoji, added: true } },
		})
	}
	return c.body(null, 204)
}) as RouteHandler<typeof addReactionRoute, Env>)

app.openapi(removeReactionRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { emoji } = c.req.valid('query')

	if (!(await findReactableMessage(db, { conversationId: id, messageId, callerId, workspaceId }))) {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}
	const removed = await db
		.delete(messageReactions)
		.where(
			and(
				eq(messageReactions.messageId, messageId),
				eq(messageReactions.actorId, callerId),
				eq(messageReactions.emoji, emoji),
			),
		)
		.returning({ messageId: messageReactions.messageId })
	if (removed.length > 0) {
		await recordEvent(db, {
			workspaceId,
			actorId: callerId,
			action: 'message_updated',
			entityType: 'conversation',
			entityId: id,
			data: { message_id: messageId, reaction: { emoji, added: false } },
		})
	}
	return c.body(null, 204)
}) as RouteHandler<typeof removeReactionRoute, Env>)

// POST /:id/messages/:messageId/retry - Ask agents to respond to a message again
const retryMessageRoute = createRoute({
	method: 'post',
	path: '/{id}/messages/{messageId}/retry',
	'x-viewer-policy': 'writer',
	tags: ['Conversations'],
	summary: 'Re-run the agent responder for a message (force a reply)',
	request: {
		headers: workspaceIdHeader,
		params: z.object({ id: z.string().uuid(), messageId: z.coerce.number().int().positive() }),
		// agent_id scopes the retry to one agent — set by "Redo this response",
		// where fanning out to every participant would post duplicate replies.
		query: z.object({ agent_id: z.string().uuid().optional() }),
	},
	responses: {
		202: {
			content: { 'application/json': { schema: z.object({ retried: z.boolean() }) } },
			description: 'Responder re-triggered',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(retryMessageRoute, (async (c) => {
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const db = c.get('db')
	const sessionManager = c.get('sessionManager')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id, messageId } = c.req.valid('param')
	const { agent_id: targetAgentId } = c.req.valid('query')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const [message] = await db
		.select({ id: messages.id, kind: messages.kind })
		.from(messages)
		.where(and(eq(messages.id, messageId), eq(messages.conversationId, id)))
		.limit(1)
	if (!message || message.kind !== 'message') {
		return c.json(createApiError('NOT_FOUND', 'Message not found'), 404)
	}

	// forceRespond: an explicit human retry overrides the relevance heuristic —
	// the user is asking for a reply, not for agents to decide whether one is
	// warranted. Delivery is idempotent per (conversation, agent, message) at
	// the pending-turn layer; a live session simply receives the turn again.
	evaluateAndRespond({
		db,
		sessionManager,
		workspaceId,
		conversationId: id,
		messageId,
		options: { forceRespond: true, targetAgentId },
	}).catch((err: unknown) =>
		logger.error('Conversation responder failed on retry', {
			conversationId: id,
			messageId,
			error: String(err),
		}),
	)

	return c.json({ retried: true }, 202)
}) as RouteHandler<typeof retryMessageRoute, Env>)

// PATCH /:id/me - Caller's own pin/archive/read state
const updateMeRoute = createRoute({
	method: 'patch',
	path: '/{id}/me',
	tags: ['Conversations'],
	summary: "Update the caller's own pin/archive/later/read state for a conversation",
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: { content: { 'application/json': { schema: updateConversationParticipantStateSchema } } },
	},
	responses: {
		200: {
			content: { 'application/json': { schema: conversationParticipantStateResponseSchema } },
			description: 'Updated participant state',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
	},
})

app.openapi(updateMeRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const body = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	const setValues: Record<string, unknown> = { updatedAt: new Date() }
	if (body.pinned !== undefined) setValues.pinned = body.pinned
	if (body.archived !== undefined) setValues.archived = body.archived
	// Later is the caller's own mark, stamped with the database clock so it compares with
	// last_message_at on the same clock. false takes it back.
	if (body.later !== undefined) setValues.laterAt = body.later ? sql`now()` : null
	// mark_unread is a reset, so it must bypass the GREATEST guard below — that
	// guard is advance-only by design and would clamp any reset straight back up
	// to the existing cursor, turning the write into a silent no-op. Null is the
	// stored "never read" value (a fresh participant row starts at null and every
	// read query coalesces it to 0), so the reset is a direct assignment.
	if (body.mark_unread === true) {
		setValues.lastReadMessageId = null
	} else if (body.last_read_message_id !== undefined) {
		// GREATEST — read state never regresses even if updates race or arrive
		// out of order.
		setValues.lastReadMessageId = sql`GREATEST(COALESCE(${conversationParticipants.lastReadMessageId}, 0), ${body.last_read_message_id})`
	}

	const [updated] = await db
		.update(conversationParticipants)
		.set(setValues)
		.where(
			and(
				eq(conversationParticipants.conversationId, id),
				eq(conversationParticipants.actorId, callerId),
			),
		)
		.returning()
	if (!updated) return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_participant_state_updated',
		entityType: 'conversation',
		entityId: id,
		data: {
			pinned: body.pinned,
			archived: body.archived,
			last_read_message_id: body.last_read_message_id,
			mark_unread: body.mark_unread,
			later: body.later,
		},
	})

	// Whether the chat is on Later now, on the same rule as the list (no message since the mark).
	const [laterRow] = await db
		.select({ onLater: sql<boolean>`${laterActive}`.mapWith(Boolean) })
		.from(conversationParticipants)
		.innerJoin(conversations, eq(conversations.id, conversationParticipants.conversationId))
		.where(
			and(
				eq(conversationParticipants.conversationId, id),
				eq(conversationParticipants.actorId, callerId),
			),
		)
		.limit(1)

	return c.json({
		pinned: updated.pinned,
		archived: updated.archived,
		later: laterRow?.onLater ?? false,
		last_read_message_id: updated.lastReadMessageId ?? null,
	} as z.infer<typeof conversationParticipantStateResponseSchema>)
}) as RouteHandler<typeof updateMeRoute, Env>)

// POST /:id/archive - Archive or unarchive a chat for the caller, for agents that judged it done.
// The guard lives here, not in the tool: a chat whose newest message is from a person nobody has
// answered is never archived, so a heartbeat cannot hide a question. Unarchive is always allowed.
const archiveChatRoute = createRoute({
	method: 'post',
	path: '/{id}/archive',
	tags: ['Conversations'],
	summary: 'Archive or unarchive a chat for the caller',
	request: {
		headers: workspaceIdHeader,
		params: idParamSchema,
		body: {
			content: {
				'application/json': { schema: z.object({ archived: z.boolean().default(true) }) },
			},
		},
	},
	responses: {
		200: {
			content: { 'application/json': { schema: z.object({ archived: z.boolean() }) } },
			description: 'The caller state after the change',
		},
		404: { content: { 'application/json': { schema: errorSchema } }, description: 'Not found' },
		409: {
			content: { 'application/json': { schema: errorSchema } },
			description: 'The newest message is from a person and has no reply',
		},
	},
})

app.openapi(archiveChatRoute, (async (c) => {
	const db = c.get('db')
	const callerId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { id } = c.req.valid('param')
	const { archived } = c.req.valid('json')

	const row = await loadConversationWithAuth(db, id, callerId)
	if (!row || row.conversation.workspaceId !== workspaceId) {
		return c.json(createApiError('NOT_FOUND', 'Conversation not found'), 404)
	}

	if (archived) {
		const [latest] = await db
			.select({ actorType: actors.type })
			.from(messages)
			.innerJoin(actors, eq(actors.id, messages.actorId))
			.where(
				and(
					eq(messages.conversationId, id),
					eq(messages.kind, 'message'),
					isNull(messages.deletedAt),
				),
			)
			.orderBy(desc(messages.id))
			.limit(1)
		if (latest?.actorType === 'human') {
			return c.json(
				createApiError(
					'CONFLICT',
					'The newest message in this chat is from a person and has no reply yet, so it was not archived. Answer it first.',
				),
				409,
			)
		}
	}

	await db
		.update(conversationParticipants)
		.set({ archived, updatedAt: new Date() })
		.where(
			and(
				eq(conversationParticipants.conversationId, id),
				eq(conversationParticipants.actorId, callerId),
			),
		)

	await recordEvent(db, {
		workspaceId,
		actorId: callerId,
		action: 'conversation_participant_state_updated',
		entityType: 'conversation',
		entityId: id,
		data: { archived, via: 'archive_chat' },
	})

	return c.json({ archived })
}) as RouteHandler<typeof archiveChatRoute, Env>)

export default app
