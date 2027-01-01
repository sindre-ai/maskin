// Pure rules for the new chat list (bet "Chat list: date groups, attention markers, filter search"):
// which pill a chat is under, which marker it carries, how rows group, and which search operators a
// query used. No React here, so the rules are tested on their own.

import type {
	ChatListFilter,
	ChatListGroupBy,
	ChatListMarker,
	ChatListSection,
} from '@/lib/analytics'
import type { ConversationListItemResponse } from '@/lib/api'
import { startOfDay } from '@/lib/conversation-groups'
import { type ChatType, chatType as sharedChatType } from '@maskin/shared'
import i18n from 'i18next'

export type ChatPill = ChatListFilter

export const CHAT_PILLS: Array<{ value: ChatPill; label: string }> = [
	{
		value: 'all',
		get label() {
			return i18n.t('chats:chatListV2.pillAll')
		},
	},
	{
		value: 'direct',
		get label() {
			return i18n.t('chats:chatListV2.pillDirect')
		},
	},
	{
		value: 'unread',
		get label() {
			return i18n.t('chats:chatListV2.pillUnread')
		},
	},
	{
		value: 'working',
		get label() {
			return i18n.t('chats:chatListV2.pillWorking')
		},
	},
	{
		value: 'later',
		get label() {
			return i18n.t('chats:chatListV2.pillLater')
		},
	},
]

export const CHAT_GROUP_BY: Array<{ value: ChatListGroupBy; label: string }> = [
	{
		value: 'date',
		get label() {
			return i18n.t('chats:chatListV2.groupByDate')
		},
	},
	{
		value: 'status',
		get label() {
			return i18n.t('chats:chatListV2.groupByStatus')
		},
	},
	{
		value: 'agent',
		get label() {
			return i18n.t('chats:chatListV2.groupByAgent')
		},
	},
	{
		value: 'tag',
		get label() {
			return i18n.t('chats:chatListV2.groupByTag')
		},
	},
	{
		value: 'type',
		get label() {
			return i18n.t('chats:chatListV2.groupByType')
		},
	},
	{
		value: 'none',
		get label() {
			return i18n.t('chats:chatListV2.groupByNone')
		},
	},
]

/** The one marker the preview line carries: error first, then working. */
export type PreviewMarker = 'error' | 'working' | 'none'

export function previewMarker(c: ConversationListItemResponse): PreviewMarker {
	if (c.error) return 'error'
	if ((c.working?.length ?? 0) > 0) return 'working'
	return 'none'
}

/** The marker value the tracking events carry: the preview marker, else unread, else later. */
export function trackedMarker(c: ConversationListItemResponse): ChatListMarker {
	const marker = previewMarker(c)
	if (marker !== 'none') return marker
	if (c.later) return 'later'
	return c.unread_count > 0 ? 'unread' : 'none'
}

export function matchesPill(c: ConversationListItemResponse, pill: ChatPill): boolean {
	if (pill === 'later') return !!c.later
	// Later chats leave every other list until a new message brings them back.
	if (c.later) return false
	switch (pill) {
		case 'direct':
			// The same rule as the Type grouping's Direct group.
			return chatType(c) === 'direct'
		case 'unread':
			return c.unread_count > 0
		case 'working':
			return (c.working?.length ?? 0) > 0
		default:
			return true
	}
}

export function pillCounts(rows: ConversationListItemResponse[]): Record<ChatPill, number> {
	const counts: Record<ChatPill, number> = {
		all: 0,
		direct: 0,
		unread: 0,
		working: 0,
		later: 0,
	}
	for (const pill of Object.keys(counts) as ChatPill[]) {
		counts[pill] = rows.filter((c) => matchesPill(c, pill)).length
	}
	return counts
}

export interface ChatGroup {
	/** Stable react key, never the label. */
	key: string
	/** The heading. Empty means no heading (Group by None). */
	label: string
	section: ChatListSection
	items: ConversationListItemResponse[]
}

type Viewer = string | null | undefined

/**
 * Direct, Topic or Group. The one rule lives in the shared package, so this list, the server's
 * Type filter and the pills never disagree. The list item's participants are the active ones, the
 * caller included.
 */
export function chatType(c: ConversationListItemResponse): ChatType {
	return sharedChatType({
		subjectType: c.subjectType,
		subjectId: c.subjectId,
		activeParticipantCount: c.participants.length,
	})
}

function activityDate(c: ConversationListItemResponse): Date | null {
	const raw = c.lastMessageAt ?? c.createdAt
	const parsed = raw ? new Date(raw) : null
	return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null
}

function dateBucket(c: ConversationListItemResponse, now: Date): 'today' | 'yesterday' | 'earlier' {
	const at = activityDate(c)
	// An unparseable or missing time sorts to Earlier rather than dropping the row.
	if (!at) return 'earlier'
	const diffDays = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000)
	if (diffDays <= 0) return 'today'
	return diffDays === 1 ? 'yesterday' : 'earlier'
}

function buckets(
	rows: ConversationListItemResponse[],
	order: Array<{ key: string; label: string; section: ChatListSection }>,
	pick: (c: ConversationListItemResponse) => string,
): ChatGroup[] {
	const byKey = new Map<string, ConversationListItemResponse[]>(order.map((o) => [o.key, []]))
	for (const c of rows) byKey.get(pick(c))?.push(c)
	return order
		.map((o) => ({ ...o, items: byKey.get(o.key) ?? [] }))
		.filter((g) => g.items.length > 0)
}

/**
 * Splits the rows for one Group by choice. Each chat sits in exactly one group, and no heading
 * carries a count. Rows keep the order they came in (newest activity first).
 */
export function groupChats(
	rows: ConversationListItemResponse[],
	groupBy: ChatListGroupBy,
	{ now = new Date(), viewerId }: { now?: Date; viewerId?: Viewer } = {},
): ChatGroup[] {
	if (rows.length === 0) return []

	if (groupBy === 'none') return [{ key: 'all', label: '', section: 'recent', items: rows }]

	if (groupBy === 'date') {
		return buckets(
			rows,
			[
				{ key: 'pinned', label: i18n.t('chats:chatListV2.pinned'), section: 'pinned' },
				{ key: 'today', label: i18n.t('chats:chatListV2.today'), section: 'today' },
				{ key: 'yesterday', label: i18n.t('chats:chatListV2.yesterday'), section: 'yesterday' },
				{ key: 'earlier', label: i18n.t('chats:chatListV2.earlier'), section: 'earlier' },
			],
			(c) => (c.pinned ? 'pinned' : dateBucket(c, now)),
		)
	}

	if (groupBy === 'status') {
		return buckets(
			rows,
			[
				{ key: 'pinned', label: i18n.t('chats:chatListV2.pinned'), section: 'pinned' },
				{ key: 'working', label: i18n.t('chats:chatListV2.working'), section: 'working' },
				{ key: 'unread', label: i18n.t('chats:chatListV2.unread'), section: 'unread' },
				{ key: 'earlier', label: i18n.t('chats:chatListV2.earlier'), section: 'earlier' },
			],
			(c) => {
				if (c.pinned) return 'pinned'
				if (previewMarker(c) === 'working') return 'working'
				return c.unread_count > 0 ? 'unread' : 'earlier'
			},
		)
	}

	if (groupBy === 'type') {
		// The one grouping whose headings carry a count: "Direct chats · 2".
		return buckets(
			rows,
			[
				{ key: 'direct', label: i18n.t('leftovers:mergechat.typeDirect'), section: 'type_direct' },
				{ key: 'topic', label: i18n.t('leftovers:mergechat.typeTopic'), section: 'type_topic' },
				{ key: 'group', label: i18n.t('leftovers:mergechat.typeGroup'), section: 'type_group' },
			],
			chatType,
		).map((g) => ({ ...g, label: `${g.label} · ${g.items.length}` }))
	}

	// Agent and Tag: one group per name in the order the names first appear, the unnamed last.
	const label = (c: ConversationListItemResponse): string | null => {
		if (groupBy === 'tag') return c.tags?.[0] ?? null
		const others = c.participants.filter((p) => p.actorId !== viewerId)
		return (others.find((p) => p.actorType === 'agent') ?? others[0])?.actorName ?? null
	}
	const section: ChatListSection = groupBy
	const order: ChatGroup[] = []
	const byName = new Map<string, ChatGroup>()
	let unnamed: ChatGroup | null = null
	for (const c of rows) {
		const name = label(c)
		if (name === null) {
			unnamed ??= {
				key: 'unnamed',
				label:
					groupBy === 'tag' ? i18n.t('chats:chatListV2.noTag') : i18n.t('chats:chatListV2.noAgent'),
				section,
				items: [],
			}
			unnamed.items.push(c)
			continue
		}
		let group = byName.get(name)
		if (!group) {
			group = { key: `${groupBy}:${name}`, label: name, section, items: [] }
			byName.set(name, group)
			order.push(group)
		}
		group.items.push(c)
	}
	return unnamed ? [...order, unnamed] : order
}

export interface OperatorToken {
	operator: 'agent' | 'from' | 'with' | 'team' | 'is'
	/** What was typed after the operator so far. */
	partial: string
	/** Where the token starts in the text, so a chosen suggestion replaces it. */
	start: number
}

/** The operator being typed at the end of the text, if the last word is one. */
export function operatorBeingTyped(text: string): OperatorToken | null {
	const start = text.lastIndexOf(' ') + 1
	const m = /^(agent|from|with|team|is):(.*)$/i.exec(text.slice(start))
	if (!m) return null
	return { operator: m[1].toLowerCase() as OperatorToken['operator'], partial: m[2], start }
}

/** The operators listed when the field has focus and is empty, each with its hint. */
export const SEARCH_OPERATOR_HINTS: Array<{ token: string; hint: string }> = [
	{
		token: 'agent:',
		get hint() {
			return i18n.t('chats:chatListV2.hintAgent')
		},
	},
	{
		token: 'from:',
		get hint() {
			return i18n.t('chats:chatListV2.hintFrom')
		},
	},
	{
		token: 'with:',
		get hint() {
			return i18n.t('chats:chatListV2.hintWith')
		},
	},
	{
		token: 'team:',
		get hint() {
			return i18n.t('chats:chatListV2.hintTeam')
		},
	},
	{
		token: 'is:',
		get hint() {
			return i18n.t('chats:chatListV2.hintIs')
		},
	},
	{
		token: '"phrase"',
		get hint() {
			return i18n.t('chats:chatListV2.hintPhrase')
		},
	},
	{
		token: '-word',
		get hint() {
			return i18n.t('chats:chatListV2.hintWord')
		},
	},
]

export interface ChatRowLines {
	/** The first line: the chat's subject, or the names when it has none. */
	primary: string
	/** The second line, or null when there is nothing to add. */
	secondary: string | null
	/** The second line is the agent names (a topical chat), not the title. */
	secondaryIsNames: boolean
}

const PLACEHOLDER_TITLE = 'new chat'

/** The title a chat gets from its members alone: the first three names, then how many more. */
function defaultChatTitle(names: string[]): string {
	const list = names.slice(0, 3).join(', ')
	if (names.length > 3) return `${list} +${names.length - 3}`
	return list === '' ? 'New chat' : list
}

/**
 * What a chat row says on its first two lines. A topical chat leads with its subject and puts the
 * agent names under it; a direct message, or a chat with no subject of its own, leads with the
 * names. The iPhone list draws the same lines (`ChatListRowLines`), with the same rules for what
 * counts as no subject: empty, the placeholder, a member's name, or the default title.
 */
export function chatRowLines(args: {
	title: string
	isDirect: boolean
	names: string[]
}): ChatRowLines {
	const joined = args.names.join(', ')
	if (args.isDirect) return { primary: joined, secondary: null, secondaryIsNames: false }
	const title = args.title.trim()
	const isSubject =
		title !== '' &&
		title.toLowerCase() !== PLACEHOLDER_TITLE &&
		!args.names.includes(title) &&
		title !== joined &&
		title !== defaultChatTitle(args.names)
	if (isSubject && joined !== '')
		return { primary: title, secondary: joined, secondaryIsNames: true }
	const repeatsNames = title === '' || args.names.includes(title) || title === joined
	return { primary: joined, secondary: repeatsNames ? null : title, secondaryIsNames: false }
}
