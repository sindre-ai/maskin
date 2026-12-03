import { type InfiniteData, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { MessagesListResponse } from '../lib/api'
import { api } from '../lib/api'
import type { LinkPreview } from '../lib/link-previews'
import { queryKeys } from '../lib/query-keys'
import { VIEWER_READ_ONLY_MESSAGE, isViewerRefusal } from '../lib/workspace-role'

/** Puts one entry of a message in the wanted state in every cached page, so the card follows at once. */
function setEntryRemoved(
	cache: InfiniteData<MessagesListResponse> | undefined,
	messageId: number,
	url: string,
	removed: boolean,
): InfiniteData<MessagesListResponse> | undefined {
	if (!cache) return cache
	return {
		...cache,
		pages: cache.pages.map((page) => ({
			...page,
			messages: page.messages.map((m) => {
				const entries = m.metadata?.link_previews
				if (m.id !== messageId || !entries) return m
				const next: LinkPreview[] = entries.map((entry) =>
					entry.url === url
						? {
								...entry,
								// Putting it back means "ready" again: the server kept what it read.
								status: removed ? 'removed' : entry.title || entry.description ? 'ready' : 'none',
							}
						: entry,
				)
				return { ...m, metadata: { ...m.metadata, link_previews: next } }
			}),
		})),
	}
}

/**
 * Hides a link preview on a message you sent, or brings it back (Undo). The change shows at once
 * in the cache and the server's own live update confirms it for everyone in the chat.
 */
export function useLinkPreviewRemoval(conversationId: string, workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({
			messageId,
			url,
			removed,
		}: { messageId: number; url: string; removed: boolean }) =>
			api.conversations.setLinkPreviewRemoved(conversationId, workspaceId, messageId, url, removed),
		onMutate: ({ messageId, url, removed }) => {
			const prefix = queryKeys.conversations.messagesPrefix(conversationId)
			const before = queryClient.getQueriesData<InfiniteData<MessagesListResponse>>({
				queryKey: prefix,
			})
			for (const [key, cache] of before) {
				queryClient.setQueryData(key, setEntryRemoved(cache, messageId, url, removed))
			}
			return { before }
		},
		onError: (error, _vars, context) => {
			for (const [key, cache] of context?.before ?? []) queryClient.setQueryData(key, cache)
			toast.error(
				isViewerRefusal(error) ? VIEWER_READ_ONLY_MESSAGE : 'Could not change the preview',
			)
		},
	})
}
