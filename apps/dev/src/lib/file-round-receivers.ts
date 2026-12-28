import type { Database } from '@maskin/db'
import {
	actors,
	conversationParticipants,
	conversations,
	type files,
	objects,
	relationships,
	sessions,
} from '@maskin/db/schema'
import type { FileRoundReceiver } from '@maskin/shared'
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { openLinks } from './relationship-links'

// Where a review round can go besides the bet or task the file is attached to: the flow the file
// is pinned to as a view, and the chat it was made in. Attached bets and tasks stay with the
// round route, which has always read them from the `attached` edges.

type FileRow = typeof files.$inferSelect

export interface FlowReceiver {
	id: string
	title: string
	driver: string | null
	status: string
}

export interface ChatReceiver {
	id: string
	title: string
	/** The agent that wrote the file, and the one the round is addressed to. */
	agentId: string
}

/**
 * Flows the file is pinned to. A pin lives on the flow itself (`metadata.views`, or the single
 * `view_file_id` of a flow pinned before tabs), and a flow can also hold the file through an
 * `in_loop` edge. Archived flows are not receivers. Alphabetical by title.
 */
export async function loadFlowReceivers(db: Database, file: FileRow): Promise<FlowReceiver[]> {
	const pinned = JSON.stringify({ views: [{ file_id: file.id }] })
	const linked = db
		.select({ id: relationships.sourceId })
		.from(relationships)
		.where(
			and(
				openLinks,
				eq(relationships.type, 'in_loop'),
				eq(relationships.targetType, 'file'),
				eq(relationships.targetId, file.id),
			),
		)
	const rows = await db
		.select({
			id: objects.id,
			title: objects.title,
			driver: objects.driver,
			status: objects.status,
		})
		.from(objects)
		.where(
			and(
				eq(objects.workspaceId, file.workspaceId),
				eq(objects.type, 'loop'),
				ne(objects.status, 'archived'),
				or(
					sql`${objects.metadata} @> ${pinned}::jsonb`,
					sql`${objects.metadata}->>'view_file_id' = ${file.id}`,
					inArray(objects.id, linked),
				),
			),
		)
		.orderBy(asc(sql`lower(${objects.title})`), asc(objects.id))
	return rows.map((r) => ({ ...r, title: r.title ?? 'Untitled flow' }))
}

/**
 * The chat the file was made in, when the caller is in it, and the agent that wrote the file.
 * The origin is the oldest `has_file` link: a later link only means the file was shared there.
 * The writer is the actor of the session that made the file, else the file's creator when that
 * is an agent. No receiver when the caller or that agent is not in the chat, so a round never
 * lands in a chat its sender cannot see.
 *
 * Archive is per participant. The sender's flag is the one that counts: the round is posted as the
 * sender and lands in their view, so a chat they archived is treated as gone and is not offered.
 * The agent's flag is not read, since an agent has no inbox to archive from.
 */
export async function loadChatReceiver(
	db: Database,
	file: FileRow,
	callerId: string,
): Promise<ChatReceiver | null> {
	const links = await db
		.select({
			conversationId: relationships.sourceId,
			metadata: relationships.metadata,
		})
		.from(relationships)
		.innerJoin(conversations, eq(conversations.id, relationships.sourceId))
		.where(
			and(
				openLinks,
				eq(relationships.type, 'has_file'),
				eq(relationships.sourceType, 'conversation'),
				eq(relationships.targetType, 'file'),
				eq(relationships.targetId, file.id),
				eq(conversations.workspaceId, file.workspaceId),
			),
		)
		.orderBy(asc(relationships.createdAt), asc(relationships.id))
	const origin = links[0]
	if (!origin) return null

	const sessionId = (origin.metadata as { sessionId?: unknown } | null)?.sessionId
	let agentId: string | null = null
	if (typeof sessionId === 'string') {
		const [session] = await db
			.select({ actorId: sessions.actorId })
			.from(sessions)
			.where(eq(sessions.id, sessionId))
			.limit(1)
		agentId = session?.actorId ?? null
	}
	if (!agentId) agentId = file.createdBy
	const [writer] = await db
		.select({ id: actors.id, type: actors.type })
		.from(actors)
		.where(eq(actors.id, agentId))
		.limit(1)
	if (!writer || writer.type !== 'agent') return null

	const inChat = await db
		.select({
			actorId: conversationParticipants.actorId,
			archived: conversationParticipants.archived,
		})
		.from(conversationParticipants)
		.where(
			and(
				eq(conversationParticipants.conversationId, origin.conversationId),
				inArray(conversationParticipants.actorId, [callerId, writer.id]),
				isNull(conversationParticipants.leftAt),
			),
		)
	const present = new Set(inChat.map((p) => p.actorId))
	if (!present.has(callerId) || !present.has(writer.id)) return null
	if (inChat.some((p) => p.actorId === callerId && p.archived)) return null

	const [conversation] = await db
		.select({ title: conversations.title })
		.from(conversations)
		.where(eq(conversations.id, origin.conversationId))
		.limit(1)
	return {
		id: origin.conversationId,
		title: conversation?.title ?? 'Chat',
		agentId: writer.id,
	}
}

/** The flow and chat receivers of a file, in send order (flows first, then the chat), with who gets each. */
export async function listExtraReceivers(
	db: Database,
	file: FileRow,
	callerId: string,
): Promise<FileRoundReceiver[]> {
	const [flows, chat] = await Promise.all([
		loadFlowReceivers(db, file),
		loadChatReceiver(db, file, callerId),
	])
	const receiverIds = [...flows.map((f) => f.driver), chat?.agentId].filter(
		(id): id is string => !!id,
	)
	const people =
		receiverIds.length === 0
			? []
			: await db
					.select({ id: actors.id, name: actors.name, type: actors.type })
					.from(actors)
					.where(inArray(actors.id, receiverIds))
	const byId = new Map(people.map((p) => [p.id, p]))
	const person = (id: string | null) => {
		const found = id ? byId.get(id) : undefined
		return {
			receiverId: found?.id ?? null,
			receiverName: found?.name ?? null,
			receiverType:
				found?.type === 'agent'
					? ('agent' as const)
					: found?.type === 'human'
						? ('human' as const)
						: null,
		}
	}
	return [
		...flows.map((f) => ({ kind: 'flow' as const, id: f.id, title: f.title, ...person(f.driver) })),
		...(chat
			? [{ kind: 'chat' as const, id: chat.id, title: chat.title, ...person(chat.agentId) }]
			: []),
	]
}
