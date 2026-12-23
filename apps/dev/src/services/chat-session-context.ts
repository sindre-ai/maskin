import type { Database } from '@maskin/db'
import { actors, files, messages, sessions } from '@maskin/db/schema'
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { logger } from '../lib/logger'

/**
 * What a thread session knows about the rest of its chat (bet "Agents answer in the main chat and
 * in every thread at the same time"): a seed of the main chat when it starts, a note naming the
 * agent's other live sessions in the chat, and a one-line digest of what those sessions reply.
 *
 * Nothing here is behind a flag of its own. The seed and the note are only built when a thread
 * session is started, and the digest only has a receiver when two live sessions of one agent share a
 * chat; both exist only after the thread-sessions flag started a thread session (see pickSessionThread
 * in conversation-responder.ts). With the flag off none of this runs for a user.
 */

/** Main-chat messages a new thread session is seeded with, besides the thread root. Never more. */
export const THREAD_SEED_MAIN_CHAT_MESSAGES = 20
/** Replies of the thread a new thread session is seeded with. Never more. */
export const THREAD_SEED_THREAD_REPLIES = 30
/** A seed message longer than this is cut, so the seed has a size bound as well as a count bound. */
const THREAD_SEED_MESSAGE_MAX_CHARS = 2000
/** Digest lines kept per receiving session; the oldest go first. */
const MAX_DIGESTS_PER_SESSION = 5
/** Sessions that hold digests at once; the oldest entry goes first. */
const MAX_DIGEST_SESSIONS = 500
const DIGEST_SNIPPET_CHARS = 120
const LABEL_SNIPPET_CHARS = 50
const LIVE_STATUSES = ['pending', 'starting', 'queued', 'running'] as const

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, ' ').trim()
	return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

export interface ThreadSeed {
	/** The message the thread starts from; null if its row is gone. */
	root: { actorName: string; content: string } | null
	/** Replies already in the thread, oldest first, without the message the session is woken for. */
	replies: Array<{ actorName: string; content: string }>
	/** The last top-level messages of the chat, oldest first, without the root. Background only. */
	history: Array<{ actorName: string; content: string }>
	/** Rough size of the seed, chars / 4, for the log. An estimate, not a tokenizer count. */
	approxTokens: number
}

/**
 * The context a new thread session starts with. The thread comes first: its root message and its
 * replies so far (the last THREAD_SEED_THREAD_REPLIES, oldest first). The last
 * THREAD_SEED_MAIN_CHAT_MESSAGES top-level messages of the chat follow as background, so the
 * session knows what else is going on without taking it for the topic. Every message is at most
 * 2000 characters. The message the session is woken for is passed to the prompt on its own, so
 * `excludeMessageId` keeps it out of the replies.
 */
export async function loadThreadSeed(
	db: Database,
	opts: { conversationId: string; threadRootId: number; excludeMessageId?: number },
): Promise<ThreadSeed> {
	const { conversationId, threadRootId, excludeMessageId } = opts
	// A builder is single use, hence a function.
	const base = () =>
		db
			.select({ id: messages.id, actorName: actors.name, content: messages.content })
			.from(messages)
			.innerJoin(actors, eq(actors.id, messages.actorId))
	const cut = (r: { actorName: string; content: string }) => ({
		actorName: r.actorName,
		content:
			r.content.length > THREAD_SEED_MESSAGE_MAX_CHARS
				? `${r.content.slice(0, THREAD_SEED_MESSAGE_MAX_CHARS)}…`
				: r.content,
	})
	const recent = await base()
		.where(
			and(
				eq(messages.conversationId, conversationId),
				eq(messages.kind, 'message'),
				isNull(messages.threadRootId),
				ne(messages.id, threadRootId),
			),
		)
		.orderBy(desc(messages.id))
		.limit(THREAD_SEED_MAIN_CHAT_MESSAGES)
	const [root] = await base()
		.where(and(eq(messages.conversationId, conversationId), eq(messages.id, threadRootId)))
		.limit(1)
	const threadReplies = await base()
		.where(
			and(
				eq(messages.conversationId, conversationId),
				eq(messages.kind, 'message'),
				eq(messages.threadRootId, threadRootId),
				excludeMessageId !== undefined ? ne(messages.id, excludeMessageId) : undefined,
			),
		)
		.orderBy(desc(messages.id))
		.limit(THREAD_SEED_THREAD_REPLIES)
	const history = [...recent].sort((a, b) => a.id - b.id).map(cut)
	const replies = [...threadReplies].sort((a, b) => a.id - b.id).map(cut)
	const rootCut = root ? cut(root) : null
	const chars = [...(rootCut ? [rootCut] : []), ...replies, ...history].reduce(
		(sum, m) => sum + m.actorName.length + m.content.length + 2,
		0,
	)
	return { root: rootCut, replies, history, approxTokens: Math.ceil(chars / 4) }
}

/** Files a session's "Files in this chat" list holds. Never more. */
export const CHAT_FILES_LIST_MAX = 50
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Message attachments as the composer stores them in messages.metadata. */
const attachmentsOf = sql`CASE WHEN jsonb_typeof(${messages.metadata} -> 'attachments') = 'array' THEN ${messages.metadata} -> 'attachments' ELSE '[]'::jsonb END`

export interface ChatFilesList {
	/** The block for the seed prompt; '' when the chat has no files. */
	note: string
	/** Files named in the note. Plain number for analytics, never names. */
	listedCount: number
}

function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`
	const units = ['KB', 'MB', 'GB', 'TB']
	let value = bytes / 1024
	let unit = 0
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024
		unit++
	}
	return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`
}

/**
 * The files people attached in this chat, newest first, as a block for a session's seed prompt.
 * Read straight from the attachments on the chat's messages (main chat and threads), so it covers
 * every old chat with no data change, and rebuilt on each session start so a new session, a thread
 * session or a sub-chat sees it too. At most CHAT_FILES_LIST_MAX files; when more exist, the last
 * line says how many older ones are left out. A file whose row is gone is left out. Best effort:
 * a failed lookup gives an empty list rather than delay the session.
 */
export async function loadChatFilesList(
	db: Database,
	opts: { conversationId: string; workspaceId: string },
): Promise<ChatFilesList> {
	const none: ChatFilesList = { note: '', listedCount: 0 }
	try {
		const { conversationId, workspaceId } = opts
		const live = and(
			eq(messages.conversationId, conversationId),
			eq(messages.kind, 'message'),
			isNull(messages.deletedAt),
			sql`jsonb_array_length(${attachmentsOf}) > 0`,
		)
		// Every message with attachments holds at least one file, so the newest CHAT_FILES_LIST_MAX
		// messages hold at least that many files when the chat has them.
		const rows = await db
			.select({
				attachments: attachmentsOf.mapWith(
					(v) => v as Array<{ file_id?: unknown; name?: unknown; mime_type?: unknown }>,
				),
				createdAt: messages.createdAt,
				uploader: actors.name,
			})
			.from(messages)
			.innerJoin(actors, eq(actors.id, messages.actorId))
			.where(live)
			.orderBy(desc(messages.id))
			.limit(CHAT_FILES_LIST_MAX)
		if (rows.length === 0) return none
		const [total] = await db
			.select({ value: sql<number>`coalesce(sum(jsonb_array_length(${attachmentsOf})), 0)::int` })
			.from(messages)
			.where(live)

		const refs: Array<{ fileId: string; uploader: string; createdAt: Date }> = []
		for (const r of rows) {
			// Newest attachment first within a message, to match the newest-first order of messages.
			for (const a of [...r.attachments].reverse()) {
				if (typeof a.file_id !== 'string' || !UUID_RE.test(a.file_id)) continue
				refs.push({ fileId: a.file_id, uploader: r.uploader, createdAt: r.createdAt })
			}
		}
		const picked = refs.slice(0, CHAT_FILES_LIST_MAX)
		if (picked.length === 0) return none
		const fileRows = await db
			.select({
				id: files.id,
				name: files.name,
				mimeType: files.mimeType,
				sizeBytes: files.sizeBytes,
			})
			.from(files)
			.where(
				and(
					eq(files.workspaceId, workspaceId),
					inArray(files.id, [...new Set(picked.map((p) => p.fileId))]),
				),
			)
		const byId = new Map(fileRows.map((f) => [f.id, f]))
		const lines: string[] = []
		for (const p of picked) {
			const f = byId.get(p.fileId)
			if (!f) continue
			const day = p.createdAt.toISOString().slice(0, 10)
			lines.push(
				`- ${f.name} (${f.mimeType}, ${formatFileSize(f.sizeBytes)}) — file id: ${f.id} — uploaded by ${p.uploader} on ${day}`,
			)
		}
		if (lines.length === 0) return none
		const older = (total?.value ?? 0) - picked.length
		return {
			note: [
				'Files in this chat (newest first). Fetch any of them with the get_file MCP tool and its file id; do not ask anyone to upload a file that is listed here again:',
				...lines,
				...(older > 0 ? [`${older} older files not shown, use the chat files lookup`] : []),
			].join('\n'),
			listedCount: lines.length,
		}
	} catch (err) {
		logger.warn('Could not load the chat files list for a session', {
			conversation_id: opts.conversationId,
			error: String(err),
		})
		return none
	}
}

/** How a session's place reads in a note: the main chat, or the thread under a message. */
async function placeLabels(
	db: Database,
	conversationId: string,
	threadRootIds: Array<number | null>,
): Promise<Map<number | null, string>> {
	const labels = new Map<number | null, string>()
	const roots = threadRootIds.filter((id): id is number => id !== null)
	if (threadRootIds.includes(null)) labels.set(null, 'the main chat')
	if (roots.length === 0) return labels
	const rows = await db
		.select({ id: messages.id, content: messages.content })
		.from(messages)
		.where(and(eq(messages.conversationId, conversationId), inArray(messages.id, roots)))
	for (const id of roots) {
		const root = rows.find((r) => r.id === id)
		labels.set(id, `the thread "${root ? oneLine(root.content, LABEL_SNIPPET_CHARS) : id}"`)
	}
	return labels
}

/** The agent's live interactive sessions in this chat: the main-chat one and any thread sessions. */
async function findLiveChatSessions(
	db: Database,
	opts: { conversationId: string; agentId: string },
) {
	return db
		.select({ id: sessions.id, threadRootId: sessions.threadRootId })
		.from(sessions)
		.where(
			and(
				eq(sessions.conversationId, opts.conversationId),
				eq(sessions.actorId, opts.agentId),
				eq(sessions.interactive, true),
				inArray(sessions.status, [...LIVE_STATUSES]),
			),
		)
}

/**
 * The note a thread session starts with about its siblings: the agent's other live sessions in
 * this chat. Empty when there are none. Best effort: a failed lookup leaves the note out rather than
 * delay the session.
 */
export async function loadSiblingSessionsNote(
	db: Database,
	opts: { conversationId: string; agentId: string; threadRootId: number },
): Promise<string> {
	try {
		const siblings = (await findLiveChatSessions(db, opts)).filter(
			(s) => s.threadRootId !== opts.threadRootId,
		)
		if (siblings.length === 0) return ''
		const labels = await placeLabels(
			db,
			opts.conversationId,
			siblings.map((s) => s.threadRootId),
		)
		const lines = siblings.map((s) => `- ${labels.get(s.threadRootId) ?? 'another place'}`)
		return [
			'Your other live sessions in this chat. You are the same agent in each, but a session only sees its own turns. When one of them replies, you get a one-line digest with your next message. A digest is for context: never answer it.',
			...lines,
		].join('\n')
	} catch (err) {
		logger.warn('Could not load sibling sessions for a thread session', {
			conversation_id: opts.conversationId,
			error: String(err),
		})
		return ''
	}
}

/**
 * Digests waiting for a session's next turn. In memory on purpose: a digest is a courtesy, so one
 * lost to a restart costs nothing, and holding it here means it is never written to the session on
 * its own. A write to a session's input always starts a model turn, and that turn's output is
 * posted to the chat as a reply, so a digest sent that way would make the session answer it.
 */
const pendingDigests = new Map<string, string[]>()

function pushDigest(sessionId: string, line: string): void {
	const lines = pendingDigests.get(sessionId) ?? []
	lines.push(line)
	if (lines.length > MAX_DIGESTS_PER_SESSION) lines.shift()
	// Re-insert so the Map's order is least recently written first.
	pendingDigests.delete(sessionId)
	pendingDigests.set(sessionId, lines)
	if (pendingDigests.size > MAX_DIGEST_SESSIONS) {
		const oldest = pendingDigests.keys().next().value
		if (oldest !== undefined) pendingDigests.delete(oldest)
	}
}

interface ReplyDigest {
	conversationId: string
	agentId: string
	sessionId: string
	sessionThreadRootId: number | null
	content: string
}

/**
 * One session replied: leave a one-line digest for each of the agent's other live sessions in the
 * chat. Writes nothing to any session and posts nothing to the chat; the digest rides on the
 * receiver's next turn (see takeSessionDigests). Exported for tests, which await it; callers use
 * shareReplyDigest.
 */
export async function recordReplyDigest(db: Database, reply: ReplyDigest): Promise<void> {
	const live = await findLiveChatSessions(db, reply)
	// Only a chat session of this agent speaks for a place; a helper session that posted into
	// the chat is not one of them.
	if (!live.some((s) => s.id === reply.sessionId)) return
	const siblings = live.filter((s) => s.id !== reply.sessionId)
	if (siblings.length === 0) return
	const labels = await placeLabels(db, reply.conversationId, [reply.sessionThreadRootId])
	const place = labels.get(reply.sessionThreadRootId) ?? 'another place'
	const line = `Your session for ${place} replied: "${oneLine(reply.content, DIGEST_SNIPPET_CHARS)}"`
	for (const sibling of siblings) pushDigest(sibling.id, line)
}

/** recordReplyDigest, fire-and-forget and never throwing, so a digest failure cannot cost a reply. */
export function shareReplyDigest(db: Database, reply: ReplyDigest): void {
	recordReplyDigest(db, reply).catch((err: unknown) =>
		logger.warn('Failed to share a reply digest', {
			conversationId: reply.conversationId,
			error: String(err),
		}),
	)
}

/**
 * Edit notes waiting for a session's next turn, held in memory for the same reasons as the
 * digests above: a write to a session's input always starts a reply turn, so a note sent on its own
 * would make the agent answer it.
 */
const pendingEditNotes = new Map<string, string[]>()

interface EditedMessage {
	conversationId: string
	authorName: string
	content: string
}

/**
 * A person edited a message that is not the newest, so nobody is woken. Leave a note for each live
 * session in the chat: a session read the old text once and has no other way to learn it changed.
 * The note rides on the session's next turn (see takeEditNotes). Writes nothing to any session.
 */
export async function recordEditNote(db: Database, edit: EditedMessage): Promise<void> {
	const live = await db
		.select({ id: sessions.id })
		.from(sessions)
		.where(
			and(
				eq(sessions.conversationId, edit.conversationId),
				eq(sessions.interactive, true),
				inArray(sessions.status, [...LIVE_STATUSES]),
			),
		)
	const line = `${edit.authorName} edited an earlier message. The new text replaces what they wrote before: "${oneLine(edit.content, DIGEST_SNIPPET_CHARS)}"`
	for (const { id } of live) {
		const lines = pendingEditNotes.get(id) ?? []
		lines.push(line)
		if (lines.length > MAX_DIGESTS_PER_SESSION) lines.shift()
		pendingEditNotes.delete(id)
		pendingEditNotes.set(id, lines)
		if (pendingEditNotes.size > MAX_DIGEST_SESSIONS) {
			const oldest = pendingEditNotes.keys().next().value
			if (oldest !== undefined) pendingEditNotes.delete(oldest)
		}
	}
}

/** recordEditNote, fire-and-forget and never throwing, so a note failure cannot cost an edit. */
export function shareEditNote(db: Database, edit: EditedMessage): void {
	recordEditNote(db, edit).catch((err: unknown) =>
		logger.warn('Failed to share an edit note', {
			conversationId: edit.conversationId,
			error: String(err),
		}),
	)
}

/** Takes (and clears) the edit notes waiting for a session, as text to put after its next turn; '' if none. */
export function takeEditNotes(sessionId: string): string {
	const lines = pendingEditNotes.get(sessionId)
	if (!lines || lines.length === 0) return ''
	pendingEditNotes.delete(sessionId)
	return ['Edited since you last read the chat:', ...lines.map((l) => `- ${l}`)].join('\n')
}

/** Takes (and clears) the digests waiting for a session, as text to put after its next turn; '' if none. */
export function takeSessionDigests(sessionId: string): string {
	const lines = pendingDigests.get(sessionId)
	if (!lines || lines.length === 0) return ''
	pendingDigests.delete(sessionId)
	return [
		'Meanwhile in your other sessions in this chat (context only, do not answer this part):',
		...lines.map((l) => `- ${l}`),
	].join('\n')
}

/** Test helper: forget every waiting digest. */
export function _resetSessionDigests(): void {
	pendingDigests.clear()
	pendingEditNotes.clear()
}
