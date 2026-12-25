import type { ConversationListItemResponse } from '@/lib/api'
import i18n from 'i18next'

/** Midnight of `d` in the viewer's local timezone, as epoch ms. */
export function startOfDay(d: Date): number {
	return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export interface ConversationGroup {
	/** Stable react key — never the (localised) label. */
	key: string
	/** Rendered as an `.eyebrow` mono uppercase label. */
	label: string
	items: ConversationListItemResponse[]
}

export type ConversationGroupMode = 'default' | 'archived' | 'search' | 'unread'

interface GroupOptions {
	/** `archived` collapses everything into one ARCHIVED group, `search` into
	 *  one "N results" group — both mirror the v2 mockup (line 525). */
	mode?: ConversationGroupMode
	/** Injectable clock so the bucketing is testable across day boundaries. */
	now?: Date
	/** `unread` mode only: chats that stay in the Unread group although they now read as caught up. */
	keepUnread?: ReadonlySet<string>
}

/**
 * Buckets a conversation list into the v2 mockup's group rail: direct messages
 * first, then PINNED, then TODAY / YESTERDAY / THIS WEEK / EARLIER off
 * `lastMessageAt ?? createdAt`. Empty groups are dropped so the rail never
 * shows a bare header.
 *
 * A direct message (DM) is a chat marked with `directPairKey`, never one picked
 * out by its title or its two participants: a topical chat with one agent has
 * both too. The archived and search lists stay flat.
 */
export function groupConversations(
	conversations: ConversationListItemResponse[],
	{ mode = 'default', now = new Date(), keepUnread }: GroupOptions = {},
): ConversationGroup[] {
	if (conversations.length === 0) return []

	if (mode === 'archived') {
		return [
			{ key: 'archived', label: i18n.t('chats:conversationGroups.archived'), items: conversations },
		]
	}
	if (mode === 'search') {
		const label = i18n.t('chats:conversationGroups.results', { count: conversations.length })
		return [{ key: 'results', label, items: conversations }]
	}

	// One pinned row per person or agent, above everything else. Each chat is placed once.
	const direct = conversations.filter((c) => c.directPairKey)
	const topical = conversations.filter((c) => !c.directPairKey)
	const directGroup: ConversationGroup = {
		key: 'direct',
		label: i18n.t('chats:conversationGroups.directMessages'),
		items: direct,
	}

	if (mode === 'unread') {
		// The v11 list: what waits on the viewer first, everything else under Earlier.
		const pinned = topical.filter((c) => c.pinned)
		const rest = topical.filter((c) => !c.pinned)
		const isUnread = (c: ConversationListItemResponse) =>
			c.unread_count > 0 || !!keepUnread?.has(c.id)
		return [
			directGroup,
			{ key: 'pinned', label: i18n.t('chats:conversationGroups.pinned'), items: pinned },
			{
				key: 'unread',
				label: i18n.t('chats:conversationGroups.unread'),
				items: rest.filter((c) => isUnread(c)),
			},
			{
				key: 'earlier',
				label: i18n.t('chats:conversationGroups.earlier'),
				items: rest.filter((c) => !isUnread(c)),
			},
		].filter((g) => g.items.length > 0)
	}

	const today = startOfDay(now)
	const buckets: Record<string, ConversationListItemResponse[]> = {
		pinned: [],
		today: [],
		yesterday: [],
		week: [],
		earlier: [],
	}

	for (const c of topical) {
		if (c.pinned) {
			buckets.pinned.push(c)
			continue
		}
		const raw = c.lastMessageAt ?? c.createdAt
		const parsed = raw ? new Date(raw) : null
		// An unparseable/absent timestamp sorts to EARLIER rather than
		// silently dropping the row out of the list entirely.
		if (!parsed || Number.isNaN(parsed.getTime())) {
			buckets.earlier.push(c)
			continue
		}
		const diffDays = Math.round((today - startOfDay(parsed)) / 86_400_000)
		if (diffDays <= 0) buckets.today.push(c)
		else if (diffDays === 1) buckets.yesterday.push(c)
		else if (diffDays <= 7) buckets.week.push(c)
		else buckets.earlier.push(c)
	}

	const order: Array<[string, string]> = [
		['pinned', i18n.t('chats:conversationGroups.pinned')],
		['today', i18n.t('chats:conversationGroups.today')],
		['yesterday', i18n.t('chats:conversationGroups.yesterday')],
		['week', i18n.t('chats:conversationGroups.thisWeek')],
		['earlier', i18n.t('chats:conversationGroups.earlier')],
	]
	return [
		directGroup,
		...order.map(
			([key, label]): ConversationGroup => ({
				key,
				label,
				items: buckets[key] as ConversationListItemResponse[],
			}),
		),
	].filter((g) => g.items.length > 0)
}
