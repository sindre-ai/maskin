import type { ChatType } from '@maskin/shared'
import {
	type InfiniteData,
	useInfiniteQuery,
	useMutation,
	useQueryClient,
} from '@tanstack/react-query'
import { toast } from 'sonner'
import type {
	ConversationListResponse,
	CreateConversationInput,
	UpdateConversationInput,
	UpdateConversationParticipantStateInput,
} from '../lib/api'
import { api } from '../lib/api'
import { errorSentence } from '../lib/error-sentence'
import i18n from '../lib/i18n'
import { queryKeys } from '../lib/query-keys'

const CONVERSATIONS_PAGE_SIZE = 30
// The chat rail's "Earlier" section opens with this many chats, newest message first.
const RECENT_PAGE_SIZE = 20
// Direct messages, pinned and unread chats are all loaded; this is the page size they stream in at
// (the API's maximum), not a cap.
const PRIORITY_PAGE_SIZE = 100

export interface ConversationListFilters {
	pinned?: boolean
	archived?: boolean
	unread_only?: boolean
	/** `priority`: direct messages, pinned and unread chats. `recent`: all other chats. */
	scope?: 'priority' | 'recent'
	/** The default list's listing rules: no empty agent DMs, retired agents or quiet topic chats. */
	hide_quiet?: boolean
	/** Only the chats the caller put on Later. The other lists leave them out. */
	later?: boolean
	/** Only the support chats with an outside workspace (the External pill). */
	external?: boolean
	/** Only chats with at least one agent on one of these teams. Part of the list's key, so older pages stay filtered. */
	team?: string[]
	/** Only chats of these types. Part of the list's key, so older pages stay filtered. */
	type?: ChatType[]
}

// A quiet turn sends no conversation event, so a row can keep saying "working…" until the agent's
// last step ages out of the server's 60 second window. While any loaded row shows working, the
// list asks again at this pace; once none does, it stops.
export const WORKING_REFRESH_MS = 15_000

/** The refresh pace for a chat list's loaded pages: 15 seconds while any row is working, else off. */
export function workingRefetchInterval(
	data: InfiniteData<ConversationListResponse> | undefined,
): number | false {
	const anyWorking = data?.pages.some((page) =>
		page.conversations.some((c) => (c.working?.length ?? 0) > 0),
	)
	return anyWorking ? WORKING_REFRESH_MS : false
}

export function useConversationsInfinite(
	workspaceId: string,
	filters?: ConversationListFilters,
	options?: { enabled?: boolean; pollWhileWorking?: boolean },
) {
	const pageSize =
		filters?.scope === 'priority'
			? PRIORITY_PAGE_SIZE
			: filters?.scope === 'recent'
				? RECENT_PAGE_SIZE
				: CONVERSATIONS_PAGE_SIZE
	return useInfiniteQuery({
		queryKey: queryKeys.conversations.listInfinite(workspaceId, filters as Record<string, unknown>),
		queryFn: ({ pageParam }) => {
			const params: Record<string, string> = {
				limit: String(pageSize),
				offset: String(pageParam),
			}
			if (filters?.scope) {
				params.scope = filters.scope
				params.sort = 'activity'
			}
			// zod's `z.coerce.boolean()` on the backend runs `Boolean(str)`, so any
			// non-empty string — including the literal "false" — coerces to
			// `true`. Only ever send these params when `true`; omit them
			// otherwise and rely on the backend's own default (archived
			// defaults to `false` server-side).
			if (filters?.pinned) params.pinned = 'true'
			if (filters?.archived) params.archived = 'true'
			if (filters?.unread_only) params.unread_only = 'true'
			if (filters?.hide_quiet) params.hide_quiet = 'true'
			if (filters?.later) params.later = 'true'
			if (filters?.external) params.external = 'true'
			if (filters?.team?.length) params.team = filters.team.join(',')
			if (filters?.type?.length) params.type = filters.type.join(',')
			return api.conversations.list(workspaceId, params)
		},
		initialPageParam: 0,
		getNextPageParam: (lastPage, allPages) =>
			lastPage.has_more ? allPages.length * pageSize : undefined,
		enabled: !!workspaceId && (options?.enabled ?? true),
		// Conversation events refetch the list family once per window.
		staleTime: 2 * 60_000,
		refetchInterval: options?.pollWhileWorking
			? (query) => workingRefetchInterval(query.state.data)
			: false,
	})
}

export function useCreateConversation(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: (data: CreateConversationInput) => api.conversations.create(workspaceId, data),
		onSuccess: (data) => {
			queryClient.setQueryData(queryKeys.conversations.detail(data.id), data)
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.conversations.all(workspaceId) })
		},
	})
}

export function useUpdateConversation(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ id, data }: { id: string; data: UpdateConversationInput }) =>
			api.conversations.update(id, workspaceId, data),
		onSuccess: (data) => {
			queryClient.setQueryData(queryKeys.conversations.detail(data.id), data)
		},
		onError: (err) => {
			toast.error(errorSentence(err, i18n.t('leftovers:sweep.toast.chatRenameFailed')))
		},
		onSettled: (_data, _err, { id }) => {
			queryClient.invalidateQueries({ queryKey: queryKeys.conversations.all(workspaceId) })
			queryClient.invalidateQueries({ queryKey: queryKeys.conversations.detail(id) })
		},
	})
}

interface ConversationMeContext {
	snapshots: Array<[readonly unknown[], InfiniteData<ConversationListResponse> | undefined]>
}

// Optimistic pin/archive/mark-read against the caller's own participant row.
// Patches every cached list page so the sidebar reflects the change instantly;
// onSettled reconciles with the server (unread_count in particular is
// server-computed and may differ from the optimistic zero we apply here).
export function useUpdateConversationMe(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation<
		unknown,
		Error,
		{ id: string; data: UpdateConversationParticipantStateInput },
		ConversationMeContext
	>({
		mutationFn: ({ id, data }) => api.conversations.updateMe(id, workspaceId, data),
		onMutate: async ({ id, data }) => {
			await queryClient.cancelQueries({
				queryKey: queryKeys.conversations.listInfinitePrefix(workspaceId),
			})
			const snapshots = queryClient.getQueriesData<InfiniteData<ConversationListResponse>>({
				queryKey: queryKeys.conversations.listInfinitePrefix(workspaceId),
			})
			// A `mark_unread` reset deliberately leaves the row's unread state
			// alone — the count is server-computed, and forcing it to a guess would
			// be wrong until the server re-reads it. Only a genuine read-marker
			// advance (`last_read_message_id`) gets the optimistic `unread_count: 0`.
			// `onSettled` reconciles the true count via invalidation either way.
			for (const [key, cache] of snapshots) {
				if (!cache) continue
				queryClient.setQueryData<InfiniteData<ConversationListResponse>>(key, {
					...cache,
					pages: cache.pages.map((page) => ({
						...page,
						conversations: page.conversations.map((c) =>
							c.id === id
								? {
										...c,
										...(data.pinned !== undefined ? { pinned: data.pinned } : {}),
										...(data.archived !== undefined ? { archived: data.archived } : {}),
										...(data.later !== undefined ? { later: data.later } : {}),
										...(data.last_read_message_id !== undefined ? { unread_count: 0 } : {}),
									}
								: c,
						),
					})),
				})
			}
			return { snapshots }
		},
		onError: (_err, _vars, ctx) => {
			if (!ctx) return
			for (const [key, cache] of ctx.snapshots) queryClient.setQueryData(key, cache)
		},
		onSettled: (_data, _err, { id }) => {
			queryClient.invalidateQueries({ queryKey: queryKeys.conversations.all(workspaceId) })
			queryClient.invalidateQueries({ queryKey: queryKeys.conversations.detail(id) })
		},
	})
}

/**
 * Removes several chats from the list in one go: deleted for everyone (creator or admin only) or
 * left. Each chat is its own call, so one refusal leaves the others done; the result says how many
 * went through and the list is re-read either way.
 */
export function useRemoveConversations(workspaceId: string, actorId: string | undefined) {
	const queryClient = useQueryClient()
	return useMutation<
		{ done: number; failed: number },
		Error,
		{ ids: string[]; mode: 'delete' | 'leave' }
	>({
		mutationFn: async ({ ids, mode }) => {
			const results = await Promise.allSettled(
				ids.map((id) =>
					mode === 'delete'
						? api.conversations.remove(id, workspaceId)
						: api.conversations.removeParticipant(id, actorId ?? '', workspaceId),
				),
			)
			const failed = results.filter((r) => r.status === 'rejected').length
			return { done: results.length - failed, failed }
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: queryKeys.conversations.all(workspaceId) })
		},
	})
}
