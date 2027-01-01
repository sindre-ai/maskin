import { type ObjectGraphResponse, type ObjectResponse, api } from '@/lib/api'
import { errorSentence } from '@/lib/error-sentence'
import { NOTIFICATION_ENTITY } from '@/lib/foryou-feed'
import { queryKeys } from '@/lib/query-keys'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import i18n from '../lib/i18n'

/**
 * Live list of subscribers for an entity. Used by the watchers avatar stack.
 */
export function useSubscribers(workspaceId: string, entityType: string, entityId: string) {
	return useQuery({
		queryKey: queryKeys.subscriptions.subscribers(entityType, entityId),
		queryFn: () => api.subscriptions.subscribers(workspaceId, entityType, entityId),
		enabled: !!entityId,
	})
}

/**
 * Pulse-feed of entities with unread comments for the current actor. When
 * `includeRecentlyRead` is true the feed also carries entities the actor has
 * marked read within the last 48h — the For You mixed-feed stream. Default
 * off keeps the sidebar unread badge and other callers unread-only.
 */
export function useUnread(workspaceId: string, entityType?: string, includeRecentlyRead?: boolean) {
	return useQuery({
		queryKey: queryKeys.subscriptions.unread(workspaceId, entityType, includeRecentlyRead),
		queryFn: () => api.subscriptions.unread(workspaceId, entityType, includeRecentlyRead),
		enabled: !!workspaceId,
	})
}

export function useSubscribe(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ entityType, entityId }: { entityType: string; entityId: string }) =>
			api.subscriptions.subscribe(workspaceId, entityType, entityId),
		onSuccess: (_, { entityType, entityId }) => {
			// Refresh subscriber stack + object detail (subscriber_count + is_subscribed).
			queryClient.invalidateQueries({
				queryKey: queryKeys.subscriptions.subscribers(entityType, entityId),
			})
			if (entityType === 'object') {
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.detail(entityId) })
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.graph(entityId) })
			}
			queryClient.invalidateQueries({
				queryKey: queryKeys.subscriptions.unread(workspaceId),
			})
		},
		// The button's label is driven by `is_subscribed`, which only moves once
		// the invalidation above lands — so a failed write leaves it reading the
		// old state with nothing to say the change didn't take.
		onError: (err) =>
			toast.error(errorSentence(err, i18n.t('leftovers:sweep.toast.subscribeFailed'))),
	})
}

export function useUnsubscribe(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ entityType, entityId }: { entityType: string; entityId: string }) =>
			api.subscriptions.unsubscribe(workspaceId, entityType, entityId),
		onSuccess: (_, { entityType, entityId }) => {
			queryClient.invalidateQueries({
				queryKey: queryKeys.subscriptions.subscribers(entityType, entityId),
			})
			if (entityType === 'object') {
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.detail(entityId) })
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.graph(entityId) })
			}
			queryClient.invalidateQueries({
				queryKey: queryKeys.subscriptions.unread(workspaceId),
			})
		},
		// The button's label is driven by `is_subscribed`, which only moves once
		// the invalidation above lands — so a failed write leaves it reading the
		// old state with nothing to say the change didn't take.
		onError: (err) =>
			toast.error(errorSentence(err, i18n.t('leftovers:sweep.toast.unsubscribeFailed'))),
	})
}

/**
 * Slack-style toggle back to unread — deletes the actor's read_state row on
 * the server. Optimistically sets `unread_count: 1` on the cached detail/graph
 * so the accent rail lights up immediately; the next unread-feed refetch
 * refreshes the true count. Mirrors `useMarkRead` so both callsites can share
 * the same optimistic-rollback pattern.
 */
export function useMarkUnread(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({ entityType, entityId }: { entityType: string; entityId: string }) =>
			// A For You card with no object is "read" by dismissing its notification.
			entityType === NOTIFICATION_ENTITY
				? api.notifications
						.update(entityId, { status: 'pending' })
						.then(() => ({ updated: true as const }))
				: api.subscriptions.markUnread(workspaceId, entityType, entityId),
		onMutate: async ({ entityType, entityId }) => {
			if (entityType !== 'object') return
			await queryClient.cancelQueries({ queryKey: queryKeys.objects.detail(entityId) })
			await queryClient.cancelQueries({ queryKey: queryKeys.objects.graph(entityId) })

			const previousDetail = queryClient.getQueryData<ObjectResponse>(
				queryKeys.objects.detail(entityId),
			)
			if (previousDetail) {
				queryClient.setQueryData(queryKeys.objects.detail(entityId), {
					...previousDetail,
					unread_count: Math.max(previousDetail.unread_count ?? 0, 1),
				})
			}
			const previousGraph = queryClient.getQueryData<ObjectGraphResponse>(
				queryKeys.objects.graph(entityId),
			)
			if (previousGraph) {
				queryClient.setQueryData(queryKeys.objects.graph(entityId), {
					...previousGraph,
					object: {
						...previousGraph.object,
						unread_count: Math.max(previousGraph.object.unread_count ?? 0, 1),
					},
				})
			}
			return { previousDetail, previousGraph }
		},
		onError: (_err, { entityType, entityId }, context) => {
			if (entityType !== 'object' || !context) return
			if (context.previousDetail) {
				queryClient.setQueryData(queryKeys.objects.detail(entityId), context.previousDetail)
			}
			if (context.previousGraph) {
				queryClient.setQueryData(queryKeys.objects.graph(entityId), context.previousGraph)
			}
		},
		onSettled: (_data, _err, { entityType, entityId }) => {
			if (entityType === 'object') {
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.detail(entityId) })
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.graph(entityId) })
			}
			queryClient.invalidateQueries({
				queryKey: queryKeys.subscriptions.unread(workspaceId),
			})
			queryClient.invalidateQueries({ queryKey: queryKeys.forYou.list(workspaceId) })
		},
	})
}

/**
 * Mark an entity as read up to `lastEventId`. Optimistically zeroes the cached
 * unread_count on the object detail/graph so the badge disappears immediately;
 * server is the source of truth on the next refetch.
 */
export function useMarkRead(workspaceId: string) {
	const queryClient = useQueryClient()
	return useMutation({
		mutationFn: ({
			entityType,
			entityId,
			lastEventId,
		}: {
			entityType: string
			entityId: string
			lastEventId: number
		}) =>
			entityType === NOTIFICATION_ENTITY
				? api.notifications
						.update(entityId, { status: 'dismissed' })
						.then(() => ({ updated: true as const }))
				: api.subscriptions.markRead(workspaceId, entityType, entityId, lastEventId),
		onMutate: async ({ entityType, entityId }) => {
			if (entityType !== 'object') return
			await queryClient.cancelQueries({ queryKey: queryKeys.objects.detail(entityId) })
			await queryClient.cancelQueries({ queryKey: queryKeys.objects.graph(entityId) })

			const previousDetail = queryClient.getQueryData<ObjectResponse>(
				queryKeys.objects.detail(entityId),
			)
			if (previousDetail) {
				queryClient.setQueryData(queryKeys.objects.detail(entityId), {
					...previousDetail,
					unread_count: 0,
				})
			}
			const previousGraph = queryClient.getQueryData<ObjectGraphResponse>(
				queryKeys.objects.graph(entityId),
			)
			if (previousGraph) {
				queryClient.setQueryData(queryKeys.objects.graph(entityId), {
					...previousGraph,
					object: { ...previousGraph.object, unread_count: 0 },
				})
			}
			return { previousDetail, previousGraph }
		},
		onError: (_err, { entityType, entityId }, context) => {
			if (entityType !== 'object' || !context) return
			if (context.previousDetail) {
				queryClient.setQueryData(queryKeys.objects.detail(entityId), context.previousDetail)
			}
			if (context.previousGraph) {
				queryClient.setQueryData(queryKeys.objects.graph(entityId), context.previousGraph)
			}
		},
		onSettled: (_data, _err, { entityType, entityId }) => {
			if (entityType === 'object') {
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.detail(entityId) })
				queryClient.invalidateQueries({ queryKey: queryKeys.objects.graph(entityId) })
			}
			queryClient.invalidateQueries({
				queryKey: queryKeys.subscriptions.unread(workspaceId),
			})
			queryClient.invalidateQueries({ queryKey: queryKeys.forYou.list(workspaceId) })
		},
	})
}
