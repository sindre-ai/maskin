import type { Database, Transaction } from '@maskin/db'
import {
	actors,
	conversationParticipants,
	conversations,
	supportRelayPairs,
	workspaces,
} from '@maskin/db/schema'
import type { MessageMetadata, MessageRelay } from '@maskin/shared'
import { and, eq, inArray, ne, notExists, or, sql } from 'drizzle-orm'
import { capturePosthogEvent } from '../lib/analytics/posthog'
import { logger } from '../lib/logger'
import { ownerDbFor } from '../lib/outlive-request'
import { SUPPORT_RELAY_MARKER } from '../lib/support-relay-marker'
import { notifyCustomerOfTeamMessage } from './chat-notifications'
import { insertConversationMessage } from './conversation-messages'

/**
 * Support chats: each customer workspace and ours hold a normal chat, kept in step by the server
 * (bet "Message us from inside Maskin", spec revision 4). Nothing here is a shared chat: a chat
 * only ever holds members of its own workspace, and a person's text reaches the other side as a
 * message by that side's one hidden relay actor, carrying the sender's name in metadata.relay.
 *
 * Every rule that keeps this safe lives in this file so it can be read at once:
 * - The pair is found from support_relay_pairs, never from a workspace, chat or actor id a caller
 *   passes in. The copy writes to exactly one chat: the other half of the pair it was found in.
 * - A message that carries metadata.relay, or is authored by a relay actor, is never copied again.
 *   metadata.relay is set only here (stripServerOwnedMetadata drops it from every client).
 * - Only plain text crosses. Anything else is dropped and the sender gets one line saying so.
 * - A relay actor has no email, no key and no workspace membership row, so no member list, count,
 *   seat, invoice or briefing can reach it. It is a participant of exactly one chat per pair.
 */

/** The name Customer Success carries on the customer's side. */
export const CUSTOMER_SUCCESS_NAME = 'Customer Success'
/** What the customer sees as the author of a copied message when no sender name applies. */
const CUSTOMER_SIDE_RELAY_NAME = 'Maskin team'
const INTERNAL_SIDE_RELAY_NAME = 'Customers'
const CUSTOMER_COPY_TITLE = 'Talk to the Maskin team'

/** The one line a sender sees when part of their message stayed behind. */
export const SUPPORT_RELAY_DROPPED_NOTICE =
	'Only text is sent to the other side. Files, images, links and tool output stayed out of that message.'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Db = Database | Transaction

/**
 * Our own workspace, the one every customer chat copy lives in. It is the workspace named by
 * POSTHOG_TEAM_WORKSPACE_ID (the same "our team" workspace analytics already uses). Unset or
 * malformed means the relay is off and no pair is made.
 */
export function supportRelayInternalWorkspaceId(): string | null {
	const id = process.env.POSTHOG_TEAM_WORKSPACE_ID?.trim()
	return id && UUID_RE.test(id) ? id.toLowerCase() : null
}

/** The relay actor of a workspace, or null if it has none yet. */
async function findRelayActorId(db: Db, workspaceId: string): Promise<string | null> {
	const [row] = await db
		.select({ id: actors.id })
		.from(actors)
		.where(sql`((${actors.metadata} -> 'support_relay') ->> 'workspace_id') = ${workspaceId}`)
		.limit(1)
	return row?.id ?? null
}

/**
 * The one hidden relay actor of a workspace, made on first use. A human-type actor (the apps decode
 * actor types as closed lists, so no new type value) with the marker in its own metadata, no
 * email, no key and no membership row. The partial unique index on the marker makes "one per
 * workspace" a database rule: a retry or a second session finds the first one.
 *
 * No actor_created event is written on purpose: an event would put the relay in the customer's
 * activity feed, and it is meant to be invisible outside the one chat.
 */
export async function ensureRelayActor(db: Db, workspaceId: string, name: string): Promise<string> {
	const existing = await findRelayActorId(db, workspaceId)
	if (existing) return existing
	await db
		.insert(actors)
		.values({
			type: 'human',
			name,
			metadata: { [SUPPORT_RELAY_MARKER]: { workspace_id: workspaceId } },
		})
		.onConflictDoNothing()
	const made = await findRelayActorId(db, workspaceId)
	if (!made) throw new Error('Could not make the relay actor')
	return made
}

/** Whether an actor is a relay actor. Used by the loop guard. */
export async function isSupportRelayActor(db: Db, actorId: string): Promise<boolean> {
	const [row] = await db
		.select({ marker: sql<boolean>`((${actors.metadata} -> 'support_relay') IS NOT NULL)` })
		.from(actors)
		.where(eq(actors.id, actorId))
		.limit(1)
	return row?.marker === true
}

/** The pair a chat belongs to, found by the stored pair only. Null for any other chat. */
export async function findSupportPairByConversation(db: Db, conversationId: string) {
	const [pair] = await db
		.select()
		.from(supportRelayPairs)
		.where(
			or(
				eq(supportRelayPairs.customerConversationId, conversationId),
				eq(supportRelayPairs.internalConversationId, conversationId),
			),
		)
		.limit(1)
	return pair ?? null
}

/** Which copy of the pair a chat is. Null when the chat is in no pair. */
export async function supportChatSide(
	db: Db,
	conversationId: string,
): Promise<'customer' | 'internal' | null> {
	const pair = await findSupportPairByConversation(db, conversationId)
	if (!pair) return null
	return pair.customerConversationId === conversationId ? 'customer' : 'internal'
}

/**
 * Which chats of a list are a copy of a support chat, and which copy: 'customer' for the one in
 * a customer workspace, 'team' for ours. One read for the whole page. A chat in no pair is left
 * out of the map, so every other chat shows nothing new.
 */
export async function loadSupportChatSides(
	db: Db,
	conversationIds: string[],
): Promise<Map<string, 'customer' | 'team'>> {
	const sides = new Map<string, 'customer' | 'team'>()
	if (conversationIds.length === 0) return sides
	const rows = await db
		.select({
			customer: supportRelayPairs.customerConversationId,
			internal: supportRelayPairs.internalConversationId,
		})
		.from(supportRelayPairs)
		.where(
			or(
				inArray(supportRelayPairs.customerConversationId, conversationIds),
				inArray(supportRelayPairs.internalConversationId, conversationIds),
			),
		)
	for (const r of rows) {
		sides.set(r.customer, 'customer')
		sides.set(r.internal, 'team')
	}
	return sides
}

/**
 * Adds the people who should be in each copy and are not yet. Customer copy: every human member of
 * the customer workspace. Our copy: every human member of ours, plus Customer Success. One
 * statement per side, ON CONFLICT DO NOTHING: a person who already has a participant row, current
 * or left, is never touched, so someone who left or was removed is never added back. A relay
 * actor is never a member and is skipped by the marker as well, so the sync never lists one as a
 * person and never makes a relay actor.
 *
 * Call it after a person joins a workspace. Idempotent and cheap when nothing is missing.
 */
export async function syncSupportChatMembers(db: Db, workspaceId: string): Promise<void> {
	await db.execute(sql`
		INSERT INTO conversation_participants (conversation_id, actor_id, added_by)
		SELECT p.customer_conversation_id, a.id, p.customer_relay_actor_id
		FROM support_relay_pairs p
		JOIN workspace_members m ON m.workspace_id = p.customer_workspace_id
		JOIN actors a ON a.id = m.actor_id
		WHERE p.customer_workspace_id = ${workspaceId}
			AND a.type = 'human'
			AND (a.metadata -> 'support_relay') IS NULL
		ON CONFLICT DO NOTHING
	`)
	await db.execute(sql`
		INSERT INTO conversation_participants (conversation_id, actor_id, added_by)
		SELECT p.internal_conversation_id, a.id, p.internal_relay_actor_id
		FROM support_relay_pairs p
		JOIN workspace_members m ON m.workspace_id = p.internal_workspace_id
		JOIN actors a ON a.id = m.actor_id
		WHERE p.internal_workspace_id = ${workspaceId}
			AND (a.metadata -> 'support_relay') IS NULL
			AND (a.type = 'human' OR (a.type = 'agent' AND a.name = ${CUSTOMER_SUCCESS_NAME}))
		ON CONFLICT DO NOTHING
	`)
}

/**
 * A person who leaves a workspace leaves its copy of the support chat(s). Their old messages stay
 * with the name set when they were copied. Soft leave, like the leave button.
 */
export async function leaveSupportChats(
	db: Db,
	workspaceId: string,
	actorId: string,
): Promise<void> {
	await db.execute(sql`
		UPDATE conversation_participants cp
		SET left_at = now(), updated_at = now()
		FROM support_relay_pairs p
		WHERE cp.actor_id = ${actorId}
			AND cp.left_at IS NULL
			AND (
				(p.customer_workspace_id = ${workspaceId} AND cp.conversation_id = p.customer_conversation_id)
				OR (p.internal_workspace_id = ${workspaceId} AND cp.conversation_id = p.internal_conversation_id)
			)
	`)
}

/**
 * The same sync, for a route that has just added someone to a workspace: never throws, so adding a
 * member can never fail because of a support chat. Cheap when the workspace has no support chat.
 */
export async function syncSupportChatMembersQuietly(db: Db, workspaceId: string): Promise<void> {
	try {
		await syncSupportChatMembers(db, workspaceId)
	} catch (err) {
		logger.warn('Support chat member sync failed', { workspaceId, error: String(err) })
	}
}

/** leaveSupportChats for a route that has just removed someone: never throws. */
export async function leaveSupportChatsQuietly(
	db: Db,
	workspaceId: string,
	actorId: string,
): Promise<void> {
	try {
		await leaveSupportChats(db, workspaceId, actorId)
	} catch (err) {
		logger.warn('Support chat leave failed', { workspaceId, actorId, error: String(err) })
	}
}

/**
 * Makes the linked pair of chats for one customer workspace, once: the customer copy, our copy,
 * the stored pair, both relay actors and everyone who belongs in each copy. Asking again returns
 * the pair that exists. Task 2 decides when to call it. Returns null when the relay is off (our
 * workspace is not configured), when the workspace is ours, or when it does not exist.
 */
export async function ensureSupportChatPair(db: Database, customerWorkspaceId: string) {
	const internalId = supportRelayInternalWorkspaceId()
	if (!internalId || customerWorkspaceId.toLowerCase() === internalId) return null

	const find = async () => {
		const [existing] = await db
			.select()
			.from(supportRelayPairs)
			.where(eq(supportRelayPairs.customerWorkspaceId, customerWorkspaceId))
			.limit(1)
		return existing ?? null
	}
	const existing = await find()
	if (existing) {
		await syncSupportChatMembers(db, customerWorkspaceId)
		await syncSupportChatMembers(db, existing.internalWorkspaceId)
		return existing
	}

	const [customerWs] = await db
		.select({ id: workspaces.id, name: workspaces.name })
		.from(workspaces)
		.where(eq(workspaces.id, customerWorkspaceId))
		.limit(1)
	const [internalWs] = await db
		.select({ id: workspaces.id })
		.from(workspaces)
		.where(eq(workspaces.id, internalId))
		.limit(1)
	if (!customerWs || !internalWs) return null

	const customerRelayId = await ensureRelayActor(db, customerWs.id, CUSTOMER_SIDE_RELAY_NAME)
	const internalRelayId = await ensureRelayActor(db, internalWs.id, INTERNAL_SIDE_RELAY_NAME)

	try {
		await db.transaction(async (tx) => {
			const [customerCopy] = await tx
				.insert(conversations)
				.values({
					workspaceId: customerWs.id,
					title: CUSTOMER_COPY_TITLE,
					titleAutoState: 'manual',
					createdBy: customerRelayId,
				})
				.returning({ id: conversations.id })
			const [internalCopy] = await tx
				.insert(conversations)
				.values({
					workspaceId: internalWs.id,
					title: customerWs.name,
					titleAutoState: 'manual',
					createdBy: internalRelayId,
				})
				.returning({ id: conversations.id })
			if (!customerCopy || !internalCopy) throw new Error('Could not make the chats')
			await tx.insert(supportRelayPairs).values({
				customerWorkspaceId: customerWs.id,
				internalWorkspaceId: internalWs.id,
				customerConversationId: customerCopy.id,
				internalConversationId: internalCopy.id,
				customerRelayActorId: customerRelayId,
				internalRelayActorId: internalRelayId,
			})
			await tx.insert(conversationParticipants).values([
				{ conversationId: customerCopy.id, actorId: customerRelayId, addedBy: customerRelayId },
				{ conversationId: internalCopy.id, actorId: internalRelayId, addedBy: internalRelayId },
			])
		})
	} catch (err) {
		// A second caller made the pair first: the unique customer workspace id refused ours and the
		// transaction rolled back both chats. Use theirs.
		const winner = await find()
		if (!winner) throw err
		return winner
	}

	await syncSupportChatMembers(db, customerWs.id)
	await syncSupportChatMembers(db, internalWs.id)
	return await find()
}

/**
 * ensureSupportChatPair for the moment a workspace is created: never throws, so a support chat can
 * never fail a sign-up or a workspace create. Nothing happens when the relay is off.
 */
export async function ensureSupportChatPairQuietly(
	db: Database,
	customerWorkspaceId: string,
): Promise<void> {
	try {
		await ensureSupportChatPair(db, customerWorkspaceId)
	} catch (err) {
		logger.warn('Support chat creation failed', {
			workspaceId: customerWorkspaceId,
			error: String(err),
		})
	}
}

export interface SupportChatBackfillCounts {
	/** Outside workspaces that had no pair when the run read them. */
	missing: number
	/** Pairs made; with apply false this stays 0 and missing is the number that would be made. */
	made: number
	failed: number
}

/**
 * Gives every existing outside workspace its pair (the one-off for workspaces made before the
 * creation hook). Our own workspace is never a customer. Safe to run again: a workspace that has a
 * pair is not read as missing, and ensureSupportChatPair returns the existing pair either way.
 * Without apply it only counts. Run by scripts/backfill-support-chats.ts.
 */
export async function backfillSupportChatPairs(
	db: Database,
	opts: { apply: boolean; workspaceId?: string; onWorkspace?: (id: string, ok: boolean) => void },
): Promise<SupportChatBackfillCounts> {
	const counts: SupportChatBackfillCounts = { missing: 0, made: 0, failed: 0 }
	const internalId = supportRelayInternalWorkspaceId()
	if (!internalId) return counts
	const rows = await db
		.select({ id: workspaces.id })
		.from(workspaces)
		.where(
			and(
				ne(workspaces.id, internalId),
				notExists(
					db
						.select({ one: sql`1` })
						.from(supportRelayPairs)
						.where(eq(supportRelayPairs.customerWorkspaceId, workspaces.id)),
				),
				...(opts.workspaceId ? [eq(workspaces.id, opts.workspaceId)] : []),
			),
		)
		.orderBy(workspaces.createdAt)
	counts.missing = rows.length
	if (!opts.apply) return counts
	for (const row of rows) {
		try {
			const pair = await ensureSupportChatPair(db, row.id)
			if (pair) counts.made++
			opts.onWorkspace?.(row.id, Boolean(pair))
		} catch (err) {
			counts.failed++
			logger.warn('Support chat backfill failed for a workspace', {
				workspaceId: row.id,
				error: String(err),
			})
			opts.onWorkspace?.(row.id, false)
		}
	}
	return counts
}

// ── The copy ───────────────────────────────────────────────────────────────

/** Metadata blocks that are not plain text. Present on a message means that part is dropped. */
const NON_TEXT_METADATA_KEYS = [
	'attachments',
	'context_objects',
	'context_notifications',
	'plan',
	'proposed_edit',
	'question',
	'integration_connect',
	'keychain_request',
	'keychain_access_request',
	'integration_access_request',
	'mcp_server_request',
	'computer_request',
	'suggested_steps',
] as const

// A link to something inside a workspace (an object, file, chat, flow, agent, session): the other
// side cannot open it and it names things from this workspace, so it never crosses.
const WORKSPACE_LINK_PATH =
	'(?:objects|files|sessions|agents|triggers|loops|chats|conversations)/[0-9a-f-]{36}'
const MARKDOWN_WORKSPACE_LINK = new RegExp(
	`\\[([^\\]]*)\\]\\(\\s*https?://[^\\s)]*?/${WORKSPACE_LINK_PATH}[^\\s)]*\\)`,
	'gi',
)
const BARE_WORKSPACE_LINK = new RegExp(`https?://[^\\s)]*?/${WORKSPACE_LINK_PATH}[^\\s)]*`, 'gi')

/**
 * What of a message may cross: its words only, and whether anything else was left behind. Files,
 * images, object links, tool output and agent plans stay out. An @mention's text stays as plain
 * text; the mention itself (metadata.mentions) is never copied, so it wakes and notifies nobody.
 */
export function plainTextForRelay(
	content: string,
	metadata: unknown,
): { text: string; dropped: boolean } {
	let dropped = false
	const meta = (metadata ?? {}) as Record<string, unknown>
	for (const key of NON_TEXT_METADATA_KEYS) {
		const v = meta[key]
		if (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null) dropped = true
	}
	const text = content
		.replace(MARKDOWN_WORKSPACE_LINK, (_m, label: string) => {
			dropped = true
			return label
		})
		.replace(BARE_WORKSPACE_LINK, () => {
			dropped = true
			return ''
		})
		.replace(/[ \t]+\n/g, '\n')
		.trim()
	return { text, dropped }
}

export interface RelayableMessage {
	id: number
	conversationId: string
	workspaceId: string
	actorId: string
	content: string
	metadata: unknown
	kind: string
	threadRootId: number | null
}

type Author = { type: string; name: string }

/** A customer message that was just copied into our copy of its support chat. */
export interface TeamCopy {
	/** Our copy of the chat, the one the copy was written to. */
	conversationId: string
	workspaceId: string
	/** The copy's own message id, not the customer's original. */
	messageId: number
}

export interface RelayHooks {
	/**
	 * Called once for each customer message that is freshly copied into our chat, never for a copy
	 * that already existed, a message from our side, a notice or a Customer Success reply. The
	 * caller that holds the session manager uses it to wake Customer Success. A throw is logged and
	 * never undoes the copy.
	 */
	onCopiedToTeam?: (copy: TeamCopy) => Promise<void> | void
}

/**
 * Who may speak across the boundary, and under what name. A person always, under their own name.
 * Customer Success, the one agent of ours that answers customers, under its own name. Any other
 * agent never crosses (no internal agent text reaches a customer), and neither does a customer
 * workspace's own agent, which cannot be in the customer copy anyway.
 */
function senderNameFor(side: 'customer' | 'internal', author: Author): string | null {
	if (author.type === 'human') return author.name.trim().slice(0, 200) || null
	if (side === 'internal' && author.type === 'agent' && author.name === CUSTOMER_SUCCESS_NAME) {
		return CUSTOMER_SUCCESS_NAME
	}
	return null
}

/**
 * Copies one chat message to the other half of its pair, when it is in a pair. Called by
 * insertConversationMessage for every fresh message, so every path that posts (a person, Customer
 * Success's end-of-turn reply) is covered. Best effort: a failure is logged and never blocks the
 * message that was already saved. Edits, deletes, reactions and thread replies are not copied.
 */
export async function relaySupportMessage(
	db: Db,
	msg: RelayableMessage,
	hooks: RelayHooks = {},
): Promise<void> {
	// Cheap exits first: this runs for every message in every chat.
	if (msg.kind !== 'message' || msg.threadRootId !== null) return
	if ((msg.metadata as { relay?: unknown } | null)?.relay !== undefined) return

	const pair = await findSupportPairByConversation(db, msg.conversationId)
	if (!pair) return
	const side = pair.customerConversationId === msg.conversationId ? 'customer' : 'internal'

	const [author] = await db
		.select({
			type: actors.type,
			name: actors.name,
			relay: sql<boolean>`((${actors.metadata} -> 'support_relay') IS NOT NULL)`,
		})
		.from(actors)
		.where(eq(actors.id, msg.actorId))
		.limit(1)
	// A relay actor's own message is the copy itself (or a notice): never copied back.
	if (!author || author.relay) return
	const senderName = senderNameFor(side, author)
	if (!senderName) return

	const own = side === 'customer' ? pair.customerRelayActorId : pair.internalRelayActorId
	const targetChatId =
		side === 'customer' ? pair.internalConversationId : pair.customerConversationId
	const targetWorkspaceId =
		side === 'customer' ? pair.internalWorkspaceId : pair.customerWorkspaceId
	const targetRelayId = side === 'customer' ? pair.internalRelayActorId : pair.customerRelayActorId

	// The copy goes into the other workspace, which the request's own transaction (scoped to this
	// side only) is not allowed to write: a refused write there would also abort the whole request.
	// So the copy and what follows it run on the owner connection, a narrow cross-workspace path
	// named in docs/runbooks/tenant-isolation.md. The notice below stays on `db`: it is this side's.
	const crossDb = ownerDbFor(db)

	const { text, dropped } = plainTextForRelay(msg.content, msg.metadata)
	if (dropped) {
		// The sender sees one line saying part of the message stayed behind.
		await insertConversationMessage(db, {
			conversationId: msg.conversationId,
			workspaceId: msg.workspaceId,
			actorId: own,
			content: SUPPORT_RELAY_DROPPED_NOTICE,
			metadata: null,
			sessionId: null,
			kind: 'system',
			skipRelay: true,
		})
	}
	if (text.length === 0) return

	const relay: MessageRelay = {
		direction: side === 'customer' ? 'to_team' : 'to_customer',
		sender_name: senderName,
		from_message_id: msg.id,
	}
	const copy = await insertConversationMessage(crossDb, {
		conversationId: targetChatId,
		workspaceId: targetWorkspaceId,
		actorId: targetRelayId,
		content: text,
		metadata: { relay } as MessageMetadata,
		sessionId: null,
		skipRelay: true,
	})
	// Null: this message was copied before (the unique copy index refused a second one).
	if (!copy) return

	if (relay.direction === 'to_team' && hooks.onCopiedToTeam) {
		try {
			await hooks.onCopiedToTeam({
				conversationId: targetChatId,
				workspaceId: targetWorkspaceId,
				messageId: copy.id,
			})
		} catch (err) {
			logger.warn('Support chat wake hook failed', {
				conversationId: targetChatId,
				messageId: copy.id,
				error: String(err),
			})
		}
	}

	// A message from our side reaches every customer person with a push. A copy in a group chat
	// notifies nobody by itself, so the push is made here. A customer's message into our copy makes
	// none: our people see the unread dot, and Customer Success @mentions a person when it needs one.
	if (relay.direction === 'to_customer') {
		await notifyCustomerOfTeamMessage(crossDb, {
			workspaceId: targetWorkspaceId,
			relayActorId: targetRelayId,
			conversationId: targetChatId,
			messageId: copy.id,
			senderName,
			content: text,
		})
	}

	await trackRelayMessage(crossDb, {
		relay,
		authorId: msg.actorId,
		authorType: author.type === 'agent' ? 'agent' : 'person',
		customerWorkspaceId: pair.customerWorkspaceId,
		internalConversationId: pair.internalConversationId,
		replyMessageId: msg.id,
		replyAt: copy.createdAt ?? new Date(),
	})
}

/**
 * support_relay_message, once per copied message (the success event of the bet). Counts only,
 * never text. On a team reply it also carries first_reply_wait_seconds: how long the oldest
 * customer message that no team message had answered yet waited. Best effort.
 */
async function trackRelayMessage(
	db: Db,
	p: {
		relay: MessageRelay
		authorId: string
		authorType: 'person' | 'agent'
		customerWorkspaceId: string
		internalConversationId: string
		replyMessageId: number
		replyAt: Date
	},
): Promise<void> {
	try {
		let firstReplyWaitSeconds: number | undefined
		if (p.relay.direction === 'to_customer') {
			const rows = (await db.execute(sql`
				SELECT min(m.created_at) AS since
				FROM messages m
				WHERE m.conversation_id = ${p.internalConversationId}
					AND (m.metadata -> 'relay' ->> 'direction') = 'to_team'
					AND m.id < ${p.replyMessageId}
					AND m.id > COALESCE((
						SELECT max(t.id) FROM messages t
						WHERE t.conversation_id = ${p.internalConversationId}
							AND t.kind = 'message'
							AND t.thread_root_id IS NULL
							AND (t.metadata -> 'relay') IS NULL
							AND t.id < ${p.replyMessageId}
					), 0)
			`)) as unknown as Array<{ since: Date | string | null }>
			const since = rows[0]?.since
			if (since) {
				firstReplyWaitSeconds = Math.max(
					0,
					Math.round((p.replyAt.getTime() - new Date(since).getTime()) / 1000),
				)
			}
		}
		await capturePosthogEvent('support_relay_message', p.authorId, {
			direction: p.relay.direction === 'to_team' ? 'customer' : 'team',
			customer_workspace_id: p.customerWorkspaceId,
			author_type: p.authorType,
			...(firstReplyWaitSeconds !== undefined
				? { first_reply_wait_seconds: firstReplyWaitSeconds }
				: {}),
		})
	} catch (err) {
		logger.warn('Failed to emit support_relay_message', { error: String(err) })
	}
}

/**
 * Removes a purged workspace's half of every pair it is in, both chats and the relay actor made
 * for it, on both sides. Runs inside the purge transaction before the workspace's own chats go.
 * Our one relay actor stays unless our own workspace is the one being purged.
 */
export async function purgeSupportChatsForWorkspace(
	tx: Transaction,
	workspaceId: string,
): Promise<void> {
	const pairs = await tx
		.select()
		.from(supportRelayPairs)
		.where(
			or(
				eq(supportRelayPairs.customerWorkspaceId, workspaceId),
				eq(supportRelayPairs.internalWorkspaceId, workspaceId),
			),
		)
	if (pairs.length === 0) return
	const chatIds = pairs.flatMap((p) => [p.customerConversationId, p.internalConversationId])
	const relayIds = new Set<string>()
	for (const p of pairs) {
		relayIds.add(p.customerRelayActorId)
		if (p.internalWorkspaceId === workspaceId) relayIds.add(p.internalRelayActorId)
	}
	// Chats first (messages and participants cascade), then the pair rows, then the relay actors
	// nothing refers to any more.
	await tx.delete(conversations).where(
		sql`${conversations.id} IN (${sql.join(
			chatIds.map((id) => sql`${id}`),
			sql`, `,
		)})`,
	)
	await tx.delete(supportRelayPairs).where(
		sql`${supportRelayPairs.id} IN (${sql.join(
			pairs.map((p) => sql`${p.id}`),
			sql`, `,
		)})`,
	)
	for (const id of relayIds) {
		const stillUsed = await tx
			.select({ id: supportRelayPairs.id })
			.from(supportRelayPairs)
			.where(
				or(
					eq(supportRelayPairs.customerRelayActorId, id),
					eq(supportRelayPairs.internalRelayActorId, id),
				),
			)
			.limit(1)
		if (stillUsed.length === 0) await tx.delete(actors).where(eq(actors.id, id))
	}
}
