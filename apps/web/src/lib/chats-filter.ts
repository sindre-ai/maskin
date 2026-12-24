/** The Show choices of the Chats screen. Archived, Pinned and Threads are lists of their own. */
export type ChatsFilter = 'all' | 'unread' | 'pinned' | 'archived' | 'threads'

export const CHATS_FILTERS: Array<{ value: ChatsFilter; label: string }> = [
	{ value: 'all', label: 'All' },
	{ value: 'unread', label: 'Unread' },
	{ value: 'pinned', label: 'Pinned' },
	{ value: 'archived', label: 'Archived' },
	{ value: 'threads', label: 'Threads' },
]

export function chatsFilterLabel(filter: ChatsFilter): string {
	return CHATS_FILTERS.find((f) => f.value === filter)?.label ?? 'All'
}
