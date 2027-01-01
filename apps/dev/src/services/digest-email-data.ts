/**
 * digest-email-data.ts — what the daily mail says for one person, read from the database.
 *
 * Per workspace the person belongs to ("section"):
 *
 * Questions that wait: the cards from `buildForYouItems`, the one function the For You screen and
 * the push read, plus chats where an agent asked the person a question that is still unanswered
 * (pending or seen `needs_input` rows with `push_category: needs_you` and a conversation id, the
 * rows the app clears on a reply). Both are counted and listed only inside the 14 day cap (see
 * CAP_DAYS): an older one is neither counted nor shown. The number in "{n} more waiting in
 * {workspace}" is what is left of that count after the questions the mail names, so it is the
 * number of cards and chat questions the person finds after the tap, as far as the screen also
 * leaves out what is older than the cap. Muted workspaces still show here, as the push lets
 * needs_you through a mute.
 *
 * Which of them the mail names: a card marked `metadata.security` goes first and is never printed
 * (the mail only says a security item needs the person). Then up to two cards created inside the
 * look-back window ("new"), then up to two others in For You order ("waiting"). A card that headed
 * the last mail and still says the same (same key, same fingerprint) is not shown again in full: it
 * becomes one grey "same as yesterday" line. What headed the mail is kept in
 * notification_preferences.lifecycle_sent under the key digest_headed (a JSON string), written when the mail is claimed.
 *
 * Mentions: the person's own notifications (rows targeted at them) created inside the window and
 * still unread, one line for the whole workspace. Identical rows (same sender, same text, same
 * minute) count once, and an approval of a tool call reads as plain words, never the raw tool name.
 * Muted workspaces are left out, and so is anything the person caused.
 *
 * Getting started: for a person's first 3 weeks in a workspace, up to 2 waiting chats that the
 * Chief of Staff started (found by who started the chat, no marker) are lifted out of "new" and
 * "waiting" into their own block, newest first. They are still counted once in `total`.
 *
 * Nothing here reads message text. A chat question is the chat's stored title (the ask, cut at 80
 * characters), or "{agent} is waiting for your reply" when the title is empty, the generic
 * "{agent} has a question", or holds an address, a link or 5 or more digits. The first words of a
 * message are never a fallback. A card's answers are the labels the agent wrote on the card, not
 * message text either.
 */
import { createHash } from 'node:crypto'
import type { Database } from '@maskin/db'
import {
	actors,
	conversations,
	notifications,
	objects,
	workspaceMembers,
	workspaces,
} from '@maskin/db/schema'
import { FOR_YOU_KIND, type UiLanguage } from '@maskin/shared'
import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm'
import { CHIEF_OF_STAFF_NAME } from '../lib/chief-of-staff'
import { buildForYouItems } from '../lib/for-you-items'
import { t } from '../lib/i18n/translate'
import { logger } from '../lib/logger'
import { type AutoActionsBlock, loadAutoActions } from './briefing-auto-actions-data'
import { type BriefingBlocks, loadBriefingBlocks } from './briefing-blocks-data'
import { clipAtWord as clip } from './email-layout'

/** Questions older than this are neither counted nor shown (CTO ruling, 24 Dec). */
export const CAP_DAYS = 14
/** Most "new since yesterday" cards named per workspace. */
export const MAX_NEW_ROWS = 2
/** Most "waiting on you" cards named per workspace. */
export const MAX_WAITING_ROWS = 2
/** Most "same as yesterday" lines per workspace. */
export const MAX_SAME_ROWS = 2
/** With more than one workspace in the mail, each shows this many cards in all. */
export const MAX_ROWS_MULTI = 2
/** Most workspace sections in one mail; the rest become one line. */
export const MAX_SECTIONS = 5
/** Most chats in the "Getting started" block, and how long a person counts as new (CTO ruling, 28 Dec). */
export const MAX_GETTING_STARTED = 2
export const GETTING_STARTED_DAYS = 21
/** A chat's stored title is cut here (CTO ruling, 28 Dec). */
export const CHAT_TITLE_MAX = 80
const MAX_WORKSPACES = 25
/** How many notification rows one person's digest reads at most; keeps a flooded inbox cheap. */
const MAX_UPDATE_ROWS_READ = 300
const MAX_QUESTION_ROWS_READ = 200
/** A button carries the card's own answer only when it is this short. */
const MAX_ANSWER_WORDS = 4
const MAX_ANSWERS = 3
/** The push category a flow's activity banner carries (the same string as flow-activity.ts, not imported: that file imports the email scheduler, which imports this one). */
const FLOW_ACTIVITY_CATEGORY = 'flow_activity'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DAY_MS = 86_400_000

export interface DigestAnswer {
	/** The id the app reads from the link to mark that answer; same slug the web card uses. */
	id: string
	label: string
}

/** One question that waits on the person: a card, or a chat where an agent asked something. */
export interface DigestQuestion {
	/** Stable across days: n:<notification id>, d:<comment id> or chat:<conversation id>. */
	key: string
	/** Short fingerprint of what the card says now; a changed card is not "the same as yesterday". */
	sig: string
	workspaceId: string
	kind: 'card' | 'chat'
	/** The card's headline, or a chat's stored title (cut at 80), or "{agent} is waiting for your reply". */
	title: string
	/** Chats only: who asked, for the grey line under the ask. Left out when the row is generic. */
	askedBy?: string
	/** Chats only: the Chief of Staff started this chat. */
	fromChief?: boolean
	/** When it was raised: the row's creation time (re-ranking never moves it). */
	at: Date
	/** App path without host or query. */
	path: string
	/** The card's own answers when it has 1 to 3 of 4 words or fewer; empty means a plain button. */
	answers: DigestAnswer[]
	security: boolean
}

export interface DigestSameRow {
	title: string
	/** Whole days since it was raised, at least 1. */
	days: number
	path: string
}

/** Mentions of one workspace as the mail words them. */
export interface DigestMentions {
	/** "Approve 2 calendar changes", one per kind of tool. */
	approvals: Array<{ count: number; what: string }>
	/** Everything else, after the same-minute merge. */
	other: number
}

export interface DigestSection {
	workspaceId: string
	workspaceName: string
	/** Every question inside the cap, shown or not. */
	total: number
	/** Marked security cards (how many exist; the mail names none of them). */
	securityCount: number
	/** The oldest marked card's date, for "waiting since". */
	securitySince: Date | null
	/** Where the security button lands: the card itself when there is one, else the workspace. */
	securityPath: string | null
	/** Chats from the Chief of Staff in the person's first weeks, at most MAX_GETTING_STARTED. */
	gettingStarted: DigestQuestion[]
	/** New cards, at most MAX_NEW_ROWS. */
	fresh: DigestQuestion[]
	/** How many new cards there are in all. */
	freshCount: number
	waiting: DigestQuestion[]
	same: DigestSameRow[]
	/** What is left of `total` after the questions the mail names. */
	more: number
	mentions: DigestMentions | null
}

export interface DigestData {
	/** Workspaces with something to say, security first, then most waiting. At most MAX_SECTIONS. */
	sections: DigestSection[]
	/** Workspaces that had something to say but did not fit. */
	hiddenSections: number
	/** Questions inside the cap over all workspaces, shown or not. */
	waitingCount: number
	securityCount: number
	/** New cards over all workspaces (security cards are not counted). */
	freshCount: number
	/** Mentions over all workspaces, after the merge. A quiet day has none. */
	mentionsCount: number
	/** What headed this mail: written to email_last_headed when the mail is claimed. */
	headed: Record<string, string>
	/** The workspace the mail's main button opens. */
	anchorWorkspaceId: string | null
	/**
	 * Only when no section exists but the Last 24 hours block has something: the workspace that block
	 * was mostly read from, so the mail can name it and open it. Absent whenever a section exists.
	 */
	movedAnchor?: { workspaceId: string; workspaceName: string } | null
	/** The "Last 24 hours" and "Goals" blocks. Absent or empty parts are left out of the mail. */
	briefing?: BriefingBlocks
	/** What agents did on their own in the last 24 hours. Owners and admins only; null leaves the block out. */
	autoActions?: AutoActionsBlock | null
}

export interface LoadDigestInput {
	actorId: string
	mutedWorkspaceIds: string[]
	now: Date
	/** How far back "new" and mentions look: a day, or since the last mail for a weekly person. */
	lookbackMs: number
	/** What headed the last mail, as read for this person: question key to fingerprint. */
	lastHeaded?: Record<string, string>
	/** The person's IANA timezone, for the Monday sample of the auto-actions digest. */
	timezone?: string | null
	/** The words the mail's rows are written in. English when left out. */
	language?: UiLanguage
}

type Meta = Record<string, unknown>

function conversationIdOf(meta: Meta): string | null {
	const id = meta.conversation_id
	return typeof id === 'string' && UUID_RE.test(id) ? id : null
}

function fingerprint(text: string): string {
	return createHash('sha1').update(text).digest('hex').slice(0, 8)
}

/**
 * The same slug the web card derives from an option label ("7-day window" becomes 7_day_window),
 * so a mail link can name the answer. Mirrors actionIdFromLabel in apps/web/src/lib/foryou-card-kind.ts.
 */
export function answerIdOf(label: string): string {
	return (
		label
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '_')
			.replace(/^_+|_+$/g, '') || 'option'
	)
}

/** The card's own answers for the mail's buttons: 1 to 3 options, each 4 words or fewer, else none. */
export function answersFor(options: ReadonlyArray<{ label: string }> | undefined): DigestAnswer[] {
	if (!options || options.length < 1 || options.length > MAX_ANSWERS) return []
	const fits = options.every((o) => {
		const words = o.label.trim().split(/\s+/).filter(Boolean).length
		return words >= 1 && words <= MAX_ANSWER_WORDS
	})
	return fits ? options.map((o) => ({ id: answerIdOf(o.label), label: o.label.trim() })) : []
}

/** A stored chat title that says nothing of its own, or may carry personal data. */
const GENERIC_HAS_QUESTION = /^.{1,80}\s+(?:has a question|har et spørgsmål)\.?$/i
const HAS_ADDRESS = /\S+@\S+\.\S+/
const HAS_LINK = /https?:\/\/|www\./i
// 5 or more digits in a row, also when spaces, dots or dashes sit between them (a phone number).
const HAS_DIGITS = /\d(?:[\s.-]?\d){4,}/

/**
 * The ask a chat row shows. The stored title, cut at 80 characters, unless it is empty, the
 * generic "{agent} has a question", or holds an email address, a link or 5 or more digits: then
 * "{agent} is waiting for your reply". Message text is never used.
 */
export function chatAsk(
	storedTitle: string | null | undefined,
	agentName: string | null | undefined,
	language: UiLanguage = 'en',
): { title: string; generic: boolean } {
	const agent = agentName?.trim() || t(language, 'notify.anAgent')
	const title = (storedTitle ?? '').replace(/\s+/g, ' ').trim()
	const generic =
		title === '' ||
		GENERIC_HAS_QUESTION.test(title) ||
		HAS_ADDRESS.test(title) ||
		HAS_LINK.test(title) ||
		HAS_DIGITS.test(title)
	return generic
		? { title: t(language, 'brief.agentWaiting', { agent }), generic: true }
		: { title: clip(title, CHAT_TITLE_MAX), generic: false }
}

const TOOL_NOUNS: Record<string, string> = {
	'google-calendar': 'calendar',
	'google-drive': 'Drive',
	'google-meet': 'Meet',
	gmail: 'email',
	slack: 'Slack',
	linkedin: 'LinkedIn',
	github: 'GitHub',
}
const TOOL_ACTIONS: Array<[RegExp, string]> = [
	[/^(create|add|insert|publish|post|send)/, 'new items'],
	[/^(update|edit|modify|move|rename|label|archive)/, 'changes'],
	[/^(delete|remove|trash)/, 'removals'],
]

/**
 * A raw tool name like google-calendar__update_event as plain words: "calendar changes". A name we
 * cannot read becomes "tool requests", never the raw name.
 */
export function plainToolName(tool: string): string {
	const [provider, action] = tool.split('__')
	const noun = provider ? TOOL_NOUNS[provider.toLowerCase()] : undefined
	const kind = action ? TOOL_ACTIONS.find(([re]) => re.test(action.toLowerCase()))?.[1] : undefined
	if (noun && kind) return `${noun} ${kind}`
	if (noun) return `${noun} requests`
	return 'tool requests'
}

const APPROVAL_RE = /^approve\s+([a-z0-9_-]+__[a-z0-9_-]+)/i

type MentionRow = { workspaceId: string; sourceKey: string; title: string; at: Date }

/** Pure: the mentions line facts for one workspace. Same sender, same text, same minute counts once. */
export function summariseMentions(rows: MentionRow[]): DigestMentions | null {
	const seen = new Set<string>()
	const approvals = new Map<string, number>()
	let other = 0
	for (const r of rows) {
		const key = `${r.sourceKey}|${r.title}|${Math.floor(r.at.getTime() / 60_000)}`
		if (seen.has(key)) continue
		seen.add(key)
		const tool = APPROVAL_RE.exec(r.title)?.[1]
		if (tool) {
			const what = plainToolName(tool)
			approvals.set(what, (approvals.get(what) ?? 0) + 1)
		} else {
			other++
		}
	}
	if (approvals.size === 0 && other === 0) return null
	return {
		approvals: [...approvals.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([what, count]) => ({ what, count })),
		other,
	}
}

export async function loadDigest(db: Database, input: LoadDigestInput): Promise<DigestData> {
	const { actorId, now } = input
	const language = input.language ?? 'en'
	const lastHeaded = input.lastHeaded ?? {}
	const since = new Date(now.getTime() - input.lookbackMs)
	const capSince = new Date(now.getTime() - CAP_DAYS * DAY_MS)
	const muted = new Set(input.mutedWorkspaceIds)

	const memberships = await db
		.select({
			id: workspaces.id,
			name: workspaces.name,
			joinedAt: workspaceMembers.joinedAt,
			role: workspaceMembers.role,
		})
		.from(workspaceMembers)
		.innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
		.where(eq(workspaceMembers.actorId, actorId))
		.orderBy(asc(workspaces.createdAt), asc(workspaces.id))
		.limit(MAX_WORKSPACES)
	const workspaceIds = memberships.map((w) => w.id)
	const empty: DigestData = {
		sections: [],
		hiddenSections: 0,
		waitingCount: 0,
		securityCount: 0,
		freshCount: 0,
		mentionsCount: 0,
		headed: {},
		anchorWorkspaceId: null,
	}
	if (workspaceIds.length === 0) return empty

	// ── Cards, in the order the For You screen shows them, inside the cap ──
	const questionsByWorkspace = new Map<string, DigestQuestion[]>()
	for (const workspaceId of workspaceIds) {
		const items = await buildForYouItems(db, workspaceId, actorId)
		// Curated cards carry the security mark on the notification row; read it for the whole batch.
		const notificationIds = items.flatMap((i) => (i.notification_id ? [i.notification_id] : []))
		const marked = new Set<string>()
		if (notificationIds.length > 0) {
			const rows = await db
				.select({ id: notifications.id })
				.from(notifications)
				.where(
					and(
						inArray(notifications.id, notificationIds),
						sql`${notifications.metadata}->>'security' = 'true'`,
					),
				)
			for (const r of rows) marked.add(r.id)
		}
		const list: DigestQuestion[] = []
		for (const item of [...items].sort((a, b) => a.rank - b.rank)) {
			const at = new Date(item.created_at ?? now)
			if (at < capSince) continue
			const decision = item.latest_mention?.decision
			list.push({
				key: item.notification_id
					? `n:${item.notification_id}`
					: `d:${item.latest_mention?.event_id ?? item.entity_id ?? item.headline}`,
				sig: fingerprint(item.headline),
				workspaceId,
				kind: 'card',
				title: clip(item.headline, 90),
				at,
				path: item.entity_id ? `/${workspaceId}/objects/${item.entity_id}` : `/${workspaceId}`,
				answers: answersFor(decision?.options),
				security: item.notification_id ? marked.has(item.notification_id) : false,
			})
		}
		questionsByWorkspace.set(workspaceId, list)
	}

	// ── Chats where an agent asked and nobody has answered, inside the cap ──
	// The row's ask is the chat's stored title (never message text). The Chief of Staff of each
	// workspace is found by name, and a chat is "from the Chief of Staff" when it started it.
	const chiefRows = await db
		.select({ workspaceId: workspaceMembers.workspaceId, actorId: actors.id })
		.from(workspaceMembers)
		.innerJoin(actors, eq(actors.id, workspaceMembers.actorId))
		.where(
			and(
				inArray(workspaceMembers.workspaceId, workspaceIds),
				eq(actors.name, CHIEF_OF_STAFF_NAME),
				eq(actors.type, 'agent'),
			),
		)
	const chiefActors = new Map<string, Set<string>>()
	for (const r of chiefRows) {
		const set = chiefActors.get(r.workspaceId) ?? new Set<string>()
		set.add(r.actorId)
		chiefActors.set(r.workspaceId, set)
	}
	const questionRows = await db
		.select({
			n: notifications,
			sourceName: actors.name,
			chatTitle: conversations.title,
			chatStarter: conversations.createdBy,
		})
		.from(notifications)
		.leftJoin(actors, eq(actors.id, notifications.sourceActorId))
		.leftJoin(
			conversations,
			and(
				sql`${conversations.id}::text = ${notifications.metadata}->>'conversation_id'`,
				isNull(conversations.deletedAt),
			),
		)
		.where(
			and(
				eq(notifications.targetActorId, actorId),
				inArray(notifications.workspaceId, workspaceIds),
				eq(notifications.type, 'needs_input'),
				inArray(notifications.status, ['pending', 'seen']),
				gt(notifications.createdAt, capSince),
				sql`${notifications.metadata}->>'push_category' = 'needs_you'`,
				sql`${notifications.metadata}->>'conversation_id' IS NOT NULL`,
			),
		)
		.orderBy(desc(notifications.createdAt))
		.limit(MAX_QUESTION_ROWS_READ)
	const questionIds = new Set(questionRows.map((r) => r.n.id))
	const chatSeen = new Set<string>()
	for (const { n, sourceName, chatTitle, chatStarter } of questionRows) {
		const conversationId = conversationIdOf((n.metadata ?? {}) as Meta)
		if (!conversationId || chatSeen.has(conversationId)) continue
		chatSeen.add(conversationId)
		const list = questionsByWorkspace.get(n.workspaceId) ?? []
		const ask = chatAsk(chatTitle, sourceName, language)
		list.push({
			key: `chat:${conversationId}`,
			sig: fingerprint(ask.title),
			workspaceId: n.workspaceId,
			kind: 'chat',
			title: ask.title,
			askedBy: ask.generic ? undefined : sourceName?.trim() || t(language, 'notify.anAgent'),
			fromChief: chatStarter ? (chiefActors.get(n.workspaceId)?.has(chatStarter) ?? false) : false,
			at: n.createdAt ?? now,
			path: `/${n.workspaceId}/chats/${conversationId}`,
			answers: [],
			security: false,
		})
		questionsByWorkspace.set(n.workspaceId, list)
	}

	// ── Mentions: unread notifications inside the window, one line a workspace ──
	const mentionWorkspaceIds = workspaceIds.filter((id) => !muted.has(id))
	const candidates = mentionWorkspaceIds.length
		? await db
				.select({
					n: notifications,
					objectType: objects.type,
				})
				.from(notifications)
				.leftJoin(objects, eq(objects.id, notifications.objectId))
				.where(
					and(
						eq(notifications.targetActorId, actorId),
						inArray(notifications.workspaceId, mentionWorkspaceIds),
						gt(notifications.createdAt, since),
						ne(notifications.sourceActorId, actorId),
						sql`(${notifications.status} = 'pending' OR (${notifications.status} = 'seen' AND ${notifications.metadata}->>'push_only' = 'true'))`,
						sql`coalesce(${notifications.metadata}->>'kind', '') <> ${FOR_YOU_KIND}`,
					),
				)
				.orderBy(desc(notifications.createdAt))
				.limit(MAX_UPDATE_ROWS_READ)
		: []
	const mentionRowsByWorkspace = new Map<string, MentionRow[]>()
	for (const { n, objectType } of candidates) {
		if (questionIds.has(n.id)) continue
		const meta = (n.metadata ?? {}) as Meta
		// A chat reply or a flow's activity banner is not a mention, and neither is a row with no object.
		if (conversationIdOf(meta)) continue
		if (meta.push_only === true && meta.push_category !== FLOW_ACTIVITY_CATEGORY) continue
		if (!n.objectId || objectType === 'loop') continue
		const rows = mentionRowsByWorkspace.get(n.workspaceId) ?? []
		rows.push({
			workspaceId: n.workspaceId,
			sourceKey: n.sourceActorId ?? '',
			title: n.title,
			at: n.createdAt ?? now,
		})
		mentionRowsByWorkspace.set(n.workspaceId, rows)
	}

	// ── One section per workspace that has something to say ──
	type Raw = {
		id: string
		name: string
		questions: DigestQuestion[]
		mentions: DigestMentions | null
		joinedAt: Date | null
	}
	const raws: Raw[] = memberships.flatMap((w) => {
		const questions = questionsByWorkspace.get(w.id) ?? []
		const mentions = summariseMentions(mentionRowsByWorkspace.get(w.id) ?? [])
		return questions.length > 0 || mentions
			? [{ id: w.id, name: w.name, questions, mentions, joinedAt: w.joinedAt }]
			: []
	})
	const multi = raws.length > 1

	const shaped = raws.map((raw) => {
		const security = raw.questions.filter((q) => q.security)
		const notSecurity = raw.questions.filter((q) => !q.security)
		// A person's first 3 weeks in the workspace: their Chief of Staff's waiting chats get their own block.
		const isFirstWeeks =
			raw.joinedAt !== null &&
			now.getTime() - raw.joinedAt.getTime() < GETTING_STARTED_DAYS * DAY_MS
		const gettingStarted = isFirstWeeks
			? notSecurity
					.filter((q) => q.kind === 'chat' && q.fromChief)
					.sort((a, b) => b.at.getTime() - a.at.getTime())
					.slice(0, MAX_GETTING_STARTED)
			: []
		const startedSet = new Set(gettingStarted.map((q) => q.key))
		const rest = notSecurity.filter((q) => !startedSet.has(q.key))
		const isNew = (q: DigestQuestion) => q.at >= since
		const isSame = (q: DigestQuestion) => !isNew(q) && lastHeaded[q.key] === q.sig
		const allFresh = rest.filter(isNew)
		const sameAll = rest.filter(isSame)
		const room = multi ? Math.max(MAX_ROWS_MULTI - gettingStarted.length, 0) : MAX_NEW_ROWS
		const fresh = allFresh.slice(0, Math.min(MAX_NEW_ROWS, room))
		const maxWaiting = multi ? Math.max(room - fresh.length, 0) : MAX_WAITING_ROWS
		const freshSet = new Set(fresh.map((q) => q.key))
		const sameSet = new Set(sameAll.map((q) => q.key))
		const waiting = rest
			.filter((q) => !freshSet.has(q.key) && !sameSet.has(q.key))
			.slice(0, maxWaiting)
		const sameShown = sameAll.slice(0, multi ? 1 : MAX_SAME_ROWS)
		const named =
			security.length + gettingStarted.length + fresh.length + waiting.length + sameShown.length
		const oldestSecurity = [...security].sort((a, b) => a.at.getTime() - b.at.getTime())[0]
		const section: DigestSection = {
			workspaceId: raw.id,
			workspaceName: raw.name,
			total: raw.questions.length,
			securityCount: security.length,
			securitySince: oldestSecurity?.at ?? null,
			securityPath: security.length === 1 ? (security[0]?.path ?? null) : null,
			gettingStarted,
			fresh,
			freshCount: allFresh.length,
			waiting,
			same: sameShown.map((q) => ({
				title: q.title,
				days: Math.max(Math.floor((now.getTime() - q.at.getTime()) / DAY_MS), 1),
				path: q.path,
			})),
			more: Math.max(raw.questions.length - named, 0),
			mentions: raw.mentions,
		}
		const headed = [...fresh, ...waiting, ...sameShown]
		return { section, headed }
	})

	// Security first, then the most waiting; workspace order keeps ties stable.
	shaped.sort(
		(a, b) =>
			Number(b.section.securityCount > 0) - Number(a.section.securityCount > 0) ||
			b.section.total - a.section.total,
	)
	const shown = shaped.slice(0, MAX_SECTIONS)
	const headed: Record<string, string> = {}
	for (const { headed: list } of shown) for (const q of list) headed[q.key] = q.sig
	const sections = shown.map((s) => s.section)

	const mentionCount = (m: DigestMentions | null) =>
		m ? m.other + m.approvals.reduce((sum, a) => sum + a.count, 0) : 0
	// Last 24 hours and Goals: counts and rules only, over the workspaces the person has not muted.
	const briefing = await loadBriefingBlocks(db, {
		actorId,
		workspaceIds: mentionWorkspaceIds,
		now,
		since,
	}).catch((err) => {
		// The blocks are an extra: a failed read leaves them out and the mail still goes.
		logger.warn('Digest briefing blocks failed', { actorId, error: String(err) })
		return { lastDay: null, goals: [] } satisfies BriefingBlocks
	})

	// What agents did on their own: workspace-wide rows, so owners and admins only.
	const autoActions = await loadAutoActions(db, {
		workspaces: memberships.filter((w) => !muted.has(w.id)),
		now,
		timezone: input.timezone ?? null,
	}).catch((err) => {
		logger.warn('Digest auto-actions block failed', { actorId, error: String(err) })
		return null
	})

	// Nothing waits and no mention, but agents moved work: the mail still goes, naming the busiest workspace.
	const movedWorkspaceId = briefing.lastDay?.anchorWorkspaceId ?? null
	const movedName = memberships.find((w) => w.id === movedWorkspaceId)?.name
	const movedAnchor =
		sections.length === 0 && movedWorkspaceId && movedName
			? { workspaceId: movedWorkspaceId, workspaceName: movedName }
			: null

	return {
		sections,
		hiddenSections: shaped.length - shown.length,
		waitingCount: shaped.reduce((sum, s) => sum + s.section.total, 0),
		securityCount: shaped.reduce((sum, s) => sum + s.section.securityCount, 0),
		freshCount: shaped.reduce((sum, s) => sum + s.section.freshCount, 0),
		mentionsCount: shaped.reduce((sum, s) => sum + mentionCount(s.section.mentions), 0),
		headed,
		anchorWorkspaceId: sections[0]?.workspaceId ?? movedAnchor?.workspaceId ?? null,
		movedAnchor,
		briefing,
		autoActions,
	}
}
