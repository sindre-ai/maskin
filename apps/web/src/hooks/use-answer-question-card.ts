import { type InfiniteData, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import type {
	MessageQuestionAnswer,
	MessageQuestionAnswered,
	MessagesListResponse,
} from '../lib/api'
import { queryKeys } from '../lib/query-keys'

// Answers a question card from the card itself: the server saves the answer on the card's message and
// tells the agent, and no message is posted. The answer is written into every cached page of the
// chat on success, so the card turns into its answered row at once. An answer someone else gave
// first (409) is taken from the server by a refetch.
export function useAnswerQuestionCard(id: string, workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation<
		{ question_answered: MessageQuestionAnswered; delivered: boolean },
		Error,
		{ messageId: number; answers: MessageQuestionAnswer['answers'] }
	>({
		mutationFn: ({ messageId, answers }) =>
			api.conversations.answerQuestionCard(id, workspaceId, messageId, answers),
		onSuccess: ({ question_answered }, { messageId }) => {
			const snapshots = queryClient.getQueriesData<InfiniteData<MessagesListResponse>>({
				queryKey: queryKeys.conversations.messagesPrefix(id),
			})
			for (const [key, cache] of snapshots) {
				if (!cache) continue
				queryClient.setQueryData<InfiniteData<MessagesListResponse>>(key, {
					...cache,
					pages: cache.pages.map((page) => ({
						...page,
						messages: page.messages.map((m) =>
							m.id === messageId ? { ...m, metadata: { ...m.metadata, question_answered } } : m,
						),
					})),
				})
			}
		},
		// Returned, so the mutation stays pending until the chat has been read again: a card that was
		// closed first then turns into its closed row without a flash of the open card.
		onError: () =>
			queryClient.invalidateQueries({ queryKey: queryKeys.conversations.messagesPrefix(id) }),
	})
}
