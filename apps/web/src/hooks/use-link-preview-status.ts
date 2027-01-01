import {
	type InfiniteData,
	type QueryClient,
	useMutation,
	useQueryClient,
} from '@tanstack/react-query'
import { useCallback } from 'react'
import { toast } from 'sonner'
import type { MessagesListResponse } from '../lib/api'
import { api } from '../lib/api'
import { errorSentence } from '../lib/error-sentence'
import i18n from '../lib/i18n'
import { queryKeys } from '../lib/query-keys'
import { isViewerRefusal, viewerReadOnlyMessage } from '../lib/workspace-role'

type Status = 'removed' | 'ready'

/** Puts one saved preview of a message in the wanted state, in every cached page (timeline and threads). */
function applyStatus(
	queryClient: QueryClient,
	conversationId: string,
	messageId: number,
	url: string,
	status: Status,
) {
	const caches = queryClient.getQueriesData<InfiniteData<MessagesListResponse>>({
		queryKey: queryKeys.conversations.messagesPrefix(conversationId),
	})
	for (const [key, cache] of caches) {
		if (!cache) continue
		queryClient.setQueryData<InfiniteData<MessagesListResponse>>(key, {
			...cache,
			pages: cache.pages.map((page) => ({
				...page,
				messages: page.messages.map((m) =>
					m.id === messageId && m.metadata?.link_previews
						? {
								...m,
								metadata: {
									...m.metadata,
									link_previews: m.metadata.link_previews.map((p) =>
										p.url === url ? { ...p, status } : p,
									),
								},
							}
						: m,
				),
			})),
		})
	}
}

/**
 * Takes a saved page preview off a message you sent, or puts it back (the Undo). The chip or card
 * changes at once and goes back if the server refuses. The server keeps the page's title and
 * picture when it saves `removed`, so Undo has them to draw again.
 */
export function useLinkPreviewStatus(conversationId: string, workspaceId: string) {
	const queryClient = useQueryClient()
	const mutation = useMutation<
		void,
		Error,
		{ messageId: number; url: string; status: Status },
		{ undo: Status }
	>({
		scope: { id: `link-previews:${conversationId}` },
		// The hook toasts its own failure; the global handler would stack a second one.
		meta: { handlesOwnErrors: true },
		mutationFn: ({ messageId, url, status }) =>
			api.conversations.setLinkPreviewStatus(conversationId, workspaceId, messageId, url, status),
		onMutate: ({ messageId, url, status }) => {
			applyStatus(queryClient, conversationId, messageId, url, status)
			return { undo: status === 'removed' ? 'ready' : 'removed' }
		},
		onError: (error, { messageId, url }, context) => {
			if (context) applyStatus(queryClient, conversationId, messageId, url, context.undo)
			if (isViewerRefusal(error)) toast.error(viewerReadOnlyMessage(), { id: 'viewer-read-only' })
			else toast.error(errorSentence(error, i18n.t('leftovers:sweep.toast.previewFailed')))
		},
	})
	const { mutate } = mutation
	return useCallback(
		(messageId: number, url: string, status: Status) => mutate({ messageId, url, status }),
		[mutate],
	)
}
