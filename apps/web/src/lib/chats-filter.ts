import i18n from '@/lib/i18n'

/** The Show choices of the Chats screen. Archived, Pinned and Threads are lists of their own. */
export type ChatsFilter = 'all' | 'unread' | 'pinned' | 'archived' | 'threads'

export const CHATS_FILTERS: Array<{ value: ChatsFilter; label: string }> = [
	{
		value: 'all',
		get label() {
			return i18n.t('chats:chatsFilterMenu.all')
		},
	},
	{
		value: 'unread',
		get label() {
			return i18n.t('chats:chatsFilterMenu.unread')
		},
	},
	{
		value: 'pinned',
		get label() {
			return i18n.t('chats:chatsFilterMenu.pinned')
		},
	},
	{
		value: 'archived',
		get label() {
			return i18n.t('chats:chatsFilterMenu.archived')
		},
	},
	{
		value: 'threads',
		get label() {
			return i18n.t('chats:chatsFilterMenu.threads')
		},
	},
]

export function chatsFilterLabel(filter: ChatsFilter): string {
	return CHATS_FILTERS.find((f) => f.value === filter)?.label ?? i18n.t('chats:chatsFilterMenu.all')
}
