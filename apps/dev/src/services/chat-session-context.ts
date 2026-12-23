import type { Database } from '@maskin/db'
import {
	actors,
	conversations,
	files,
	installedLoops,
	messages,
	objects,
	sessions,
} from '@maskin/db/schema'
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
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

/** Top-level main-chat messages shown before the parent message of a thread, as background. */
export const THREAD_SEED_WINDOW_BEFORE = 8
/** Top-level main-chat messages shown right after the parent message, as background. */
export const THREAD_SEED_WINDOW_AFTER = 2
/** Replies of the thread a new thread session is seeded with. Never more. */
export const THREAD_SEED_THREAD_REPLIES = 30
/** Links listed in a seed (the chat's subject included), as title and link. Never more. */
export const THREAD_SEED_MAX_LINKS = 15
/**
 * The whole seed (thread, links, files list and window) stays under about this many tokens. An
 * ASSUMED number from the task; the size is measured as chars / 4 and written to the log.
 */
export const THREAD_SEED_MAX_TOKENS = 4000
/** The thread, links and window always get at least this many chars, however long the files list. */
const THREAD_SEED_MIN_CHARS = 4000
/** A seed message longer than this is cut, so the seed has a size bound as well as a count bound. */
const THREAD_SEED_MESSAGE_MAX_CHARS = 2000
const THREAD_SEED_LINK_TITLE_MAX_CHARS = 80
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

interface SeedMessage {
	actorName: string
	content: string
}

export interface SeedLink {
	title: string
	url: string
}

export interface ThreadSeed {
	/** The message the thread starts from; null if its row is gone. */
	root: SeedMessage | null
	/** Replies already in the thread, oldest first, without the message the session is woken for. */
	replies: SeedMessage[]
	/** Older replies of the thread that are not in `replies` (over the count or size bound). */
	omittedReplies: number
	/** The chat's subject first, then links found in the parent, the replies and the window. */
	links: SeedLink[]
	/** Top-level messages just before the parent message, oldest first. Background only. */
	windowBefore: SeedMessage[]
	/** Top-level messages right after the parent message, oldest first. Background only. */
	windowAfter: SeedMessage[]
	/** Rough size of the seed, chars / 4, for the log. An estimate, not a tokenizer count. */
	approxTokens: number
}

const MARKDOWN_LINK_RE = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g

/** The markdown links in some message texts, as title and url, first seen first, once per url. */
export function extractLinks(texts: string[]): SeedLink[] {
	const seen = new Set<string>()
	const out: SeedLink[] = []
	for (const text of texts) {
		for (const m of text.matchAll(MARKDOWN_LINK_RE)) {
			const url = m[2]
			if (!url || seen.has(url)) continue
			seen.add(url)
			out.push({ title: oneLine(m[1] ?? url, THREAD_SEED_LINK_TITLE_MAX_CHARS), url })
		}
	}
	return out
}

function appBaseUrl(): string {
	return process.env.APP_URL?.trim().replace(/\/+$/, '') || 'http://localhost:5173'
}

/**
 * What the chat is about, as a link: the object (or the flow) the chat was opened for. Null for an
 * ordinary chat, a subject that is gone, or a failed lookup (best effort, never delays a session).
 */
async function loadSubjectLink(
	db: Database,
	opts: { conversationId: string; workspaceId: string },
): Promise<SeedLink | null> {
	try {
		const [convo] = await db
			.select({ subjectType: conversations.subjectType, subjectId: conversations.subjectId })
			.from(conversations)
			.where(
				and(
					eq(conversations.id, opts.conversationId),
					eq(conversations.workspaceId, opts.workspaceId),
				),
			)
			.limit(1)
		if (!convo?.subjectId) return null
		const base = `${appBaseUrl()}/${opts.workspaceId}`
		if (convo.subjectType === 'object') {
			const [obj] = await db
				.select({ title: objects.title })
				.from(objects)
				.where(and(eq(objects.id, convo.subjectId), eq(objects.workspaceId, opts.workspaceId)))
				.limit(1)
			if (!obj) return null
			return {
				title: oneLine(obj.title ?? 'Untitled', THREAD_SEED_LINK_TITLE_MAX_CHARS),
				url: `${base}/objects/${convo.subjectId}`,
			}
		}
		if (convo.subjectType === 'loop') {
			const [flow] = await db
				.select({ title: objects.title })
				.from(installedLoops)
				.leftJoin(objects, eq(objects.id, installedLoops.objectId))
				.where(
					and(
						eq(installedLoops.id, convo.subjectId),
						eq(installedLoops.workspaceId, opts.workspaceId),
					),
				)
				.limit(1)
			if (!flow) return null
			return {
				title: oneLine(flow.title ?? 'Flow', THREAD_SEED_LINK_TITLE_MAX_CHARS),
				url: `${base}/loops/${convo.subjectId}`,
			}
		}
		return null
	} catch (err) {
		logger.warn('Could not load the chat subject for a thread seed', {
			conversation_id: opts.conversationId,
			error: String(err),
		})
		return null
	}
}

/**
 * The context a new thread session starts with, in this order of importance: the parent message,
 * the thread's replies (the last THREAD_SEED_THREAD_REPLIES, oldest first, and a count of the older
 * ones left out), links (the chat's subject, then links found in those messages, as title and url
 * only), and last the window around the parent message in the main chat: THREAD_SEED_WINDOW_BEFORE
 * messages before it and THREAD_SEED_WINDOW_AFTER right after it, as background. The window is
 * anchored on the parent's message id, so a thread under an old message still shows what led to
 * it, and a deleted or edited parent still resolves.
 *
 * The whole seed stays under about THREAD_SEED_MAX_TOKENS: `reservedChars` is what the caller adds
 * on its own (the files list). Over the bound, the oldest replies go first, then the window
 * messages furthest from the parent. Every message is at most 2000 characters. The message the
 * session is woken for is passed to the prompt on its own, so `excludeMessageId` keeps it out.
 */
export async function loadThreadSeed(
	db: Database,
	opts: {
		conversationId: string
		workspaceId: string
		threadRootId: number
		excludeMessageId?: number
		reservedChars?: number
	},
): Promise<ThreadSeed> {
	const { conversationId, workspaceId, threadRootId, excludeMessageId } = opts
	const reservedChars = opts.reservedChars ?? 0
	// A builder is single use, hence a function.
	const base = () =>
		db
			.select({
				id: messages.id,
				actorName: actors.name,
				content: messages.content,
				deletedAt: messages.deletedAt,
			})
			.from(messages)
			.innerJoin(actors, eq(actors.id, messages.actorId))
	const live = and(
		eq(messages.conversationId, conversationId),
		eq(messages.kind, 'message'),
		isNull(messages.deletedAt),
	)
	const topLevel = and(live, isNull(messages.threadRootId))
	const threadOnly = and(
		live,
		eq(messages.threadRootId, threadRootId),
		excludeMessageId !== undefined ? ne(messages.id, excludeMessageId) : undefined,
	)
	const [root] = await base()
		.where(and(eq(messages.conversationId, conversationId), eq(messages.id, threadRootId)))
		.limit(1)
	const threadReplies = await base()
		.where(threadOnly)
		.orderBy(desc(messages.id))
		.limit(THREAD_SEED_THREAD_REPLIES)
	const [replyTotal] = await db.select({ value: count() }).from(messages).where(threadOnly)
	const before = await base()
		.where(and(topLevel, lt(messages.id, threadRootId)))
		.orderBy(desc(messages.id))
		.limit(THREAD_SEED_WINDOW_BEFORE)
	const after = await base()
		.where(and(topLevel, gt(messages.id, threadRootId)))
		.orderBy(asc(messages.id))
		.limit(THREAD_SEED_WINDOW_AFTER)
	const subject = await loadSubjectLink(db, { conversationId, workspaceId })

	const cut = (r: { actorName: string; content: string }): SeedMessage => ({
		actorName: r.actorName,
		content:
			r.content.length > THREAD_SEED_MESSAGE_MAX_CHARS
				? `${r.content.slice(0, THREAD_SEED_MESSAGE_MAX_CHARS)}…`
				: r.content,
	})
	const cost = (m: SeedMessage) => m.actorName.length + m.content.length + 2
	const budget = Math.max(THREAD_SEED_MAX_TOKENS * 4 - reservedChars, THREAD_SEED_MIN_CHARS)

	// The parent first. A deleted parent keeps its place: its row stays, only its text is gone.
	const rootCut: SeedMessage | null = root
		? root.deletedAt
			? { actorName: root.actorName, content: '(this message was deleted)' }
			: cut(root)
		: null
	let used = rootCut ? cost(rootCut) : 0

	// Links come before the window, so their room is taken first. The subject leads.
	const found = extractLinks([
		...(root && !root.deletedAt ? [root.content] : []),
		...[...threadReplies].reverse().map((r) => r.content),
		...[...before].reverse().map((r) => r.content),
		...after.map((r) => r.content),
	])
	const links = [
		...(subject ? [subject] : []),
		...found.filter((l) => l.url !== subject?.url),
	].slice(0, THREAD_SEED_MAX_LINKS)
	used += links.reduce((sum, l) => sum + l.title.length + l.url.length + 6, 0)

	// The newest replies win the room; the oldest are left out and counted.
	const keptReplies: SeedMessage[] = []
	for (const r of threadReplies) {
		const m = cut(r)
		if (used + cost(m) > budget) break
		keptReplies.unshift(m)
		used += cost(m)
	}
	const omittedReplies = Math.max(0, (replyTotal?.value ?? 0) - keptReplies.length)

	// The window by closeness to the parent: the message right after it, the one right before it, ...
	const candidates = [
		...before.map((r, i) => ({ r, distance: i + 1, side: 'before' as const })),
		...after.map((r, i) => ({ r, distance: i + 1, side: 'after' as const })),
	].sort((a, b) => a.distance - b.distance || (a.side === 'after' ? -1 : 1))
	const windowBefore: SeedMessage[] = []
	const windowAfter: SeedMessage[] = []
	for (const c of candidates) {
		const m = cut(c.r)
		if (used + cost(m) > budget) break
		used += cost(m)
		if (c.side === 'before') windowBefore.unshift(m)
		else windowAfter.push(m)
	}

	return {
		root: rootCut,
		replies: keptReplies,
		omittedReplies,
		links,
		windowBefore,
		windowAfter,
		approxTokens: Math.ceil((used + reservedChars) / 4),
	}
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
