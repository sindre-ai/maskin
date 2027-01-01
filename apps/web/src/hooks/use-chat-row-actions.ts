// The new chat list's row actions: Archive, Later, Undo and Retry. One list of actions serves the hover
// cluster, the ··· menu and the touch button, so every way in does the same thing and reports the
// same event. Archive is the existing archive (still tracked as 'done' so past counts line up).
// Later is the caller's own flag.

import { useUpdateConversationMe } from '@/hooks/use-conversations'
import { type ChatRowActionVia, trackChatRowAction } from '@/lib/analytics'
import { type ConversationListItemResponse, type ConversationListResponse, api } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { type InfiniteData, useQueryClient } from '@tanstack/react-query'
import i18n from 'i18next'
import { toast } from 'sonner'
import { errorSentence } from '../lib/error-sentence'

/** How long a toast keeps its Undo. */
export const UNDO_MS = 6000

export function useChatRowActions(workspaceId: string) {
	const updateMe = useUpdateConversationMe(workspaceId)
	const queryClient = useQueryClient()

	const done = (c: ConversationListItemResponse, via: ChatRowActionVia) => {
		trackChatRowAction({ action: 'done', via })
		updateMe.mutate({ id: c.id, data: { archived: true } })
		toast(i18n.t('chats:useChatRowActions.archived'), {
			duration: UNDO_MS,
			action: {
				label: i18n.t('chats:useChatRowActions.undo'),
				onClick: () => {
					trackChatRowAction({ action: 'undo', via })
					updateMe.mutate({ id: c.id, data: { archived: false } })
				},
			},
		})
	}

	const later = (c: ConversationListItemResponse, via: ChatRowActionVia) => {
		trackChatRowAction({ action: 'later', via })
		updateMe.mutate({ id: c.id, data: { later: true } })
		toast(i18n.t('chats:useChatRowActions.movedToLater'), {
			duration: UNDO_MS,
			action: {
				label: i18n.t('chats:useChatRowActions.undo'),
				onClick: () => {
					trackChatRowAction({ action: 'undo', via })
					updateMe.mutate({ id: c.id, data: { later: false } })
				},
			},
		})
	}

	// The same call the Retry button in the thread makes, for the last person message. The marker
	// clears at once; if the turn fails again the list's live updates bring it back with its new reason.
	const retry = async (c: ConversationListItemResponse, via: ChatRowActionVia) => {
		const messageId = c.error?.last_person_message_id
		if (messageId == null) return
		trackChatRowAction({ action: 'retry', via })
		const key = queryKeys.conversations.listInfinitePrefix(workspaceId)
		const snapshots = queryClient.getQueriesData<InfiniteData<ConversationListResponse>>({
			queryKey: key,
		})
		for (const [k, cache] of snapshots) {
			if (!cache) continue
			queryClient.setQueryData<InfiniteData<ConversationListResponse>>(k, {
				...cache,
				pages: cache.pages.map((page) => ({
					...page,
					conversations: page.conversations.map((x) => (x.id === c.id ? { ...x, error: null } : x)),
				})),
			})
		}
		toast(i18n.t('chats:useChatRowActions.retrying'))
		try {
			await api.conversations.retryMessage(c.id, workspaceId, messageId)
		} catch (err) {
			for (const [k, cache] of snapshots) queryClient.setQueryData(k, cache)
			toast.error(errorSentence(err, i18n.t('chats:useChatRowActions.failedToRetry')))
		}
	}

	// The list carries no newest-message id, so read the chat's newest one (as Mark all read does).
	const markRead = async (c: ConversationListItemResponse) => {
		try {
			const res = await api.conversations.messages(c.id, workspaceId)
			const newest = Math.max(0, ...res.messages.map((m) => m.id))
			if (newest > 0)
				await updateMe.mutateAsync({ id: c.id, data: { last_read_message_id: newest } })
		} catch (err) {
			toast.error(errorSentence(err, i18n.t('chats:useChatRowActions.couldntMarkRead')))
		}
	}

	const markUnread = (c: ConversationListItemResponse) =>
		updateMe.mutate({ id: c.id, data: { mark_unread: true } })

	const togglePinned = (c: ConversationListItemResponse) =>
		updateMe.mutate({ id: c.id, data: { pinned: !c.pinned } })

	return { done, later, retry, markRead, markUnread, togglePinned }
}
